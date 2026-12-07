import { z } from "zod";
import {
  CATEGORY_CODES,
  type CategoryCode,
  CHANNELS,
  LEAD_TIME_SOURCES,
  PRIORITY_REASONS,
  RECOMMENDED_ACTIONS,
  SHIPPING_MODES,
} from "./constants";

export const IsoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD");
export const CategoryCodeSchema = z.enum(CATEGORY_CODES);
export const ChannelSchema = z.enum(CHANNELS);
export const PriorityReasonSchema = z.enum(PRIORITY_REASONS);
export const RecommendedActionSchema = z.enum(RECOMMENDED_ACTIONS);
export const LeadTimeSourceSchema = z.enum(LEAD_TIME_SOURCES);
export const ShippingModeSchema = z.enum(SHIPPING_MODES);
export const SkuCodeSchema = z
  .string()
  .trim()
  .min(3)
  .max(32)
  .regex(/^[A-Z0-9-]+$/i, "Invalid SKU format");
export const SupplierCodeSchema = z
  .string()
  .trim()
  .min(3)
  .max(24)
  .regex(/^[A-Z0-9-]+$/i, "Invalid supplier code format");

export const PriceTierSchema = z
  .object({
    minQtyUnits: z.number().int().min(1),
    unitCostCents: z.number().int().min(1),
  })
  .strict();
export type PriceTier = z.infer<typeof PriceTierSchema>;

export const ChannelEconomicsDtoSchema = z
  .object({
    channel: ChannelSchema,
    netSalesCents: z.number().int(),
    standardCogsCents: z.number().int(),
    variableCostCents: z.number().int(),
    grossMarginPct: z.number(),
    contributionMarginPct: z.number(),
    requestedUnits: z.number().int().min(0),
    shippedUnits: z.number().int().min(0),
    unmetUnits: z.number().int().min(0),
  })
  .strict();
export type ChannelEconomicsDto = z.infer<typeof ChannelEconomicsDtoSchema>;

export const SnapshotSummaryDtoSchema = z
  .object({
    snapshotId: z.string().min(1),
    asOfDate: IsoDateSchema,
    seed: z.number().int(),
    policyVersion: z.string().min(1),
    companyName: z.string().min(1),
    totalSkus: z.number().int().min(1),
    totalSuppliers: z.number().int().min(1),
    actionableSkusCount: z.number().int().min(0),
    stockout30dCount: z.number().int().min(0),
    excessSkusCount: z.number().int().min(0),
    lateSupplierSkusCount: z.number().int().min(0),
    ropTriggerCount: z.number().int().min(0),
    healthySkusCount: z.number().int().min(0),
    /** Potential EBITDA sensitivity over next 30 days under constant fixed costs. Never summed with excessCashCents. */
    exposure30dCents: z.number().int().min(0),
    /** Working capital tied up above policy horizon at standard cost. */
    excessCashCents: z.number().int().min(0),
    currentInventoryValueCents: z.number().int().min(0),
    avgDailyInventoryValueCents: z.number().int().min(0),
    annualInventoryTurns: z.number().min(0),
    inventoryDaysOnHand: z.number().min(0),
    openOverduePoLinesCount: z.number().int().min(0),
    overdueSupplierCount: z.number().int().min(0),
    annualNetSalesCents: z.number().int(),
    annualStandardCogsCents: z.number().int(),
    annualGrossMarginPct: z.number(),
    channels: z.array(ChannelEconomicsDtoSchema).length(2),
  })
  .strict();
export type SnapshotSummaryDto = z.infer<typeof SnapshotSummaryDtoSchema>;

export const InventorySortKeySchema = z.enum([
  "priority_score",
  "first_deficit_day",
  "exposure_30d",
  "excess_value",
  "days_of_supply",
  "available_units",
  "sku",
]);
export type InventorySortKey = z.infer<typeof InventorySortKeySchema>;

