import { beforeEach, describe, expect, it, vi } from "vitest";
import { jsonError } from "@/access";
import type * as AccessModule from "@/access";
import { AskStreamEventSchema } from "@/contracts/ask";
import { FIXTURE_INVENTORY_ITEMS, FIXTURE_SNAPSHOT_SUMMARY, FIXTURE_SUPPLIERS } from "@/contracts/fixtures";
import { createAskPostHandler, createAskStreamPostHandler } from "@/questions/http-handler";
import type { AskDataPort } from "@/questions/types";

const mocks = vi.hoisted(() => ({
  requireSession: vi.fn(),
  consumeRateLimit: vi.fn(),
  writeAuditEvent: vi.fn(),
}));

vi.mock("@/access", async () => {
  const actual = await vi.importActual<typeof AccessModule>("@/access");
  return {
    ...actual,
    requireSession: mocks.requireSession,
    consumeRateLimit: mocks.consumeRateLimit,
    writeAuditEvent: mocks.writeAuditEvent,
  };
});

function port(): AskDataPort {
  return {
    async getSnapshotSummary() {
      return FIXTURE_SNAPSHOT_SUMMARY;
    },
    async listAllSnapshotItems() {
      return FIXTURE_INVENTORY_ITEMS;
    },
    async getSkuDetail() {
      return null;
    },
    async getSuppliersSummary() {
      return FIXTURE_SUPPLIERS;
    },
    async getChannelPerformance() {
      throw new Error("channel not used");
    },
    async loadProductFactsBySku() {
      return null;
    },
    async loadProductFactsForSupplier() {
      return [];
    },
    async searchSkuCandidates() {
      return [];
    },
    async searchSupplierCandidates() {
      return [];
    },
  };
}

function post(body: unknown, headers?: Record<string, string>): Request {
  return new Request("http://localhost/api/ask", {
    method: "POST",
    headers: {
      origin: "http://localhost",
      "content-type": "application/json",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.requireSession.mockReset();
  mocks.consumeRateLimit.mockReset();
  mocks.writeAuditEvent.mockReset();
  mocks.writeAuditEvent.mockResolvedValue(undefined);
  mocks.requireSession.mockImplementation(async (_request: Request, options?: { requestId?: string }) => ({
    ok: true,
    session: {
      userId: "user-1",
      tenantId: "tenant-1",
      sessionVersion: 1,
      requestId: options?.requestId ?? "req_test",
      user: {
        id: "user-1",
        email: "ops.lead@meridian.example",
        displayName: "Demo Operations Lead",
        role: "demo_operator",
        tenantId: "tenant-1",
        tenantName: "Meridian Home Goods",
        readOnly: true,
        expiresAt: "2026-12-07T16:00:00.000Z",
      },
    },
  }));
  mocks.consumeRateLimit.mockResolvedValue({
    allowed: true,
    hitCount: 1,
    remaining: 9,
    retryAfterSeconds: 0,
  });
});

describe("POST /api/ask handler", () => {
  const handler = createAskPostHandler({
    dataPort: port(),
    env: { ...process.env, OPENAI_API_KEY: "" },
  });

  it("rejects a cross-origin request before the session lookup", async () => {
    const response = await handler(post({ question: "Which products will run out?" }, { origin: "https://evil.example" }));
    expect(response.status).toBe(403);
    expect(mocks.requireSession).not.toHaveBeenCalled();
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "access.csrf_rejected",
        outcome: "denied",
        httpStatus: 403,
        meta: expect.objectContaining({ route: "/api/ask" }),
      }),
    );
  });

  it("returns the session guard response when the caller is anonymous", async () => {
    mocks.requireSession.mockResolvedValue({
      ok: false,
      requestId: "req_unauth",
      response: jsonError(401, "UNAUTHORIZED", "Authentication required.", "req_unauth"),
    });
    const response = await handler(post({ question: "Which products will run out?" }));
    expect(response.status).toBe(401);
    expect(mocks.consumeRateLimit).not.toHaveBeenCalled();
  });

  it("rejects extra keys and oversized bodies before consuming the rate limit", async () => {
    const extra = await handler(post({ question: "Which products will run out?", sql: "SELECT 1" }));
    expect(extra.status).toBe(400);
    const huge = await handler(post({ question: "x".repeat(200_000) }));
    expect(huge.status).toBe(413);
    const broken = await handler(post("{"));
    expect(broken.status).toBe(400);
    expect(mocks.consumeRateLimit).not.toHaveBeenCalled();
  });

  it("returns 429 with Retry-After when the user is over the ask limit", async () => {
    mocks.consumeRateLimit.mockResolvedValue({
      allowed: false,
      hitCount: 11,
      remaining: 0,
      retryAfterSeconds: 42,
    });
    const response = await handler(post({ question: "Which products will run out in the next 30 days?" }));
    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("42");
    expect(mocks.consumeRateLimit).toHaveBeenCalledWith(
      "ask:user:user-1",
      expect.objectContaining({ maxHits: 30, windowSeconds: 60 }),
    );
    expect(mocks.writeAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        eventType: "ask.rate_limited",
        outcome: "rate_limited",
        httpStatus: 429,
      }),
    );
  });

  it("audits only structured intent metadata and returns a private no-store answer", async () => {
    const question = "Which products will run out in the next 30 days?";
    const response = await handler(post({ question }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toContain("private, no-store");
    const payload = (await response.json()) as { status: string; intent: string };
    expect(payload.status).toBe("answered");
    expect(payload.intent).toBe("stockouts");
    const audit = mocks.writeAuditEvent.mock.calls.find((call) => call[0]?.eventType === "ask.query");
    expect(audit?.[0]).toEqual(
      expect.objectContaining({
        eventType: "ask.query",
        outcome: "ok",
        httpStatus: 200,
        tenantId: "tenant-1",
        userId: "user-1",
      }),
    );
    const meta = audit?.[0]?.meta as Record<string, unknown>;
    expect(meta).toEqual({
      route: "/api/ask",
      intent: "stockouts",
      intentStatus: "answered",
      parserSource: "local_rule",
      matchCount: expect.any(Number),
      cached: false,
      groupBy: "sku",
    });
    expect(JSON.stringify(meta)).not.toContain(question);
    expect(meta).not.toHaveProperty("question");
  });
});

