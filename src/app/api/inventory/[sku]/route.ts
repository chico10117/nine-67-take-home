import { jsonError, jsonOk, requireSession } from "@/access";
import { getSkuDetail } from "@/inventory/queries";
import { hasEmptyQuery, inventoryApiError, skuParamsSchema } from "../http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request: Request, context: { params: Promise<{ sku: string }> }) {
  const auth = await requireSession(request);
  if (!auth.ok) return auth.response;
  const { tenantId, requestId } = auth.session;
  try {
    const params = skuParamsSchema.safeParse(await context.params);
    if (!params.success || !hasEmptyQuery(request)) {
      return jsonError(400, "VALIDATION_ERROR", "Invalid SKU request.", requestId);
    }
    const detail = await getSkuDetail(tenantId, params.data.sku.toUpperCase());
    if (!detail) return jsonError(404, "SKU_NOT_FOUND", "SKU not found.", requestId);
    return jsonOk(detail, 200, requestId);
  } catch (error) {
    return inventoryApiError(error, requestId);
  }
}
