import type { ParsedAskIntent } from "@/contracts/ask";

/** Bump when intent rules change so stale parses cannot be reused. */
export const PARSER_VERSION = "ask-intent-v2";

const MAX_ENTRIES = 200;
const TTL_MS = 30 * 60 * 1000;

interface CacheEntry {
  readonly intent: ParsedAskIntent;
  readonly expiresAt: number;
}

const entries = new Map<string, CacheEntry>();

/** Lowercase, trim, collapse whitespace, strip trailing question marks. */
export function normalizeQuestionKey(question: string): string {
  return question.toLowerCase().trim().replace(/\s+/g, " ").replace(/\?+$/g, "").trim();
}

export function intentCacheKey(tenantId: string, model: string, question: string): string {
  return JSON.stringify([tenantId, model, PARSER_VERSION, normalizeQuestionKey(question)]);
}

export function getCachedIntent(tenantId: string, model: string, question: string, now = Date.now()): ParsedAskIntent | null {
  const key = intentCacheKey(tenantId, model, question);
  const entry = entries.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    entries.delete(key);
    return null;
  }
  entries.delete(key);
  entries.set(key, entry);
  return structuredClone(entry.intent);
}

export function setCachedIntent(tenantId: string, model: string, question: string, intent: ParsedAskIntent, now = Date.now()): void {
  const key = intentCacheKey(tenantId, model, question);
  if (entries.has(key)) entries.delete(key);
  entries.set(key, { intent: structuredClone(intent), expiresAt: now + TTL_MS });
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

export function clearIntentCache(): void {
  entries.clear();
}
