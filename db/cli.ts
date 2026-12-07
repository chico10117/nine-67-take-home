import { closeDbPools, DbConfigurationError, getErrorCode } from "./client";

export class DbCommandError extends Error {}

export async function runDbCommand(action: () => Promise<void>): Promise<void> {
  try {
    try {
      await action();
    } finally {
      await closeDbPools();
    }
  } catch (error) {
    process.exitCode = 1;
    const code = getErrorCode(error);
    console.error(error instanceof DbCommandError || error instanceof DbConfigurationError
      ? error.message
      : `Database command failed${code ? ` (${code})` : ""}.`);
  }
}
