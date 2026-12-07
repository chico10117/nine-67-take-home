import { jsonError, jsonOk, requireSession } from "@/access";
import { getSnapshotSummary } from "@/inventory/queries";
import { hasEmptyQuery, inventoryApiError } from "../inventory/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const { tenantId, requestId } = auth.session;
  if (!hasEmptyQuery(request)) {
    return jsonError(400, "VALIDATION_ERROR", "Invalid snapshot query.", requestId);
  }
  try {
    const summary = await getSnapshotSummary(tenantId);
    if (!summary) return jsonError(404, "SNAPSHOT_NOT_FOUND", "No current snapshot is available.", requestId);
    return jsonOk(summary, 200, requestId);
  } catch (error) {
    return inventoryApiError(error, requestId);
  }
}
