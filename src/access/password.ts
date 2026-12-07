import crypto from "node:crypto";
import { promisify } from "node:util";

const scryptAsync = promisify(crypto.scrypt);

export const SCRYPT_PARAMS = {
  N: 16384,
  r: 8,
  p: 1,
  saltBytes: 16,
  keyLength: 64,
} as const;

const HASH_PATTERN = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([0-9a-f]{32})\$([0-9a-f]{128})$/i;

// Precomputed valid-format dummy hash so non-existent email lookups pay identical scrypt cost.
const DUMMY_SALT = Buffer.from("00112233445566778899aabbccddeeff", "hex");
const DUMMY_DERIVED_HEX = "0".repeat(128);
const DUMMY_HASH = `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${DUMMY_SALT.toString("hex")}$${DUMMY_DERIVED_HEX}`;

function deriveKey(
  password: string,
  salt: Buffer,
  keyLength: number,
  N: number,
  r: number,
  p: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // Allow 256 * N * r memory headroom while keeping bounds safe against tampered DB strings.
    const maxmem = Math.max(32 * 1024 * 1024, 256 * N * r);
    crypto.scrypt(password, salt, keyLength, { N, r, p, maxmem }, (err, derived) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derived);
    });
  });
}

/**
 * Hashes a plaintext password using Node `crypto.scrypt` with a 16-byte random salt.
 * Output format: `scrypt$16384$8$1$<saltHex32>$<hashHex128>`.
 */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(SCRYPT_PARAMS.saltBytes);
  const derived = await deriveKey(
    password,
    salt,
    SCRYPT_PARAMS.keyLength,
    SCRYPT_PARAMS.N,
    SCRYPT_PARAMS.r,
    SCRYPT_PARAMS.p,
  );
  return `scrypt$${SCRYPT_PARAMS.N}$${SCRYPT_PARAMS.r}$${SCRYPT_PARAMS.p}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

export function isValidPasswordHashFormat(storedHash: string): boolean {
  return HASH_PATTERN.test(storedHash);
}

/**
 * Constant-time verification of a candidate password against a stored `scrypt$...` hash.
 * Always executes scrypt even when the hash is null/malformed to avoid timing side-channels.
 */
export async function verifyPassword(
  password: string,
  storedHash: string | null | undefined,
): Promise<boolean> {
  const match = typeof storedHash === "string" ? HASH_PATTERN.exec(storedHash) : null;
  if (!match) {
    await scryptAsync(password, DUMMY_SALT, SCRYPT_PARAMS.keyLength);
    return false;
  }

  const N = Number(match[1]);
  const r = Number(match[2]);
  const p = Number(match[3]);
  const saltHex = match[4];
  const expectedHex = match[5];

  if (
    !saltHex ||
    !expectedHex ||
    !Number.isInteger(N) ||
    !Number.isInteger(r) ||
    !Number.isInteger(p) ||
    N < 1024 ||
    N > 131072 ||
    (N & (N - 1)) !== 0 ||
    r < 1 ||
    r > 32 ||
    p < 1 ||
    p > 8
  ) {
    await scryptAsync(password, DUMMY_SALT, SCRYPT_PARAMS.keyLength);
    return false;
  }

  const salt = Buffer.from(saltHex, "hex");
  const expected = Buffer.from(expectedHex, "hex");
  const actual = await deriveKey(password, salt, expected.length, N, r, p);

  if (actual.length !== expected.length) {
    return false;
  }
  return crypto.timingSafeEqual(actual, expected);
}

export async function verifyDummyPassword(password: string): Promise<void> {
  await verifyPassword(password, DUMMY_HASH);
}
