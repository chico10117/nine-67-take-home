import { z } from "zod";
import { AskResponseDtoSchema, type AskResponseDto } from "@/contracts";

const STORAGE_PREFIX = "meridian.ask.thread.v1:";
const MAX_STORED_TURNS = 8;

const StoredTurnSchema = z
  .object({
    id: z.number().int().positive(),
    question: z.string().min(1).max(600),
    response: AskResponseDtoSchema,
  })
  .strict();

const StoredThreadSchema = z.array(StoredTurnSchema).max(MAX_STORED_TURNS);

export interface StoredAskTurn {
  readonly id: number;
  readonly question: string;
  readonly response: AskResponseDto;
}

function keyFor(userId: string): string {
  return `${STORAGE_PREFIX}${userId}`;
}

export function loadAskThread(userId: string): StoredAskTurn[] {
  if (typeof window === "undefined" || !userId) return [];
  try {
    const raw = window.sessionStorage.getItem(keyFor(userId));
    if (!raw) return [];
    const parsed = StoredThreadSchema.safeParse(JSON.parse(raw) as unknown);
    if (!parsed.success) {
      window.sessionStorage.removeItem(keyFor(userId));
      return [];
    }
    return parsed.data;
  } catch {
    return [];
  }
}

export function saveAskThread(userId: string, turns: readonly StoredAskTurn[]): void {
  if (typeof window === "undefined" || !userId) return;
  try {
    const trimmed = turns.slice(-MAX_STORED_TURNS);
    if (trimmed.length === 0) {
      window.sessionStorage.removeItem(keyFor(userId));
      return;
    }
    window.sessionStorage.setItem(keyFor(userId), JSON.stringify(trimmed));
  } catch {
    // Ignore sessionStorage quota or private-mode errors silently.
  }
}

export function clearAskThread(userId: string): void {
  if (typeof window === "undefined" || !userId) return;
  try {
    window.sessionStorage.removeItem(keyFor(userId));
  } catch {
    // Ignore storage access errors.
  }
}

/** Clears every stored Ask thread in this tab (called on sign-out so switching users never leaks history). */
export function clearAllAskThreads(): void {
  if (typeof window === "undefined") return;
  try {
    const toRemove: string[] = [];
    for (let i = 0; i < window.sessionStorage.length; i += 1) {
      const k = window.sessionStorage.key(i);
      if (k && k.startsWith(STORAGE_PREFIX)) toRemove.push(k);
    }
    for (const k of toRemove) window.sessionStorage.removeItem(k);
  } catch {
    // Ignore storage access errors.
  }
}
