import { type Sql } from "postgres";
import { z } from "zod";
import { getAiReadonlySql, getErrorCode } from "@db/client";

/**
 * Sandboxed read-only SQL for the grounded assistant's `run_readonly_sql` tool.
 *
 * Positive-allowlist defense in depth:
 *  1. Static tokenizer allows ONLY a single `SELECT` / non-recursive `WITH` statement, ONLY the 11
 *     documented public business relations (plus declared CTE names), and ONLY pure, non-expanding
 *     analytical SQL functions (blocking SQL-executing built-ins such as `ts_stat`, `query_to_xml*`,
 *     `set_config`, `pg_*`, and size-expanding aggregates such as `string_agg` / `repeat`).
 *  2. Runtime connection verification checks `current_user === 'meridian_ai_reader'`,
 *     `NOT rolsuper`, and `NOT rolbypassrls` inside a `REPEATABLE READ READ ONLY` transaction with
 *     per-tenant RLS (`app.tenant_id`), `statement_timeout = 3000ms`, and `lock_timeout = 500ms`.
 *  3. Pre-decode row-size enforcement inside PostgreSQL caps every row at 8 KB JSON text before
 *     bytes cross the wire (`LIMIT 51` to detect truncation, max 50 returned rows).
 */

export const READONLY_SQL_MAX_CHARS = 1_500;
export const READONLY_SQL_MAX_ROWS = 50;
export const READONLY_SQL_MAX_COLUMNS = 12;
export const READONLY_SQL_MAX_ROW_BYTES = 8_192;
const EXPECTED_AI_READER_ROLE = "meridian_ai_reader";
const TEXT_CELL_MAX_CHARS = 160;
const JSON_CELL_MAX_CHARS = 200;

export const ALLOWED_SQL_RELATIONS = new Set<string>([
  "suppliers",
  "products",
  "product_suppliers",
  "daily_sales_channel",
  "daily_inventory",
  "purchase_orders",
  "purchase_order_lines",
  "po_receipts",
  "planning_snapshots",
  "sku_metrics",
  "v_open_po_lines",
]);

/** Pure, read-only, non-expanding functions allowed inside model-generated SQL. */
export const ALLOWED_SQL_FUNCTIONS = new Set<string>([
  // Aggregates
  "count", "sum", "avg", "min", "max", "bool_and", "bool_or",
  "stddev", "stddev_samp", "stddev_pop", "variance", "var_samp", "var_pop",
  "percentile_cont", "percentile_disc",
  // Math & conditional
  "round", "floor", "ceil", "ceiling", "trunc", "abs", "sign", "power", "sqrt", "mod",
  "coalesce", "nullif", "greatest", "least", "cast",
  // Date & time
  "date_trunc", "date_part", "extract", "to_char", "age", "make_date",
  // Bounded string inspection / formatting
  "lower", "upper", "initcap", "length", "char_length", "octet_length",
  "trim", "ltrim", "rtrim", "btrim", "left", "right", "substr", "substring",
  "split_part", "position", "strpos",
  // Window functions
  "row_number", "rank", "dense_rank", "ntile", "lag", "lead",
  "first_value", "last_value", "percent_rank", "cume_dist",
  // Array / JSONB inspection (no unnest/expansion DoS)
  "array_length", "cardinality", "jsonb_array_length", "jsonb_typeof",
]);

/** SQL syntactic keywords and parameterized type names that legally precede `(`. */
const KEYWORD_BEFORE_PAREN = new Set<string>([
  "select", "with", "where", "and", "or", "not", "in", "exists", "any", "all", "some",
  "as", "on", "using", "when", "then", "else", "case", "over", "filter", "within",
  "from", "join", "values", "distinct", "between", "having", "by", "union", "intersect",
  "except", "grouping", "sets", "rollup", "cube", "partition", "order", "range", "rows",
  "groups", "is", "like", "ilike", "similar", "to", "natural", "inner", "outer", "cross",
  "full", "only",
  // Parameterized SQL types, e.g. `numeric(12, 2)`, `varchar(50)`, `timestamp(0)`
  "numeric", "decimal", "varchar", "char", "character", "varying", "timestamp",
  "timestamptz", "time", "interval", "bit", "varbit", "precision", "double", "float",
  "int", "integer", "bigint", "smallint", "text", "boolean", "bool", "date", "uuid", "real",
]);

