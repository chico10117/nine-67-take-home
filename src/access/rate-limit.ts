import type { Sql } from "postgres";
import { ASK_RATE_LIMIT_PER_MINUTE } from "@/contracts/ask";
import { getAccessSql } from "./db";

export interface RateLimitPolicy {
  readonly maxHits: number;
  readonly windowSeconds: number;
}

export const RATE_LIMIT_POLICIES = {
  /** 5 failed login attempts per account per 15 minutes (`SPEC.md` §7). */
  loginFailureAccount: { maxHits: 5, windowSeconds: 15 * 60 },
  /** 5 failed login attempts per IP per 15 minutes (`SPEC.md` §7). */
  loginFailureIp: { maxHits: 5, windowSeconds: 15 * 60 },
  /** `ASK_RATE_LIMIT_PER_MINUTE` "Ask the Data" requests per user per minute, shared by `/api/ask` and `/api/ask/stream` (`SPEC.md` §7). */
  askPerUser: { maxHits: ASK_RATE_LIMIT_PER_MINUTE, windowSeconds: 60 },
} as const satisfies Record<string, RateLimitPolicy>;

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly hitCount: number;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
  readonly windowStart?: string;
}

interface BucketRow {
  hit_count: number;
  retry_after_seconds: number;
  is_expired: boolean;
}

/**
 * Checks whether a bucket has already reached `policy.maxHits` without incrementing it.
 * Used before verifying credentials on `/api/auth/login` so successful logins do not consume failure slots.
 */
export async function checkRateLimit(
  bucketKey: string,
  policy: RateLimitPolicy,
  sql: Sql = getAccessSql(),
): Promise<RateLimitResult> {
  const rows = await sql<BucketRow[]>`
    SELECT
      hit_count,
      (window_start + make_interval(secs => ${policy.windowSeconds}) <= now()) AS is_expired,
      GREATEST(
        1,
        CEIL(EXTRACT(EPOCH FROM (window_start + make_interval(secs => ${policy.windowSeconds}) - now())))
      )::int AS retry_after_seconds
    FROM public.rate_buckets
    WHERE bucket_key = ${bucketKey}
    LIMIT 1
  `;

  const row = rows[0];
  if (!row || row.is_expired) {
    return {
      allowed: true,
      hitCount: 0,
      remaining: policy.maxHits,
      retryAfterSeconds: 0,
    };
  }

  const allowed = row.hit_count < policy.maxHits;
  return {
    allowed,
    hitCount: row.hit_count,
    remaining: Math.max(0, policy.maxHits - row.hit_count),
    retryAfterSeconds: allowed ? 0 : Math.max(1, row.retry_after_seconds),
  };
}

interface ConsumeRow {
  allowed: boolean;
  hit_count: number;
  window_start: string;
  retry_after_seconds: number;
}

/**
 * Atomically reserves one rate-limit slot inside PostgreSQL without mutating `hit_count`
 * when the bucket is already full (so rejected 429s never distort subsequent refunds).
 */
export async function consumeRateLimit(
  bucketKey: string,
  policy: RateLimitPolicy,
  sql: Sql = getAccessSql(),
): Promise<RateLimitResult> {
  const rows = await sql<ConsumeRow[]>`
    WITH upsert AS (
      INSERT INTO public.rate_buckets (bucket_key, window_start, window_seconds, hit_count, updated_at)
      VALUES (${bucketKey}, now(), ${policy.windowSeconds}, 1, now())
      ON CONFLICT (bucket_key) DO UPDATE
      SET
        hit_count = CASE
          WHEN public.rate_buckets.window_start + make_interval(secs => ${policy.windowSeconds}) <= now()
          THEN 1
          ELSE public.rate_buckets.hit_count + 1
        END,
        window_start = CASE
          WHEN public.rate_buckets.window_start + make_interval(secs => ${policy.windowSeconds}) <= now()
          THEN now()
          ELSE public.rate_buckets.window_start
        END,
        window_seconds = ${policy.windowSeconds},
        updated_at = now()
      WHERE
        public.rate_buckets.window_start + make_interval(secs => ${policy.windowSeconds}) <= now()
        OR public.rate_buckets.hit_count < ${policy.maxHits}
      RETURNING
        true AS allowed,
        hit_count,
        window_start::text AS window_start,
        GREATEST(
          1,
          CEIL(EXTRACT(EPOCH FROM (window_start + make_interval(secs => window_seconds) - now())))
        )::int AS retry_after_seconds
    )
    SELECT allowed, hit_count, window_start, retry_after_seconds FROM upsert
    UNION ALL
    SELECT
      false AS allowed,
      b.hit_count,
      b.window_start::text AS window_start,
      GREATEST(
        1,
        CEIL(EXTRACT(EPOCH FROM (b.window_start + make_interval(secs => b.window_seconds) - now())))
      )::int AS retry_after_seconds
    FROM public.rate_buckets b
    WHERE b.bucket_key = ${bucketKey} AND NOT EXISTS (SELECT 1 FROM upsert)
    LIMIT 1
  `;

  const row = rows[0];
  const allowed = row?.allowed ?? false;
  const hitCount = row?.hit_count ?? policy.maxHits;
  const retryAfterSeconds = Math.max(1, row?.retry_after_seconds ?? policy.windowSeconds);

  return {
    allowed,
    hitCount,
    remaining: Math.max(0, policy.maxHits - hitCount),
    retryAfterSeconds: allowed ? 0 : retryAfterSeconds,
    ...(row?.window_start ? { windowStart: row.window_start } : {}),
  };
}

/**
 * Releases one reserved slot from the issuing window (e.g. after a successful login on a
 * shared IP bucket, or when a companion bucket rejected the request) without erasing prior failures.
 */
export async function releaseRateLimitHit(
  bucketKey: string,
  sql: Sql = getAccessSql(),
  windowStart?: string,
): Promise<void> {
  // Compare as exact microsecond text so client-side JS Date parsing never truncates sub-ms precision.
  await sql`
    UPDATE public.rate_buckets
    SET hit_count = GREATEST(0, hit_count - 1), updated_at = now()
    WHERE bucket_key = ${bucketKey}
      AND (${windowStart ?? null}::text IS NULL OR window_start::text = ${windowStart ?? null}::text)
  `;
}

/**
 * Clears a failure counter upon successful authentication without requiring DELETE privileges.
 */
export async function resetRateLimit(
  bucketKey: string,
  sql: Sql = getAccessSql(),
): Promise<void> {
  await sql`
    UPDATE public.rate_buckets
    SET hit_count = 0, updated_at = now()
    WHERE bucket_key = ${bucketKey}
  `;
}
