import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type Sql } from "postgres";
import { z } from "zod";
import { getMigrationSql, loadLocalEnv } from "@db/client";
import { DbCommandError, runDbCommand } from "@db/cli";
import {
  DEFAULT_AS_OF_DATE, DEFAULT_POLICY, DEFAULT_TENANT_SLUG, DETERMINISTIC_SEED, HISTORY_DAYS,
  InventoryListItemDtoSchema, POLICY_VERSION, SkuDetailDtoSchema, SnapshotSummaryDtoSchema,
  type SalesDayFact, type SnapshotSummaryDto,
} from "@/contracts";
import { addDaysIso, assertNoInvalidNumbers, evaluateProduct } from "@/planning";
import { marginPct, readChannelEconomics } from "./economics";
import { loadAllProductFacts } from "./facts";
import { type InventorySql } from "./purchase-orders";

export interface MaterializeOptions {
  tenantSlug?: string;
  tenantId?: string;
  asOfDate?: string;
  sql?: Sql;
}

function recentHistory(salesHistory: readonly SalesDayFact[], asOfDate: string) {
  const salesByDate = new Map(salesHistory.map((sale) => [sale.date, sale]));
  return Array.from({ length: 56 }, (_, index) => {
    const date = addDaysIso(asOfDate, index - 56);
    const sale = salesByDate.get(date);
    return {
      date,
      retailRequested: sale?.retailRequested ?? 0,
      retailShipped: sale?.retailShipped ?? 0,
      dtcRequested: sale?.dtcRequested ?? 0,
      dtcShipped: sale?.dtcShipped ?? 0,
    };
  });
}

async function readSummaryRollups(sql: InventorySql, tenantId: string, asOfDate: string) {
  const [inventory, overdue, suppliers, channels] = await Promise.all([
    sql<{ current_value: number; average_value: number }[]>`
      SELECT COALESCE(sum(i.closing_units::bigint * p.standard_cost_cents)
        FILTER (WHERE i.inv_date = ${asOfDate}::date - 1), 0)::float8 AS current_value,
        COALESCE(sum(i.closing_units::bigint * p.standard_cost_cents), 0)::float8 / ${HISTORY_DAYS} AS average_value
      FROM daily_inventory i
      JOIN products p ON p.tenant_id = i.tenant_id AND p.id = i.product_id
      WHERE i.tenant_id = ${tenantId}
        AND i.inv_date >= ${asOfDate}::date - ${HISTORY_DAYS}::int AND i.inv_date < ${asOfDate}::date
    `,
    sql<{ line_count: number; supplier_count: number }[]>`
      SELECT count(*)::int AS line_count, count(DISTINCT supplier_id)::int AS supplier_count
      FROM v_open_po_lines
      WHERE tenant_id = ${tenantId} AND original_promise_date < ${asOfDate}::date
        AND order_date < ${asOfDate}::date
    `,
    sql<{ total: number }[]>`SELECT count(*)::int AS total FROM suppliers WHERE tenant_id = ${tenantId}`,
    readChannelEconomics(sql, tenantId, HISTORY_DAYS, asOfDate),
  ]);
  const annualNetSalesCents = channels.reduce((sum, channel) => sum + channel.netSalesCents, 0);
  const annualStandardCogsCents = channels.reduce((sum, channel) => sum + channel.standardCogsCents, 0);
  const averageValue = inventory[0]?.average_value ?? 0;
  return {
    totalSuppliers: suppliers[0]?.total ?? 0,
    currentInventoryValueCents: inventory[0]?.current_value ?? 0,
    avgDailyInventoryValueCents: Math.round(averageValue),
    annualInventoryTurns: averageValue > 0 ? annualStandardCogsCents / averageValue : 0,
    inventoryDaysOnHand: annualStandardCogsCents > 0 ? HISTORY_DAYS * averageValue / annualStandardCogsCents : 0,
    openOverduePoLinesCount: overdue[0]?.line_count ?? 0,
    overdueSupplierCount: overdue[0]?.supplier_count ?? 0,
    annualNetSalesCents,
    annualStandardCogsCents,
    annualGrossMarginPct: marginPct(annualNetSalesCents, annualStandardCogsCents),
    channels,
  };
}

