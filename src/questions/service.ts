import {
  ASK_QUESTION_MAX_CHARS,
  AskResponseDtoSchema,
  type AskHistoryMessage,
  type AskMode,
  type AskParserSource,
  type AskResponseDto,
  type AskStreamEvent,
} from "@/contracts/ask";
import { TOTAL_SKU_COUNT, TOTAL_SUPPLIER_COUNT } from "@/contracts/constants";
import type { SnapshotSummaryDto } from "@/contracts/inventory";
import { formatShortDate } from "@/lib/format";
import { suppliersForPrompt } from "@/questions/allowlist";
import { runGroundedAssistant } from "@/questions/assistant";
import {
  isInjectionQuestion,
  parseQuestionLocally,
  parseQuestionLooseFallback,
} from "@/questions/local-parser";
import { presentAnswer } from "@/questions/present";
import type { AskDataPort, SupplierMeta } from "@/questions/types";

const FALLBACK_NOTE = "Answered via deterministic local parser (live model unavailable).";

const OFFLINE_INTRO_PATTERN =
  /^(?:hi|hello|hey|good\s+(?:morning|afternoon|evening)|who\s+are\s+you|what\s+are\s+you|what\s+can\s+you\s+do|how\s+can\s+you\s+help|help(?:\s+me)?)\b[?!.\s]*$/i;

export class AskAbortedError extends Error {
  constructor() {
    super("Ask request aborted by client.");
    this.name = "AskAbortedError";
  }
}

export interface AnswerQuestionParams {
  readonly tenantId: string;
  readonly requestId: string;
  readonly question: string;
  readonly history?: readonly AskHistoryMessage[];
  readonly mode?: AskMode;
  readonly dataPort: AskDataPort;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchFn?: typeof fetch;
  readonly onEvent?: (event: AskStreamEvent) => void;
  readonly signal?: AbortSignal;
}

export interface AnswerMeta {
  readonly intent: string;
  readonly intentStatus: AskResponseDto["status"];
  readonly parserSource: AskParserSource;
  readonly matchCount: number;
  readonly cached: boolean;
  readonly groupBy?: string;
  readonly toolCount?: number;
  readonly usedSql?: boolean;
}

export interface AnswerQuestionResult {
  readonly response: AskResponseDto;
  readonly meta: AnswerMeta;
}

function boundQuestion(question: string): string {
  return question.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, ASK_QUESTION_MAX_CHARS);
}

function supplierMetaFrom(summary: readonly { supplierCode: string; name: string }[]): readonly SupplierMeta[] {
  return suppliersForPrompt(
    summary.map((supplier) => ({ supplierCode: supplier.supplierCode, name: supplier.name })),
  );
}

function buildOfflineIntroResponse(requestId: string, snapshot: SnapshotSummaryDto): AskResponseDto {
  const asOf = formatShortDate(snapshot.asOfDate);
  const narrative = [
    `**I am the Meridian Home Goods Morning Inventory Assistant**, working from the ${asOf} planning snapshot (${snapshot.policyVersion}) across ${TOTAL_SKU_COUNT} SKUs and ${TOTAL_SUPPLIER_COUNT} suppliers.`,
    "",
    "Right now live model synthesis is offline, so I answer with deterministic read-only queries directly against the snapshot database. Try asking:",
    "- Which products will run out in the next 30 days?",
    "- How much excess cash is tied up by category?",
    "- Why should we reorder SKU-DTC-HERO and from which supplier?",
    "- What happens if SUP-04 is 10 days late on open purchase orders?",
  ].join("\n");
  return AskResponseDtoSchema.parse({
    status: "answered",
    requestId,
    snapshotId: snapshot.snapshotId,
    asOfDate: snapshot.asOfDate,
    intent: "assistant_intro",
    parserSource: "local_rule",
    providerNote: null,
    headline: `Meridian Morning Inventory Assistant (${asOf} snapshot, deterministic mode).`,
    appliedFilters: [],
    reasoningSteps: [
      "Answered directly from Meridian assistant metadata — no inventory rows required.",
    ],
    summaryMetrics: [],
    totalMatchCount: 0,
    returnedCount: 0,
    columns: [],
    rows: [],
    assumptions: [
      `Snapshot ${asOf} · policy ${snapshot.policyVersion}. Live OpenAI synthesis activates automatically when OPENAI_API_KEY is configured.`,
    ],
    narrative,
    parserModel: null,
    toolTrace: [],
  });
}

