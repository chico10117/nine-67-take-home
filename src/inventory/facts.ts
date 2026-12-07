import { type Sql } from "postgres";
import { z } from "zod";
import { getRuntimeSql } from "@db/client";
import {
  CategoryCodeSchema, DEFAULT_AS_OF_DATE, HISTORY_DAYS, IsoDateSchema, PriceTierSchema,
  SkuCodeSchema, SupplierCodeSchema, type ProductPlanningFacts, type SalesDayFact,
  type SupplierSourceFact,
} from "@/contracts";

export class MissingOpeningInventoryError extends Error {
  readonly sku: string;
  constructor(sku: string, asOfDate: string) {
    super(`Missing prior-day opening inventory record for ${sku} before ${asOfDate}.`);
    this.name = "MissingOpeningInventoryError";
    this.sku = sku;
  }
}

const nonNegSafeInt = z.number().int().min(0).refine(Number.isSafeInteger, "Unsafe integer");
const posSafeInt = z.number().int().min(1).refine(Number.isSafeInteger, "Unsafe integer");

const productRowSchema = z.object({
  id: z.string().uuid(),
  sku: SkuCodeSchema,
  name: z.string().min(1),
  description: z.string(),
  category: CategoryCodeSchema,
  standard_cost_cents: posSafeInt,
  on_hand_units: nonNegSafeInt.nullable(),
  reserved_units: nonNegSafeInt,
  is_pinned_scenario: z.boolean(),
  default_retail_net_price_cents: nonNegSafeInt,
  default_retail_variable_cost_cents: nonNegSafeInt,
  default_dtc_net_price_cents: nonNegSafeInt,
  default_dtc_variable_cost_cents: nonNegSafeInt,
}).strict();

const saleRowSchema = z.object({
  product_id: z.string().uuid(),
  date: IsoDateSchema,
  retail_requested: nonNegSafeInt,
  retail_shipped: nonNegSafeInt,
  retail_revenue: nonNegSafeInt,
  retail_variable: nonNegSafeInt,
  dtc_requested: nonNegSafeInt,
  dtc_shipped: nonNegSafeInt,
  dtc_revenue: nonNegSafeInt,
  dtc_variable: nonNegSafeInt,
}).strict();

const sourceRowSchema = z.object({
  product_id: z.string().uuid(),
  supplier_id: z.string().uuid(),
  supplier_code: SupplierCodeSchema,
  supplier_name: z.string().min(1),
  is_primary: z.boolean(),
  quoted_standard_lead_days: posSafeInt,
  standard_freight_cents: nonNegSafeInt,
  expedite_available: z.boolean(),
  quoted_expedite_lead_days: posSafeInt.nullable(),
  expedite_freight_cents: nonNegSafeInt.nullable(),
  expedite_unit_surcharge_cents: nonNegSafeInt,
  moq_units: posSafeInt,
  pack_size_units: posSafeInt,
  price_tiers: z.array(PriceTierSchema).min(1),
}).strict();

const completedLeadRowSchema = z.object({
  product_id: z.string().uuid(),
  supplier_id: z.string().uuid(),
  lead_days: z.array(nonNegSafeInt),
}).strict();
import { weekdayUtc } from "@/planning";
import { readOpenPoLines, readSupplierHistory, type InventorySql } from "./purchase-orders";

interface ProductRow {
  id: string;
  sku: string;
  name: string;
  description: string;
  category: string;
  standard_cost_cents: number;
  on_hand_units: number | null;
  reserved_units: number;
  is_pinned_scenario: boolean;
  default_retail_net_price_cents: number;
  default_retail_variable_cost_cents: number;
  default_dtc_net_price_cents: number;
  default_dtc_variable_cost_cents: number;
}

interface SaleRow {
  product_id: string;
  date: string;
  retail_requested: number;
  retail_shipped: number;
  retail_revenue: number;
  retail_variable: number;
  dtc_requested: number;
  dtc_shipped: number;
  dtc_revenue: number;
  dtc_variable: number;
}

interface SourceRow {
  product_id: string;
  supplier_id: string;
  supplier_code: string;
  supplier_name: string;
  is_primary: boolean;
  quoted_standard_lead_days: number;
  standard_freight_cents: number;
  expedite_available: boolean;
  quoted_expedite_lead_days: number | null;
  expedite_freight_cents: number | null;
  expedite_unit_surcharge_cents: number;
  moq_units: number;
  pack_size_units: number;
  price_tiers: unknown;
}

export interface LoadedProductFacts {
  productId: string;
  facts: ProductPlanningFacts;
}

interface ProductFactFilter {
  sku?: string;
  supplierCode?: string;
  productId?: string;
}

