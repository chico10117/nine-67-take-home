import { jsonError, jsonOk, requireSession } from "@/access";
import { getSuppliersSummary } from "@/inventory/queries";
import { hasEmptyQuery, inventoryApiError } from "../inventory/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const { tenantId, requestId } = auth.session;
  if (!hasEmptyQuery(request)) {
    return jsonError(400, "VALIDATION_ERROR", "Invalid suppliers query.", requestId);
  }
  try {
    return jsonOk(await getSuppliersSummary(tenantId), 200, requestId);
  } catch (error) {
    return inventoryApiError(error, requestId);
  }
}