export async function answerQuestion(params: AnswerQuestionParams): Promise<AnswerQuestionResult> {
  const question = boundQuestion(params.question);
  const history = params.history ?? [];
  const mode: AskMode = params.mode ?? "auto";
  const env = params.env ?? process.env;
  const hasOpenAiKey = (env.OPENAI_API_KEY?.trim() ?? "").length > 0;

  const snapshot = await params.dataPort.getSnapshotSummary(params.tenantId);

  // Block blatant prompt/SQL injection locally in 0ms without calling any external provider.
  if (isInjectionQuestion(question)) {
    const response = AskResponseDtoSchema.parse(
      await presentAnswer({
        intent: { intent: "unsupported", reason: "prompt_injection" },
        tenantId: params.tenantId,
        requestId: params.requestId,
        question,
        snapshot,
        dataPort: params.dataPort,
        parserSource: "local_rule",
        providerNote: null,
        providerFailed: false,
      }),
    );
    return {
      response,
      meta: {
        intent: "unsupported",
        intentStatus: response.status,
        parserSource: "local_rule",
        matchCount: 0,
        cached: false,
      },
    };
  }

  const useSampleFastPath = mode === "sample_pill" && history.length === 0;
  let providerFailed = false;

  if (hasOpenAiKey && !useSampleFastPath) {
    const assistant = await runGroundedAssistant({
      tenantId: params.tenantId,
      requestId: params.requestId,
      question,
      history,
      snapshot,
      dataPort: params.dataPort,
      env,
      fetchFn: params.fetchFn,
      onEvent: params.onEvent,
      signal: params.signal,
    });
    if (assistant.ok) {
      const response = assistant.response;
      const matchCount = response.status === "answered" ? response.totalMatchCount : 0;
      return {
        response,
        meta: {
          intent: response.status === "answered" ? response.intent : "unsupported",
          intentStatus: response.status,
          parserSource: "openai",
          matchCount,
          cached: false,
          toolCount: assistant.toolCount,
          usedSql: assistant.usedSql,
        },
      };
    }
    if (assistant.reason === "aborted") {
      throw new AskAbortedError();
    }
    providerFailed = true;
    params.onEvent?.({ type: "status", label: "Live model unavailable — using deterministic parser…" });
  } else {
    params.onEvent?.({ type: "status", label: "Querying planning snapshot…" });
  }

  if (!providerFailed && OFFLINE_INTRO_PATTERN.test(question)) {
    const response = buildOfflineIntroResponse(params.requestId, snapshot);
    return {
      response,
      meta: {
        intent: "assistant_intro",
        intentStatus: "answered",
        parserSource: "local_rule",
        matchCount: 0,
        cached: false,
      },
    };
  }

  const suppliers = await params.dataPort.getSuppliersSummary(params.tenantId);
  const supplierMeta = supplierMetaFrom(suppliers.suppliers);
  const local = parseQuestionLocally(question, supplierMeta);

  let parserSource: AskParserSource;
  let providerNote: string | null = null;
  let intent = local;

  if (intent && !providerFailed) {
    parserSource = "local_rule";
  } else {
    intent = intent ?? parseQuestionLooseFallback(question, supplierMeta);
    parserSource = "local_fallback";
    if (providerFailed && intent.intent !== "unsupported") {
      providerNote = FALLBACK_NOTE;
    }
  }

  const response = AskResponseDtoSchema.parse(
    await presentAnswer({
      intent,
      tenantId: params.tenantId,
      requestId: params.requestId,
      question,
      snapshot,
      dataPort: params.dataPort,
      parserSource,
      providerNote,
      providerFailed,
    }),
  );

  const groupBy = intent.intent === "stockouts" || intent.intent === "excess_cash" ? intent.groupBy : undefined;
  const matchCount =
    response.status === "answered"
      ? response.totalMatchCount
      : response.status === "clarification_needed"
        ? response.candidates.length
        : 0;

  return {
    response,
    meta: {
      intent: intent.intent,
      intentStatus: response.status,
      parserSource,
      matchCount,
      cached: false,
      ...(groupBy ? { groupBy } : {}),
    },
  };
}