export async function readProductFacts(
  sql: InventorySql,
  tenantId: string,
  asOfDate: string,
  filter: ProductFactFilter = {},
): Promise<LoadedProductFacts[]> {
  const { sku = null, supplierCode = null, productId = null } = filter;
  const rawProducts = await sql<ProductRow[]>`
    SELECT p.id, p.sku, p.name, p.description, p.category, p.standard_cost_cents,
      i.closing_units AS on_hand_units, p.reserved_units, p.is_pinned_scenario,
      p.default_retail_net_price_cents, p.default_retail_variable_cost_cents,
      p.default_dtc_net_price_cents, p.default_dtc_variable_cost_cents
    FROM products p
    LEFT JOIN daily_inventory i ON i.tenant_id = p.tenant_id AND i.product_id = p.id
      AND i.inv_date = ${asOfDate}::date - 1
    WHERE p.tenant_id = ${tenantId} AND p.is_active
      AND (${productId}::uuid IS NULL OR p.id = ${productId})
      AND (${sku}::text IS NULL OR upper(p.sku) = ${sku})
      AND (${supplierCode}::text IS NULL OR EXISTS (
        SELECT 1
        FROM purchase_order_lines l
        JOIN purchase_orders o ON (o.tenant_id, o.id) = (l.tenant_id, l.purchase_order_id)
        JOIN suppliers s ON (s.tenant_id, s.id) = (o.tenant_id, o.supplier_id)
        WHERE l.tenant_id = p.tenant_id
          AND l.product_id = p.id
          AND l.status <> 'cancelled'
          AND upper(s.supplier_code) = ${supplierCode}
          AND o.order_date < ${asOfDate}::date
          AND COALESCE((
            SELECT sum(r.received_units)
            FROM po_receipts r
            WHERE r.tenant_id = l.tenant_id AND r.po_line_id = l.id AND r.receipt_date < ${asOfDate}::date
          ), 0) < l.ordered_units
      ))
    ORDER BY p.sku
  `;
  const products = z.array(productRowSchema).parse(rawProducts);
  if (!products.length) return [];

  const ids = products.map(({ id }) => id);
  const [rawSales, rawSources, openLines, history, rawCompleted] = await Promise.all([
    sql<SaleRow[]>`
      SELECT product_id, sale_date::text AS date,
        COALESCE(max(requested_units) FILTER (WHERE channel = 'retail'), 0) AS retail_requested,
        COALESCE(max(shipped_units) FILTER (WHERE channel = 'retail'), 0) AS retail_shipped,
        COALESCE(max(net_revenue_cents) FILTER (WHERE channel = 'retail'), 0)::float8 AS retail_revenue,
        COALESCE(max(variable_cost_cents) FILTER (WHERE channel = 'retail'), 0)::float8 AS retail_variable,
        COALESCE(max(requested_units) FILTER (WHERE channel = 'dtc'), 0) AS dtc_requested,
        COALESCE(max(shipped_units) FILTER (WHERE channel = 'dtc'), 0) AS dtc_shipped,
        COALESCE(max(net_revenue_cents) FILTER (WHERE channel = 'dtc'), 0)::float8 AS dtc_revenue,
        COALESCE(max(variable_cost_cents) FILTER (WHERE channel = 'dtc'), 0)::float8 AS dtc_variable
      FROM daily_sales_channel
      WHERE tenant_id = ${tenantId} AND product_id = ANY(${ids}::uuid[])
        AND sale_date >= ${asOfDate}::date - ${HISTORY_DAYS}::int AND sale_date < ${asOfDate}::date
      GROUP BY product_id, sale_date
      ORDER BY product_id, sale_date
    `,
    sql<SourceRow[]>`
      SELECT ps.product_id, ps.supplier_id, s.supplier_code, s.name AS supplier_name,
        ps.is_primary, ps.quoted_standard_lead_days, ps.standard_freight_cents,
        ps.expedite_available, ps.quoted_expedite_lead_days, ps.expedite_freight_cents,
        ps.expedite_unit_surcharge_cents, ps.moq_units, ps.pack_size_units, ps.price_tiers
      FROM product_suppliers ps
      JOIN suppliers s ON s.tenant_id = ps.tenant_id AND s.id = ps.supplier_id
      WHERE ps.tenant_id = ${tenantId} AND ps.product_id = ANY(${ids}::uuid[])
      ORDER BY ps.product_id, ps.is_primary DESC, s.supplier_code
    `,
    readOpenPoLines(sql, tenantId, asOfDate, ids),
    readSupplierHistory(sql, tenantId, asOfDate),
    sql<{ product_id: string; supplier_id: string; lead_days: number[] }[]>`
      SELECT l.product_id, o.supplier_id,
        array_agg(l.completed_date - o.order_date ORDER BY l.completed_date, l.id) AS lead_days
      FROM purchase_order_lines l
      JOIN purchase_orders o ON o.tenant_id = l.tenant_id AND o.id = l.purchase_order_id
      WHERE l.tenant_id = ${tenantId} AND l.product_id = ANY(${ids}::uuid[])
        AND l.status = 'received' AND l.completed_date < ${asOfDate}::date
      GROUP BY l.product_id, o.supplier_id
    `,
  ]);
  const sales = z.array(saleRowSchema).parse(rawSales);
  const sources = z.array(sourceRowSchema).parse(rawSources);
  const completed = z.array(completedLeadRowSchema).parse(rawCompleted);
  const skuLeadTimes = new Map(completed.map((row) => [`${row.product_id}:${row.supplier_id}`, row.lead_days]));
  const salesByProduct = Map.groupBy(sales, (row) => row.product_id);
  const linesByProduct = Map.groupBy(openLines, (row) => row.productId);
  const sourcesByProduct = Map.groupBy(sources, (row) => row.product_id);

  return products.map((p) => {
    if (p.on_hand_units === null) {
      throw new MissingOpeningInventoryError(p.sku, asOfDate);
    }
    return {
    productId: p.id,
    facts: {
      sku: p.sku,
      name: p.name,
      description: p.description,
      category: p.category,
      standardCostCents: p.standard_cost_cents,
      onHandUnits: p.on_hand_units,
      reservedUnits: p.reserved_units,
      isPinnedScenario: p.is_pinned_scenario,
      defaultRetailNetPriceCents: p.default_retail_net_price_cents,
      defaultRetailVariableCostCents: p.default_retail_variable_cost_cents,
      defaultDtcNetPriceCents: p.default_dtc_net_price_cents,
      defaultDtcVariableCostCents: p.default_dtc_variable_cost_cents,
      salesHistory: (salesByProduct.get(p.id) ?? []).map((s): SalesDayFact => ({
        date: s.date,
        weekday: weekdayUtc(s.date),
        retailRequested: s.retail_requested,
        retailShipped: s.retail_shipped,
        retailNetRevenueCents: s.retail_revenue,
        retailVariableCostCents: s.retail_variable,
        dtcRequested: s.dtc_requested,
        dtcShipped: s.dtc_shipped,
        dtcNetRevenueCents: s.dtc_revenue,
        dtcVariableCostCents: s.dtc_variable,
      })),
      openPoLines: (linesByProduct.get(p.id) ?? []).map(({ line }) => line),
      sources: (sourcesByProduct.get(p.id) ?? []).map((s): SupplierSourceFact => {
        const supplier = history.get(s.supplier_id);
        return {
          supplierCode: s.supplier_code,
          supplierName: s.supplier_name,
          isPrimary: s.is_primary,
          quotedStandardLeadDays: s.quoted_standard_lead_days,
          standardFreightCents: s.standard_freight_cents,
          expediteAvailable: s.expedite_available,
          quotedExpediteLeadDays: s.quoted_expedite_lead_days,
          expediteFreightCents: s.expedite_freight_cents,
          expediteUnitSurchargeCents: s.expedite_unit_surcharge_cents,
          moqUnits: s.moq_units,
          packSizeUnits: s.pack_size_units,
          priceTiers: s.price_tiers,
          skuCompletedLeadDays: skuLeadTimes.get(`${p.id}:${s.supplier_id}`) ?? [],
          supplierCompletedLeadDays: supplier?.completed_lead_days ?? [],
          supplierOtdNumerator: supplier?.otd_numerator ?? 0,
          supplierOtdDenominator: supplier?.otd_denominator ?? 0,
          supplierAvgDelayWhenLateDays: supplier?.avg_delay_days ?? 0,
        };
      }),
    },
  };
  });
}

export function loadAllProductFacts(
  tenantId: string, asOfDate: string = DEFAULT_AS_OF_DATE, sql: InventorySql = getRuntimeSql(),
): Promise<LoadedProductFacts[]> {
  return readProductFacts(sql, tenantId, asOfDate);
}

export async function loadProductFactsBySku(
  tenantId: string, sku: string, asOfDate: string = DEFAULT_AS_OF_DATE, sql: Sql = getRuntimeSql(),
): Promise<LoadedProductFacts | null> {
  const normalized = SkuCodeSchema.safeParse(sku);
  if (!normalized.success) return null;
  const [product] = await readProductFacts(sql, tenantId, asOfDate, { sku: normalized.data.toUpperCase() });
  return product ?? null;
}

export async function loadProductFactsForSupplier(
  tenantId: string, supplierCode: string, asOfDate: string = DEFAULT_AS_OF_DATE, sql: Sql = getRuntimeSql(),
): Promise<ProductPlanningFacts[]> {
  const normalized = SupplierCodeSchema.safeParse(supplierCode);
  if (!normalized.success) return [];
  const products = await readProductFacts(sql, tenantId, asOfDate, { supplierCode: normalized.data.toUpperCase() });
  return products.map(({ facts }) => facts);
}