export const InventoryListQuerySchema = z
  .object({
    q: z.string().trim().max(80).optional(),
    reason: PriorityReasonSchema.optional(),
    action: RecommendedActionSchema.optional(),
    category: CategoryCodeSchema.optional(),
    supplierCode: SupplierCodeSchema.optional(),
    channel: z.enum(["all", "retail", "dtc"]).default("all"),
    onlyActionable: z.coerce.boolean().default(false),
    sortBy: InventorySortKeySchema.default("priority_score"),
    sortDir: z.enum(["asc", "desc"]).default("desc"),
    page: z.coerce.number().int().min(1).max(100).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(25),
  })
  .strict();
export type InventoryListQuery = z.infer<typeof InventoryListQuerySchema>;

export const InventoryListItemDtoSchema = z
  .object({
    sku: SkuCodeSchema,
    name: z.string().min(1),
    category: CategoryCodeSchema,
    categoryLabel: z.string().min(1),
    primarySupplierCode: SupplierCodeSchema,
    primarySupplierName: z.string().min(1),
    primaryChannel: z.enum(["retail", "dtc", "balanced"]),
    retailSharePct: z.number().min(0).max(100),
    priorityScore: z.number().min(0).max(100),
    priorityScoreRounded: z.number().int().min(0).max(100),
    primaryReason: PriorityReasonSchema,
    secondaryFlags: z.array(PriorityReasonSchema),
    reasonSummary: z.string().min(1),
    actionDeadlineDate: IsoDateSchema.nullable(),
    availableUnits: z.number().int().min(0),
    onHandUnits: z.number().int().min(0),
    reservedUnits: z.number().int().min(0),
    firmInboundUnits: z.number().int().min(0),
    uncertainOverdueUnits: z.number().int().min(0),
    trailing28dDailyUnits: z.number().min(0),
    forecast30dUnits: z.number().min(0),
    daysOfSupply: z.number().min(0).nullable(),
    firstDeficitDay: z.number().int().min(1).nullable(),
    firstDeficitDate: IsoDateSchema.nullable(),
    reorderPointUnits: z.number().int().min(0),
    safetyStockUnits: z.number().int().min(0),
    exposure30dCents: z.number().int().min(0),
    excessUnits: z.number().int().min(0),
    excessValueCents: z.number().int().min(0),
    oldestDaysLate: z.number().int().min(0),
    lateUnits: z.number().int().min(0),
    recommendedAction: RecommendedActionSchema,
    recommendedQtyUnits: z.number().int().min(0),
    recommendedSupplierCode: SupplierCodeSchema,
    recommendedSupplierName: z.string().min(1),
    recommendedOrderCashCents: z.number().int().min(0),
    recommendedMode: ShippingModeSchema,
    standardCostCents: z.number().int().min(1),
    isPinnedScenario: z.boolean(),
  })
  .strict();
export type InventoryListItemDto = z.infer<typeof InventoryListItemDtoSchema>;

export const InventoryListResponseDtoSchema = z
  .object({
    snapshotId: z.string().min(1),
    asOfDate: IsoDateSchema,
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    totalMatching: z.number().int().min(0),
    totalPages: z.number().int().min(1),
    filteredExposure30dCents: z.number().int().min(0),
    filteredExcessCashCents: z.number().int().min(0),
    items: z.array(InventoryListItemDtoSchema),
  })
  .strict();
export type InventoryListResponseDto = z.infer<typeof InventoryListResponseDtoSchema>;

export const PoReceiptDtoSchema = z
  .object({
    receiptId: z.string().min(1),
    receiptDate: IsoDateSchema,
    receivedUnits: z.number().int().min(1),
  })
  .strict();
export type PoReceiptDto = z.infer<typeof PoReceiptDtoSchema>;

export const OpenPoLineDtoSchema = z
  .object({
    poNumber: z.string().min(1),
    lineNumber: z.number().int().min(1),
    supplierCode: SupplierCodeSchema,
    supplierName: z.string().min(1),
    sku: SkuCodeSchema,
    orderDate: IsoDateSchema,
    originalPromiseDate: IsoDateSchema,
    confirmedEtaDate: IsoDateSchema.nullable(),
    effectiveEtaDate: IsoDateSchema.nullable(),
    orderedUnits: z.number().int().min(1),
    receivedUnits: z.number().int().min(0),
    remainingUnits: z.number().int().min(0),
    unitCostCents: z.number().int().min(1),
    isLate: z.boolean(),
    daysLate: z.number().int().min(0),
    isUncertainOverdue: z.boolean(),
    isCancellable: z.boolean(),
    receipts: z.array(PoReceiptDtoSchema),
  })
  .strict();
