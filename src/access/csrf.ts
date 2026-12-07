/**
 * Same-origin CSRF guard for state-changing HTTP handlers (`POST`, `PUT`, `PATCH`, `DELETE`).
 * Validates the `Origin` header strictly against configured `NEXT_PUBLIC_APP_URL` and the
 * incoming request host/forwarded host.
 */

function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function collectAllowedOrigins(request: Request, env: NodeJS.ProcessEnv = process.env): Set<string> {
  const allowed = new Set<string>();

  const configuredAppUrl = env.NEXT_PUBLIC_APP_URL?.trim();
  if (configuredAppUrl) {
    const normalized = normalizeOrigin(configuredAppUrl);
    if (normalized) {
      allowed.add(normalized);
    }
  }

  const requestUrlOrigin = normalizeOrigin(request.url);
  if (requestUrlOrigin) {
    allowed.add(requestUrlOrigin);
  }

  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const host = request.headers.get("host")?.trim();
  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto =
    forwardedProto === "https" || forwardedProto === "http"
      ? forwardedProto
      : requestUrlOrigin?.startsWith("https:")
        ? "https"
        : "http";

  for (const candidateHost of [forwardedHost, host]) {
    if (!candidateHost || /[\s/\\@]/.test(candidateHost)) {
      continue;
    }
    const normalized = normalizeOrigin(`${proto}://${candidateHost}`);
    if (normalized) {
      allowed.add(normalized);
    }
  }

  return allowed;
}

export interface OriginCheckResult {
  readonly ok: boolean;
  readonly reason: string | null;
}

export function verifySameOrigin(
  request: Request,
  env: NodeJS.ProcessEnv = process.env,
): OriginCheckResult {
  const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return { ok: false, reason: "cross_site_fetch_metadata" };
  }

  const originHeader = request.headers.get("origin")?.trim();
  if (!originHeader) {
    return { ok: false, reason: "missing_origin" };
  }

  const normalizedOrigin = normalizeOrigin(originHeader);
  if (!normalizedOrigin) {
    return { ok: false, reason: "invalid_origin" };
  }

  const allowed = collectAllowedOrigins(request, env);
  if (!allowed.has(normalizedOrigin)) {
    return { ok: false, reason: "origin_mismatch" };
  }

  return { ok: true, reason: null };
}

/**
 * Prevents open redirects when returning from `/login?next=...`.
 * Only allows single-slash relative application paths.
 */
export function sanitizeNextPath(raw: string | null | undefined): string {
  if (!raw) {
    return "/";
  }
  const trimmed = raw.trim();
  if (
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/\\") ||
    /[\r\n\0]/.test(trimmed) ||
    trimmed.startsWith("/login")
  ) {
    return "/";
  }
  try {
    const check = new URL(trimmed, "http://localhost");
    if (check.origin !== "http://localhost") {
      return "/";
    }
    return `${check.pathname}${check.search}`;
  } catch {
    return "/";
  }
}
