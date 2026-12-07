import { getRuntimeSql } from "@db/client";
import {
  createRequestId, jsonError, jsonOk, readBoundedJsonBody, requireSession, verifySameOrigin, writeAuditEvent,
} from "@/access";
import { SimulateRequestSchema } from "@/contracts";
import { simulateSkuByCode } from "@/inventory/queries";
import { hasEmptyQuery, inventoryApiError, skuParamsSchema } from "../../http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const route = "/api/inventory/[sku]/simulate";

export async function POST(request: Request, context: { params: Promise<{ sku: string }> }) {
  const startedAt = Date.now();
  const requestId = createRequestId();
  const origin = verifySameOrigin(request);
  if (!origin.ok) {
    try {
      await writeAuditEvent({
        requestId, eventType: "access.csrf_rejected", outcome: "denied", httpStatus: 403,
        latencyMs: Date.now() - startedAt, meta: { route, reason: origin.reason },
      }, getRuntimeSql());
    } catch {
      console.warn(requestId);
    }
    return jsonError(403, "ORIGIN_DENIED", "Cross-origin requests are not permitted.", requestId);
  }

  const auth = await requireSession(request, { requestId });
  if (!auth.ok) return auth.response;
  const { tenantId, userId } = auth.session;
  try {
    const params = skuParamsSchema.safeParse(await context.params);
    if (!params.success || !hasEmptyQuery(request)) {
      return jsonError(400, "VALIDATION_ERROR", "Invalid SKU request.", requestId);
    }
    const body = await readBoundedJsonBody(request, 4_096);
    if (!body.ok) {
      return jsonError(body.reason === "too_large" ? 413 : 400, "INVALID_BODY", "Invalid simulation payload.", requestId);
    }
    const input = SimulateRequestSchema.strict().safeParse(body.data);
    if (!input.success) return jsonError(400, "VALIDATION_ERROR", "Invalid simulation inputs.", requestId);

    const sku = params.data.sku.toUpperCase();
    const sql = getRuntimeSql();
    const result = await simulateSkuByCode(tenantId, sku, input.data, sql);
    if (!result) return jsonError(404, "SKU_NOT_FOUND", "SKU not found.", requestId);
    await writeAuditEvent({
      requestId, tenantId, userId, eventType: "simulate.run", outcome: "ok", httpStatus: 200,
      latencyMs: Date.now() - startedAt, meta: { route, sku, mode: input.data.mode, extraDelayDays: input.data.extraDelayDays },
    }, sql);
    return jsonOk(result, 200, requestId);
  } catch (error) {
    return inventoryApiError(error, requestId);
  }
}
