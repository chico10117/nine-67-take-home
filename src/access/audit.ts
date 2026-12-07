import type { Sql } from "postgres";
import { getAccessSql } from "./db";

export type AuditOutcome = "ok" | "denied" | "error" | "rate_limited";

export type AuditEventType =
  | "auth.login.success"
  | "auth.login.failure"
  | "auth.login.rate_limited"
  | "auth.logout"
  | "access.denied"
  | "access.csrf_rejected"
  | "ask.query"
  | "ask.rate_limited"
  | "simulate.run";

/**
 * Strict allowlist of non-sensitive structured metadata keys allowed in `audit_logs.meta`.
 * Raw prompts, emails, passwords, cookies, tokens, IPs, and stack traces are NEVER written.
 */
const ALLOWED_META_KEYS = new Set<string>([
  "route",
  "reason",
  "bucket",
  "intent",
  "intentStatus",
  "parserSource",
  "sku",
  "supplierCode",
  "mode",
  "extraDelayDays",
  "matchCount",
  "cached",
  "groupBy",
  "toolCount",
  "usedSql",
]);

const MAX_META_STRING_LENGTH = 80;

export type SanitizedAuditMeta = Record<string, string | number | boolean | null>;

export function sanitizeAuditMeta(
  raw: Record<string, unknown> | undefined,
): SanitizedAuditMeta {
  const sanitized: SanitizedAuditMeta = {};
  if (!raw) {
    return sanitized;
  }

  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_META_KEYS.has(key)) {
      continue;
    }
    if (value === null || value === undefined) {
      sanitized[key] = null;
    } else if (typeof value === "boolean") {
      sanitized[key] = value;
    } else if (typeof value === "number") {
      if (Number.isFinite(value)) {
        sanitized[key] = value;
      }
    } else if (typeof value === "string") {
      // Strip control chars and truncate strictly so arbitrary text cannot slip into logs.
      const cleaned = value.replace(/[\r\n\t\0]/g, " ").trim().slice(0, MAX_META_STRING_LENGTH);
      sanitized[key] = cleaned;
    }
  }

  return sanitized;
}

export interface AuditEventInput {
  readonly requestId: string;
  readonly eventType: AuditEventType;
  readonly outcome: AuditOutcome;
  readonly tenantId?: string | null;
  readonly userId?: string | null;
  readonly httpStatus?: number | null;
  readonly latencyMs?: number | null;
  readonly meta?: Record<string, unknown>;
}

/**
 * Appends a sanitized audit row to `public.audit_logs`.
 * Designed for least-privilege runtime `INSERT`-only logging; fails softly without leaking secrets.
 */
export async function writeAuditEvent(
  event: AuditEventInput,
  sql: Sql = getAccessSql(),
): Promise<void> {
  const safeMeta = sanitizeAuditMeta(event.meta);
  const safeLatency =
    typeof event.latencyMs === "number" && Number.isFinite(event.latencyMs) && event.latencyMs >= 0
      ? Math.round(event.latencyMs)
      : null;
  const safeStatus =
    typeof event.httpStatus === "number" && Number.isInteger(event.httpStatus)
      ? event.httpStatus
      : null;

  try {
    await sql`
      INSERT INTO public.audit_logs (
        request_id,
        tenant_id,
        user_id,
        event_type,
        outcome,
        http_status,
        latency_ms,
        meta
      )
      VALUES (
        ${event.requestId.slice(0, 64)},
        ${event.tenantId ?? null},
        ${event.userId ?? null},
        ${event.eventType},
        ${event.outcome},
        ${safeStatus},
        ${safeLatency},
        ${JSON.stringify(safeMeta)}::jsonb
      )
    `;
  } catch {
    // Emit only opaque identifiers — never stack traces, SQL params, or secrets.
    console.warn(`[audit] failed to record event=${event.eventType} requestId=${event.requestId}`);
  }
}
