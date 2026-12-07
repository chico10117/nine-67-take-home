export { STATIC_SUPPLIERS, suppliersForPrompt } from "@/questions/allowlist";
export {
  ASSISTANT_INTENT,
  DEFAULT_REASONING_EFFORT,
  MAX_OUTPUT_TOKENS,
  MAX_TOOL_CALLS_PER_TURN,
  OPENAI_ASSISTANT_TIMEOUT_MS,
  buildAssistantInstructions,
  buildInitialInput,
  headlineFrom,
  resolveAssistantModel,
  resolveReasoningEffort,
  runGroundedAssistant,
  type GroundedAssistantFailure,
  type GroundedAssistantParams,
  type GroundedAssistantResult,
  type ReasoningEffort,
  type ResponseInputItem,
} from "@/questions/assistant";
export { clearIntentCache, getCachedIntent, intentCacheKey, normalizeQuestionKey, setCachedIntent } from "@/questions/cache";
export {
  QUESTION_MAX_BYTES,
  createAskPostHandler,
  createAskStreamPostHandler,
  type AskHandlerDeps,
} from "@/questions/http-handler";
export { isInjectionQuestion, parseQuestionLocally, parseQuestionLooseFallback } from "@/questions/local-parser";
export {
  DEFAULT_OPENAI_MODEL,
  OPENAI_MAX_OUTPUT_TOKENS,
  OPENAI_MAX_PROMPT_CHARS,
  OPENAI_RESPONSES_URL,
  OPENAI_TIMEOUT_MS,
  parseIntentWithOpenAI,
  resolveOpenAiModel,
  type OpenAiParseResult,
} from "@/questions/openai-parser";
export {
  AskAbortedError,
  answerQuestion,
  type AnswerMeta,
  type AnswerQuestionParams,
  type AnswerQuestionResult,
} from "@/questions/service";
export {
  READONLY_SQL_SCHEMA_DOC,
  TOOL_OUTPUT_MAX_CHARS,
  aggregateInventory,
  allocateReorderBudget,
  buildToolRegistry,
  capToolOutput,
  executeTool,
  sqlEvidence,
  toResponsesTools,
  toolStatus,
  type AggregateGroup,
  type AggregateInventoryInput,
  type AggregateResult,
  type AllocationPick,
  type AllocationResult,
  type EvidenceTable,
  type ResponsesFunctionTool,
  type ToolContext,
  type ToolOutcome,
  type ToolSpec,
} from "@/questions/tools";
export type {
  AskDataPort,
  ChannelPerformanceResult,
  ReadonlySqlToolResult,
  SkuCandidateHit,
  SupplierCandidateHit,
  SupplierMeta,
} from "@/questions/types";