/** Clauses that end a `FROM` / `JOIN` relation list at the same parenthesis depth. */
const FROM_TERMINATORS = new Set<string>([
  "where", "group", "having", "order", "limit", "offset", "fetch", "window",
  "union", "intersect", "except", "for", "into", "on", "using", "returning",
  "join", "inner", "left", "right", "full", "cross", "natural", "set",
]);

/** Functions whose argument syntax legally contains the keyword `FROM` (not a table clause). */
const FUNCTIONS_WITH_FROM_KEYWORD = new Set<string>(["extract", "trim", "substring", "overlay"]);

export type ReadonlySqlValidation = { ok: true; sql: string } | { ok: false; reason: string };

const FORBIDDEN_KEYWORDS =
  /\b(insert|update|delete|merge|drop|alter|truncate|create|grant|revoke|copy|call|do|set|reset|show|execute|prepare|deallocate|explain|vacuum|analyze|reindex|cluster|comment|lock|discard|listen|notify|load|checkpoint|security|begin|commit|rollback|savepoint|into|recursive|lateral|table|xmltable|xmlserialize|xmlelement|xmlforest|xmlconcat|xmlagg|xmlpi|xmlroot|xmlcomment|json_table)\b/;
const LOCKING_CLAUSE = /\bfor\s+(update|no\s+key\s+update|share|key\s+share)\b/;
const FORBIDDEN_COLUMNS = /\b(detail_json|summary_json)\b/;
const RESTRICTED_IDENTIFIERS =
  /\b(pg_catalog|information_schema|pg_roles|pg_user|pg_shadow|pg_authid|pg_class|pg_proc|pg_settings|pg_stat_[a-z_]*|pg_sleep|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_terminate_backend|pg_cancel_backend|dblink[a-z_]*|lo_[a-z_]+|set_config|current_setting|ts_stat|query_to_xml[a-z_]*|table_to_xml[a-z_]*|schema_to_xml[a-z_]*|database_to_xml[a-z_]*|cursor_to_xml[a-z_]*|xmlparse|revoke_user_sessions|users|tenants|rate_buckets|audit_logs|schema_migrations|auth|storage|vault|realtime|extensions)\b/;
const SYSTEM_SCHEMA_PREFIX = /\bpg_[a-z0-9_]*\s*\./;
const REG_TYPE_CAST = /::\s*reg[a-z_]*/;
const QUOTED_IDENTIFIER = /^[A-Za-z0-9_ %#()/.-]*$/;
const CONTROL_BYTES = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

function reject(reason: string): ReadonlySqlValidation {
  return { ok: false, reason };
}

type Token =
  | { kind: "word"; value: string; quoted: boolean }
  | { kind: "str" }
  | { kind: "punct"; value: string };

function isPunct(tok: Token | undefined, value: string): boolean {
  return tok?.kind === "punct" && tok.value === value;
}

function isKw(tok: Token | undefined, value: string): boolean {
  return tok?.kind === "word" && !tok.quoted && tok.value === value;
}

/**
 * Single-pass lexer over SQL after control-byte / length checks.
 * Strips single-quoted string contents (`''` escaped quotes handled), rejects escape strings
 * (`E'...'`), Unicode escapes (`U&`), dollar-quoting (`$`), comments (`--`, `/*`), backslashes,
 * stacked semicolons, and escaped double quotes (`""`).
 */
function tokenizeSql(sql: string): { ok: true; tokens: Token[]; stripped: string } | { ok: false; reason: string } {
  const tokens: Token[] = [];
  let stripped = "";
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i]!;
    if (/\s/.test(ch)) {
      stripped += " ";
      i += 1;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") return { ok: false, reason: "SQL comments are not allowed." };
    if (ch === "/" && sql[i + 1] === "*") return { ok: false, reason: "SQL comments are not allowed." };
    if (ch === "*" && sql[i + 1] === "/") return { ok: false, reason: "SQL comments are not allowed." };
    if (ch === ";") return { ok: false, reason: "Only one statement is allowed (no stacked queries)." };
    if (ch === "$") return { ok: false, reason: "Dollar-quoting and positional parameters are not allowed." };
    if (ch === "\\") return { ok: false, reason: "Backslashes are not allowed outside string literals." };

    if (ch === "'") {
      const prev = tokens.at(-1);
      if (prev?.kind === "word" && !prev.quoted && (prev.value === "e" || prev.value === "x" || prev.value === "b")) {
        return { ok: false, reason: "Prefixed string literals (E'...', X'...', B'...') are not allowed." };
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
      tokens.push({ kind: "str" });
      stripped += "''";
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
      tokens.push({ kind: "word", value: inner.toLowerCase(), quoted: true });
      stripped += `"${inner}"`;
      i = end + 1;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[A-Za-z0-9_]/.test(sql[j]!)) j += 1;
      const word = sql.slice(i, j);
      const lower = word.toLowerCase();
      if (lower === "u" && sql[j] === "&") {
        return { ok: false, reason: "Unicode-escaped identifiers or strings are not allowed." };
      }
      tokens.push({ kind: "word", value: lower, quoted: false });
      stripped += word;
      i = j;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < sql.length && /[0-9._eE+-]/.test(sql[j]!)) {
        if ((sql[j] === "+" || sql[j] === "-") && sql[j - 1] !== "e" && sql[j - 1] !== "E") break;
        j += 1;
      }
      const num = sql.slice(i, j);
      tokens.push({ kind: "punct", value: "0" });
      stripped += num;
      i = j;
      continue;
    }

    if (ch === ":" && sql[i + 1] === ":") {
      tokens.push({ kind: "punct", value: "::" });
      stripped += "::";
      i += 2;
      continue;
    }

    tokens.push({ kind: "punct", value: ch });
    stripped += ch;
    i += 1;
  }

  return { ok: true, tokens, stripped };
}

