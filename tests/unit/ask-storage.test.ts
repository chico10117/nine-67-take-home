import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AskResponseDto } from "@/contracts";
import {
  clearAllAskThreads,
  clearAskHistory,
  loadAskHistory,
  makeConversationTitle,
  saveAskHistory,
  type StoredAskConversation,
} from "@/lib/ask-storage";

class MemoryStorage {
  private readonly map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  key(i: number): string | null {
    return [...this.map.keys()][i] ?? null;
  }
  getItem(k: string): string | null {
    return this.map.get(k) ?? null;
  }
  setItem(k: string, v: string): void {
    this.map.set(k, v);
  }
  removeItem(k: string): void {
    this.map.delete(k);
  }
}

const response: AskResponseDto = {
  status: "unsupported",
  requestId: "req_test",
  snapshotId: "snap_test",
  asOfDate: "2026-12-07",
  parserSource: "local_rule",
  message: "Out of scope.",
  suggestedQuestions: ["Which products will run out in the next 30 days?"],
};

function conv(id: string, updatedAt: number, turnIds: number[] = [1]): StoredAskConversation {
  return {
    id,
    title: `Question ${id}`,
    createdAt: updatedAt,
    updatedAt,
    turns: turnIds.map((t) => ({ id: t, question: `Question ${id}`, response })),
  };
}

describe("ask-storage (browser-local Ask history)", () => {
  let local: MemoryStorage;
  let session: MemoryStorage;

  beforeEach(() => {
    local = new MemoryStorage();
    session = new MemoryStorage();
    (globalThis as { window?: unknown }).window = { localStorage: local, sessionStorage: session };
  });

  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it("round-trips conversations newest-first, scoped per user", () => {
    saveAskHistory("u1", { activeId: "a", conversations: [conv("a", 1), conv("b", 2)] });
    const loaded = loadAskHistory("u1");
    expect(loaded.activeId).toBe("a");
    expect(loaded.conversations.map((c) => c.id)).toEqual(["b", "a"]);
    expect(loadAskHistory("u2").conversations).toEqual([]);
  });

  it("caps to 20 conversations and 12 turns, dropping a stale activeId", () => {
    const many = Array.from({ length: 25 }, (_, i) => conv(`c${i}`, i));
    many[24] = conv("c24", 24, Array.from({ length: 15 }, (_, i) => i + 1));
    saveAskHistory("u1", { activeId: "c0", conversations: many });
    const loaded = loadAskHistory("u1");
    expect(loaded.conversations).toHaveLength(20);
    expect(loaded.conversations[0]?.turns.map((t) => t.id)).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
    expect(loaded.activeId).toBeNull();
  });

  it("discards corrupted or schema-invalid payloads", () => {
    local.setItem("meridian.ask.history.v2:u1", JSON.stringify({ activeId: null, conversations: [{ id: "x" }] }));
    expect(loadAskHistory("u1").conversations).toEqual([]);
    expect(local.getItem("meridian.ask.history.v2:u1")).toBeNull();
    local.setItem("meridian.ask.history.v2:u1", "{not json");
    expect(loadAskHistory("u1").conversations).toEqual([]);
  });

  it("migrates a legacy v1 sessionStorage thread once", () => {
    session.setItem("meridian.ask.thread.v1:u1", JSON.stringify([{ id: 3, question: "Legacy?", response }]));
    const migrated = loadAskHistory("u1");
    expect(migrated.conversations).toHaveLength(1);
    expect(migrated.conversations[0]?.title).toBe("Legacy?");
    expect(migrated.activeId).toBe(migrated.conversations[0]?.id);
    expect(session.getItem("meridian.ask.thread.v1:u1")).toBeNull();
    expect(loadAskHistory("u1").conversations).toHaveLength(1);
  });

  it("clears one user, or every user on sign-out, without touching unrelated keys", () => {
    saveAskHistory("u1", { activeId: null, conversations: [conv("a", 1)] });
    saveAskHistory("u2", { activeId: null, conversations: [conv("b", 1)] });
    session.setItem("meridian.ask.thread.v1:u3", "[]");
    local.setItem("unrelated", "keep");

    clearAskHistory("u1");
    expect(loadAskHistory("u1").conversations).toEqual([]);
    expect(loadAskHistory("u2").conversations).toHaveLength(1);

    clearAllAskThreads();
    expect(loadAskHistory("u2").conversations).toEqual([]);
    expect(session.length).toBe(0);
    expect(local.getItem("unrelated")).toBe("keep");
  });

  it("normalises titles (whitespace collapsed, long titles ellipsised to 120 chars)", () => {
    expect(makeConversationTitle("  a \n  b  ")).toBe("a b");
    expect(makeConversationTitle("   ")).toBe("Untitled question");
    const long = makeConversationTitle("x".repeat(200));
    expect(long).toHaveLength(120);
    expect(long.endsWith("…")).toBe(true);
  });
});
