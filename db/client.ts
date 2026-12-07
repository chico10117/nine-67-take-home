import { readFileSync } from "node:fs";
import { z } from "zod";
import postgres, { type Sql } from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "./schema";

export class DbConfigurationError extends Error {}

type PoolUrl = "DATABASE_URL" | "MIGRATION_DATABASE_URL";

let runtimeSql: Sql | undefined;
let migrationSql: Sql | undefined;
let runtimeDb: ReturnType<typeof connectDrizzle> | undefined;
let migrationDb: ReturnType<typeof connectDrizzle> | undefined;
let aiReadonlySql: Sql | null | undefined;

export function loadLocalEnv(): void {
  let contents: string;
  try {
    contents = readFileSync(".env.local", "utf8");
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") return;
    throw error;
  }

  for (const line of contents.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    if (key === undefined || value === undefined || process.env[key] !== undefined) continue;
    const quote = value[0];
    process.env[key] = value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)
      ? value.slice(1, -1)
      : value;
  }
}

export function getErrorCode(error: unknown): string | undefined {
  if (
    typeof error === "object" && error !== null && "code" in error &&
    typeof error.code === "string" && /^[A-Z0-9_]{2,24}$/.test(error.code)
  ) {
    return error.code;
  }
}

export function createSqlClient(connectionString: string, opts?: { max?: number }): Sql {
  const validatedUrl = z.string().url().regex(/^postgres(?:ql)?:\/\//).safeParse(connectionString);
  if (!validatedUrl.success) throw new DbConfigurationError("Invalid PostgreSQL connection configuration.");
  const url = new URL(validatedUrl.data);
  const local = ["localhost", "127.0.0.1", "[::1]", ""].includes(url.hostname);
  return postgres(connectionString, {
    prepare: false,
    max: opts?.max ?? 5,
    ssl: url.searchParams.get("sslmode") === "disable" ? false : local ? undefined : "require",
    onnotice: () => {},
  });
}

function connectFromEnv(key: PoolUrl): Sql {
  loadLocalEnv();
  const url = process.env[key];
  if (!url) throw new DbConfigurationError(`Missing ${key} configuration.`);
  return createSqlClient(url);
}

function connectDrizzle(sql: Sql) {
  return drizzle(sql, { schema });
}

export function getRuntimeSql(): Sql {
  return runtimeSql ??= connectFromEnv("DATABASE_URL");
}

export function getMigrationSql(): Sql {
  return migrationSql ??= connectFromEnv("MIGRATION_DATABASE_URL");
}

export function getRuntimeDb() {
  return runtimeDb ??= connectDrizzle(getRuntimeSql());
}

export function getMigrationDb() {
  return migrationDb ??= connectDrizzle(getMigrationSql());
}

/**
 * Optional pool for the grounded assistant's sandboxed `run_readonly_sql` tool, connected as
 * `meridian_ai_reader` (SELECT-only + per-tenant RLS). Returns `null` when
 * `AI_READONLY_DATABASE_URL` is unset/blank so the tool is simply not registered.
 */
export function getAiReadonlySql(): Sql | null {
  if (aiReadonlySql !== undefined) return aiReadonlySql;
  loadLocalEnv();
  const url = process.env.AI_READONLY_DATABASE_URL?.trim() ?? "";
  aiReadonlySql = url.length > 0 ? createSqlClient(url, { max: 3 }) : null;
  return aiReadonlySql;
}

export async function closeDbPools(): Promise<void> {
  const pools = [runtimeSql, migrationSql, aiReadonlySql ?? undefined];
  runtimeSql = migrationSql = undefined;
  aiReadonlySql = undefined;
  runtimeDb = migrationDb = undefined;
  await Promise.all(pools.map((pool) => pool?.end({ timeout: 5 })));
}
