import { z } from "zod";
import { DEFAULT_TENANT_SLUG } from "@/contracts";
import { materializeTenantSnapshot } from "@/inventory/materialize";
import { addDaysIso, daysBetween, todayBusinessIso } from "@/lib/format";
import { DbCommandError, runDbCommand } from "./cli";
import { getMigrationSql, loadLocalEnv } from "./client";

const IsoDateArg = z.string().date();
const MAX_SHIFT_DAYS = 3650;
// Safe temporary offset avoiding transient PK collisions on (tenant_id, product_id, date, ...).
const TEMP_OFFSET_DAYS = 10_000;

function parseTargetDate(argv: readonly string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--date") {
      const next = argv[i + 1];
      if (!next) throw new DbCommandError("Missing YYYY-MM-DD value after --date.");
      return IsoDateArg.parse(next);
    }
    if (arg?.startsWith("--date=")) {
      return IsoDateArg.parse(arg.slice("--date=".length));
    }
  }
  const envTarget = process.env.ROLLOVER_AS_OF_DATE?.trim();
  if (envTarget) return IsoDateArg.parse(envTarget);
  return todayBusinessIso();
}

/**
 * Atomically shifts operational demo dates so the current morning snapshot lands on `targetDate`,
 * then re-materializes `planning_snapshots` & `sku_metrics`.
 *
 * Preserves all `users`, `tenants`, `audit_logs`, and `rate_buckets` untouched.
 * Because both trailing sales dates and `as_of_date` translate by the exact same whole-day delta,
 * day-of-week seasonality, velocity, ROP, exposure, excess cash, OTD, and priority rankings are invariant.
 */
async function rollover(): Promise<void> {
  loadLocalEnv();
  const targetDate = parseTargetDate(process.argv.slice(2));
  const tenantSlug = process.env.TENANT_SLUG?.trim() || DEFAULT_TENANT_SLUG;
  const sql = getMigrationSql();

  const state = await sql.begin(async (tx) => {
    await tx.unsafe("SET LOCAL statement_timeout = '120s'");
    const [tenant] = await tx<{ id: string; slug: string }[]>`
      SELECT id, slug FROM tenants WHERE slug = ${tenantSlug} FOR UPDATE
    `;
    if (!tenant) throw new DbCommandError(`Tenant not found: ${tenantSlug}`);

    const [current] = await tx<{ id: string; as_of_date: string }[]>`
      SELECT id, as_of_date::text AS as_of_date
      FROM planning_snapshots
      WHERE tenant_id = ${tenant.id} AND is_current = true
      LIMIT 1
    `;
    const [invBounds] = await tx<{ max_inv_date: string | null }[]>`
      SELECT MAX(inv_date)::text AS max_inv_date
      FROM daily_inventory
      WHERE tenant_id = ${tenant.id}
    `;
    const operationalAsOf = invBounds?.max_inv_date
      ? addDaysIso(invBounds.max_inv_date, 1)
      : current?.as_of_date;
    if (!operationalAsOf) {
      throw new DbCommandError("No operational inventory data found. Run db:seed first.");
    }

    const deltaDays = daysBetween(operationalAsOf, targetDate);
    const needsMaterialize = current?.as_of_date !== targetDate;
    if (deltaDays === 0) {
      return {
        shifted: false as const,
        needsMaterialize,
        tenantId: tenant.id,
        fromDate: current?.as_of_date ?? operationalAsOf,
        targetDate,
        deltaDays: 0,
      };
    }
    if (Math.abs(deltaDays) > MAX_SHIFT_DAYS) {
      throw new DbCommandError(`Refusing rollover shift of ${deltaDays} days (limit ±${MAX_SHIFT_DAYS}).`);
    }

    const restoreOffset = TEMP_OFFSET_DAYS - deltaDays;

    // Two-step update on date-keyed PK tables prevents transient unique conflicts during translation.
    await tx`
      UPDATE daily_sales_channel
      SET sale_date = sale_date + ${TEMP_OFFSET_DAYS}::int
      WHERE tenant_id = ${tenant.id}
    `;
    await tx`
      UPDATE daily_sales_channel
      SET sale_date = sale_date - ${restoreOffset}::int
      WHERE tenant_id = ${tenant.id}
    `;

    await tx`
      UPDATE daily_inventory
      SET inv_date = inv_date + ${TEMP_OFFSET_DAYS}::int
      WHERE tenant_id = ${tenant.id}
    `;
    await tx`
      UPDATE daily_inventory
      SET inv_date = inv_date - ${restoreOffset}::int
      WHERE tenant_id = ${tenant.id}
    `;

    await tx`
      UPDATE purchase_orders
      SET order_date = order_date + ${deltaDays}::int
      WHERE tenant_id = ${tenant.id}
    `;
    await tx`
      UPDATE purchase_order_lines
      SET original_promise_date = original_promise_date + ${deltaDays}::int,
          confirmed_eta_date = CASE WHEN confirmed_eta_date IS NULL THEN NULL ELSE confirmed_eta_date + ${deltaDays}::int END,
          completed_date = CASE WHEN completed_date IS NULL THEN NULL ELSE completed_date + ${deltaDays}::int END
      WHERE tenant_id = ${tenant.id}
    `;
    await tx`
      UPDATE po_receipts
      SET receipt_date = receipt_date + ${deltaDays}::int
      WHERE tenant_id = ${tenant.id}
    `;

    return {
      shifted: true as const,
      needsMaterialize: true,
      tenantId: tenant.id,
      fromDate: operationalAsOf,
      targetDate,
      deltaDays,
    };
  });

  if (!state.shifted && !state.needsMaterialize) {
    console.log(`Snapshot already at ${state.targetDate} (no-op).`);
    return;
  }

  const published = await materializeTenantSnapshot({
    tenantId: state.tenantId,
    asOfDate: state.targetDate,
    sql,
  });

  // Prune superseded demo snapshots so only the active morning snapshot occupies storage.
  await sql`
    DELETE FROM planning_snapshots
    WHERE tenant_id = ${state.tenantId} AND id <> ${published.snapshotId}::uuid
  `;

  console.log(
    `Rolled snapshot ${state.fromDate} → ${state.targetDate} (${state.deltaDays > 0 ? `+${state.deltaDays}` : state.deltaDays}d), evaluated ${published.evaluatedCount} SKUs in ${Math.round(published.elapsedMs)}ms.`,
  );
}

void runDbCommand(rollover);
