import {
  RATE_LIMIT_POLICIES,
  consumeRateLimit,
  createRequestId,
  jsonError,
  jsonOk,
  readBoundedJsonBody,
  requireSession,
  verifySameOrigin,
  writeAuditEvent,
} from "@/access";
import {
  ASK_HISTORY_MAX_MESSAGES,
  ASK_HISTORY_MESSAGE_MAX_CHARS,
  ASK_QUESTION_MAX_CHARS,
  AskRequestSchema,
  AskStreamEventSchema,
  type AskRequest,
  type AskStreamEvent,
} from "@/contracts/ask";
import { AskAbortedError, answerQuestion, type AnswerMeta } from "@/questions/service";
import type { AskDataPort } from "@/questions/types";

/**
 * Byte cap for Ask request bodies, derived from the character limits: up to 3 UTF-8 bytes per character
 * (e.g. CJK) for the question and every history message, plus 8 KiB of JSON overhead (~152 KiB today).
 */
export const QUESTION_MAX_BYTES =
  (ASK_QUESTION_MAX_CHARS + ASK_HISTORY_MAX_MESSAGES * ASK_HISTORY_MESSAGE_MAX_CHARS) * 3 + 8_192;

export interface AskHandlerDeps {
  readonly dataPort: AskDataPort | (() => AskDataPort);
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchFn?: typeof fetch;
}

type SessionContext = Extract<Awaited<ReturnType<typeof requireSession>>, { ok: true }>["session"];

type PreflightResult =
  | { ok: true; session: SessionContext; payload: AskRequest }
  | { ok: false; response: Response };

function resolveDataPort(dataPort: AskHandlerDeps["dataPort"]): AskDataPort {
  return typeof dataPort === "function" ? dataPort() : dataPort;
}

function buildAuditMeta(route: string, meta: AnswerMeta): Record<string, unknown> {
  const record: Record<string, unknown> = {
    route,
    intent: meta.intent,
    intentStatus: meta.intentStatus,
    parserSource: meta.parserSource,
    matchCount: meta.matchCount,
    cached: meta.cached,
  };
  if (meta.groupBy !== undefined) record.groupBy = meta.groupBy;
  if (meta.toolCount !== undefined) record.toolCount = meta.toolCount;
  if (meta.usedSql !== undefined) record.usedSql = meta.usedSql;
  return record;
}

async function preflightAskRequest(
  request: Request,
  route: string,
  startedAt: number,
  requestId: string,
): Promise<PreflightResult> {
  const origin = verifySameOrigin(request);
  if (!origin.ok) {
    await writeAuditEvent({
      requestId,
      eventType: "access.csrf_rejected",
      outcome: "denied",
      httpStatus: 403,
      latencyMs: Date.now() - startedAt,
      meta: { route, reason: origin.reason },
    });
    return {
      ok: false,
      response: jsonError(403, "ORIGIN_DENIED", "Cross-origin requests are not permitted.", requestId),
    };
  }

  const auth = await requireSession(request, { requestId });
  if (!auth.ok) return { ok: false, response: auth.response };

  const body = await readBoundedJsonBody(request, QUESTION_MAX_BYTES);
  if (!body.ok) {
    if (body.reason === "too_large") {
      return {
        ok: false,
        response: jsonError(413, "PAYLOAD_TOO_LARGE", "Request body is too large.", auth.session.requestId),
      };
    }
    return {
      ok: false,
      response: jsonError(400, "INVALID_JSON", "Request body must be valid JSON.", auth.session.requestId),
    };
  }

  const parsed = AskRequestSchema.strict().safeParse(body.data);
  if (!parsed.success) {
    return {
      ok: false,
      response: jsonError(
        400,
        "INVALID_REQUEST",
        `Enter a plain-English question between 2 and ${ASK_QUESTION_MAX_CHARS} characters, with at most ${ASK_HISTORY_MAX_MESSAGES} prior messages of up to ${ASK_HISTORY_MESSAGE_MAX_CHARS} characters each.`,
        auth.session.requestId,
      ),
    };
  }

  const limit = await consumeRateLimit(
    `ask:user:${auth.session.userId}`,
    RATE_LIMIT_POLICIES.askPerUser,
  );
  if (!limit.allowed) {
    const retryAfterSeconds = Math.max(1, limit.retryAfterSeconds);
    await writeAuditEvent({
      requestId: auth.session.requestId,
      tenantId: auth.session.tenantId,
      userId: auth.session.userId,
      eventType: "ask.rate_limited",
      outcome: "rate_limited",
      httpStatus: 429,
      latencyMs: Date.now() - startedAt,
      meta: { route, reason: "ask_per_user" },
    });
    return {
      ok: false,
      response: jsonError(
        429,
        "RATE_LIMITED",
        "Too many questions. Please wait and try again.",
        auth.session.requestId,
        { retryAfterSeconds },
      ),
    };
  }

  return { ok: true, session: auth.session, payload: parsed.data };
}

