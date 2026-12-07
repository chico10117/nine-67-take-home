import {
  buildExpiredSessionCookie,
  createRequestId,
  jsonError,
  jsonOk,
  requireSession,
  revokeUserSessions,
  verifySameOrigin,
  writeAuditEvent,
} from "@/access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request) {
  const startedAt = Date.now();
  const requestId = createRequestId();

  const originCheck = verifySameOrigin(request);
  if (!originCheck.ok) {
    await writeAuditEvent({
      requestId,
      eventType: "access.csrf_rejected",
      outcome: "denied",
      httpStatus: 403,
      latencyMs: Date.now() - startedAt,
      meta: { route: "/api/auth/logout", reason: originCheck.reason },
    });
    return jsonError(403, "ORIGIN_DENIED", "Cross-origin requests are not permitted.", requestId);
  }

  const auth = await requireSession(request, { requestId });
  if (!auth.ok) {
    return auth.response;
  }

  try {
    await revokeUserSessions(auth.session.userId, auth.session.tenantId);
    await writeAuditEvent({
      requestId,
      tenantId: auth.session.tenantId,
      userId: auth.session.userId,
      eventType: "auth.logout",
      outcome: "ok",
      httpStatus: 200,
      latencyMs: Date.now() - startedAt,
      meta: { route: "/api/auth/logout" },
    });

    const response = jsonOk({ ok: true as const }, 200, requestId);
    response.cookies.set(buildExpiredSessionCookie());
    return response;
  } catch {
    console.error(`[auth] logout handler error requestId=${requestId}`);
    const response = jsonError(
      500,
      "INTERNAL_ERROR",
      "Unable to revoke session cleanly. Local cookie cleared.",
      requestId,
    );
    response.cookies.set(buildExpiredSessionCookie());
    return response;
  }
}