/** Collects CTE names defined by `WITH <name> AS (...) [, <name2> AS (...)]` at any nesting level. */
function collectCteNames(tokens: readonly Token[]): { ok: true; cteNames: Set<string> } | { ok: false; reason: string } {
  const cteNames = new Set<string>();
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok?.kind !== "word" || tok.quoted || tok.value !== "with") continue;
    let cursor = i + 1;
    while (cursor < tokens.length) {
      const nameTok = tokens[cursor];
      if (nameTok?.kind !== "word") break;
      cteNames.add(nameTok.value);
      cursor += 1;
      // Skip optional CTE column list `(col1, col2)` before `AS`.
      if (isPunct(tokens[cursor], "(")) {
        let depth = 1;
        cursor += 1;
        while (cursor < tokens.length && depth > 0) {
          const t = tokens[cursor];
          if (isPunct(t, "(")) depth += 1;
          else if (isPunct(t, ")")) depth -= 1;
          cursor += 1;
        }
      }
      if (!isKw(tokens[cursor], "as")) break;
      cursor += 1;
      // Optional `NOT MATERIALIZED` / `MATERIALIZED`.
      if (isKw(tokens[cursor], "not")) cursor += 1;
      if (isKw(tokens[cursor], "materialized")) cursor += 1;
      if (!isPunct(tokens[cursor], "(")) break;
      let depth = 1;
      cursor += 1;
      while (cursor < tokens.length && depth > 0) {
        const t = tokens[cursor];
        if (isPunct(t, "(")) depth += 1;
        else if (isPunct(t, ")")) depth -= 1;
        cursor += 1;
      }
      if (depth !== 0) return { ok: false, reason: "Unbalanced parentheses in CTE." };
      if (isPunct(tokens[cursor], ",")) {
        cursor += 1;
        continue;
      }
      break;
    }
  }
  return { ok: true, cteNames };
}

