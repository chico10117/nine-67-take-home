export { STATIC_SUPPLIERS, suppliersForPrompt } from "@/questions/allowlist";
export { clearIntentCache, getCachedIntent, intentCacheKey, normalizeQuestionKey, setCachedIntent } from "@/questions/cache";
export { createAskPostHandler, type AskHandlerDeps } from "@/questions/http-handler";
export { parseQuestionLocally, parseQuestionLooseFallback } from "@/questions/local-parser";
export {
  DEFAULT_OPENAI_MODEL,
  OPENAI_MAX_OUTPUT_TOKENS,
  OPENAI_MAX_PROMPT_CHARS,
  OPENAI_RESPONSES_URL,
  OPENAI_TIMEOUT_MS,
  parseIntentWithOpenAI,
  type OpenAiParseResult,
} from "@/questions/openai-parser";
export { answerQuestion, type AnswerQuestionParams, type AnswerQuestionResult } from "@/questions/service";
export type {
  AskDataPort,
  ChannelPerformanceResult,
  SkuCandidateHit,
  SupplierCandidateHit,
  SupplierMeta,
} from "@/questions/types";
