import { type Sql } from "postgres";
import { z } from "zod";
import { getAiReadonlySql, getErrorCode } from "@db/client";

/**
 * Sandboxed read-only SQL for the grounded assistant's `run_readonly_sql` tool.
 *
 * Defense in depth — the static validator below is only the outer fence. The real boundary is
 * PostgreSQL itself: queries run as `meridian_ai_reader` (SELECT-only on business facts, zero
 * access to users/tenants/rate_buckets/audit_logs) inside a READ ONLY transaction with per-tenant
 * RLS keyed on `app.tenant_id`, plus statement/lock timeouts.
 */

export const READONLY_SQL_MAX_CHARS = 1_500;
export const READONLY_SQL_MAX_ROWS = 50;
export const READONLY_SQL_MAX_COLUMNS = 12;
const TEXT_CELL_MAX_CHARS = 160;
const JSON_CELL_MAX_CHARS = 200;

export type ReadonlySqlValidation = { ok: true; sql: string } | { ok: false; reason: string };

const FORBIDDEN_KEYWORDS =
  /\b(insert|update|delete|merge|drop|alter|truncate|create|grant|revoke|copy|call|do|set|reset|show|execute|prepare|deallocate|explain|vacuum|analyze|reindex|cluster|comment|lock|discard|listen|notify|load|checkpoint|security|begin|commit|rollback|savepoint|into)\b/;
const LOCKING_CLAUSE = /\bfor\s+(update|no\s+key\s+update|share|key\s+share)\b/;
const RESTRICTED_IDENTIFIERS =
  /\b(pg_catalog|information_schema|pg_roles|pg_user|pg_shadow|pg_authid|pg_stat_[a-z_]*|pg_sleep|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_terminate_backend|pg_cancel_backend|dblink[a-z_]*|lo_[a-z_]+|set_config|current_setting|query_to_xml|xmlparse|revoke_user_sessions|users|tenants|rate_buckets|audit_logs|schema_migrations|auth|storage|vault|realtime|extensions)\b/;
// Any system schema prefix (`pg_toast.`, `pg_temp.`, …) and catalog.schema.table three-part names.
const SYSTEM_SCHEMA_PREFIX = /\bpg_[a-z0-9_]*\s*\./;
const THREE_PART_NAME = /\b([a-z_][a-z0-9_]*)\s*\.\s*[a-z_][a-z0-9_]*\s*\.\s*[a-z_*]/g;
const QUALIFIED_RELATION = /\b(?:from|join)\s+(?:only\s+)?(?:"?([a-z_][a-z0-9_]*)"?)\s*\.\s*(?:"?[a-z_][a-z0-9_]*"?)/g;
const QUOTED_IDENTIFIER = /^[A-Za-z0-9_ %#()/.-]*$/;
// Allow tab / LF / CR; reject NUL and every other C0 control byte plus DEL.
const CONTROL_BYTES = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function reject(reason: string): ReadonlySqlValidation {
  return { ok: false, reason };
}

/**
 * Replaces the contents of single-quoted literals with `''` so keyword scanning cannot be fooled
 * by text like `'Drop Leaf Table'`, while still scanning every byte of executable SQL.
 * Double-quoted identifiers are kept verbatim (so `"users"` is still caught) but must be plain.
 */
function stripLiterals(sql: string): { ok: true; stripped: string } | { ok: false; reason: string } {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'") {
      const prev = i > 0 ? sql[i - 1] : "";
      const beforePrev = i > 1 ? sql[i - 2] : "";
      if ((prev === "e" || prev === "E") && !/[A-Za-z0-9_$]/.test(beforePrev ?? "")) {
        return { ok: false, reason: "Escape-string literals (E'...') are not allowed." };
      }
      let j = i + 1;
      let closed = false;
      while (j < sql.length) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") {
            j += 2;
            continue;
          }
          closed = true;
          break;
        }
        j += 1;
      }
      if (!closed) return { ok: false, reason: "Unterminated string literal." };
      out += "''";
      i = j + 1;
      continue;
    }
    if (ch === '"') {
      const end = sql.indexOf('"', i + 1);
      if (end === -1) return { ok: false, reason: "Unterminated quoted identifier." };
      if (sql[end + 1] === '"') {
        return { ok: false, reason: "Escaped double quotes inside identifiers are not allowed." };
      }
      const inner = sql.slice(i + 1, end);
      if (!QUOTED_IDENTIFIER.test(inner)) {
        return { ok: false, reason: "Quoted identifiers may only contain letters, digits, spaces, and basic punctuation." };
      }
      out += `"${inner}"`;
      i = end + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { ok: true, stripped: out };
}

