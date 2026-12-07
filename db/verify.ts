import { type TransactionSql } from "postgres";
import { z } from "zod";
import { DEFAULT_TENANT_SLUG } from "../src/contracts/constants";
import { DbCommandError, runDbCommand } from "./cli";
import { getAiReadonlySql, getErrorCode, getMigrationSql, getRuntimeSql, loadLocalEnv } from "./client";
import { verifyFacts, type Report } from "./verify-facts";
import { verifyScenarios } from "./verify-scenarios";

const readOnlyRelations = [
  "tenants", "suppliers", "products", "product_suppliers", "daily_sales_channel", "daily_inventory",
  "purchase_orders", "purchase_order_lines", "po_receipts", "planning_snapshots", "sku_metrics", "v_open_po_lines",
].map((name) => `public.${name}`);

async function expectDenied(tx: TransactionSql, probe: (sp: TransactionSql) => Promise<unknown>): Promise<string> {
  try {
    await tx.savepoint(async (sp) => {
      await probe(sp);
    });
  } catch (error) {
    return getErrorCode(error) ?? "unexpected error";
  }
  return "allowed";
}

const aiReaderRelations = [
  "suppliers", "products", "product_suppliers", "daily_sales_channel", "daily_inventory", "purchase_orders",
  "purchase_order_lines", "po_receipts", "planning_snapshots", "sku_metrics",
];
const aiReaderForbidden = ["users", "tenants", "rate_buckets", "audit_logs", "schema_migrations"];

/** Static catalog checks for `meridian_ai_reader`, run through the privileged migration connection. */
async function verifyAiReaderGrants(tx: TransactionSql, report: Report): Promise<boolean> {
  const [present] = z.array(z.object({ exists: z.boolean() })).parse(await tx`
    SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meridian_ai_reader') AS exists
  `);
  if (!present?.exists) {
    report("AI reader role (meridian_ai_reader)", "absent — run_readonly_sql disabled", true);
    return false;
  }
  const selectable = [...aiReaderRelations, "v_open_po_lines"].map((name) => `public.${name}`);
  const forbidden = aiReaderForbidden.map((name) => `public.${name}`);
  const [checks] = z.array(z.object({
    role_ok: z.boolean(), no_membership: z.boolean(), select_ok: z.boolean(), forbidden_ok: z.boolean(),
    function_ok: z.boolean(), policies: z.number().int(),
  })).parse(await tx`
    SELECT
      EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meridian_ai_reader'
        AND NOT rolsuper AND NOT rolcreaterole AND NOT rolcreatedb AND NOT rolbypassrls AND NOT rolinherit) AS role_ok,
      NOT EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member
        WHERE r.rolname = 'meridian_ai_reader') AS no_membership,
      NOT EXISTS (
        SELECT 1 FROM unnest(${tx.array(selectable)}::text[]) AS r(name)
        WHERE NOT has_table_privilege('meridian_ai_reader', r.name, 'SELECT')
          OR has_table_privilege('meridian_ai_reader', r.name, 'INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')
          OR has_any_column_privilege('meridian_ai_reader', r.name, 'INSERT, UPDATE')
      ) AS select_ok,
      NOT EXISTS (
        SELECT 1 FROM unnest(${tx.array(forbidden)}::text[]) AS r(name)
        WHERE has_table_privilege('meridian_ai_reader', r.name, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
          OR has_any_column_privilege('meridian_ai_reader', r.name, 'SELECT, INSERT, UPDATE')
      ) AS forbidden_ok,
      NOT has_function_privilege('meridian_ai_reader', 'public.revoke_user_sessions(uuid, uuid)', 'EXECUTE') AS function_ok,
      (SELECT count(*)::int FROM pg_policies
        WHERE schemaname = 'public' AND policyname = 'meridian_ai_reader_tenant_select'
          AND cmd = 'SELECT' AND roles = ARRAY['meridian_ai_reader']::name[]
          AND tablename = ANY(${tx.array(aiReaderRelations)}::text[])) AS policies
  `);
  const passed = !!checks && checks.role_ok && checks.no_membership && checks.select_ok && checks.forbidden_ok
    && checks.function_ok && checks.policies === aiReaderRelations.length;
  report(
    "AI reader role / SELECT-only grants / tenant RLS",
    checks
      ? `role=${checks.role_ok} solo=${checks.no_membership} select=${checks.select_ok} forbidden=${checks.forbidden_ok} fn=${checks.function_ok} policies=${checks.policies}/${aiReaderRelations.length}`
      : "missing",
    passed,
  );
  return true;
}

