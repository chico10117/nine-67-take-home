import crypto from "node:crypto";
import { NextResponse } from "next/server";
import type { ApiErrorDto } from "@/contracts";

export const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  Pragma: "no-cache",
  Vary: "Cookie",
} as const;

export function createRequestId(): string {
  return `req_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function applyNoStoreHeaders(response: NextResponse): NextResponse {
  response.headers.set("Cache-Control", NO_STORE_HEADERS["Cache-Control"]);
  response.headers.set("Pragma", NO_STORE_HEADERS.Pragma);
  response.headers.set("Vary", NO_STORE_HEADERS.Vary);
  return response;
}

export function jsonOk<T>(data: T, status = 200, requestId?: string): NextResponse<T> {
  const response = NextResponse.json(data, { status });
  applyNoStoreHeaders(response);
  if (requestId) {
    response.headers.set("X-Request-Id", requestId);
  }
  return response;
}

export function jsonError(
  status: number,
  code: string,
  error: string,
  requestId: string,
  options?: { retryAfterSeconds?: number },
): NextResponse<ApiErrorDto> {
  const body: ApiErrorDto =
    options?.retryAfterSeconds !== undefined
      ? { error, code, requestId, retryAfterSeconds: options.retryAfterSeconds }
      : { error, code, requestId };
  const response = NextResponse.json(body, { status });
  applyNoStoreHeaders(response);
  response.headers.set("X-Request-Id", requestId);
  if (options?.retryAfterSeconds !== undefined) {
    response.headers.set("Retry-After", String(Math.max(1, Math.ceil(options.retryAfterSeconds))));
  }
  return response;
}

export function extractClientIp(request: Request): string {
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first && first.length <= 64) {
      return first;
    }
  }
  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp && realIp.length <= 64) {
    return realIp;
  }
  return "127.0.0.1";
}

/**
 * Produces a non-reversible keyed digest for rate-limit buckets so raw IPs and emails
 * are never stored in `rate_buckets`.
 */
export function hashBucketIdentifier(namespace: string, rawValue: string): string {
  const key = process.env.SESSION_SECRET ?? "fallback-bucket-hmac-key";
  const digest = crypto
    .createHmac("sha256", key)
    .update(`${namespace}:${rawValue.trim().toLowerCase()}`)
    .digest("hex")
    .slice(0, 32);
  return `${namespace}:${digest}`;
}

export async function readBoundedJsonBody(
  request: Request,
  maxBytes = 16_384,
): Promise<{ ok: true; data: unknown } | { ok: false; reason: "too_large" | "invalid_json" }> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }
  try {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
    if (text.trim().length === 0) {
      return { ok: false, reason: "invalid_json" };
    }
    const parsed: unknown = JSON.parse(text);
    return { ok: true, data: parsed };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}