/** Pure static validator for one read-only analytical statement. */
export function validateReadonlySql(rawSql: string): ReadonlySqlValidation {
  if (typeof rawSql !== "string") return reject("SQL must be a string.");
  if (CONTROL_BYTES.test(rawSql)) return reject("SQL contains NUL or control bytes.");
  let sql = rawSql.trim();
  if (sql.endsWith(";")) sql = sql.slice(0, -1).trimEnd();
  if (sql.length === 0) return reject("SQL is empty.");
  if (sql.length > READONLY_SQL_MAX_CHARS) return reject(`SQL exceeds ${READONLY_SQL_MAX_CHARS} characters.`);

  const literals = stripLiterals(sql);
  if (!literals.ok) return reject(literals.reason);
  const stripped = literals.stripped;
  const lower = stripped.toLowerCase();

  if (stripped.includes(";")) return reject("Only one statement is allowed (no stacked queries).");
  if (stripped.includes("--") || stripped.includes("/*") || stripped.includes("*/")) {
    return reject("SQL comments are not allowed.");
  }
  if (stripped.includes("$")) return reject("Dollar-quoting and positional parameters are not allowed.");
  if (stripped.includes("\\")) return reject("Backslashes are not allowed outside string literals.");
  if (/\bu&/.test(lower)) return reject("Unicode-escaped identifiers or strings are not allowed.");
  if (!/^(select|with)\b/.test(lower.trimStart())) return reject("Query must start with SELECT or WITH.");

  const keyword = FORBIDDEN_KEYWORDS.exec(lower);
  if (keyword) return reject(`Keyword "${keyword[1]}" is not allowed in read-only analytics.`);
  if (LOCKING_CLAUSE.test(lower)) return reject("Row-locking clauses (FOR UPDATE / FOR SHARE) are not allowed.");
  const restricted = RESTRICTED_IDENTIFIERS.exec(lower);
  if (restricted) return reject(`"${restricted[1]}" is outside the read-only analytics allowlist.`);
  if (SYSTEM_SCHEMA_PREFIX.test(lower)) return reject("System schemas are not allowed.");
  for (const match of lower.matchAll(THREE_PART_NAME)) {
    if (match[1] !== "public") return reject("Only the public schema may be referenced.");
  }
  for (const match of lower.matchAll(QUALIFIED_RELATION)) {
    if (match[1] !== "public") return reject("Only the public schema may be referenced.");
  }
  return { ok: true, sql };
}

export type ReadonlySqlCell = string | number | null;

export type SandboxedSqlResult =
  | {
      ok: true;
      sql: string;
      columns: string[];
      rows: Array<Record<string, ReadonlySqlCell>>;
      rowCount: number;
      truncated: boolean;
      durationMs: number;
    }
  | { ok: false; sql: string | null; error: string; hint: string | null; durationMs: number };

const SAFE_ERROR = "SQL query rejected or timed out. Refine columns/syntax and retry.";