/** Verifies every function call is on the positive allowlist and never schema-qualified. */
function checkAllowedFunctions(tokens: readonly Token[], cteNames: ReadonlySet<string>): ReadonlySqlValidation | null {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const next = tokens[i + 1];
    if (tok.kind !== "word" || next?.kind !== "punct" || next.value !== "(") continue;

    const prev = i > 0 ? tokens[i - 1] : undefined;
    // Block any schema-qualified call like `pg_catalog.ts_stat(...)` or `public.revoke_user_sessions(...)`.
    if (prev?.kind === "punct" && prev.value === ".") {
      return reject(`Schema-qualified function calls ("${tok.value}") are not allowed.`);
    }
    // Skip CTE column-list syntax: `WITH name(c1, c2) AS (...)`.
    if (
      cteNames.has(tok.value)
      && prev
      && ((prev.kind === "word" && !prev.quoted && prev.value === "with") || (prev.kind === "punct" && prev.value === ","))
    ) {
      continue;
    }
    if (!tok.quoted && KEYWORD_BEFORE_PAREN.has(tok.value)) continue;
    if (tok.quoted) {
      return reject(`Quoted function call "${tok.value}" is not allowed.`);
    }
    if (!ALLOWED_SQL_FUNCTIONS.has(tok.value)) {
      return reject(`Function "${tok.value}" is not in the read-only analytics allowlist.`);
    }
  }
  return null;
}

/** Reads one relation item starting at `start` (after `FROM`, `JOIN`, or `,` inside `FROM`). */
function checkSingleRelation(
  tokens: readonly Token[],
  start: number,
  cteNames: ReadonlySet<string>,
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  let i = start;
  if (isKw(tokens[i], "only")) i += 1;

  const first = tokens[i];
  if (!first) return { ok: false, reason: "Missing relation name in FROM/JOIN clause." };

  // Derived table / subquery: `FROM (SELECT ...)` — its inner `FROM` is inspected as the main loop visits it.
  if (isPunct(first, "(")) {
    let depth = 1;
    let j = i + 1;
    while (j < tokens.length && depth > 0) {
      const t = tokens[j];
      if (isPunct(t, "(")) depth += 1;
      else if (isPunct(t, ")")) depth -= 1;
      j += 1;
    }
    if (depth !== 0) return { ok: false, reason: "Unbalanced parentheses in FROM clause." };
    return { ok: true, nextIndex: j };
  }

  if (first.kind !== "word") {
    return { ok: false, reason: "Unsupported expression in FROM/JOIN clause." };
  }

  let relation = first.value;
  let schema: string | null = null;
  i += 1;

  if (isPunct(tokens[i], ".")) {
    schema = relation;
    if (schema !== "public") {
      return { ok: false, reason: `Schema "${schema}" is not allowed; only public tables are available.` };
    }
    const second = tokens[i + 1];
    if (second?.kind !== "word") {
      return { ok: false, reason: "Invalid qualified relation name." };
    }
    relation = second.value;
    i += 2;
    if (isPunct(tokens[i], ".")) {
      return { ok: false, reason: "Three-part relation names are not allowed." };
    }
  }

  // Reject set-returning functions in FROM/JOIN (`FROM ts_stat(...)`, `FROM unnest(...)`, etc.).
  if (isPunct(tokens[i], "(")) {
    return { ok: false, reason: `Set-returning function "${relation}()" is not allowed in FROM/JOIN.` };
  }

  const allowed = schema === null
    ? ALLOWED_SQL_RELATIONS.has(relation) || cteNames.has(relation)
    : ALLOWED_SQL_RELATIONS.has(relation);

  if (!allowed) {
    return { ok: false, reason: `Relation "${relation}" is outside the read-only analytics allowlist.` };
  }

  return { ok: true, nextIndex: i };
}

