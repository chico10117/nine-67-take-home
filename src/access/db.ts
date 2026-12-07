import postgres, { type Sql } from "postgres";

const globalForAccessDb = globalThis as unknown as {
  __meridianAccessSql?: Sql;
  __meridianAccessSqlUrl?: string;
};

function resolveSslOption(connectionString: string): "require" | undefined {
  try {
    const parsed = new URL(connectionString);
    const sslMode = parsed.searchParams.get("sslmode")?.toLowerCase();
    if (sslMode === "disable") {
      return undefined;
    }
    if (sslMode === "require" || sslMode === "verify-full" || sslMode === "verify-ca") {
      return "require";
    }
    const host = parsed.hostname.toLowerCase();
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "postgres") {
      return undefined;
    }
    return "require";
  } catch {
    return undefined;
  }
}

/**
 * Returns the pooled runtime PostgreSQL client (`DATABASE_URL`, restricted `meridian_app` role).
 * Uses `prepare: false` for Supabase Transaction Pooler (PgBouncer port 6543) compatibility.
 */
export function getAccessSql(): Sql {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error("DATABASE_URL environment variable is required.");
  }

  if (globalForAccessDb.__meridianAccessSql && globalForAccessDb.__meridianAccessSqlUrl === url) {
    return globalForAccessDb.__meridianAccessSql;
  }

  const client = postgres(url, {
    prepare: false,
    max: 10,
    idle_timeout: 20,
    connect_timeout: 10,
    ssl: resolveSslOption(url),
  });

  globalForAccessDb.__meridianAccessSql = client;
  globalForAccessDb.__meridianAccessSqlUrl = url;
  return client;
}

export async function closeAccessSql(): Promise<void> {
  if (globalForAccessDb.__meridianAccessSql) {
    const client = globalForAccessDb.__meridianAccessSql;
    globalForAccessDb.__meridianAccessSql = undefined;
    globalForAccessDb.__meridianAccessSqlUrl = undefined;
    await client.end({ timeout: 5 });
  }
}