export type OpenPoLineDto = z.infer<typeof OpenPoLineDtoSchema>;

export const SupplierOptionDtoSchema = z
  .object({
    optionId: z.string().min(1),
    supplierCode: SupplierCodeSchema,
    supplierName: z.string().min(1),
    isPrimary: z.boolean(),
    mode: ShippingModeSchema,
    variant: z.enum(["base", "price_break", "hold_reference"]),
    leadTimeMeanDays: z.number().min(1),
    leadTimeStdDays: z.number().min(0),
    leadTimeSource: LeadTimeSourceSchema,
    quotedLeadDays: z.number().int().min(1),
    arrivalDay: z.number().int().min(1),
    arrivalDate: IsoDateSchema,
    moqUnits: z.number().int().min(1),
    packSizeUnits: z.number().int().min(1),
    rawNeedUnits: z.number().int().min(0),
    orderQtyUnits: z.number().int().min(0),
    tierUnitCostCents: z.number().int().min(1),
    freightCents: z.number().int().min(0),
    orderCashCents: z.number().int().min(0),
    carryingCostCents: z.number().int().min(0),
    acquisitionVarianceCents: z.number().int(),
    preArrivalUnmetRetailUnits: z.number().int().min(0),
    preArrivalUnmetDtcUnits: z.number().int().min(0),
    preArrivalExposureCents: z.number().int().min(0),
    residualUnmetUnits: z.number().int().min(0),
    residualExposureCents: z.number().int().min(0),
    totalDecisionCostCents: z.number().int(),
    postOrderCoverDays: z.number().min(0).nullable(),
    safetyStockHorizonUnits: z.number().int().min(0),
    otdRate: z.number().min(0).max(1).nullable(),
    otdNumerator: z.number().int().min(0),
    otdDenominator: z.number().int().min(0),
    historicalAvgDelayDays: z.number().min(0),
    lateSensitivityDelayDays: z.number().int().min(0),
    lateSensitivityExtraUnmetUnits: z.number().int().min(0),
    lateSensitivityExtraExposureCents: z.number().int().min(0),
    isRecommended: z.boolean(),
    tradeOffSummary: z.string().min(1),
    tieBreakNote: z.string().nullable(),
  })
  .strict();
export type SupplierOptionDto = z.infer<typeof SupplierOptionDtoSchema>;

export const DailyBalancePointDtoSchema = z
  .object({
    dayIndex: z.number().int().min(1),
    date: IsoDateSchema,
    openingUnits: z.number(),
    credibleReceiptUnits: z.number().int().min(0),
    retailForecastUnits: z.number().min(0),
    dtcForecastUnits: z.number().min(0),
    totalForecastUnits: z.number().min(0),
    closingUnits: z.number(),
    safetyStockUnits: z.number().int().min(0),
    isDeficit: z.boolean(),
    poNumbersArriving: z.array(z.string()),
  })
  .strict();
export type DailyBalancePointDto = z.infer<typeof DailyBalancePointDtoSchema>;

export const DailyDemandHistoryPointDtoSchema = z
  .object({
    date: IsoDateSchema,
    retailRequested: z.number().int().min(0),
    retailShipped: z.number().int().min(0),
    dtcRequested: z.number().int().min(0),
    dtcShipped: z.number().int().min(0),
  })
  .strict();
export type DailyDemandHistoryPointDto = z.infer<typeof DailyDemandHistoryPointDtoSchema>;

export const ChannelForecastBreakdownSchema = z
  .object({
    channel: ChannelSchema,
    trailing28dRawDailyUnits: z.number().min(0),
    weightedBaseVelocity: z.number().min(0),
    velocityMethod: z.enum(["dtc_50_30_20", "retail_15_45_40", "retail_flat_56d"]),
    seasonalityApplied: z.boolean(),
    dailyTrendRate: z.number(),
    trendApplied: z.boolean(),
    trendSkipReason: z.string().nullable(),
    forecast30dUnits: z.number().min(0),
    avgNetPriceCents: z.number().int().min(0),
    avgVariableCostCents: z.number().int().min(0),
    unitContributionCents: z.number().int(),
  })
  .strict();
