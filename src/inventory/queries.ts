import { type Sql } from "postgres";
import { z } from "zod";
import { getRuntimeSql } from "@db/client";
import {
  CategoryCodeSchema, InventoryListItemDtoSchema, InventoryListResponseDtoSchema, IsoDateSchema,
  SimulateResponseDtoSchema, SkuCodeSchema, SkuDetailDtoSchema, SnapshotSummaryDtoSchema,
  SupplierCodeSchema, SuppliersResponseDtoSchema,
  type CategoryCode, type ChannelEconomicsDto, type InventoryListItemDto, type InventoryListQuery,
  type InventoryListResponseDto, type SimulateRequest, type SimulateResponseDto, type SkuDetailDto,
  type SnapshotSummaryDto, type SuppliersResponseDto, type SupplierSummaryDto,
} from "@/contracts";
import { computeOtdRate, simulateProduct } from "@/planning";
import { readChannelEconomics } from "./economics";
import { readProductFacts } from "./facts";
import { readOpenPoLines, readSupplierHistory, type InventorySql } from "./purchase-orders";

export class SnapshotNotFoundError extends Error {}

function containsPattern(query: string): string {
  return `%${query.replace(/[\\%_]/g, "\\$&")}%`;
}

const snapshotRefSchema = z.object({
  snapshotId: z.string().uuid(),
  asOfDate: IsoDateSchema,
}).strict();

async function readCurrentSnapshot(sql: InventorySql, tenantId: string) {
  const [row] = await sql`
    SELECT id AS "snapshotId", as_of_date::text AS "asOfDate"
    FROM planning_snapshots WHERE tenant_id = ${tenantId} AND is_current
  `;
  return row ? snapshotRefSchema.parse(row) : null;
}

export async function getSnapshotSummary(
  tenantId: string, sql: Sql = getRuntimeSql(),
): Promise<SnapshotSummaryDto | null> {
  const [row] = await sql<{ summary_json: unknown }[]>`
    SELECT summary_json FROM planning_snapshots WHERE tenant_id = ${tenantId} AND is_current
  `;
  return row ? SnapshotSummaryDtoSchema.parse(row.summary_json) : null;
}

function inventorySort(sql: Sql, sortBy: InventoryListQuery["sortBy"]) {
  switch (sortBy) {
    case "priority_score": return sql`m.priority_score`;
    case "first_deficit_day": return sql`m.first_deficit_day`;
    case "exposure_30d": return sql`m.exposure_30d_cents`;
    case "excess_value": return sql`m.excess_value_cents`;
    case "days_of_supply": return sql`m.days_of_supply`;
    case "available_units": return sql`m.available_units`;
    case "sku": return sql`m.sku`;
  }
}