/**
 * `POST /api/ask` without importing `src/inventory`.
 * Backward-compatible JSON endpoint; supports optional `history` and `mode`.
 */
export function createAskPostHandler(deps: AskHandlerDeps): (request: Request) => Promise<Response> {
  return async function POST(request: Request): Promise<Response> {
    const startedAt = Date.now();
    const requestId = createRequestId();
    try {
      const preflight = await preflightAskRequest(request, "/api/ask", startedAt, requestId);
      if (!preflight.ok) return preflight.response;

      const { session, payload } = preflight;
      const answered = await answerQuestion({
        tenantId: session.tenantId,
        requestId: session.requestId,
        question: payload.question,
        history: payload.history,
        mode: payload.mode,
        dataPort: resolveDataPort(deps.dataPort),
        env: deps.env,
        fetchFn: deps.fetchFn,
        signal: request.signal,
      });

      await writeAuditEvent({
        requestId: session.requestId,
        tenantId: session.tenantId,
        userId: session.userId,
        eventType: "ask.query",
        outcome: "ok",
        httpStatus: 200,
        latencyMs: Date.now() - startedAt,
        meta: buildAuditMeta("/api/ask", answered.meta),
      });

      return jsonOk(answered.response, 200, session.requestId);
    } catch (error: unknown) {
      if (error instanceof AskAbortedError) {
        return jsonError(499, "REQUEST_ABORTED", "Request cancelled.", requestId);
      }
      console.error(`[ask] handler error requestId=${requestId}`);
      return jsonError(500, "INTERNAL_ERROR", "Unable to answer that question right now.", requestId);
    }
  };
}

/**
 * `POST /api/ask/stream` (Server-Sent Events) without importing `src/inventory`.
 * Pre-stream guard failures (401/403/400/413/429) return normal JSON error responses.
 */
export function createAskStreamPostHandler(deps: AskHandlerDeps): (request: Request) => Promise<Response> {
  const encoder = new TextEncoder();
  return async function POST(request: Request): Promise<Response> {
    const startedAt = Date.now();
    const requestId = createRequestId();
    try {
      const preflight = await preflightAskRequest(request, "/api/ask/stream", startedAt, requestId);
      if (!preflight.ok) return preflight.response;

      const { session, payload } = preflight;
      const streamAbort = new AbortController();
      const onRequestAbort = () => streamAbort.abort();
      if (request.signal.aborted) streamAbort.abort();
      request.signal.addEventListener("abort", onRequestAbort, { once: true });

      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          let closed = false;
          const send = (event: AskStreamEvent) => {
            if (closed || streamAbort.signal.aborted) return;
            try {
              const validated = AskStreamEventSchema.parse(event);
              controller.enqueue(encoder.encode(`data: ${JSON.stringify(validated)}\n\n`));
            } catch {
              closed = true;
              streamAbort.abort();
            }
          };
          const finish = () => {
            request.signal.removeEventListener("abort", onRequestAbort);
            if (closed) return;
            closed = true;
            try {
              controller.close();
            } catch {
              // Ignore double-close on client disconnect.
            }
          };

          try {
            const answered = await answerQuestion({
              tenantId: session.tenantId,
              requestId: session.requestId,
              question: payload.question,
              history: payload.history,
              mode: payload.mode,
              dataPort: resolveDataPort(deps.dataPort),
              env: deps.env,
              fetchFn: deps.fetchFn,
              onEvent: send,
              signal: streamAbort.signal,
            });

            send({ type: "done", response: answered.response });

            try {
              await writeAuditEvent({
                requestId: session.requestId,
                tenantId: session.tenantId,
                userId: session.userId,
                eventType: "ask.query",
                outcome: "ok",
                httpStatus: 200,
                latencyMs: Date.now() - startedAt,
                meta: buildAuditMeta("/api/ask/stream", answered.meta),
              });
            } catch {
              console.error(`[ask-stream] audit write failed requestId=${session.requestId}`);
            }
          } catch (error: unknown) {
            if (!(error instanceof AskAbortedError) && !streamAbort.signal.aborted) {
              console.error(`[ask-stream] handler error requestId=${session.requestId}`);
              send({
                type: "error",
                code: "INTERNAL_ERROR",
                message: "Unable to answer that question right now.",
              });
            }
          } finally {
            finish();
          }
        },
        cancel() {
          streamAbort.abort();
          request.signal.removeEventListener("abort", onRequestAbort);
        },
      });

      return new Response(stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "private, no-store, no-cache, must-revalidate",
          "X-Accel-Buffering": "no",
          "X-Request-Id": session.requestId,
        },
      });
    } catch {
      console.error(`[ask-stream] preflight error requestId=${requestId}`);
      return jsonError(500, "INTERNAL_ERROR", "Unable to answer that question right now.", requestId);
    }
  };
}