export type ChannelForecastBreakdown = z.infer<typeof ChannelForecastBreakdownSchema>;

export const ScoreComponentBreakdownSchema = z
  .object({
    stockoutComponent: z.number().min(0).max(100),
    excessComponent: z.number().min(0).max(100),
    lateSupplierComponent: z.number().min(0).max(100),
    ropComponent: z.number().min(0).max(100),
    winningReason: PriorityReasonSchema,
  })
  .strict();
export type ScoreComponentBreakdown = z.infer<typeof ScoreComponentBreakdownSchema>;

export const SkuDetailDtoSchema = z
  .object({
    snapshotId: z.string().min(1),
    asOfDate: IsoDateSchema,
    policyVersion: z.string().min(1),
    summary: InventoryListItemDtoSchema,
    description: z.string().min(1),
    annualNetSalesCents: z.number().int().min(0),
    annualShippedUnits: z.number().int().min(0),
    comparisonHorizonDays: z.number().int().min(1),
    excessHorizonDays: z.number().int().min(90),
    cancellableInboundUnits: z.number().int().min(0),
    cancellableInboundValueCents: z.number().int().min(0),
    pooledResidualStdUnits: z.number().min(0),
    inventoryPositionUnits: z.number().int().min(0),
    recommendationHeadline: z.string().min(1),
    recommendationRationale: z.array(z.string().min(1)).min(1),
    policyAssumptions: z.array(z.string().min(1)).min(1),
    scoreBreakdown: ScoreComponentBreakdownSchema,
    channelForecasts: z.array(ChannelForecastBreakdownSchema).length(2),
    openPoLines: z.array(OpenPoLineDtoSchema),
    supplierOptions: z.array(SupplierOptionDtoSchema),
    dailyBalance: z.array(DailyBalancePointDtoSchema),
    recentHistory: z.array(DailyDemandHistoryPointDtoSchema),
  })
  .strict();
export type SkuDetailDto = z.infer<typeof SkuDetailDtoSchema>;

export const SimulateDelayScopeSchema = z.enum(["both", "existing_pos", "proposed_receipt"]);
export type SimulateDelayScope = z.infer<typeof SimulateDelayScopeSchema>;

export const SimulateRequestSchema = z
  .object({
    supplierCode: SupplierCodeSchema.optional(),
    mode: ShippingModeSchema.default("standard"),
    extraDelayDays: z.number().int().min(0).max(60).default(0),
    delayScope: SimulateDelayScopeSchema.optional(),
    overrideOrderQtyUnits: z.number().int().min(0).max(1_000_000).optional(),
    includeConditionalReplacement: z.boolean().optional(),
  })
  .strict();
export type SimulateRequest = z.infer<typeof SimulateRequestSchema>;

export const SimulateResponseDtoSchema = z
  .object({
    sku: SkuCodeSchema,
    asOfDate: IsoDateSchema,
    readOnly: z.literal(true),
    appliedInputs: SimulateRequestSchema,
    baselineFirstDeficitDay: z.number().int().min(1).nullable(),
    simulatedFirstDeficitDay: z.number().int().min(1).nullable(),
    baselineExposure30dCents: z.number().int().min(0),
    simulatedExposure30dCents: z.number().int().min(0),
    selectedOption: SupplierOptionDtoSchema.nullable(),
    scenarioWarning: z.string().nullable().optional(),
    supplierOptions: z.array(SupplierOptionDtoSchema),
    simulatedBalance: z.array(DailyBalancePointDtoSchema),
  })
  .strict();
export type SimulateResponseDto = z.infer<typeof SimulateResponseDtoSchema>;

