import { type NextRequest, NextResponse } from "next/server";
import { sanitizeNextPath } from "@/access/csrf";
import { SESSION_COOKIE_NAME, verifySessionToken } from "@/access/session";

const PUBLIC_PATHS = new Set<string>(["/login", "/api/health", "/api/auth/login"]);

function isStaticAsset(pathname: string): boolean {
  return (
    pathname.startsWith("/_next/") ||
    pathname === "/favicon.ico" ||
    pathname === "/robots.txt" ||
    pathname === "/sitemap.xml"
  );
}

function resolveRedirectOrigin(request: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      const isLoopback =
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]";
      if (process.env.NODE_ENV === "production" && !isLoopback && (parsed.protocol === "https:" || parsed.protocol === "http:")) {
        return parsed.origin;
      }
    } catch {
      // Fall through to validated request host.
    }
  }

  const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim();
  const proto =
    forwardedProto === "https" || forwardedProto === "http"
      ? forwardedProto
      : request.nextUrl.protocol.replace(/:$/, "");
  const host =
    request.headers.get("x-forwarded-host")?.split(",")[0]?.trim() ||
    request.headers.get("host")?.trim();
  if (host && !/[\s/\\@]/.test(host)) {
    try {
      return new URL(`${proto}://${host}`).origin;
    } catch {
      // Fall back to Next's request origin.
    }
  }
  return request.nextUrl.origin;
}

export async function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  if (isStaticAsset(pathname) || PUBLIC_PATHS.has(pathname)) {
    return NextResponse.next();
  }

  const token = request.cookies.get(SESSION_COOKIE_NAME)?.value;
  const payload = await verifySessionToken(token);

  if (payload) {
    return NextResponse.next();
  }

  if (pathname.startsWith("/api/")) {
    return NextResponse.json(
      {
        error: "Authentication required.",
        code: "UNAUTHORIZED",
        requestId: "req_mw_unauth",
      },
      {
        status: 401,
        headers: {
          "Cache-Control": "private, no-store, max-age=0",
          Pragma: "no-cache",
          Vary: "Cookie",
        },
      },
    );
  }

  const safeNext = sanitizeNextPath(`${pathname}${search}`);
  const relativeTarget =
    safeNext !== "/" ? `/login?next=${encodeURIComponent(safeNext)}` : "/login";
  const loginUrl = new URL(relativeTarget, resolveRedirectOrigin(request));

  const response = NextResponse.redirect(loginUrl);
  response.headers.set("Cache-Control", "private, no-store, max-age=0");
  response.headers.set("Pragma", "no-cache");
  response.headers.set("Vary", "Cookie");
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico).*)"],
};