/** Verifies every relation referenced in any `FROM` (including comma-joins) or `JOIN` is allowlisted. */
function checkAllowedRelations(tokens: readonly Token[], cteNames: ReadonlySet<string>): ReadonlySqlValidation | null {
  // Track open parens and whether each open paren belongs to `EXTRACT(...)` / `TRIM(...)` / `SUBSTRING(...)`.
  const parenIsFromExpr: boolean[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind === "punct" && tok.value === "(") {
      const prev = i > 0 ? tokens[i - 1] : undefined;
      const isFromFn = prev?.kind === "word" && !prev.quoted && FUNCTIONS_WITH_FROM_KEYWORD.has(prev.value);
      parenIsFromExpr.push(isFromFn);
      continue;
    }
    if (tok.kind === "punct" && tok.value === ")") {
      if (parenIsFromExpr.length === 0) return reject("Unbalanced closing parenthesis.");
      parenIsFromExpr.pop();
      continue;
    }
    if (tok.kind !== "word" || tok.quoted) continue;

    if (tok.value === "join") {
      const checked = checkSingleRelation(tokens, i + 1, cteNames);
      if (!checked.ok) return reject(checked.reason);
      continue;
    }

    if (tok.value === "from") {
      // Ignore `FROM` directly inside `EXTRACT(DOW FROM col)`, `TRIM(x FROM col)`, `SUBSTRING(col FROM 1)`.
      if (parenIsFromExpr.at(-1) === true) continue;
      let cursor = i + 1;
      for (;;) {
        const checked = checkSingleRelation(tokens, cursor, cteNames);
        if (!checked.ok) return reject(checked.reason);
        cursor = checked.nextIndex;
        // Skip optional table alias (`AS alias` or `alias`, and optional alias column list `(c1, c2)`).
        const aliasTok = tokens[cursor];
        if (isKw(aliasTok, "as")) {
          cursor += 1;
          if (tokens[cursor]?.kind === "word") cursor += 1;
        } else if (aliasTok?.kind === "word" && (aliasTok.quoted || !FROM_TERMINATORS.has(aliasTok.value))) {
          cursor += 1;
        }
        if (isPunct(tokens[cursor], "(")) {
          let depth = 1;
          cursor += 1;
          while (cursor < tokens.length && depth > 0) {
            const t = tokens[cursor];
            if (isPunct(t, "(")) depth += 1;
            else if (isPunct(t, ")")) depth -= 1;
            cursor += 1;
          }
        }
        if (isPunct(tokens[cursor], ",")) {
          cursor += 1;
          continue;
        }
        break;
      }
    }
  }

  if (parenIsFromExpr.length !== 0) return reject("Unbalanced parentheses in SQL query.");
  return null;
}

