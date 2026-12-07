import {
  ChannelEconomicsDtoSchema, type CategoryCode, type ChannelEconomicsDto,
} from "@/contracts";
import { type InventorySql } from "./purchase-orders";

export function marginPct(salesCents: number, costCents: number): number {
  return salesCents === 0 ? 0 : (100 * (salesCents - costCents)) / salesCents;
}

interface ChannelRow {
  channel: string;
  net_sales: number;
  standard_cogs: number;
  variable_cost: number;
  requested: number;
  shipped: number;
}

export async function readChannelEconomics(
  sql: InventorySql, tenantId: string, days: 28 | 90 | 365, asOfDate: string, category?: CategoryCode,
): Promise<ChannelEconomicsDto[]> {
  const rows = await sql<ChannelRow[]>`
    WITH totals AS (
      SELECT d.channel, sum(d.net_revenue_cents) AS net_sales, sum(d.standard_cogs_cents) AS standard_cogs,
        sum(d.variable_cost_cents) AS variable_cost, sum(d.requested_units) AS requested,
        sum(d.shipped_units) AS shipped
      FROM daily_sales_channel d
      JOIN products p ON p.tenant_id = d.tenant_id AND p.id = d.product_id
      WHERE d.tenant_id = ${tenantId}
        AND d.sale_date >= ${asOfDate}::date - ${days}::int AND d.sale_date < ${asOfDate}::date
        AND (${category ?? null}::text IS NULL OR p.category = ${category ?? null})
      GROUP BY d.channel
    )
    SELECT c.channel, COALESCE(t.net_sales, 0)::float8 AS net_sales,
      COALESCE(t.standard_cogs, 0)::float8 AS standard_cogs, COALESCE(t.variable_cost, 0)::float8 AS variable_cost,
      COALESCE(t.requested, 0)::float8 AS requested, COALESCE(t.shipped, 0)::float8 AS shipped
    FROM (VALUES ('retail', 1), ('dtc', 2)) AS c(channel, position)
    LEFT JOIN totals t USING (channel)
    ORDER BY c.position
  `;
  return rows.map((row) => ChannelEconomicsDtoSchema.parse({
    channel: row.channel,
    netSalesCents: row.net_sales,
    standardCogsCents: row.standard_cogs,
    variableCostCents: row.variable_cost,
    grossMarginPct: marginPct(row.net_sales, row.standard_cogs),
    contributionMarginPct: marginPct(row.net_sales, row.standard_cogs + row.variable_cost),
    requestedUnits: row.requested,
    shippedUnits: row.shipped,
    unmetUnits: row.requested - row.shipped,
  }));
}
