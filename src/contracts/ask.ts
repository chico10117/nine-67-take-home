import { z } from "zod";
import { CategoryCodeSchema, IsoDateSchema, SupplierCodeSchema } from "./inventory";

export const AskGroupBySchema = z.enum(["sku", "category", "supplier"]);
export type AskGroupBy = z.infer<typeof AskGroupBySchema>;

export const AskChannelFilterSchema = z.enum(["all", "retail", "dtc"]);
export type AskChannelFilter = z.infer<typeof AskChannelFilterSchema>;

export const StockoutsIntentSchema = z
  .object({
    intent: z.literal("stockouts"),
    days: z.number().int().min(1).max(90).default(30),
    category: CategoryCodeSchema.optional(),
    supplierCode: SupplierCodeSchema.optional(),
    channel: AskChannelFilterSchema.default("all"),
    groupBy: AskGroupBySchema.default("sku"),
    sortBy: z.enum(["earliest_deficit", "exposure_desc", "priority_desc"]).default("earliest_deficit"),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .strict();

export const ExcessCashIntentSchema = z
  .object({
    intent: z.literal("excess_cash"),
    minExcessDollars: z.number().min(0).max(5_000_000).optional(),
    category: CategoryCodeSchema.optional(),
    supplierCode: SupplierCodeSchema.optional(),
    groupBy: AskGroupBySchema.default("sku"),
    limit: z.number().int().min(1).max(50).default(20),
  })
  .strict();

export const SupplierReliabilityIntentSchema = z
  .object({
    intent: z.literal("supplier_reliability"),
    supplierCode: SupplierCodeSchema.optional(),
    onlyLate: z.boolean().default(false),
    sortBy: z.enum(["overdue_exposure", "otd_asc", "late_lines"]).default("overdue_exposure"),
    limit: z.number().int().min(1).max(15).default(15),
  })
  .strict();

export const ChannelPerformanceIntentSchema = z
  .object({
    intent: z.literal("channel_performance"),
    category: CategoryCodeSchema.optional(),
    days: z.union([z.literal(28), z.literal(90), z.literal(365)]).default(365),
  })
  .strict();

export const SkuComparisonIntentSchema = z
  .object({
    intent: z.literal("sku_comparison"),
    skuQueries: z.array(z.string().trim().min(2).max(60)).min(2).max(3),
  })
  .strict();

export const ReorderExplanationIntentSchema = z
  .object({
    intent: z.literal("reorder_explanation"),
    skuQuery: z.string().trim().min(2).max(60),
  })
  .strict();

/** Should-tier simulation intent: pure in-memory re-evaluation over `planning.evaluate`. */
export const DelaySensitivityIntentSchema = z
  .object({
    intent: z.literal("delay_sensitivity"),
    supplierCode: SupplierCodeSchema.optional(),
    skuQuery: z.string().trim().min(2).max(60).optional(),
    extraDelayDays: z.number().int().min(1).max(60).default(7),
    horizonDays: z.number().int().min(7).max(90).default(30),
    limit: z.number().int().min(1).max(30).default(15),
  })
  .strict();

export const UnsupportedIntentSchema = z
  .object({
    intent: z.literal("unsupported"),
    reason: z.string().trim().min(1).max(200),
  })
  .strict();

export const ParsedAskIntentSchema = z
  .discriminatedUnion("intent", [
    StockoutsIntentSchema,
    ExcessCashIntentSchema,
    SupplierReliabilityIntentSchema,
    ChannelPerformanceIntentSchema,
    SkuComparisonIntentSchema,
    ReorderExplanationIntentSchema,
    DelaySensitivityIntentSchema,
    UnsupportedIntentSchema,
  ])
  .superRefine((val, ctx) => {
    if (val.intent === "delay_sensitivity" && !val.supplierCode && !val.skuQuery) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Provide supplierCode or skuQuery for delay sensitivity simulation",
        path: ["supplierCode"],
      });
    }
  });
export type ParsedAskIntent = z.infer<typeof ParsedAskIntentSchema>;

export const ASK_QUESTION_MAX_CHARS = 1200;
export const ASK_HISTORY_MAX_MESSAGES = 16;
export const ASK_HISTORY_MESSAGE_MAX_CHARS = 3000;
/** Ask the Data requests per user per minute, shared by `/api/ask` and `/api/ask/stream`. */
export const ASK_RATE_LIMIT_PER_MINUTE = 30;

/** One prior turn of the browser-held thread (never persisted server-side). */
export const AskHistoryMessageSchema = z
  .object({
    role: z.enum(["user", "assistant"]),
    content: z.string().trim().min(1).max(ASK_HISTORY_MESSAGE_MAX_CHARS),
  })
  .strict();
export type AskHistoryMessage = z.infer<typeof AskHistoryMessageSchema>;

export const AskModeSchema = z.enum(["auto", "sample_pill"]);
export type AskMode = z.infer<typeof AskModeSchema>;

export const AskRequestSchema = z
  .object({
    question: z.string().trim().min(2, "Ask a question in plain English").max(ASK_QUESTION_MAX_CHARS),
    history: z.array(AskHistoryMessageSchema).max(ASK_HISTORY_MAX_MESSAGES).optional(),
    mode: AskModeSchema.optional(),
  })
  .strict();