function pgHint(code: string | undefined): string | null {
  if (!code) return null;
  if (code === "42601") return "syntax error";
  if (code === "42703") return "undefined column";
  if (code === "42P01") return "undefined table (only the documented read-only tables are available)";
  if (code === "42883") return "undefined function or operator type mismatch";
  if (code === "42803") return "grouping error (non-aggregated column must appear in GROUP BY)";
  if (code === "42804" || code === "42846") return "data type mismatch";
  if (code === "42702") return "ambiguous column reference (qualify with a table alias)";
  if (code === "42501") return "permission denied (table is outside the read-only allowlist)";
  if (code === "57014") return "statement timeout (3s) — narrow the date range or aggregate further";
  if (code === "55P03") return "lock timeout";
  if (code === "25006") return "read-only transaction";
  if (code.startsWith("22")) return "data exception (division by zero, invalid cast, or out-of-range value)";
  return null;
}

const NUMERIC_TEXT = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i;

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Coerces a postgres.js value into a compact JSON-safe cell (never NaN / Infinity). */
export function coerceSqlCell(value: unknown): ReadonlySqlCell {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "bigint") {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
  }
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const iso = value.toISOString();
    return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
  }
  if (typeof value === "string") {
    if (NUMERIC_TEXT.test(value.trim())) {
      const parsed = Number(value);
      if (Number.isFinite(parsed) && (Number.isSafeInteger(parsed) || !Number.isInteger(parsed))) return parsed;
    }
    return truncate(value, TEXT_CELL_MAX_CHARS);
  }
  if (Buffer.isBuffer(value)) return "[binary]";
  try {
    return truncate(JSON.stringify(value) ?? "", JSON_CELL_MAX_CHARS);
  } catch {
    return null;
  }
}

const TenantIdSchema = z.string().uuid();

/**
 * Validates and executes one read-only analytical query for `tenantId` as `meridian_ai_reader`.
 * Never returns raw PostgreSQL error text, stack traces, or credentials.
 */
export async function executeSandboxedReadonlySql(
  tenantId: string,
  rawSql: string,
  sql: Sql | null = getAiReadonlySql(),
): Promise<SandboxedSqlResult> {
  const startedAt = Date.now();
  const elapsed = () => Math.max(0, Date.now() - startedAt);
  const tenant = TenantIdSchema.safeParse(tenantId);
  if (!tenant.success) return { ok: false, sql: null, error: SAFE_ERROR, hint: "invalid tenant scope", durationMs: elapsed() };
  const validated = validateReadonlySql(rawSql);
  if (!validated.ok) return { ok: false, sql: null, error: SAFE_ERROR, hint: validated.reason, durationMs: elapsed() };
  if (!sql) {
    return { ok: false, sql: validated.sql, error: "Read-only SQL is not configured on this deployment.", hint: null, durationMs: elapsed() };
  }

  try {
    const result = await sql.begin("isolation level repeatable read read only", async (tx) => {
      await tx`SELECT set_config('app.tenant_id', ${tenant.data}, true)`;
      await tx.unsafe("SET LOCAL statement_timeout = '3000ms'");
      await tx.unsafe("SET LOCAL lock_timeout = '500ms'");
      await tx.unsafe("SET LOCAL search_path = public, pg_catalog");
      return tx.unsafe(`SELECT * FROM (${validated.sql}) AS _meridian_q LIMIT ${READONLY_SQL_MAX_ROWS + 1}`);
    });
    const columnNames = (result.columns ?? []).map((column) => column.name);
    const names = (columnNames.length > 0 ? columnNames : Object.keys(result[0] ?? {})).slice(0, READONLY_SQL_MAX_COLUMNS);
    const records = [...result] as Array<Record<string, unknown>>;
    const truncated = records.length > READONLY_SQL_MAX_ROWS;
    const rows = records.slice(0, READONLY_SQL_MAX_ROWS).map((record) => {
      const cells: Record<string, ReadonlySqlCell> = {};
      for (const name of names) cells[name] = coerceSqlCell(record[name]);
      return cells;
    });
    return { ok: true, sql: validated.sql, columns: names, rows, rowCount: rows.length, truncated, durationMs: elapsed() };
  } catch (error: unknown) {
    return { ok: false, sql: validated.sql, error: SAFE_ERROR, hint: pgHint(getErrorCode(error)), durationMs: elapsed() };
  }
}