export async function listInventory(
  tenantId: string, query: InventoryListQuery, sql: Sql = getRuntimeSql(),
): Promise<InventoryListResponseDto> {
  const { page, pageSize } = query;
  const offset = (page - 1) * pageSize;
  const pattern = query.q ? containsPattern(query.q) : null;
  const reason = query.reason ?? null;
  const action = query.action ?? null;
  const category = query.category ?? null;
  const supplierCode = query.supplierCode?.toUpperCase() ?? null;
  const sort = inventorySort(sql, query.sortBy);
  const direction = query.sortDir === "asc" ? sql`ASC` : sql`DESC`;
  const [row] = await sql<{
    snapshotId: string; asOfDate: string; totalMatching: number;
    filteredExposure30dCents: number; filteredExcessCashCents: number; items: unknown;
  }[]>`
    SELECT s.id AS "snapshotId", s.as_of_date::text AS "asOfDate", totals.*
    FROM planning_snapshots s
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS "totalMatching",
        COALESCE(sum(exposure_30d_cents), 0)::float8 AS "filteredExposure30dCents",
        COALESCE(sum(excess_value_cents), 0)::float8 AS "filteredExcessCashCents",
        COALESCE(jsonb_agg(summary_json ORDER BY position)
          FILTER (WHERE position > ${offset} AND position <= ${offset + pageSize}), '[]') AS items
      FROM (
        SELECT m.summary_json, m.exposure_30d_cents, m.excess_value_cents,
          row_number() OVER (ORDER BY ${sort} ${direction} NULLS LAST,
            m.priority_score DESC, m.first_deficit_day ASC NULLS LAST, m.sku ASC) AS position
        FROM sku_metrics m
        WHERE m.tenant_id = s.tenant_id AND m.snapshot_id = s.id
          AND (${pattern}::text IS NULL OR m.sku ILIKE ${pattern}
            OR m.summary_json->>'name' ILIKE ${pattern}
            OR m.primary_supplier_code ILIKE ${pattern}
            OR m.summary_json->>'primarySupplierName' ILIKE ${pattern})
          AND (${reason}::text IS NULL OR m.primary_reason = ${reason}
            OR (${reason} <> 'healthy' AND ${reason} = ANY(m.secondary_flags)))
          AND (${action}::text IS NULL OR m.recommended_action = ${action})
          AND (${category}::text IS NULL OR m.category = ${category})
          AND (${supplierCode}::text IS NULL OR upper(m.primary_supplier_code) = ${supplierCode})
          AND (${query.channel} = 'all' OR m.primary_channel = ${query.channel})
          AND (NOT ${query.onlyActionable}::boolean OR m.priority_score > 0)
      ) matched
    ) totals
    WHERE s.tenant_id = ${tenantId} AND s.is_current
  `;
  if (!row) throw new SnapshotNotFoundError();
  return InventoryListResponseDtoSchema.parse({
    ...row, page, pageSize, totalPages: Math.max(1, Math.ceil(row.totalMatching / pageSize)),
  });
}

export async function listAllSnapshotItems(
  tenantId: string, sql: Sql = getRuntimeSql(),
): Promise<{ snapshotId: string; asOfDate: string; items: InventoryListItemDto[] } | null> {
  const [row] = await sql`
    SELECT s.id AS "snapshotId", s.as_of_date::text AS "asOfDate",
      COALESCE(jsonb_agg(m.summary_json ORDER BY m.priority_score DESC, m.first_deficit_day ASC NULLS LAST, m.sku)
        FILTER (WHERE m.product_id IS NOT NULL), '[]') AS items
    FROM planning_snapshots s
    LEFT JOIN sku_metrics m ON m.tenant_id = s.tenant_id AND m.snapshot_id = s.id
    WHERE s.tenant_id = ${tenantId} AND s.is_current
    GROUP BY s.id
  `;
  return row ? snapshotRefSchema.extend({ items: z.array(InventoryListItemDtoSchema) }).parse(row) : null;
}

export async function getSkuDetail(
  tenantId: string, sku: string, sql: Sql = getRuntimeSql(),
): Promise<SkuDetailDto | null> {
  const normalized = SkuCodeSchema.safeParse(sku);
  if (!normalized.success) return null;
  const [row] = await sql<{ detail_json: unknown }[]>`
    SELECT m.detail_json FROM planning_snapshots s
    JOIN sku_metrics m ON m.tenant_id = s.tenant_id AND m.snapshot_id = s.id
    WHERE s.tenant_id = ${tenantId} AND s.is_current AND upper(m.sku) = ${normalized.data.toUpperCase()}
    ORDER BY m.sku
    LIMIT 1
  `;
  return row ? SkuDetailDtoSchema.parse(row.detail_json) : null;
}

