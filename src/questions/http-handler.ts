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
import { AskRequestSchema } from "@/contracts/ask";
import { answerQuestion } from "@/questions/service";
import type { AskDataPort } from "@/questions/types";

const QUESTION_MAX_BYTES = 4_096;

export interface AskHandlerDeps {
  readonly dataPort: AskDataPort;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchFn?: typeof fetch;
}

/**
 * `POST /api/ask` without importing `src/inventory`.
 * The route module should be the only place that binds `dataPort` to the inventory adapter.
 */
export function createAskPostHandler(deps: AskHandlerDeps): (request: Request) => Promise<Response> {
  return async function POST(request: Request): Promise<Response> {
    const startedAt = Date.now();
    const requestId = createRequestId();
    try {
      const origin = verifySameOrigin(request);
      if (!origin.ok) {
        await writeAuditEvent({
          requestId,
          eventType: "access.csrf_rejected",
          outcome: "denied",
          httpStatus: 403,
          latencyMs: Date.now() - startedAt,
          meta: { route: "/api/ask", reason: origin.reason },
        });
        return jsonError(403, "ORIGIN_DENIED", "Cross-origin requests are not permitted.", requestId);
      }

      const auth = await requireSession(request, { requestId });
      if (!auth.ok) return auth.response;

      const body = await readBoundedJsonBody(request, QUESTION_MAX_BYTES);
      if (!body.ok) {
        if (body.reason === "too_large") {
          return jsonError(413, "PAYLOAD_TOO_LARGE", "Request body is too large.", auth.session.requestId);
        }
        return jsonError(400, "INVALID_JSON", "Request body must be valid JSON.", auth.session.requestId);
      }

      const parsed = AskRequestSchema.strict().safeParse(body.data);
      if (!parsed.success) {
        return jsonError(
          400,
          "INVALID_REQUEST",
          "Enter a plain-English question between 3 and 300 characters.",
          auth.session.requestId,
        );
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
          meta: { route: "/api/ask", reason: "ask_per_user" },
        });
        return jsonError(
          429,
          "RATE_LIMITED",
          "Too many questions. Please wait and try again.",
          auth.session.requestId,
          { retryAfterSeconds },
        );
      }

      const answered = await answerQuestion({
        tenantId: auth.session.tenantId,
        requestId: auth.session.requestId,
        question: parsed.data.question,
        dataPort: deps.dataPort,
        env: deps.env,
        fetchFn: deps.fetchFn,
      });

      const meta: Record<string, unknown> = {
        route: "/api/ask",
        intent: answered.meta.intent,
        intentStatus: answered.meta.intentStatus,
        parserSource: answered.meta.parserSource,
        matchCount: answered.meta.matchCount,
        cached: answered.meta.cached,
      };
      if (answered.meta.groupBy !== undefined) meta.groupBy = answered.meta.groupBy;

      await writeAuditEvent({
        requestId: auth.session.requestId,
        tenantId: auth.session.tenantId,
        userId: auth.session.userId,
        eventType: "ask.query",
        outcome: "ok",
        httpStatus: 200,
        latencyMs: Date.now() - startedAt,
        meta,
      });

      return jsonOk(answered.response, 200, auth.session.requestId);
    } catch {
      console.error(`[ask] handler error requestId=${requestId}`);
      return jsonError(500, "INTERNAL_ERROR", "Unable to answer that question right now.", requestId);
    }
  };
}