/** Pure static validator for one read-only analytical statement (positive allowlist). */
export function validateReadonlySql(rawSql: string): ReadonlySqlValidation {
  if (typeof rawSql !== "string") return reject("SQL must be a string.");
  if (CONTROL_BYTES.test(rawSql)) return reject("SQL contains NUL or control bytes.");
  let sql = rawSql.trim();
  if (sql.endsWith(";")) sql = sql.slice(0, -1).trimEnd();
  if (sql.length === 0) return reject("SQL is empty.");
  if (sql.length > READONLY_SQL_MAX_CHARS) return reject(`SQL exceeds ${READONLY_SQL_MAX_CHARS} characters.`);

  const lexed = tokenizeSql(sql);
  if (!lexed.ok) return reject(lexed.reason);
  const { tokens, stripped } = lexed;
  if (tokens.length === 0) return reject("SQL is empty.");

  const first = tokens[0]!;
  if (first.kind !== "word" || first.quoted || (first.value !== "select" && first.value !== "with")) {
    return reject("Query must start with SELECT or WITH.");
  }

  const lower = stripped.toLowerCase();
  const keyword = FORBIDDEN_KEYWORDS.exec(lower);
  if (keyword) return reject(`Keyword "${keyword[1]}" is not allowed in read-only analytics.`);
  if (LOCKING_CLAUSE.test(lower)) return reject("Row-locking clauses (FOR UPDATE / FOR SHARE) are not allowed.");
  const forbiddenCol = FORBIDDEN_COLUMNS.exec(lower);
  if (forbiddenCol) return reject(`Column "${forbiddenCol[1]}" cannot be selected in ad-hoc SQL.`);
  const restricted = RESTRICTED_IDENTIFIERS.exec(lower);
  if (restricted) return reject(`"${restricted[1]}" is outside the read-only analytics allowlist.`);
  if (SYSTEM_SCHEMA_PREFIX.test(lower)) return reject("System schemas are not allowed.");
  if (REG_TYPE_CAST.test(lower)) return reject("Catalog OID reg* casts are not allowed.");

  const cte = collectCteNames(tokens);
  if (!cte.ok) return reject(cte.reason);

  const fnError = checkAllowedFunctions(tokens, cte.cteNames);
  if (fnError) return fnError;

  const relError = checkAllowedRelations(tokens, cte.cteNames);
  if (relError) return relError;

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

class UnsafeAiReaderRoleError extends Error {
  constructor() {
    super("Unsafe AI reader database role.");
  }
}

class RowByteLimitExceededError extends Error {
  constructor() {
    super("Result row exceeded byte limit.");
  }
}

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

/** Coerces a PostgreSQL / JSON value into a compact JSON-safe cell (never NaN / Infinity). */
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
 * Verifies the active DB role inside the transaction (`current_user === 'meridian_ai_reader'`,
 * non-superuser, non-bypassrls) and caps per-row JSON payload size inside PostgreSQL before wire
 * decoding. Never returns raw PostgreSQL error text, stack traces, or credentials.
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
    const wireRows = await sql.begin("isolation level repeatable read read only", async (tx) => {
      await tx.unsafe("SET LOCAL statement_timeout = '3000ms'");
      await tx.unsafe("SET LOCAL lock_timeout = '500ms'");
      await tx.unsafe("SET LOCAL search_path = public, pg_catalog");

      const [roleCheck] = await tx<{
        role_name: string;
        is_super: boolean;
        bypass_rls: boolean;
        bound_tenant: string;
      }[]>`
        SELECT current_user::text AS role_name,
               COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), true) AS is_super,
               COALESCE((SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user), true) AS bypass_rls,
               set_config('app.tenant_id', ${tenant.data}, true) AS bound_tenant
      `;
      if (
        !roleCheck
        || roleCheck.role_name !== EXPECTED_AI_READER_ROLE
        || roleCheck.is_super
        || roleCheck.bypass_rls
        || roleCheck.bound_tenant !== tenant.data
      ) {
        throw new UnsafeAiReaderRoleError();
      }

      // Enforce per-row wire byte cap inside PostgreSQL before driver decoding.
      return tx.unsafe<Array<{ _bytes: number | string; _txt: string | null }>>(
        `WITH _meridian_q AS (
           SELECT * FROM (${validated.sql}) AS _meridian_inner LIMIT ${READONLY_SQL_MAX_ROWS + 1}
         ),
         _meridian_json AS (
           SELECT row_to_json(_meridian_q)::text AS _txt FROM _meridian_q
         )
         SELECT octet_length(_txt) AS _bytes,
                CASE WHEN octet_length(_txt) <= ${READONLY_SQL_MAX_ROW_BYTES} THEN _txt ELSE NULL END AS _txt
         FROM _meridian_json`,
      );
    });

    const records = [...wireRows];
    const truncated = records.length > READONLY_SQL_MAX_ROWS;
    const bounded = records.slice(0, READONLY_SQL_MAX_ROWS);

    const parsedObjects: Array<Record<string, unknown>> = [];
    for (const row of bounded) {
      const byteLen = typeof row._bytes === "number" ? row._bytes : Number(row._bytes);
      if (row._txt === null || !Number.isFinite(byteLen) || byteLen > READONLY_SQL_MAX_ROW_BYTES) {
        throw new RowByteLimitExceededError();
      }
      const parsed = JSON.parse(row._txt) as unknown;
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        parsedObjects.push(parsed as Record<string, unknown>);
      }
    }

    const firstObj = parsedObjects[0];
    const names = firstObj ? Object.keys(firstObj).slice(0, READONLY_SQL_MAX_COLUMNS) : [];
    const rows = parsedObjects.map((record) => {
      const cells: Record<string, ReadonlySqlCell> = {};
      for (const name of names) cells[name] = coerceSqlCell(record[name]);
      return cells;
    });
    return { ok: true, sql: validated.sql, columns: names, rows, rowCount: rows.length, truncated, durationMs: elapsed() };
  } catch (error: unknown) {
    if (error instanceof UnsafeAiReaderRoleError) {
      return {
        ok: false,
        sql: validated.sql,
        error: "Read-only SQL connection failed role safety verification.",
        hint: "misconfigured reader role",
        durationMs: elapsed(),
      };
    }
    if (error instanceof RowByteLimitExceededError) {
      return {
        ok: false,
        sql: validated.sql,
        error: SAFE_ERROR,
        hint: `result row exceeded ${READONLY_SQL_MAX_ROW_BYTES} bytes — project fewer or smaller columns`,
        durationMs: elapsed(),
      };
    }
    return { ok: false, sql: validated.sql, error: SAFE_ERROR, hint: pgHint(getErrorCode(error)), durationMs: elapsed() };
  }
}