describe("POST /api/ask/stream handler", () => {
  const streamHandler = createAskStreamPostHandler({
    dataPort: port(),
    env: { ...process.env, OPENAI_API_KEY: "" },
  });

  function postStream(body: unknown, headers?: Record<string, string>): Request {
    return new Request("http://localhost/api/ask/stream", {
      method: "POST",
      headers: {
        origin: "http://localhost",
        "content-type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  it("rejects cross-origin (403), anonymous (401), oversized (413), and rate-limited (429) pre-stream as JSON", async () => {
    const csrf = await streamHandler(postStream({ question: "who are you?" }, { origin: "https://evil.example" }));
    expect(csrf.status).toBe(403);

    mocks.requireSession.mockResolvedValueOnce({
      ok: false,
      requestId: "req_unauth",
      response: jsonError(401, "UNAUTHORIZED", "Authentication required.", "req_unauth"),
    });
    const anon = await streamHandler(postStream({ question: "who are you?" }));
    expect(anon.status).toBe(401);

    const huge = await streamHandler(postStream({ question: "x".repeat(200_000) }));
    expect(huge.status).toBe(413);

    mocks.consumeRateLimit.mockResolvedValueOnce({
      allowed: false,
      hitCount: 16,
      remaining: 0,
      retryAfterSeconds: 19,
    });
    const limited = await streamHandler(postStream({ question: "who are you?" }));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("Retry-After")).toBe("19");
  });

  it("streams validated SSE events and logs sanitized metadata with zero raw prompt text", async () => {
    const question = "Which products will run out in the next 30 days?";
    const response = await streamHandler(postStream({ question, mode: "sample_pill" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/event-stream");
    expect(response.headers.get("Cache-Control")).toContain("private, no-store");
    expect(response.headers.get("X-Accel-Buffering")).toBe("no");

    const text = await response.text();
    const frames = text
      .trim()
      .split(/\n\n+/)
      .map((chunk) => AskStreamEventSchema.parse(JSON.parse(chunk.replace(/^data:\s*/, ""))));
    expect(frames.some((frame) => frame.type === "status")).toBe(true);
    const done = frames.find((frame) => frame.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.response.status).toBe("answered");
      expect(done.response.parserSource).toBe("local_rule");
    }

    const audit = mocks.writeAuditEvent.mock.calls.find((call) => call[0]?.eventType === "ask.query");
    const meta = audit?.[0]?.meta as Record<string, unknown>;
    expect(meta.route).toBe("/api/ask/stream");
    expect(meta.parserSource).toBe("local_rule");
    expect(JSON.stringify(meta)).not.toContain(question);
    expect(meta).not.toHaveProperty("question");
  });
});