export type AskRequest = z.infer<typeof AskRequestSchema>;

/** One server-side tool execution performed by the grounded assistant (shown in the UI trace). */
export const AskToolTraceSchema = z
  .object({
    tool: z.string().min(1),
    label: z.string().min(1),
    summary: z.string().min(1),
    rowCount: z.number().int().min(0).nullable().optional(),
    sql: z.string().nullable().optional(),
    durationMs: z.number().int().min(0).optional(),
  })
  .strict();
export type AskToolTrace = z.infer<typeof AskToolTraceSchema>;

export const AskColumnSchema = z
  .object({
    key: z.string().min(1),
    label: z.string().min(1),
    align: z.enum(["left", "right"]).default("left"),
    kind: z.enum(["text", "number", "currency", "percent", "date", "badge"]).default("text"),
  })
  .strict();
export type AskColumn = z.infer<typeof AskColumnSchema>;

export const AskMetricSchema = z
  .object({
    label: z.string().min(1),
    value: z.string().min(1),
    note: z.string().optional(),
  })
  .strict();
export type AskMetric = z.infer<typeof AskMetricSchema>;

export const AskRowSchema = z
  .object({
    rowId: z.string().min(1),
    href: z.string().startsWith("/").optional(),
    cells: z.record(z.string(), z.union([z.string(), z.number(), z.null()])),
    sourceRef: z.string().min(1),
  })
  .strict();
export type AskRow = z.infer<typeof AskRowSchema>;

export const AskParserSourceSchema = z.enum(["local_rule", "openai", "local_fallback"]);
export type AskParserSource = z.infer<typeof AskParserSourceSchema>;

export const AskCandidateSchema = z
  .object({
    code: z.string().min(1),
    label: z.string().min(1),
    kind: z.enum(["sku", "supplier"]),
    suggestedQuestion: z.string().min(1),
  })
  .strict();
export type AskCandidate = z.infer<typeof AskCandidateSchema>;

export const AskResponseDtoSchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("answered"),
      requestId: z.string().min(1),
      snapshotId: z.string().min(1),
      asOfDate: IsoDateSchema,
      intent: z.string().min(1),
      parserSource: AskParserSourceSchema,
      providerNote: z.string().nullable(),
      headline: z.string().min(1),
      appliedFilters: z.array(z.string()),
      reasoningSteps: z.array(z.string().min(1)).min(1),
      summaryMetrics: z.array(AskMetricSchema),
      totalMatchCount: z.number().int().min(0),
      returnedCount: z.number().int().min(0),
      columns: z.array(AskColumnSchema),
      rows: z.array(AskRowSchema),
      assumptions: z.array(z.string()),
      /** True when the underlying source hit a hard row cap (e.g. SQL LIMIT 50) without computing an exact total. */
      totalIsTruncated: z.boolean().optional(),
      /** Grounded assistant prose (Markdown subset). Every number in it came from a tool result. */
      narrative: z.string().optional(),
      parserModel: z.string().nullable().optional(),
      toolTrace: z.array(AskToolTraceSchema).optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal("clarification_needed"),
      requestId: z.string().min(1),
      snapshotId: z.string().min(1),
      asOfDate: IsoDateSchema,
      parserSource: AskParserSourceSchema,
      message: z.string().min(1),
      candidates: z.array(AskCandidateSchema).min(1),
    })
    .strict(),
  z
    .object({
      status: z.literal("unsupported"),
      requestId: z.string().min(1),
      snapshotId: z.string().min(1),
      asOfDate: IsoDateSchema,
      parserSource: AskParserSourceSchema,
      message: z.string().min(1),
      suggestedQuestions: z.array(z.string().min(1)).min(1),
    })
    .strict(),
]);
export type AskResponseDto = z.infer<typeof AskResponseDtoSchema>;

/** Typed Server-Sent Events emitted by `POST /api/ask/stream` (one JSON object per `data:` frame). */
export const AskStreamEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("status"), label: z.string().min(1) }).strict(),
  z.object({ type: z.literal("tool"), trace: AskToolTraceSchema }).strict(),
  z.object({ type: z.literal("delta"), text: z.string() }).strict(),
  z.object({ type: z.literal("done"), response: AskResponseDtoSchema }).strict(),
  z
    .object({
      type: z.literal("error"),
      message: z.string().min(1),
      code: z.string().min(1).optional(),
      retryAfterSeconds: z.number().int().min(1).optional(),
    })
    .strict(),
]);
export type AskStreamEvent = z.infer<typeof AskStreamEventSchema>;

export const SAMPLE_ASK_QUESTIONS = [
  "Which products will run out in the next 30 days?",
  "Which Kitchen & Cookware products will run out in the next 30 days?",
  "How much excess cash is tied up by category?",
  "Which suppliers have overdue purchase orders right now?",
  "Compare Retail vs DTC sales, gross margin, and unmet demand",
  "Why should we reorder SKU-DTC-HERO and from which supplier?",
  "What happens if SUP-04 is 10 days late on open purchase orders?",
] as const;
