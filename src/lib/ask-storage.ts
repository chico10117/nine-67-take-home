import { z } from "zod";
import { ASK_QUESTION_MAX_CHARS, AskResponseDtoSchema, type AskResponseDto } from "@/contracts";

const LEGACY_SESSION_PREFIX = "meridian.ask.thread.v1:";
const STORAGE_PREFIX = "meridian.ask.history.v2:";
export const MAX_CONVERSATIONS = 20;
export const MAX_TURNS_PER_CONVERSATION = 12;
const MAX_TITLE_CHARS = 120;

const StoredTurnSchema = z
  .object({
    id: z.number().int().positive(),
    question: z.string().min(1).max(ASK_QUESTION_MAX_CHARS),
    response: AskResponseDtoSchema,
  })
  .strict();

const StoredConversationSchema = z
  .object({
    id: z.string().min(1).max(80),
    title: z.string().min(1).max(MAX_TITLE_CHARS),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    turns: z.array(StoredTurnSchema).min(1).max(MAX_TURNS_PER_CONVERSATION),
  })
  .strict();

const StoredHistorySchema = z
  .object({
    activeId: z.string().min(1).max(80).nullable(),
    conversations: z.array(StoredConversationSchema).max(MAX_CONVERSATIONS),
  })
  .strict();

export interface StoredAskTurn {
  readonly id: number;
  readonly question: string;
  readonly response: AskResponseDto;
}

export interface StoredAskConversation {
  readonly id: string;
  readonly title: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly turns: readonly StoredAskTurn[];
}

export interface StoredAskHistory {
  readonly activeId: string | null;
  readonly conversations: readonly StoredAskConversation[];
}

const EMPTY_HISTORY: StoredAskHistory = { activeId: null, conversations: [] };

function keyFor(userId: string): string {
  return `${STORAGE_PREFIX}${userId}`;
}

