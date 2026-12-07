import type { Sql } from "postgres";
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
  /** 10 "Ask the Data" requests per user per minute (`SPEC.md` §7). */
  askPerUser: { maxHits: 10, windowSeconds: 60 },
} as const satisfies Record<string, RateLimitPolicy>;

export interface RateLimitResult {
  readonly allowed: boolean;
  readonly hitCount: number;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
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
  hit_count: number;
  retry_after_seconds: number;
}

/**
 * Atomically increments a rate-limit bucket inside PostgreSQL using a single UPSERT.
 * Safe across concurrent requests and multiple application instances.
 */
export async function consumeRateLimit(
  bucketKey: string,
  policy: RateLimitPolicy,
  sql: Sql = getAccessSql(),
): Promise<RateLimitResult> {
  const rows = await sql<ConsumeRow[]>`
    INSERT INTO public.rate_buckets (bucket_key, window_start, window_seconds, hit_count, updated_at)
    VALUES (${bucketKey}, now(), ${policy.windowSeconds}, 1, now())
    ON CONFLICT (bucket_key) DO UPDATE
    SET
      hit_count = CASE
        WHEN public.rate_buckets.window_start + make_interval(secs => ${policy.windowSeconds}) <= now()
        THEN 1
        ELSE LEAST(public.rate_buckets.hit_count + 1, ${policy.maxHits + 1})
      END,
      window_start = CASE
        WHEN public.rate_buckets.window_start + make_interval(secs => ${policy.windowSeconds}) <= now()
        THEN now()
        ELSE public.rate_buckets.window_start
      END,
      window_seconds = ${policy.windowSeconds},
      updated_at = now()
    RETURNING
      hit_count,
      GREATEST(
        1,
        CEIL(EXTRACT(EPOCH FROM (window_start + make_interval(secs => window_seconds) - now())))
      )::int AS retry_after_seconds
  `;

  const row = rows[0];
  const hitCount = row?.hit_count ?? 1;
  const retryAfterSeconds = Math.max(1, row?.retry_after_seconds ?? policy.windowSeconds);
  const allowed = hitCount <= policy.maxHits;

  return {
    allowed,
    hitCount,
    remaining: Math.max(0, policy.maxHits - hitCount),
    retryAfterSeconds: allowed ? 0 : retryAfterSeconds,
  };
}

/**
 * Releases one reserved slot (e.g. after a successful login on a shared IP bucket,
 * or when a companion bucket rejected the request) without erasing prior failures.
 */
export async function releaseRateLimitHit(
  bucketKey: string,
  sql: Sql = getAccessSql(),
): Promise<void> {
  await sql`
    UPDATE public.rate_buckets
    SET hit_count = GREATEST(0, hit_count - 1), updated_at = now()
    WHERE bucket_key = ${bucketKey}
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