export async function materializeTenantSnapshot(options: MaterializeOptions = {}): Promise<{
  snapshotId: string; snapshotKey: string; summary: SnapshotSummaryDto; evaluatedCount: number; elapsedMs: number;
}> {
  const startedAt = performance.now();
  const asOfDate = z.string().date().parse(options.asOfDate ?? DEFAULT_AS_OF_DATE);
  const snapshotKey = `snap-${asOfDate}-${POLICY_VERSION}`;
  if (!options.sql) loadLocalEnv();
  const sql = options.sql ?? getMigrationSql();

  const published = await sql.begin(async (tx) => {
    // Serialize publishers for this tenant, including the first publication.
    const [tenant] = await tx<{ id: string; name: string }[]>`
      SELECT id, name FROM tenants
      WHERE ${options.tenantId ?? null}::uuid = id
        OR (${options.tenantId ?? null}::uuid IS NULL AND slug = ${options.tenantSlug ?? DEFAULT_TENANT_SLUG})
      FOR UPDATE
    `;
    if (!tenant) throw new DbCommandError("Snapshot tenant not found.");
    const tenantId = tenant.id;
    const [existing] = await tx<{ id: string }[]>`
      SELECT id FROM planning_snapshots WHERE tenant_id = ${tenantId} AND snapshot_key = ${snapshotKey}
    `;
    const snapshotId = existing?.id ?? randomUUID();

    const [products, rollups] = await Promise.all([
      loadAllProductFacts(tenantId, asOfDate, tx),
      readSummaryRollups(tx, tenantId, asOfDate),
    ]);
    if (!products.length) throw new DbCommandError("Snapshot tenant has no active products.");

    const details = products.map(({ productId, facts }) => {
      const evaluation = evaluateProduct(facts, asOfDate, DEFAULT_POLICY);
      const summary = InventoryListItemDtoSchema.parse(evaluation.summary);
      const detail = SkuDetailDtoSchema.parse({
        ...evaluation, snapshotId, asOfDate, policyVersion: POLICY_VERSION, summary,
        description: facts.description, openPoLines: facts.openPoLines,
        recentHistory: recentHistory(facts.salesHistory, asOfDate),
      });
      assertNoInvalidNumbers(detail);
      return { productId, detail };
    });

    const counts = {
      actionableSkusCount: 0, stockout30dCount: 0, excessSkusCount: 0, lateSupplierSkusCount: 0,
      ropTriggerCount: 0, exposure30dCents: 0, excessCashCents: 0,
    };
    for (const { detail } of details) {
      const item = detail.summary;
      if (item.priorityScore > 0) counts.actionableSkusCount++;
      if (item.firstDeficitDay !== null && item.firstDeficitDay <= DEFAULT_POLICY.stockoutHorizonDays) counts.stockout30dCount++;
      if (item.excessUnits > 0) counts.excessSkusCount++;
      if (item.lateUnits > 0) counts.lateSupplierSkusCount++;
      if (item.reorderPointUnits > 0 && detail.inventoryPositionUnits <= item.reorderPointUnits) counts.ropTriggerCount++;
      counts.exposure30dCents += item.exposure30dCents;
      counts.excessCashCents += item.excessValueCents;
    }
    const summary = SnapshotSummaryDtoSchema.parse({
      ...rollups, ...counts, snapshotId, asOfDate, seed: DETERMINISTIC_SEED, policyVersion: POLICY_VERSION,
      companyName: tenant.name, totalSkus: details.length, healthySkusCount: details.length - counts.actionableSkusCount,
    });
    assertNoInvalidNumbers(summary);

    await tx`UPDATE planning_snapshots SET is_current = false WHERE tenant_id = ${tenantId} AND is_current`;
    await tx`
      INSERT INTO planning_snapshots (id, tenant_id, snapshot_key, as_of_date, seed, policy_version, summary_json, is_current)
      VALUES (${snapshotId}, ${tenantId}, ${snapshotKey}, ${asOfDate}, ${DETERMINISTIC_SEED},
        ${POLICY_VERSION}, ${tx.json(summary)}, true)
      ON CONFLICT (tenant_id, snapshot_key) DO UPDATE SET summary_json = excluded.summary_json, is_current = true
    `;
    await tx`DELETE FROM sku_metrics WHERE tenant_id = ${tenantId} AND snapshot_id = ${snapshotId}`;
    const rows = details.map(({ productId, detail }) => {
      const item = detail.summary;
      return {
        tenant_id: tenantId,
        snapshot_id: snapshotId,
        product_id: productId,
        sku: item.sku,
        category: item.category,
        primary_supplier_code: item.primarySupplierCode,
        primary_channel: item.primaryChannel,
        priority_score: item.priorityScore,
        primary_reason: item.primaryReason,
        secondary_flags: tx.array(item.secondaryFlags, 25),
        recommended_action: item.recommendedAction,
        recommended_qty_units: item.recommendedQtyUnits,
        recommended_supplier_code: item.recommendedSupplierCode,
        first_deficit_day: item.firstDeficitDay,
        days_of_supply: item.daysOfSupply,
        available_units: item.availableUnits,
        exposure_30d_cents: item.exposure30dCents,
        excess_units: item.excessUnits,
        excess_value_cents: item.excessValueCents,
        oldest_days_late: item.oldestDaysLate,
        late_units: item.lateUnits,
        is_pinned_scenario: item.isPinnedScenario,
        summary_json: tx.json(item),
        detail_json: tx.json(detail),
      };
    });
    // Stay below Postgres's bound-parameter limit for larger tenants too.
    for (let start = 0; start < rows.length; start += 500) {
      await tx`INSERT INTO sku_metrics ${tx(rows.slice(start, start + 500))}`;
    }
    return { snapshotId, snapshotKey, summary, evaluatedCount: details.length };
  });

  return { ...published, elapsedMs: Math.round(performance.now() - startedAt) };
}

const entrypoint = process.argv[1];
if (entrypoint && import.meta.url === pathToFileURL(resolve(entrypoint)).href) {
  void runDbCommand(async () => {
    const { snapshotKey, summary, evaluatedCount, elapsedMs } = await materializeTenantSnapshot();
    process.stdout.write(`${JSON.stringify({ snapshotKey, evaluatedCount, elapsedMs, summary })}\n`);
  });
}
