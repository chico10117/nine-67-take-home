import { z } from "zod";

export const SESSION_COOKIE_NAME = "meridian_session" as const;
export const SESSION_TTL_SECONDS = 8 * 60 * 60; // 8 hours
const TOKEN_VERSION = "v1" as const;
const MIN_SECRET_LENGTH = 32;

export const SessionTokenPayloadSchema = z
  .object({
    sub: z.string().min(1).max(64),
    tid: z.string().min(1).max(64),
    role: z.enum(["demo_operator", "admin"]),
    ver: z.number().int().min(1),
    iat: z.number().int().min(1),
    exp: z.number().int().min(1),
  })
  .strict();

export type SessionTokenPayload = z.infer<typeof SessionTokenPayloadSchema>;

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    return null;
  }
  const padded = input.padEnd(input.length + ((4 - (input.length % 4)) % 4), "=");
  const base64 = padded.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

async function importHmacKey(secret: string): Promise<CryptoKey> {
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error("SESSION_SECRET must be at least 32 characters.");
  }
  return globalThis.crypto.subtle.importKey(
    "raw",
    textEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

export function getSessionSecret(): string {
  const secret = process.env.SESSION_SECRET ?? "";
  if (secret.length < MIN_SECRET_LENGTH) {
    throw new Error("SESSION_SECRET is missing or shorter than 32 characters.");
  }
  return secret;
}

/**
 * Edge- and Node-compatible HMAC-SHA256 signed session token (`v1.<payload>.<sig>`).
 */
export async function signSessionToken(
  input: Omit<SessionTokenPayload, "iat" | "exp">,
  options?: { secret?: string; nowSeconds?: number; ttlSeconds?: number },
): Promise<{ token: string; payload: SessionTokenPayload }> {
  const secret = options?.secret ?? getSessionSecret();
  const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
  const ttlSeconds = options?.ttlSeconds ?? SESSION_TTL_SECONDS;
  const payload = SessionTokenPayloadSchema.parse({
    ...input,
    iat: nowSeconds,
    exp: nowSeconds + ttlSeconds,
  });

  const payloadEncoded = bytesToBase64Url(textEncoder.encode(JSON.stringify(payload)));
  const signingInput = `${TOKEN_VERSION}.${payloadEncoded}`;
  const key = await importHmacKey(secret);
  const signatureBuffer = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(signingInput),
  );
  const signatureEncoded = bytesToBase64Url(new Uint8Array(signatureBuffer));
  return {
    token: `${signingInput}.${signatureEncoded}`,
    payload,
  };
}

/**
 * Verifies token format, HMAC-SHA256 signature, and expiry window.
 * Works identically in Next.js Edge middleware and Node.js route handlers.
 * Note: Node handlers MUST also check `users.session_version` and `users.is_active` via `requireSession()`.
 */
export async function verifySessionToken(
  token: string | null | undefined,
  options?: { secret?: string; nowSeconds?: number },
): Promise<SessionTokenPayload | null> {
  if (!token || token.length > 1024) {
    return null;
  }
  const secret = options?.secret ?? process.env.SESSION_SECRET ?? "";
  if (secret.length < MIN_SECRET_LENGTH) {
    return null;
  }

  const parts = token.split(".");
  if (parts.length !== 3) {
    return null;
  }
  const [version, payloadEncoded, signatureEncoded] = parts;
  if (version !== TOKEN_VERSION || !payloadEncoded || !signatureEncoded) {
    return null;
  }

  const providedSig = base64UrlToBytes(signatureEncoded);
  if (!providedSig || providedSig.length !== 32) {
    return null;
  }

  try {
    const key = await importHmacKey(secret);
    const signingInput = `${version}.${payloadEncoded}`;
    const expectedBuffer = await globalThis.crypto.subtle.sign(
      "HMAC",
      key,
      textEncoder.encode(signingInput),
    );
    const expectedSig = new Uint8Array(expectedBuffer);
    if (!constantTimeEqual(providedSig, expectedSig)) {
      return null;
    }

    const payloadBytes = base64UrlToBytes(payloadEncoded);
    if (!payloadBytes) {
      return null;
    }
    const parsedJson: unknown = JSON.parse(textDecoder.decode(payloadBytes));
    const parsed = SessionTokenPayloadSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return null;
    }

    const nowSeconds = options?.nowSeconds ?? Math.floor(Date.now() / 1000);
    // Reject expired tokens and tokens minted absurdly far in the future (>60s clock skew).
    if (parsed.data.exp <= nowSeconds || parsed.data.iat > nowSeconds + 60) {
      return null;
    }

    return parsed.data;
  } catch {
    return null;
  }
}

export function shouldUseSecureCookie(env: NodeJS.ProcessEnv = process.env): boolean {
  const override = env.COOKIE_SECURE?.trim().toLowerCase();
  if (override === "true" || override === "1") {
    return true;
  }
  if (override === "false" || override === "0") {
    return false;
  }
  return env.NODE_ENV === "production";
}

export interface CookieOptions {
  readonly name: string;
  readonly value: string;
  readonly httpOnly: true;
  readonly sameSite: "lax";
  readonly path: "/";
  readonly maxAge: number;
  readonly secure: boolean;
}

export function buildSessionCookie(
  token: string,
  options?: { maxAge?: number; secure?: boolean },
): CookieOptions {
  return {
    name: SESSION_COOKIE_NAME,
    value: token,
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: options?.maxAge ?? SESSION_TTL_SECONDS,
    secure: options?.secure ?? shouldUseSecureCookie(),
  };
}

export function buildExpiredSessionCookie(options?: { secure?: boolean }): CookieOptions {
  return {
    name: SESSION_COOKIE_NAME,
    value: "",
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 0,
    secure: options?.secure ?? shouldUseSecureCookie(),
  };
}
