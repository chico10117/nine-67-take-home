import { jsonError, jsonOk, requireSession } from "@/access";
import { listInventory } from "@/inventory/queries";
import { inventoryApiError, parseInventoryQuery } from "./http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const { tenantId, requestId } = auth.session;
  const query = parseInventoryQuery(request);
  if (!query) return jsonError(400, "VALIDATION_ERROR", "Invalid inventory query.", requestId);
  try {
    return jsonOk(await listInventory(tenantId, query), 200, requestId);
  } catch (error) {
    return inventoryApiError(error, requestId);
  }
}
