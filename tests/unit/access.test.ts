import { describe, expect, it } from "vitest";
import { sanitizeAuditMeta } from "@/access/audit";
import { sanitizeNextPath, verifySameOrigin } from "@/access/csrf";
import { readBoundedJsonBody } from "@/access/http";
import { RATE_LIMIT_POLICIES } from "@/access/rate-limit";
import {
  hashPassword,
  isValidPasswordHashFormat,
  verifyPassword,
} from "@/access/password";
import {
  buildExpiredSessionCookie,
  buildSessionCookie,
  shouldUseSecureCookie,
  signSessionToken,
  verifySessionToken,
} from "@/access/session";

const TEST_SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("password hashing (scrypt)", () => {
  it("produces canonical scrypt$16384$8$1$<saltHex32>$<hashHex128> hashes and verifies matches", async () => {
    const hash = await hashPassword("Correct-Horse-Battery-99!");
    expect(isValidPasswordHashFormat(hash)).toBe(true);
    expect(hash.startsWith("scrypt$16384$8$1$")).toBe(true);
    expect(await verifyPassword("Correct-Horse-Battery-99!", hash)).toBe(true);
    expect(await verifyPassword("Wrong-Password-99!", hash)).toBe(false);
  });

  it("uses unique random salts per invocation and safely rejects malformed hashes", async () => {
    const hashA = await hashPassword("SamePassword123!");
    const hashB = await hashPassword("SamePassword123!");
    expect(hashA).not.toBe(hashB);
    expect(await verifyPassword("SamePassword123!", "not-a-valid-hash")).toBe(false);
    expect(await verifyPassword("SamePassword123!", null)).toBe(false);
    expect(await verifyPassword("SamePassword123!", "scrypt$999$8$1$" + "a".repeat(32) + "$" + "b".repeat(128))).toBe(false);
  });
});

describe("signed session tokens (HMAC-SHA256)", () => {
  it("signs and verifies valid payloads and rejects tampered tokens", async () => {
    const now = 1_796_646_000;
    const { token, payload } = await signSessionToken(
      {
        sub: "user-123",
        tid: "tenant-456",
        role: "demo_operator",
        ver: 2,
      },
      { secret: TEST_SECRET, nowSeconds: now, ttlSeconds: 28_800 },
    );

    expect(payload.exp).toBe(now + 28_800);
    const verified = await verifySessionToken(token, { secret: TEST_SECRET, nowSeconds: now + 60 });
    expect(verified).toEqual(payload);

    // Tamper signature byte
    const tamperedSig = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect(await verifySessionToken(tamperedSig, { secret: TEST_SECRET, nowSeconds: now + 60 })).toBeNull();

    // Tamper payload (role escalation attempt)
    const parts = token.split(".");
    const escalated = Buffer.from(JSON.stringify({ ...payload, role: "admin" })).toString("base64url");
    expect(
      await verifySessionToken(`${parts[0]}.${escalated}.${parts[2]}`, {
        secret: TEST_SECRET,
        nowSeconds: now + 60,
      }),
    ).toBeNull();

    // Wrong secret
    expect(
      await verifySessionToken(token, {
        secret: "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
        nowSeconds: now + 60,
      }),
    ).toBeNull();
  });

  it("rejects expired tokens and emits hardened cookie flags", async () => {
    const now = 1_796_646_000;
    const { token } = await signSessionToken(
      { sub: "u1", tid: "t1", role: "demo_operator", ver: 1 },
      { secret: TEST_SECRET, nowSeconds: now, ttlSeconds: 10 },
    );

    expect(await verifySessionToken(token, { secret: TEST_SECRET, nowSeconds: now + 10 })).toBeNull();
    expect(await verifySessionToken(token, { secret: TEST_SECRET, nowSeconds: now - 120 })).toBeNull();

    const cookie = buildSessionCookie(token, { secure: true });
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.sameSite).toBe("lax");
    expect(cookie.path).toBe("/");
    expect(cookie.secure).toBe(true);
    expect(cookie.maxAge).toBe(28_800);

    const expired = buildExpiredSessionCookie({ secure: true });
    expect(expired.maxAge).toBe(0);
    expect(expired.value).toBe("");

    expect(shouldUseSecureCookie({ NODE_ENV: "production" })).toBe(true);
    expect(shouldUseSecureCookie({ NODE_ENV: "production", COOKIE_SECURE: "false" })).toBe(false);
    expect(shouldUseSecureCookie({ NODE_ENV: "development", COOKIE_SECURE: "true" })).toBe(true);
    expect(shouldUseSecureCookie({ NODE_ENV: "development" })).toBe(false);
  });
});