export async function simulateSkuByCode(
  tenantId: string, sku: string, input: SimulateRequest, sql: Sql = getRuntimeSql(),
): Promise<SimulateResponseDto | null> {
  const normalized = SkuCodeSchema.safeParse(sku);
  if (!normalized.success) return null;
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    const [row] = await tx<{ as_of_date: string; product_id: string }[]>`
      SELECT s.as_of_date::text, m.product_id FROM planning_snapshots s
      JOIN sku_metrics m ON m.tenant_id = s.tenant_id AND m.snapshot_id = s.id
      WHERE s.tenant_id = ${tenantId} AND s.is_current AND upper(m.sku) = ${normalized.data.toUpperCase()}
      ORDER BY m.sku
      LIMIT 1
    `;
    if (!row) return null;
    const [product] = await readProductFacts(tx, tenantId, row.as_of_date, { productId: row.product_id });
    if (!product) return null;
    const applied = input.supplierCode ? { ...input, supplierCode: input.supplierCode.toUpperCase() } : input;
    return SimulateResponseDtoSchema.parse(simulateProduct(product.facts, applied, row.as_of_date));
  });
}

interface SupplierRow {
  id: string;
  supplier_code: string;
  name: string;
  country: string;
  payment_terms: string;
  active_skus: number;
  primary_skus: number;
}

export async function getSuppliersSummary(
  tenantId: string, sql: Sql = getRuntimeSql(),
): Promise<SuppliersResponseDto> {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    const snapshot = await readCurrentSnapshot(tx, tenantId);
    if (!snapshot) throw new SnapshotNotFoundError();
    const [rows, openLines, history, metrics] = await Promise.all([
      tx<SupplierRow[]>`
        SELECT s.id, s.supplier_code, s.name, s.country, s.payment_terms,
          count(p.id)::int AS active_skus, count(p.id) FILTER (WHERE ps.is_primary)::int AS primary_skus
        FROM suppliers s
        LEFT JOIN product_suppliers ps ON ps.tenant_id = s.tenant_id AND ps.supplier_id = s.id
        LEFT JOIN products p ON p.tenant_id = ps.tenant_id AND p.id = ps.product_id AND p.is_active
        WHERE s.tenant_id = ${tenantId}
        GROUP BY s.id
      `,
      readOpenPoLines(tx, tenantId, snapshot.asOfDate),
      readSupplierHistory(tx, tenantId, snapshot.asOfDate),
      tx<{ product_id: string; exposure: number }[]>`
        SELECT product_id, exposure_30d_cents::float8 AS exposure
        FROM sku_metrics WHERE tenant_id = ${tenantId} AND snapshot_id = ${snapshot.snapshotId}
      `,
    ]);
    const exposureByProduct = new Map(metrics.map((row) => [row.product_id, row.exposure]));
    const linesBySupplier = Map.groupBy(openLines, (row) => row.supplierId);
    const suppliers = rows.map((row): SupplierSummaryDto => {
      const open = linesBySupplier.get(row.id) ?? [];
      const overdue = open.filter(({ line }) => line.isLate);
      const overdueProducts = new Set(overdue.map(({ productId }) => productId));
      const stats = history.get(row.id);
      const numerator = stats?.otd_numerator ?? 0;
      const denominator = stats?.otd_denominator ?? 0;
      return {
        supplierCode: row.supplier_code,
        name: row.name,
        country: row.country,
        paymentTerms: row.payment_terms,
        activeSkusCount: row.active_skus,
        primarySkusCount: row.primary_skus,
        otdRate: computeOtdRate(numerator, denominator),
        otdNumerator: numerator,
        otdDenominator: denominator,
        avgLeadDaysActual: stats?.avg_lead_days ?? null,
        leadTimeStdDaysActual: stats?.std_lead_days ?? null,
        avgDelayWhenLateDays: stats?.avg_delay_days ?? 0,
        openPoLinesCount: open.length,
        overduePoLinesCount: overdue.length,
        uncertainOverdueLinesCount: overdue.filter(({ line }) => line.isUncertainOverdue).length,
        overdueUnits: overdue.reduce((sum, { line }) => sum + line.remainingUnits, 0),
        overdueExposure30dCents: [...overdueProducts].reduce((sum, id) => sum + (exposureByProduct.get(id) ?? 0), 0),
        openOrderValueCents: open.reduce((sum, { line }) => sum + line.remainingUnits * line.unitCostCents, 0),
        overdueLines: overdue.map(({ line }) => line),
      };
    });
    suppliers.sort((a, b) => b.overdueExposure30dCents - a.overdueExposure30dCents
      || b.overduePoLinesCount - a.overduePoLinesCount
      || a.supplierCode.localeCompare(b.supplierCode));
    const distinctOverdueProductIds = new Set(
      openLines.filter(({ line }) => line.isLate).map(({ productId }) => productId),
    );
    const totalOverdueExposure30dCents = [...distinctOverdueProductIds].reduce(
      (sum, id) => sum + (exposureByProduct.get(id) ?? 0),
      0,
    );
    return SuppliersResponseDtoSchema.parse({
      ...snapshot,
      totalSuppliers: suppliers.length,
      suppliersWithOverdue: suppliers.filter((supplier) => supplier.overduePoLinesCount > 0).length,
      totalOverdueLines: suppliers.reduce((sum, supplier) => sum + supplier.overduePoLinesCount, 0),
      totalOverdueExposure30dCents,
      suppliers,
    });
  });
}