export const SupplierSummaryDtoSchema = z
  .object({
    supplierCode: SupplierCodeSchema,
    name: z.string().min(1),
    country: z.string().min(1),
    paymentTerms: z.string().min(1),
    activeSkusCount: z.number().int().min(0),
    primarySkusCount: z.number().int().min(0),
    otdRate: z.number().min(0).max(1).nullable(),
    otdNumerator: z.number().int().min(0),
    otdDenominator: z.number().int().min(0),
    avgLeadDaysActual: z.number().min(0).nullable(),
    leadTimeStdDaysActual: z.number().min(0).nullable(),
    avgDelayWhenLateDays: z.number().min(0),
    openPoLinesCount: z.number().int().min(0),
    overduePoLinesCount: z.number().int().min(0),
    uncertainOverdueLinesCount: z.number().int().min(0),
    overdueUnits: z.number().int().min(0),
    overdueExposure30dCents: z.number().int().min(0),
    openOrderValueCents: z.number().int().min(0),
    overdueLines: z.array(OpenPoLineDtoSchema),
  })
  .strict();
export type SupplierSummaryDto = z.infer<typeof SupplierSummaryDtoSchema>;

export const SuppliersResponseDtoSchema = z
  .object({
    snapshotId: z.string().min(1),
    asOfDate: IsoDateSchema,
    totalSuppliers: z.number().int().min(0),
    suppliersWithOverdue: z.number().int().min(0),
    totalOverdueLines: z.number().int().min(0),
    /** Portfolio 30-day contribution exposure deduplicated across distinct SKUs with overdue POs. */
    totalOverdueExposure30dCents: z.number().int().min(0).optional(),
    suppliers: z.array(SupplierSummaryDtoSchema),
  })
  .strict();
export type SuppliersResponseDto = z.infer<typeof SuppliersResponseDtoSchema>;

/** Pure input structure accepted by `src/planning/evaluate.ts`. */
export interface SupplierSourceFact {
  supplierCode: string;
  supplierName: string;
  isPrimary: boolean;
  quotedStandardLeadDays: number;
  standardFreightCents: number;
  expediteAvailable: boolean;
  quotedExpediteLeadDays: number | null;
  expediteFreightCents: number | null;
  expediteUnitSurchargeCents: number;
  moqUnits: number;
  packSizeUnits: number;
  priceTiers: readonly PriceTier[];
  skuCompletedLeadDays: readonly number[];
  supplierCompletedLeadDays: readonly number[];
  supplierOtdNumerator: number;
  supplierOtdDenominator: number;
  supplierAvgDelayWhenLateDays: number;
}

export interface SalesDayFact {
  /** YYYY-MM-DD ascending through asOfDate - 1 */
  date: string;
  /** 0 = Sunday .. 6 = Saturday (UTC calendar date) */
  weekday: number;
  retailRequested: number;
  retailShipped: number;
  retailNetRevenueCents: number;
  retailVariableCostCents: number;
  dtcRequested: number;
  dtcShipped: number;
  dtcNetRevenueCents: number;
  dtcVariableCostCents: number;
}

export interface ProductPlanningFacts {
  sku: string;
  name: string;
  description: string;
  category: CategoryCode;
  standardCostCents: number;
  onHandUnits: number;
  reservedUnits: number;
  isPinnedScenario: boolean;
  /** Default net prices / variable costs when a channel has zero recent shipments */
  defaultRetailNetPriceCents: number;
  defaultRetailVariableCostCents: number;
  defaultDtcNetPriceCents: number;
  defaultDtcVariableCostCents: number;
  /** Ordered ascending by date; up to 365 days ending day before asOfDate */
  salesHistory: readonly SalesDayFact[];
  openPoLines: readonly OpenPoLineDto[];
  sources: readonly SupplierSourceFact[];
}

export interface PlanningEvaluationResult {
  summary: InventoryListItemDto;
  annualNetSalesCents: number;
  annualShippedUnits: number;
  comparisonHorizonDays: number;
  excessHorizonDays: number;
  cancellableInboundUnits: number;
  cancellableInboundValueCents: number;
  pooledResidualStdUnits: number;
  inventoryPositionUnits: number;
  recommendationHeadline: string;
  recommendationRationale: string[];
  policyAssumptions: string[];
  scoreBreakdown: ScoreComponentBreakdown;
  channelForecasts: [ChannelForecastBreakdown, ChannelForecastBreakdown];
  supplierOptions: SupplierOptionDto[];
  dailyBalance: DailyBalancePointDto[];
}