describe("CSRF same-origin & open-redirect protection", () => {
  it("allows matching origins and rejects missing, malformed, or cross-site origins", () => {
    const env = { NODE_ENV: "test", NEXT_PUBLIC_APP_URL: "https://meridian.example.com" } as unknown as NodeJS.ProcessEnv;

    const okLocal = new Request("http://localhost:3000/api/auth/login", {
      method: "POST",
      headers: { host: "localhost:3000", origin: "http://localhost:3000" },
    });
    expect(verifySameOrigin(okLocal, env).ok).toBe(true);

    const okProd = new Request("http://127.0.0.1:3000/api/ask", {
      method: "POST",
      headers: {
        "x-forwarded-host": "meridian.example.com",
        "x-forwarded-proto": "https",
        origin: "https://meridian.example.com",
      },
    });
    expect(verifySameOrigin(okProd, env).ok).toBe(true);

    const missing = new Request("http://localhost:3000/api/ask", { method: "POST" });
    expect(verifySameOrigin(missing, env)).toEqual({ ok: false, reason: "missing_origin" });

    const evil = new Request("http://localhost:3000/api/ask", {
      method: "POST",
      headers: { host: "localhost:3000", origin: "https://evil.attacker.test" },
    });
    expect(verifySameOrigin(evil, env)).toEqual({ ok: false, reason: "origin_mismatch" });

    const crossSiteMeta = new Request("http://localhost:3000/api/ask", {
      method: "POST",
      headers: { origin: "http://localhost:3000", "sec-fetch-site": "cross-site" },
    });
    expect(verifySameOrigin(crossSiteMeta, env)).toEqual({
      ok: false,
      reason: "cross_site_fetch_metadata",
    });
  });

  it("sanitizes post-login redirect paths against open redirects", () => {
    expect(sanitizeNextPath("/suppliers")).toBe("/suppliers");
    expect(sanitizeNextPath("/skus/SKU-DTC-HERO?tab=table")).toBe("/skus/SKU-DTC-HERO?tab=table");
    expect(sanitizeNextPath("https://evil.test")).toBe("/");
    expect(sanitizeNextPath("//evil.test/phish")).toBe("/");
    expect(sanitizeNextPath("/\\evil.test")).toBe("/");
    expect(sanitizeNextPath("/login?next=/")).toBe("/");
    expect(sanitizeNextPath("/a/..//evil.test")).toBe("/");
    expect(sanitizeNextPath("/a/../login?next=/")).toBe("/");
    expect(sanitizeNextPath("/./suppliers")).toBe("/suppliers");
    expect(sanitizeNextPath(null)).toBe("/");
  });

  it("enforces explicit origin allowlist in production with non-loopback app URL", () => {
    const prodEnv = {
      NODE_ENV: "production",
      NEXT_PUBLIC_APP_URL: "https://meridian.example.com",
    } as unknown as NodeJS.ProcessEnv;

    const spoofed = new Request("http://127.0.0.1:3000/api/ask", {
      method: "POST",
      headers: {
        host: "evil.attacker.test",
        "x-forwarded-host": "evil.attacker.test",
        "x-forwarded-proto": "https",
        origin: "https://evil.attacker.test",
      },
    });
    expect(verifySameOrigin(spoofed, prodEnv)).toEqual({ ok: false, reason: "origin_mismatch" });

    const valid = new Request("http://127.0.0.1:3000/api/ask", {
      method: "POST",
      headers: {
        host: "127.0.0.1:3000",
        origin: "https://meridian.example.com",
      },
    });
    expect(verifySameOrigin(valid, prodEnv)).toEqual({ ok: true, reason: null });
  });
});

describe("bounded JSON reader & rate-limit policy alignment", () => {
  it("cancels and rejects lengthless streaming bodies that exceed maxBytes", async () => {
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(64).fill(97)); // 'a'
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request("http://localhost:3000/api/auth/login", {
      method: "POST",
      body: stream,
      duplex: "half",
    } as RequestInit);

    const res = await readBoundedJsonBody(req, 128);
    expect(res).toEqual({ ok: false, reason: "too_large" });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThanOrEqual(4);
  });

  it("aligns login account and IP failure policies with SPEC.md (5 per 15m)", () => {
    expect(RATE_LIMIT_POLICIES.loginFailureAccount).toEqual({ maxHits: 5, windowSeconds: 900 });
    expect(RATE_LIMIT_POLICIES.loginFailureIp).toEqual({ maxHits: 5, windowSeconds: 900 });
    expect(RATE_LIMIT_POLICIES.askPerUser).toEqual({ maxHits: 30, windowSeconds: 60 });
  });
});

describe("audit metadata sanitization", () => {
  it("strips raw prompts, passwords, tokens, emails, and truncates long values", () => {
    const cleaned = sanitizeAuditMeta({
      route: "/api/ask",
      intent: "stockouts",
      parserSource: "local_rule",
      matchCount: 22,
      cached: false,
      prompt: "SECRET USER PROMPT TEXT",
      question: "Which products will run out?",
      password: "super-secret-password",
      token: "v1.abc.def",
      cookie: "meridian_session=xyz",
      email: "ops.lead@meridiangoods.example",
      sku: "A".repeat(120),
    });

    expect(cleaned).toEqual({
      route: "/api/ask",
      intent: "stockouts",
      parserSource: "local_rule",
      matchCount: 22,
      cached: false,
      sku: "A".repeat(80),
    });
  });
});