export async function getChannelPerformance(
  tenantId: string, days: 28 | 90 | 365, category?: CategoryCode, asOfDate?: string, sql: Sql = getRuntimeSql(),
): Promise<ChannelEconomicsDto[]> {
  return sql.begin("isolation level repeatable read read only", async (tx) => {
    const snapshot = await readCurrentSnapshot(tx, tenantId);
    if (!snapshot) throw new SnapshotNotFoundError();
    return readChannelEconomics(tx, tenantId, days, asOfDate ?? snapshot.asOfDate, category);
  });
}

const skuCandidateSchema = z.object({
  sku: SkuCodeSchema, name: z.string().min(1), category: CategoryCodeSchema,
}).strict();

export async function searchSkuCandidates(
  tenantId: string, query: string, limit = 10, sql: Sql = getRuntimeSql(),
): Promise<Array<{ sku: string; name: string; category: CategoryCode }>> {
  const needle = query.trim();
  if (!needle) return [];
  const pattern = containsPattern(needle);
  const rows = await sql`
    SELECT m.sku, m.summary_json->>'name' AS name, m.category
    FROM planning_snapshots s
    JOIN sku_metrics m ON m.tenant_id = s.tenant_id AND m.snapshot_id = s.id
    WHERE s.tenant_id = ${tenantId} AND s.is_current
      AND (m.sku ILIKE ${pattern} OR m.summary_json->>'name' ILIKE ${pattern})
    ORDER BY (upper(m.sku) = ${needle.toUpperCase()}) DESC, m.sku
    LIMIT ${limit}
  `;
  return z.array(skuCandidateSchema).parse(rows);
}

const supplierCandidateSchema = z.object({
  supplierCode: SupplierCodeSchema, name: z.string().min(1),
}).strict();

export async function searchSupplierCandidates(
  tenantId: string, query: string, limit = 10, sql: Sql = getRuntimeSql(),
): Promise<Array<{ supplierCode: string; name: string }>> {
  const needle = query.trim();
  if (!needle) return [];
  const pattern = containsPattern(needle);
  const rows = await sql`
    SELECT s.supplier_code AS "supplierCode", s.name FROM suppliers s
    JOIN planning_snapshots p ON p.tenant_id = s.tenant_id AND p.is_current
    WHERE s.tenant_id = ${tenantId} AND (s.supplier_code ILIKE ${pattern} OR s.name ILIKE ${pattern})
    ORDER BY (upper(s.supplier_code) = ${needle.toUpperCase()}) DESC, s.supplier_code
    LIMIT ${limit}
  `;
  return z.array(supplierCandidateSchema).parse(rows);
}
