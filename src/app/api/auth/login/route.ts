import { LoginRequestSchema, type SessionUserDto } from "@/contracts";
import {
  buildSessionCookie,
  consumeRateLimit,
  createRequestId,
  extractClientIp,
  getAccessSql,
  hashBucketIdentifier,
  jsonError,
  jsonOk,
  RATE_LIMIT_POLICIES,
  readBoundedJsonBody,
  releaseRateLimitHit,
  resetRateLimit,
  signSessionToken,
  verifyDummyPassword,
  verifyPassword,
  verifySameOrigin,
  writeAuditEvent,
} from "@/access";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface LoginUserRow {
  id: string;
  tenant_id: string;
  tenant_name: string;
  email: string;
  display_name: string;
  password_hash: string;
  role: "demo_operator" | "admin";
  is_active: boolean;
  session_version: number;
}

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
      meta: { route: "/api/auth/login", reason: originCheck.reason },
    });
    return jsonError(403, "ORIGIN_DENIED", "Cross-origin requests are not permitted.", requestId);
  }

  const bodyResult = await readBoundedJsonBody(request, 4_096);
  if (!bodyResult.ok) {
    const status = bodyResult.reason === "too_large" ? 413 : 400;
    return jsonError(status, "INVALID_BODY", "Invalid login request payload.", requestId);
  }

  const parsed = LoginRequestSchema.safeParse(bodyResult.data);
  if (!parsed.success) {
    return jsonError(
      400,
      "VALIDATION_ERROR",
      "Please enter a valid email address and password.",
      requestId,
    );
  }

  const normalizedEmail = parsed.data.email.trim().toLowerCase();
  const password = parsed.data.password;
  const clientIp = extractClientIp(request);

  const accountBucket = hashBucketIdentifier("login:acct", normalizedEmail);
  const ipBucket = hashBucketIdentifier("login:ip", clientIp);

  try {
    const sql = getAccessSql();

    // Atomically reserve capacity in deterministic order (IP -> account) BEFORE running scrypt
    // so concurrent bursts cannot bypass either limit or deadlock/split the final slot.
    const ipLimit = await consumeRateLimit(ipBucket, RATE_LIMIT_POLICIES.loginFailureIp, sql);
    if (!ipLimit.allowed) {
      const retryAfterSeconds = Math.max(ipLimit.retryAfterSeconds, 1);
      await writeAuditEvent(
        {
          requestId,
          eventType: "auth.login.rate_limited",
          outcome: "rate_limited",
          httpStatus: 429,
          latencyMs: Date.now() - startedAt,
          meta: { route: "/api/auth/login", bucket: "ip" },
        },
        sql,
      );
      return jsonError(
        429,
        "RATE_LIMITED",
        "Too many failed sign-in attempts. Please wait and try again.",
        requestId,
        { retryAfterSeconds },
      );
    }

    const acctLimit = await consumeRateLimit(
      accountBucket,
      RATE_LIMIT_POLICIES.loginFailureAccount,
      sql,
    );
    if (!acctLimit.allowed) {
      // Refund the IP slot for the exact issuing window since the account bucket rejected this request.
      await releaseRateLimitHit(ipBucket, sql, ipLimit.windowStart);
      const retryAfterSeconds = Math.max(acctLimit.retryAfterSeconds, 1);
      await writeAuditEvent(
        {
          requestId,
          eventType: "auth.login.rate_limited",
          outcome: "rate_limited",
          httpStatus: 429,
          latencyMs: Date.now() - startedAt,
          meta: { route: "/api/auth/login", bucket: "account" },
        },
        sql,
      );
      return jsonError(
        429,
        "RATE_LIMITED",
        "Too many failed sign-in attempts. Please wait and try again.",
        requestId,
        { retryAfterSeconds },
      );
    }

    const rows = await sql<LoginUserRow[]>`
      SELECT
        u.id,
        u.tenant_id,
        t.name AS tenant_name,
        u.email,
        u.display_name,
        u.password_hash,
        u.role,
        u.is_active,
        u.session_version
      FROM public.users u
      INNER JOIN public.tenants t ON t.id = u.tenant_id
      WHERE lower(u.email) = ${normalizedEmail}
      LIMIT 1
    `;

    const user = rows[0];
    let passwordValid = false;
    if (user && user.is_active) {
      passwordValid = await verifyPassword(password, user.password_hash);
    } else {
      await verifyDummyPassword(password);
    }

    if (!user || !user.is_active || !passwordValid) {
      // Failure capacity was already atomically reserved prior to password verification.
      await writeAuditEvent(
        {
          requestId,
          tenantId: user?.tenant_id ?? null,
          userId: user?.id ?? null,
          eventType: "auth.login.failure",
          outcome: "denied",
          httpStatus: 401,
          latencyMs: Date.now() - startedAt,
          meta: {
            route: "/api/auth/login",
            reason: !user ? "unknown_account" : !user.is_active ? "inactive" : "bad_password",
          },
        },
        sql,
      );
      return jsonError(401, "INVALID_CREDENTIALS", "Invalid email or password.", requestId);
    }

    const { token, payload } = await signSessionToken({
      sub: user.id,
      tid: user.tenant_id,
      role: user.role,
      ver: user.session_version,
    });

    await Promise.all([
      resetRateLimit(accountBucket, sql),
      releaseRateLimitHit(ipBucket, sql, ipLimit.windowStart),
    ]);

    await writeAuditEvent(
      {
        requestId,
        tenantId: user.tenant_id,
        userId: user.id,
        eventType: "auth.login.success",
        outcome: "ok",
        httpStatus: 200,
        latencyMs: Date.now() - startedAt,
        meta: { route: "/api/auth/login" },
      },
      sql,
    );

    const sessionUser: SessionUserDto = {
      id: user.id,
      email: user.email,
      displayName: user.display_name,
      role: user.role,
      tenantId: user.tenant_id,
      tenantName: user.tenant_name,
      readOnly: user.role === "demo_operator",
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    };

    const response = jsonOk({ user: sessionUser }, 200, requestId);
    response.cookies.set(buildSessionCookie(token));
    return response;
  } catch {
    console.error(`[auth] login handler error requestId=${requestId}`);
    return jsonError(
      500,
      "INTERNAL_ERROR",
      "Unable to complete sign-in right now. Please try again.",
      requestId,
    );
  }
}