/** Live probes connected as `meridian_ai_reader` (only when `AI_READONLY_DATABASE_URL` is set). */
async function verifyAiReaderLive(tenantId: string, report: Report): Promise<void> {
  const sql = getAiReadonlySql();
  if (!sql) {
    report("AI reader live probes", "skipped (AI_READONLY_DATABASE_URL unset)", true);
    return;
  }
  await sql.begin("isolation level repeatable read read only", async (tx) => {
    const users = await expectDenied(tx, (sp) => sp`SELECT id FROM public.users LIMIT 1`);
    report("AI reader SELECT users", users, users === "42501");
    const [unscoped] = z.array(z.object({ n: z.number().int() })).parse(
      await tx`SELECT count(*)::int AS n FROM public.products`,
    );
    report("AI reader products without app.tenant_id (RLS)", `${unscoped?.n ?? "?"} rows`, unscoped?.n === 0);
    await tx`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    const [scoped] = z.array(z.object({ n: z.number().int() })).parse(
      await tx`SELECT count(*)::int AS n FROM public.products`,
    );
    const scopedOk = (scoped?.n ?? 0) > 0;
    report("AI reader products with app.tenant_id", scopedOk ? `allowed (${scoped?.n} rows)` : "denied", scopedOk);
  });
}

async function verifyRuntime(email: string, report: Report): Promise<void> {
  await getRuntimeSql().begin(async (tx) => {
    const [access] = z.array(z.object({
      role_ok: z.boolean(), facts_ok: z.boolean(), users_ok: z.boolean(), audit_ok: z.boolean(), rates_ok: z.boolean(),
    })).parse(await tx`
      SELECT EXISTS (
        SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolname = 'meridian_app'
          AND NOT rolsuper AND NOT rolcreaterole AND NOT rolbypassrls
      ) AS role_ok,
      NOT EXISTS (
        SELECT 1 FROM unnest(${tx.array(readOnlyRelations)}::text[]) AS r(name)
        WHERE NOT has_table_privilege(r.name, 'SELECT')
          OR has_table_privilege(r.name, 'INSERT, UPDATE, DELETE, TRUNCATE')
          OR has_any_column_privilege(r.name, 'INSERT, UPDATE')
      ) AS facts_ok,
      NOT EXISTS (
        SELECT 1 FROM unnest(ARRAY['id', 'tenant_id', 'email', 'display_name', 'password_hash',
          'role', 'is_active', 'session_version', 'created_at', 'updated_at']) AS c(name)
        WHERE NOT has_column_privilege('public.users', c.name, 'SELECT')
      )
        AND NOT has_table_privilege('public.users', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
        AND NOT has_any_column_privilege('public.users', 'INSERT, UPDATE')
        AND has_function_privilege('public.revoke_user_sessions(uuid, uuid)', 'EXECUTE') AS users_ok,
      has_table_privilege('public.audit_logs', 'INSERT')
        AND NOT has_table_privilege('public.audit_logs', 'SELECT, UPDATE, DELETE, TRUNCATE')
        AND NOT has_any_column_privilege('public.audit_logs', 'SELECT, UPDATE')
        AND has_sequence_privilege('public.audit_logs_id_seq', 'USAGE')
        AND NOT has_sequence_privilege('public.audit_logs_id_seq', 'SELECT, UPDATE') AS audit_ok,
      has_table_privilege('public.rate_buckets', 'SELECT') AND has_table_privilege('public.rate_buckets', 'INSERT')
        AND has_table_privilege('public.rate_buckets', 'UPDATE')
        AND NOT has_table_privilege('public.rate_buckets', 'DELETE, TRUNCATE') AS rates_ok
    `);
    report("Runtime role and effective grants", access && Object.values(access).every(Boolean) ? "meridian_app / verified" : "grant mismatch",
      !!access && Object.values(access).every(Boolean));

    const rollback = new Error("Roll back the session revocation probe.");
    let sessionRevocation = false;
    try {
      await tx.savepoint(async (sp) => {
        const [result] = z.array(z.object({ wrong_tenant: z.null(), correct_tenant: z.boolean() })).parse(await sp`
          SELECT public.revoke_user_sessions(u.id, gen_random_uuid()) AS wrong_tenant,
            public.revoke_user_sessions(u.id, u.tenant_id) = u.session_version + 1 AS correct_tenant
          FROM public.users u JOIN public.tenants t ON t.id = u.tenant_id
          WHERE t.slug = ${DEFAULT_TENANT_SLUG} AND u.email = ${email}
        `);
        sessionRevocation = result?.correct_tenant === true;
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) sessionRevocation = false;
    }
    report("Session revocation tenant scope", sessionRevocation ? "verified and rolled back" : "failed", sessionRevocation);

    for (const [label, read] of [
      ["products", () => tx`SELECT id FROM public.products LIMIT 1`],
      ["v_open_po_lines", () => tx`SELECT po_line_id FROM public.v_open_po_lines LIMIT 1`],
    ] as const) {
      // Savepoints keep the remaining permission checks usable after a failed read.
      const result = await expectDenied(tx, async () => { await read(); });
      report(`Runtime SELECT ${label}`, result, result === "allowed");
    }
    const operations: Record<string, (sp: TransactionSql) => Promise<unknown>> = {
      "INSERT products": (sp) => sp`INSERT INTO public.products (sku) SELECT 'PRIVILEGE-CHECK' WHERE false`,
      "UPDATE products": (sp) => sp`UPDATE public.products SET sku = 'PRIVILEGE-CHECK' WHERE false`,
      "DELETE products": (sp) => sp`DELETE FROM public.products WHERE false`,
      "UPDATE users.role": (sp) => sp`UPDATE public.users SET role = 'admin' WHERE false`,
      "SELECT audit_logs": (sp) => sp`SELECT id FROM public.audit_logs LIMIT 1`,
    };
    for (const [label, probe] of Object.entries(operations)) {
      const result = await expectDenied(tx, probe);
      report(`Runtime ${label}`, result, result === "42501");
    }
  });
}

async function verify(): Promise<void> {
  loadLocalEnv();
  const email = process.env.DEMO_USER_EMAIL?.trim().toLowerCase();
  if (!email) throw new DbCommandError("Set DEMO_USER_EMAIL before verifying the database.");

  const results: { Check: string; Observed: string; Result: string }[] = [];
  let tenantId: string | null = null;
  let aiReaderPresent = false;
  const report: Report = (check, actual, passed) => results.push({ Check: check, Observed: actual, Result: passed ? "PASS" : "FAIL" });
  try {
    await getMigrationSql().begin("isolation level repeatable read read only", async (tx) => {
      await tx`SET LOCAL search_path = public, pg_catalog`;
      await tx`SET LOCAL DateStyle TO 'ISO, YMD'`;
      const [tenant] = z.array(z.object({ id: z.string().uuid() })).parse(await tx`
        SELECT id FROM tenants WHERE slug = ${DEFAULT_TENANT_SLUG}
      `);
      if (!tenant) throw new DbCommandError("The demo tenant is missing. Run db:seed before db:verify.");
      tenantId = tenant.id;
      const [activeSnap] = z.array(z.object({ as_of_date: z.string().date() })).parse(await tx`
        SELECT as_of_date::text AS as_of_date
        FROM planning_snapshots
        WHERE tenant_id = ${tenant.id} AND is_current = true
        LIMIT 1
      `);
      const asOfDate = activeSnap?.as_of_date;
      await verifyFacts(tx, tenant.id, report, asOfDate);
      const [reviewer] = z.array(z.object({ valid: z.boolean() })).parse(await tx`
        SELECT is_active AND role = 'demo_operator'
          AND password_hash ~ '^scrypt[$]16384[$]8[$]1[$][a-f0-9]{32}[$][a-f0-9]{128}$' AS valid
        FROM users WHERE tenant_id = ${tenant.id} AND email = ${email}
      `);
      report("Active reviewer / scrypt format", reviewer?.valid ? "valid" : "missing or invalid", reviewer?.valid === true);
      await verifyScenarios(tx, tenant.id, report, asOfDate);
      const [hardening] = z.array(z.object({
        rls_missing: z.number().int(),
        view_invoker: z.boolean(),
        api_roles_checked: z.number().int(),
        api_roles_leaked: z.number().int(),
      })).parse(await tx`
        SELECT
          (SELECT count(*)::int FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity) AS rls_missing,
          EXISTS (
            SELECT 1 FROM pg_class c
            JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = 'public' AND c.relname = 'v_open_po_lines' AND c.relkind = 'v'
              AND 'security_invoker=true' = ANY(COALESCE(c.reloptions, '{}'))
          ) AS view_invoker,
          (SELECT count(*)::int FROM pg_roles r WHERE r.rolname IN ('anon', 'authenticated')) AS api_roles_checked,
          (SELECT count(*)::int FROM pg_roles r
           WHERE r.rolname IN ('anon', 'authenticated')
             AND (
               has_schema_privilege(r.rolname, 'public', 'USAGE')
               OR has_function_privilege(r.rolname, 'public.revoke_user_sessions(uuid, uuid)', 'EXECUTE')
               OR EXISTS (
                 SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v')
                   AND has_table_privilege(r.rolname, c.oid, 'SELECT, INSERT, UPDATE, DELETE')
               )
             )) AS api_roles_leaked
      `);
      report(
        "RLS / security_invoker / API role lockdown",
        hardening
          ? `missing=${hardening.rls_missing} invoker=${hardening.view_invoker} api_roles=${hardening.api_roles_checked} api_leaks=${hardening.api_roles_leaked}`
          : "missing",
        !!hardening && hardening.rls_missing === 0 && hardening.view_invoker && hardening.api_roles_leaked === 0,
      );
    });
    await verifyRuntime(email, report);
    if (tenantId) {
      aiReaderPresent = await getMigrationSql().begin((tx) => verifyAiReaderGrants(tx, report));
      if (aiReaderPresent) await verifyAiReaderLive(tenantId, report);
    }
  } finally {
    if (results.length) console.table(results);
  }

  const failures = results.filter(({ Result }) => Result === "FAIL").length;
  if (failures) throw new DbCommandError(`${failures} database verification check(s) failed.`);
  console.log(`All ${results.length} database verification checks passed.`);
}

void runDbCommand(verify);
