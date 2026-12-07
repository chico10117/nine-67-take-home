import { type TransactionSql } from "postgres";
import { z } from "zod";
import {
  CATEGORY_CODES, CATEGORY_META, DEFAULT_AS_OF_DATE, DEFAULT_POLICY, ECONOMICS_TARGETS,
  HISTORY_DAYS, TOTAL_SKU_COUNT, TOTAL_SUPPLIER_COUNT,
} from "../src/contracts/constants";
import { CategoryCodeSchema, ChannelSchema, IsoDateSchema } from "../src/contracts/inventory";
import { addDaysIso, daysBetween } from "../src/lib/format";

export type Report = (check: string, actual: string, passed: boolean) => void;

export const usd = (cents: number) => new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", maximumFractionDigits: 2,
}).format(cents / 100);
const pct = (share: number) => `${(share * 100).toFixed(3)}%`;
const count = z.number().int().nonnegative();
const cents = z.coerce.number().int().safe().nonnegative();
const within = (value: number, target: number, tolerance: number) => Math.abs(value - target) <= tolerance;

export async function verifyFacts(
  tx: TransactionSql,
  tenantId: string,
  report: Report,
  asOfDate: string = DEFAULT_AS_OF_DATE,
) {
  const historyStart = addDaysIso(asOfDate, -HISTORY_DAYS);
  const historyEnd = addDaysIso(asOfDate, -1);
  const shiftDays = daysBetween(DEFAULT_AS_OF_DATE, asOfDate);
  const categories = z.array(z.object({ category: CategoryCodeSchema, skus: count })).parse(await tx`
    SELECT category, count(*)::int AS skus
    FROM products WHERE tenant_id = ${tenantId} AND is_active GROUP BY category
  `);
  const skuCount = categories.reduce((total, row) => total + row.skus, 0);
  report("Active SKUs / categories", `${skuCount} / ${categories.length} (${CATEGORY_CODES.map(
    (code) => categories.find((row) => row.category === code)?.skus ?? 0,
  ).join(", ")})`, skuCount === TOTAL_SKU_COUNT && CATEGORY_CODES.every(
    (code) => categories.find((row) => row.category === code)?.skus === CATEGORY_META[code].targetSkuCount,
  ));

  const [dimensions] = z.array(z.object({ suppliers: count, wrong_sources: count, expedite_skus: count })).parse(await tx`
    SELECT (SELECT count(*)::int FROM suppliers WHERE tenant_id = ${tenantId}) AS suppliers,
           count(*) FILTER (WHERE sources NOT BETWEEN 2 AND 3 OR primaries <> 1)::int AS wrong_sources,
           count(*) FILTER (WHERE expedite)::int AS expedite_skus
    FROM (
      SELECT p.id, count(s.id) AS sources, count(*) FILTER (WHERE s.is_primary) AS primaries,
             bool_or(s.expedite_available) AS expedite
      FROM products p
      LEFT JOIN product_suppliers s ON (s.tenant_id, s.product_id) = (p.tenant_id, p.id)
      WHERE p.tenant_id = ${tenantId} AND p.is_active GROUP BY p.id
    ) AS source_counts
  `);
  if (!dimensions) throw new Error("Missing dimension totals.");
  report("Suppliers / source violations", `${dimensions.suppliers} / ${dimensions.wrong_sources}`,
    dimensions.suppliers === TOTAL_SUPPLIER_COUNT && dimensions.wrong_sources === 0);
  report("SKUs with expedite options", String(dimensions.expedite_skus), dimensions.expedite_skus > TOTAL_SKU_COUNT / 2);

  const [inventory] = z.array(z.object({
    rows: count, first: IsoDateSchema.nullable(), last: IsoDateSchema.nullable(), avg_value: z.number().nullable(),
  })).parse(await tx`
    SELECT count(*)::int AS rows, min(inv_date)::text AS first, max(inv_date)::text AS last,
           sum(closing_units::bigint * p.standard_cost_cents)::double precision / ${HISTORY_DAYS} AS avg_value
    FROM daily_inventory i JOIN products p ON (p.tenant_id, p.id) = (i.tenant_id, i.product_id)
    WHERE i.tenant_id = ${tenantId}
  `);
  const sales = z.array(z.object({
    channel: ChannelSchema, rows: count, first: IsoDateSchema, last: IsoDateSchema,
    sales: cents, cogs: cents, variable: cents, cogs_errors: count, economics_errors: count,
    short_days: count, weekend_wholesale: count, active_days: count,
  })).parse(await tx`
    SELECT channel, count(*)::int AS rows, min(sale_date)::text AS first, max(sale_date)::text AS last,
           sum(net_revenue_cents)::text AS sales, sum(standard_cogs_cents)::text AS cogs,
           sum(variable_cost_cents)::text AS variable,
           count(*) FILTER (WHERE standard_cogs_cents <> shipped_units::bigint * standard_cost_cents)::int AS cogs_errors,
           count(*) FILTER (WHERE net_revenue_cents <> shipped_units::bigint *
             CASE channel WHEN 'retail' THEN default_retail_net_price_cents ELSE default_dtc_net_price_cents END
             OR variable_cost_cents <> shipped_units::bigint *
             CASE channel WHEN 'retail' THEN default_retail_variable_cost_cents ELSE default_dtc_variable_cost_cents END
           )::int AS economics_errors,
           count(*) FILTER (WHERE shipped_units < requested_units)::int AS short_days,
           count(*) FILTER (WHERE channel = 'retail' AND requested_units > 0
             AND extract(isodow FROM sale_date - ${shiftDays}::int) IN (6, 7))::int AS weekend_wholesale,
           count(*) FILTER (WHERE requested_units > 0)::int AS active_days
    FROM daily_sales_channel s
    JOIN products p ON (p.tenant_id, p.id) = (s.tenant_id, s.product_id)
    WHERE s.tenant_id = ${tenantId}
    GROUP BY channel
  `);
  const expectedRows = TOTAL_SKU_COUNT * HISTORY_DAYS;
  const rowCount = sales.reduce((total, row) => total + row.rows, 0);
  // Primary keys, exact counts, dates, and active-product membership prove full SKU-day coverage.
  const [coverage] = z.array(z.object({ inactive_facts: count })).parse(await tx`
    SELECT count(*)::int AS inactive_facts
    FROM products p
    WHERE p.tenant_id = ${tenantId} AND NOT p.is_active
      AND (EXISTS (SELECT 1 FROM daily_inventory i WHERE (i.tenant_id, i.product_id) = (p.tenant_id, p.id))
        OR EXISTS (SELECT 1 FROM daily_sales_channel s WHERE (s.tenant_id, s.product_id) = (p.tenant_id, p.id)))
  `);
  report("Sales / inventory rows", `${rowCount.toLocaleString("en-US")} / ${(inventory?.rows ?? 0).toLocaleString("en-US")}`,
    inventory?.rows === expectedRows && sales.length === 2 && sales.every((row) => row.rows === expectedRows)
    && coverage?.inactive_facts === 0);
  report("Historical date range", `${inventory?.first ?? "missing"} to ${inventory?.last ?? "missing"}`,
    inventory?.first === historyStart && inventory?.last === historyEnd
      && sales.length === 2 && sales.every((row) => row.first === historyStart && row.last === historyEnd));
  const channels = [
    { label: "Retail", row: sales.find((row) => row.channel === "retail"), target: ECONOMICS_TARGETS.retailNetSalesCents,
      margin: ECONOMICS_TARGETS.retailGrossMargin },
    { label: "DTC", row: sales.find((row) => row.channel === "dtc"), target: ECONOMICS_TARGETS.dtcNetSalesCents,
      margin: ECONOMICS_TARGETS.dtcGrossMargin },
    { label: "Combined", row: {
      sales: sales.reduce((total, row) => total + row.sales, 0),
      cogs: sales.reduce((total, row) => total + row.cogs, 0),
    }, target: ECONOMICS_TARGETS.combinedNetSalesCents, margin: ECONOMICS_TARGETS.combinedGrossMargin },
  ];
  for (const { label, row, target, margin } of channels) {
    const grossMargin = row?.sales ? 1 - row.cogs / row.sales : 0;
    report(`${label} net sales / GM`, row ? `${usd(row.sales)} / ${pct(grossMargin)}` : "missing",
      !!row && within(row.sales, target, target * ECONOMICS_TARGETS.revenueToleranceRatio)
        && within(grossMargin, margin, ECONOMICS_TARGETS.marginTolerancePp));
  }
  const retail = sales.find((row) => row.channel === "retail");
  const dtc = sales.find((row) => row.channel === "dtc");
  const retailVariable = retail?.sales ? retail.variable / retail.sales : 0;
  const dtcVariable = dtc?.sales ? dtc.variable / dtc.sales : 0;
  report("Retail / DTC variable cost", `${pct(retailVariable)} / ${pct(dtcVariable)}`,
    within(retailVariable, 0.08, 0.01) && within(dtcVariable, 0.14, 0.01));
  const costErrors = sales.reduce((total, row) => total + row.cogs_errors + row.economics_errors, 0);
  report("Shipment economics mismatches", String(costErrors), sales.length === 2 && costErrors === 0);
  const averageValue = inventory?.avg_value ?? 0;
  // T1 requires the tighter 10% band for inventory valuation.
  report("Average daily closing inventory", usd(averageValue),
    within(averageValue, ECONOMICS_TARGETS.avgInventoryTargetCents, ECONOMICS_TARGETS.avgInventoryTargetCents * 0.10));
  const short = sales.reduce((total, row) => total + row.short_days, 0);
  report("Retail PO-days / DTC basket-days / short rows",
    `${retail?.active_days ?? 0} / ${dtc?.active_days ?? 0} / ${short}`,
    !!retail && !!dtc && retail.weekend_wholesale === 0 && retail.active_days > 0 &&
      retail.active_days < retail.rows * 0.35 && dtc.active_days >= dtc.rows * 0.98 && short > 0);

  const [balances] = z.array(z.object({
    physical: count, discontinuities: count, inventory_receipts: count, inventory_shipments: count, line_receipts: count,
  })).parse(await tx`
    WITH actual_receipts AS (
      SELECT l.product_id, r.receipt_date AS inv_date, sum(r.received_units) AS units
      FROM po_receipts r JOIN purchase_order_lines l ON (l.tenant_id, l.id) = (r.tenant_id, r.po_line_id)
      WHERE r.tenant_id = ${tenantId} GROUP BY l.product_id, r.receipt_date
    ), actual_shipments AS (
      SELECT product_id, sale_date AS inv_date, sum(shipped_units) AS units
      FROM daily_sales_channel WHERE tenant_id = ${tenantId} GROUP BY product_id, sale_date
    ), inventory_history AS (
      SELECT *, lag(closing_units) OVER (PARTITION BY product_id ORDER BY inv_date) AS prior_close
      FROM daily_inventory WHERE tenant_id = ${tenantId}
    ), line_receipts AS (
      SELECT po_line_id, sum(received_units) AS units FROM po_receipts WHERE tenant_id = ${tenantId} GROUP BY po_line_id
    )
    SELECT
      (SELECT count(*)::int FROM inventory_history
        WHERE closing_units < 0 OR shipment_units > opening_units::bigint + receipt_units
           OR closing_units <> opening_units::bigint + receipt_units - shipment_units + adjustment_units) AS physical,
      (SELECT count(*)::int FROM inventory_history WHERE prior_close IS NOT NULL AND prior_close <> opening_units) AS discontinuities,
      (SELECT count(*)::int FROM inventory_history i FULL JOIN actual_receipts r USING (product_id, inv_date)
        WHERE coalesce(i.receipt_units, 0) <> coalesce(r.units, 0)) AS inventory_receipts,
      (SELECT count(*)::int FROM inventory_history i FULL JOIN actual_shipments s USING (product_id, inv_date)
        WHERE i.shipment_units IS DISTINCT FROM s.units) AS inventory_shipments,
      (SELECT count(*)::int FROM purchase_order_lines l LEFT JOIN line_receipts r ON r.po_line_id = l.id
        WHERE l.tenant_id = ${tenantId} AND l.received_units <> coalesce(r.units, 0)) AS line_receipts
  `);
  const balanceErrors = balances ? Object.values(balances) : [];
  report("Balance / continuity / receipt / shipment / PO errors", balanceErrors.join(" / "),
    balanceErrors.length === 5 && balanceErrors.every((value) => value === 0));

  const [leadHistory] = z.array(z.object({
    covered_suppliers: count, pooled_pairs: count, completed_dates: count,
  })).parse(await tx`
    WITH completed AS (
      SELECT o.supplier_id, l.product_id, l.completed_date, l.original_promise_date,
             l.completed_date - o.order_date AS lead_days
      FROM purchase_order_lines l
      JOIN purchase_orders o ON (o.tenant_id, o.id) = (l.tenant_id, l.purchase_order_id)
      WHERE l.tenant_id = ${tenantId} AND l.status = 'received'
        AND l.completed_date BETWEEN ${historyStart}::date AND ${historyEnd}::date
    ), supplier_history AS (
      SELECT supplier_id FROM completed GROUP BY supplier_id
      HAVING count(*) FILTER (WHERE original_promise_date BETWEEN
               ${asOfDate}::date - ${DEFAULT_POLICY.otdWindowDays}::int AND ${historyEnd}::date) >= 8
        AND min(lead_days) >= 1 AND stddev_samp(lead_days) > 0
    ), pair_history AS (
      SELECT supplier_id, product_id, count(*) AS completed_lines
      FROM completed GROUP BY supplier_id, product_id
    )
    SELECT (SELECT count(*) FROM supplier_history)::int AS covered_suppliers,
      (SELECT count(*) FROM pair_history WHERE completed_lines BETWEEN 1 AND ${DEFAULT_POLICY.minCompletedLinesForSkuLeadTime - 1})::int AS pooled_pairs,
      (SELECT count(DISTINCT completed_date) FROM completed)::int AS completed_dates
  `);
  report("Suppliers with history / pooled pairs / completion dates",
    leadHistory ? `${leadHistory.covered_suppliers} / ${leadHistory.pooled_pairs} / ${leadHistory.completed_dates}` : "missing",
    !!leadHistory && leadHistory.covered_suppliers === TOTAL_SUPPLIER_COUNT &&
      leadHistory.pooled_pairs >= 2 && leadHistory.completed_dates >= 180);
}