export function createConversationId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `conv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function makeConversationTitle(question: string): string {
  const clean = question.replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_TITLE_CHARS) return clean || "Untitled question";
  return `${clean.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…`;
}

function normalizeConversations(conversations: readonly StoredAskConversation[]): StoredAskConversation[] {
  return conversations
    .filter((c) => c.turns.length > 0)
    .map((c) => ({
      id: c.id,
      title: makeConversationTitle(c.title || c.turns[0]?.question || "Untitled question"),
      createdAt: Math.max(0, Math.trunc(c.createdAt)),
      updatedAt: Math.max(0, Math.trunc(c.updatedAt)),
      turns: c.turns.slice(-MAX_TURNS_PER_CONVERSATION),
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_CONVERSATIONS);
}

/** Keeps every conversation and turn that still validates; drops only the invalid ones. */
function salvageHistory(value: unknown): StoredAskHistory {
  if (typeof value !== "object" || value === null) return EMPTY_HISTORY;
  const record = value as { activeId?: unknown; conversations?: unknown };
  if (!Array.isArray(record.conversations)) return EMPTY_HISTORY;
  const kept: StoredAskConversation[] = [];
  for (const candidate of record.conversations.slice(0, MAX_CONVERSATIONS)) {
    if (typeof candidate !== "object" || candidate === null) continue;
    const rawTurns = (candidate as { turns?: unknown }).turns;
    const turns = Array.isArray(rawTurns)
      ? rawTurns.flatMap((turn) => {
          const parsed = StoredTurnSchema.safeParse(turn);
          return parsed.success ? [parsed.data] : [];
        })
      : [];
    const parsed = StoredConversationSchema.safeParse({
      ...candidate,
      turns: turns.slice(-MAX_TURNS_PER_CONVERSATION),
    });
    if (parsed.success) kept.push(parsed.data);
  }
  const conversations = normalizeConversations(kept);
  const activeId =
    typeof record.activeId === "string" && conversations.some((c) => c.id === record.activeId) ? record.activeId : null;
  return { activeId, conversations };
}

/** Loads ChatGPT-style browser-local conversation history scoped to `userId` (migrating any legacy tab thread). */
export function loadAskHistory(userId: string): StoredAskHistory {
  if (typeof window === "undefined" || !userId) return EMPTY_HISTORY;
  try {
    const raw = window.localStorage.getItem(keyFor(userId));
    if (raw) {
      const parsed = StoredHistorySchema.safeParse(JSON.parse(raw) as unknown);
      if (parsed.success) {
        const conversations = normalizeConversations(parsed.data.conversations);
        const activeId =
          parsed.data.activeId && conversations.some((c) => c.id === parsed.data.activeId)
            ? parsed.data.activeId
            : null;
        return { activeId, conversations };
      }
      // Salvage valid conversations/turns instead of wiping the whole history over one bad entry.
      const salvaged = salvageHistory(JSON.parse(raw) as unknown);
      if (salvaged.conversations.length > 0) {
        saveAskHistory(userId, salvaged);
        return salvaged;
      }
      window.localStorage.removeItem(keyFor(userId));
    }

    // One-time best-effort migration from legacy v1 sessionStorage single-thread key.
    const legacyKey = `${LEGACY_SESSION_PREFIX}${userId}`;
    const legacyRaw = window.sessionStorage.getItem(legacyKey);
    if (legacyRaw) {
      window.sessionStorage.removeItem(legacyKey);
      const legacyParsed = z.array(StoredTurnSchema).min(1).max(MAX_TURNS_PER_CONVERSATION).safeParse(
        JSON.parse(legacyRaw) as unknown,
      );
      if (legacyParsed.success) {
        const now = Date.now();
        const conv: StoredAskConversation = {
          id: createConversationId(),
          title: makeConversationTitle(legacyParsed.data[0]?.question ?? "Previous thread"),
          createdAt: now,
          updatedAt: now,
          turns: legacyParsed.data,
        };
        const migrated: StoredAskHistory = { activeId: conv.id, conversations: [conv] };
        saveAskHistory(userId, migrated);
        return migrated;
      }
    }

    return EMPTY_HISTORY;
  } catch {
    return EMPTY_HISTORY;
  }
}

/** Saves conversation history to localStorage, evicting oldest threads if browser storage quota is exceeded. */
export function saveAskHistory(userId: string, history: StoredAskHistory): void {
  if (typeof window === "undefined" || !userId) return;
  try {
    const conversations = normalizeConversations(history.conversations);
    if (conversations.length === 0) {
      window.localStorage.removeItem(keyFor(userId));
      return;
    }

    for (let count = conversations.length; count >= 1; count -= 1) {
      const slice = conversations.slice(0, count);
      const activeId =
        history.activeId && slice.some((c) => c.id === history.activeId) ? history.activeId : null;
      try {
        window.localStorage.setItem(keyFor(userId), JSON.stringify({ activeId, conversations: slice }));
        return;
      } catch {
        // Quota hit — evict oldest conversation and retry.
      }
    }
  } catch {
    // Ignore private-mode or storage access errors silently.
  }
}

export function clearAskHistory(userId: string): void {
  if (typeof window === "undefined" || !userId) return;
  try {
    window.localStorage.removeItem(keyFor(userId));
    window.sessionStorage.removeItem(`${LEGACY_SESSION_PREFIX}${userId}`);
  } catch {
    // Ignore storage access errors.
  }
}

/** Clears every stored Ask conversation in this browser (called on sign-out so switching users never leaks history). */
export function clearAllAskThreads(): void {
  if (typeof window === "undefined") return;
  try {
    const localToRemove: string[] = [];
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith(STORAGE_PREFIX)) localToRemove.push(k);
    }
    for (const k of localToRemove) window.localStorage.removeItem(k);

    const sessionToRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const k = window.sessionStorage.key(i);
      if (k && k.startsWith(LEGACY_SESSION_PREFIX)) sessionToRemove.push(k);
    }
    for (const k of sessionToRemove) window.sessionStorage.removeItem(k);
  } catch {
    // Ignore storage access errors.
  }
}
