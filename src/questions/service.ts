import { AskResponseDtoSchema, type AskParserSource, type AskResponseDto } from "@/contracts/ask";
import { suppliersForPrompt } from "@/questions/allowlist";
import { getCachedIntent, setCachedIntent } from "@/questions/cache";
import { parseQuestionLocally, parseQuestionLooseFallback } from "@/questions/local-parser";
import { parseIntentWithOpenAI, resolveOpenAiModel } from "@/questions/openai-parser";
import { presentAnswer } from "@/questions/present";
import type { AskDataPort, SupplierMeta } from "@/questions/types";

const FALLBACK_NOTE = "Answered via deterministic local parser (live model unavailable).";

export interface AnswerQuestionParams {
  readonly tenantId: string;
  readonly requestId: string;
  readonly question: string;
  readonly dataPort: AskDataPort;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchFn?: typeof fetch;
}

export interface AnswerMeta {
  readonly intent: string;
  readonly intentStatus: AskResponseDto["status"];
  readonly parserSource: AskParserSource;
  readonly matchCount: number;
  readonly cached: boolean;
  readonly groupBy?: string;
}

export interface AnswerQuestionResult {
  readonly response: AskResponseDto;
  readonly meta: AnswerMeta;
}

function boundQuestion(question: string): string {
  return question.replace(/[\u0000-\u001F]/g, " ").trim().slice(0, 300);
}

function supplierMetaFrom(summary: readonly { supplierCode: string; name: string }[]): readonly SupplierMeta[] {
  return suppliersForPrompt(
    summary.map((supplier) => ({ supplierCode: supplier.supplierCode, name: supplier.name })),
  );
}

export async function answerQuestion(params: AnswerQuestionParams): Promise<AnswerQuestionResult> {
  const question = boundQuestion(params.question);
  const snapshot = await params.dataPort.getSnapshotSummary(params.tenantId);
  const suppliers = await params.dataPort.getSuppliersSummary(params.tenantId);
  const supplierMeta = supplierMetaFrom(suppliers.suppliers);

  let parserSource: AskParserSource;
  let cached = false;
  let providerNote: string | null = null;
  let providerFailed = false;

  const local = parseQuestionLocally(question, supplierMeta);
  let intent = local;
  if (intent) {
    parserSource = "local_rule";
  } else {
    const env = params.env ?? process.env;
    const model = resolveOpenAiModel(env);
    const cachedIntent = getCachedIntent(params.tenantId, model, question);
    if (cachedIntent) {
      intent = cachedIntent;
      parserSource = "openai";
      cached = true;
    } else {
      const parsed = await parseIntentWithOpenAI({
        question,
        suppliers: supplierMeta,
        env,
        fetchFn: params.fetchFn,
      });
      if (parsed.ok) {
        intent = parsed.intent;
        parserSource = "openai";
        setCachedIntent(params.tenantId, parsed.model, question, parsed.intent);
      } else {
        providerFailed = true;
        parserSource = "local_fallback";
        intent = parseQuestionLooseFallback(question, supplierMeta);
        if (intent.intent !== "unsupported") providerNote = FALLBACK_NOTE;
      }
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
      cached,
      ...(groupBy ? { groupBy } : {}),
    },
  };
}
