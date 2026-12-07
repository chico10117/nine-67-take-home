import { cookies } from "next/headers";
import type { NextResponse } from "next/server";
import type { Sql } from "postgres";
import type { ApiErrorDto, SessionUserDto } from "@/contracts";
import { getAccessSql } from "./db";
import { createRequestId, jsonError } from "./http";
import {
  buildExpiredSessionCookie,
  SESSION_COOKIE_NAME,
  verifySessionToken,
} from "./session";

export interface VerifiedSession {
  readonly user: SessionUserDto;
  readonly tenantId: string;
  readonly userId: string;
  readonly sessionVersion: number;
  readonly requestId: string;
}

interface SessionUserRow {
  id: string;
  tenant_id: string;
  tenant_name: string;
  email: string;
  display_name: string;
  role: "demo_operator" | "admin";
  is_active: boolean;
  session_version: number;
}

function parseCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) {
    return null;
  }
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const eqIndex = pair.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = pair.slice(0, eqIndex).trim();
    if (key === name) {
      const rawValue = pair.slice(eqIndex + 1).trim();
      try {
        return decodeURIComponent(rawValue);
      } catch {
        return rawValue;
      }
    }
  }
  return null;
}

/**
 * Verifies a raw session cookie token against both HMAC signature/expiry AND PostgreSQL
 * (`users.is_active` and `users.session_version`). Never trusts client-supplied tenant IDs.
 */
export async function resolveSessionFromToken(
  token: string | null | undefined,
  sql: Sql = getAccessSql(),
): Promise<{ user: SessionUserDto; sessionVersion: number } | null> {
  const payload = await verifySessionToken(token);
  if (!payload) {
    return null;
  }

  const rows = await sql<SessionUserRow[]>`
    SELECT
      u.id,
      u.tenant_id,
      t.name AS tenant_name,
      u.email,
      u.display_name,
      u.role,
      u.is_active,
      u.session_version
    FROM public.users u
    INNER JOIN public.tenants t ON t.id = u.tenant_id
    WHERE u.id = ${payload.sub}
      AND u.tenant_id = ${payload.tid}
    LIMIT 1
  `;

  const row = rows[0];
  if (!row || !row.is_active || row.session_version !== payload.ver) {
    return null;
  }

  return {
    sessionVersion: row.session_version,
    user: {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      role: row.role,
      tenantId: row.tenant_id,
      tenantName: row.tenant_name,
      readOnly: row.role === "demo_operator",
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    },
  };
}

export type RequireSessionResult =
  | { readonly ok: true; readonly session: VerifiedSession }
  | { readonly ok: false; readonly response: NextResponse<ApiErrorDto>; readonly requestId: string };

/**
 * Independent server-side session guard for every protected Route Handler.
 * Always verifies DB `session_version` and emits `Cache-Control: private, no-store` on failure.
 */
export async function requireSession(
  request?: Request,
  options?: { requestId?: string; sql?: Sql },
): Promise<RequireSessionResult> {
  const requestId = options?.requestId ?? createRequestId();
  let token: string | null = null;

  if (request) {
    token = parseCookieValue(request.headers.get("cookie"), SESSION_COOKIE_NAME);
  } else {
    const store = await cookies();
    token = store.get(SESSION_COOKIE_NAME)?.value ?? null;
  }

  if (!token) {
    return {
      ok: false,
      requestId,
      response: jsonError(401, "UNAUTHORIZED", "Authentication required.", requestId),
    };
  }

  try {
    const resolved = await resolveSessionFromToken(token, options?.sql ?? getAccessSql());
    if (!resolved) {
      const response = jsonError(
        401,
        "SESSION_INVALID",
        "Your session has expired or been revoked. Please sign in again.",
        requestId,
      );
      response.cookies.set(buildExpiredSessionCookie());
      return { ok: false, requestId, response };
    }

    return {
      ok: true,
      session: {
        user: resolved.user,
        tenantId: resolved.user.tenantId,
        userId: resolved.user.id,
        sessionVersion: resolved.sessionVersion,
        requestId,
      },
    };
  } catch {
    return {
      ok: false,
      requestId,
      response: jsonError(
        503,
        "AUTH_UNAVAILABLE",
        "Unable to verify session right now. Please try again.",
        requestId,
      ),
    };
  }
}

/**
 * Helper for Server Components checking authentication independently of `middleware.ts`.
 */
export async function getServerSession(): Promise<SessionUserDto | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE_NAME)?.value;
  if (!token) {
    return null;
  }
  try {
    const resolved = await resolveSessionFromToken(token);
    return resolved?.user ?? null;
  } catch {
    return null;
  }
}

/**
 * Revokes all active sessions for a user via the least-privilege `SECURITY DEFINER` function.
 */
export async function revokeUserSessions(
  userId: string,
  tenantId: string,
  sql: Sql = getAccessSql(),
): Promise<number | null> {
  const rows = await sql<{ revoke_user_sessions: number | null }[]>`
    SELECT public.revoke_user_sessions(${userId}::uuid, ${tenantId}::uuid) AS revoke_user_sessions
  `;
  return rows[0]?.revoke_user_sessions ?? null;
}
