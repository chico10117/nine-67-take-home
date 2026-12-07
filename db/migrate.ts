import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { type TransactionSql } from "postgres";
import { DbCommandError, runDbCommand } from "./cli";
import { getErrorCode, getMigrationSql, loadLocalEnv } from "./client";

function scramVerifier(password: string): string {
  const salt = randomBytes(16);
  const iterations = 4096;
  const salted = pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = createHash("sha256").update(clientKey).digest("base64");
  const serverKey = createHmac("sha256", salted).update("Server Key").digest("base64");
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey}:${serverKey}`;
}

async function configureRuntimeRole(tx: TransactionSql): Promise<void> {
  const [role] = await tx<{ rolcanlogin: boolean }[]>`
    SELECT rolcanlogin FROM pg_roles WHERE rolname = 'meridian_app'
  `;
  if (!role) {
    try {
      await tx`CREATE ROLE meridian_app LOGIN`;
    } catch (error) {
      if (getErrorCode(error) !== "42501") throw error;
      throw new DbCommandError("Create the meridian_app LOGIN role with a database administrator, then rerun the migration.");
    }
  } else if (!role.rolcanlogin) {
    await tx`ALTER ROLE meridian_app LOGIN`;
  }

  const password = process.env.APP_DB_ROLE_PASSWORD;
  if (!password) return;

  try {
    await tx.savepoint(async (sp) => {
      // Send a PostgreSQL SCRAM verifier so statement logging cannot expose the plaintext password.
      const [command] = await sp<{ statement: string }[]>`
        SELECT format('ALTER ROLE meridian_app PASSWORD %L', ${scramVerifier(password)}::text) AS statement
      `;
      if (!command) throw new DbCommandError("Unable to prepare the runtime role password update.");
      await sp.unsafe(command.statement);
    });
  } catch (error) {
    if (getErrorCode(error) !== "42501") throw error;
    console.warn("The migration role cannot update the meridian_app password. Using its existing credentials.");
  }
}

async function migrate(): Promise<void> {
  loadLocalEnv();
  const dir = new URL("./migrations/", import.meta.url);
  const files = (await readdir(dir)).filter((file) => /^\d{4}_[\w-]+\.sql$/.test(file)).sort();
  const grants = await readFile(new URL("./roles.sql", import.meta.url), "utf8");
  const applied = await getMigrationSql().begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('meridian:db:migrate'))`;
    await tx`SET LOCAL search_path = public, pg_catalog`;
    await tx`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `;

    const alreadyApplied = new Set((await tx<{ filename: string }[]>`
      SELECT filename FROM schema_migrations
    `).map(({ filename }) => filename));

    const appliedHere: string[] = [];
    for (const file of files) {
      if (alreadyApplied.has(file)) continue;
      await tx.unsafe(await readFile(new URL(file, dir), "utf8")).simple();
      await tx`INSERT INTO schema_migrations (filename) VALUES (${file})`;
      appliedHere.push(file);
    }

    await configureRuntimeRole(tx);
    await tx.unsafe(grants).simple();
    return appliedHere;
  });

  console.log(applied.length ? `Applied migrations: ${applied.join(", ")}` : "Database migrations are current.");
  console.log("Runtime database grants applied.");
}

void runDbCommand(migrate);
