import { z } from "zod";
import { jsonError } from "@/access";
import { InventoryListQuerySchema, SkuCodeSchema } from "@/contracts";
import { SnapshotNotFoundError } from "@/inventory/queries";

export const skuParamsSchema = z.object({ sku: SkuCodeSchema }).strict();

const emptyQuerySchema = z.object({}).strict();
const queryBooleanSchema = z.enum(["true", "1", "false", "0"])
  .transform((value) => value === "true" || value === "1").optional();
const listQuerySchema = InventoryListQuerySchema.extend({ onlyActionable: queryBooleanSchema })
  .strict()
  .pipe(InventoryListQuerySchema);

export function hasEmptyQuery(request: Request): boolean {
  return emptyQuerySchema.safeParse(Object.fromEntries(new URL(request.url).searchParams)).success;
}

export function parseInventoryQuery(request: Request) {
  const values = new Map<string, string | undefined>();
  for (const [key, value] of new URL(request.url).searchParams) {
    if (values.has(key)) return null;
    values.set(key, value === "" ? undefined : value);
  }
  const parsed = listQuerySchema.safeParse(Object.fromEntries(values));
  return parsed.success ? parsed.data : null;
}

export function inventoryApiError(error: unknown, requestId: string) {
  if (error instanceof SnapshotNotFoundError) {
    return jsonError(404, "SNAPSHOT_NOT_FOUND", "No current snapshot is available.", requestId);
  }
  console.error(requestId);
  return jsonError(500, "INTERNAL_ERROR", "Unable to load inventory data.", requestId);
}
