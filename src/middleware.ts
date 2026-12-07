import { type NextRequest, NextResponse } from "next/server";
import { sanitizeNextPath } from "@/access/csrf";
import { SESSION_COOKIE_NAME, verifySessionToken } from "@/access/session";

const PUBLIC_PATHS = new Set<string>(["/login", "/api/health", "/api/auth/login"]);

function isStaticAsset(pathname: string): boolean {
  return (
    pathname.startsWith("/_next/") ||
    pathname === "/favicon.ico" ||
    pathname === "/icon.svg" ||
    pathname === "/robots.txt" ||
    pathname === "/sitemap.xml"
  );
}

function resolveConfiguredProdOrigin(): string | null {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (!configured || process.env.NODE_ENV !== "production") {
    return null;
  }
  try {
    const parsed = new URL(configured);
    const isLoopback =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]";
    if (!isLoopback && (parsed.protocol === "https:" || parsed.protocol === "http:")) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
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

  // Next.js Edge Middleware mandates absolute redirect URLs (`new URL(...)`) and strips the
  // origin to emit a relative `Location: /login` when it matches the active server origin.
  // In production with a non-loopback `NEXT_PUBLIC_APP_URL`, lock redirects to that explicit origin.
  const configuredOrigin = resolveConfiguredProdOrigin();
  const baseOrigin = configuredOrigin ?? request.nextUrl.origin;
  const loginUrl = new URL(relativeTarget, baseOrigin);

  const response = NextResponse.redirect(loginUrl);
  response.headers.set("Cache-Control", "private, no-store, max-age=0");
  response.headers.set("Pragma", "no-cache");
  response.headers.set("Vary", "Cookie");
  return response;
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg).*)"],
};
