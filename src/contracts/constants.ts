export const COMPANY_NAME = "Meridian Home Goods" as const;
export const DEFAULT_TENANT_SLUG = "meridian-home-goods" as const;
export const DEFAULT_AS_OF_DATE = "2026-12-07" as const;
export const HISTORY_START_DATE = "2025-12-07" as const;
export const HISTORY_END_DATE = "2026-12-06" as const;
export const HISTORY_DAYS = 365 as const;
export const DETERMINISTIC_SEED = 67012026 as const;
export const POLICY_VERSION = "v1.0-lean-pull" as const;
export const TOTAL_SKU_COUNT = 200 as const;
export const TOTAL_SUPPLIER_COUNT = 15 as const;

export const CATEGORY_CODES = [
  "kitchen_cookware",
  "bath_linens",
  "home_organization",
  "small_appliances",
  "tableware_dining",
  "outdoor_garden",
] as const;

export type CategoryCode = (typeof CATEGORY_CODES)[number];

export const CATEGORY_META: Record<
  CategoryCode,
  { label: string; shortLabel: string; targetSkuCount: number }
> = {
  kitchen_cookware: { label: "Kitchen & Cookware", shortLabel: "Kitchen", targetSkuCount: 40 },
  bath_linens: { label: "Bath & Linens", shortLabel: "Bath", targetSkuCount: 34 },
  home_organization: { label: "Home Organization", shortLabel: "Organization", targetSkuCount: 36 },
  small_appliances: { label: "Small Appliances", shortLabel: "Appliances", targetSkuCount: 28 },
  tableware_dining: { label: "Tableware & Dining", shortLabel: "Tableware", targetSkuCount: 34 },
  outdoor_garden: { label: "Outdoor & Garden", shortLabel: "Outdoor", targetSkuCount: 28 },
};

export const CHANNELS = ["retail", "dtc"] as const;
export type Channel = (typeof CHANNELS)[number];

export const PRIORITY_REASONS = [
  "stockout_risk",
  "excess_stock",
  "late_supplier",
  "rop_trigger",
  "healthy",
] as const;
export type PriorityReason = (typeof PRIORITY_REASONS)[number];

export const RECOMMENDED_ACTIONS = [
  "reorder",
  "confirm_or_expedite_po",
  "hold",
  "stop_buying",
] as const;
export type RecommendedAction = (typeof RECOMMENDED_ACTIONS)[number];

export const LEAD_TIME_SOURCES = [
  "sku_supplier_history",
  "supplier_pooled",
  "quoted_fallback",
] as const;
export type LeadTimeSource = (typeof LEAD_TIME_SOURCES)[number];

export const SHIPPING_MODES = ["standard", "expedite"] as const;
export type ShippingMode = (typeof SHIPPING_MODES)[number];

export const PINNED_SKUS = {
  dtcHero: "SKU-DTC-HERO",
  retailSpike: "SKU-RTL-SPIKE",
  excessCash: "SKU-EXC-CASH",
  latePartialPo: "SKU-LATE-PART",
  moqTradeoff: "SKU-MOQ-TRADE",
  healthyControl: "SKU-HEALTHY-CTL",
} as const;

export interface PlanningPolicy {
  readonly version: string;
  readonly serviceLevelZ: number;
  readonly reviewPeriodDays: number;
  readonly stockoutHorizonDays: number;
  readonly excessMinHorizonDays: number;
  readonly annualCarryingCostRate: number;
  readonly otdWindowDays: number;
  readonly minCompletedLinesForSkuLeadTime: number;
  readonly minCompletedLinesForSupplierPool: number;
  readonly quotedLeadTimeCvFallback: number;
  readonly dtcSeasonalityWeeks: number;
  readonly dtcSeasonalityMinActiveDays: number;
  readonly dtcSeasonalityShrinkageAlpha: number;
  readonly dtcSeasonalityMinFactor: number;
  readonly dtcSeasonalityMaxFactor: number;
  readonly dtcVelocityWeights: readonly [number, number, number];
  readonly retailVelocityWeights: readonly [number, number, number];
  readonly retailMinActivePoDaysForWeighted: number;
  readonly trendMinUnitsPerWindow: number;
  readonly trendMinActiveDaysPerWindow: number;
  readonly trendDailyClipAbs: number;
  readonly trendProjectionCapDays: number;
  readonly scoreStockoutExposureCapCents: number;
  readonly scoreExcessCashCapCents: number;
  readonly scoreLateDaysCap: number;
  readonly scoreRopTriggerBase: number;
  readonly priceBreakMaxMultipleOfBase: number;
  readonly otdTieBreakCostToleranceRatio: number;
}

export const DEFAULT_POLICY: PlanningPolicy = {
  version: POLICY_VERSION,
  serviceLevelZ: 1.645,
  reviewPeriodDays: 7,
  stockoutHorizonDays: 30,
  excessMinHorizonDays: 90,
  annualCarryingCostRate: 0.18,
  otdWindowDays: 180,
  minCompletedLinesForSkuLeadTime: 8,
  minCompletedLinesForSupplierPool: 2,
  quotedLeadTimeCvFallback: 0.15,
  dtcSeasonalityWeeks: 26,
  dtcSeasonalityMinActiveDays: 14,
  dtcSeasonalityShrinkageAlpha: 0.25,
  dtcSeasonalityMinFactor: 0.35,
  dtcSeasonalityMaxFactor: 2.5,
  dtcVelocityWeights: [0.5, 0.3, 0.2],
  retailVelocityWeights: [0.15, 0.45, 0.4],
  retailMinActivePoDaysForWeighted: 8,
  trendMinUnitsPerWindow: 10,
  trendMinActiveDaysPerWindow: 4,
  trendDailyClipAbs: 0.005,
  trendProjectionCapDays: 28,
  scoreStockoutExposureCapCents: 2_500_000,
  scoreExcessCashCapCents: 20_000_000,
  scoreLateDaysCap: 14,
  scoreRopTriggerBase: 0.25,
  priceBreakMaxMultipleOfBase: 2.5,
  otdTieBreakCostToleranceRatio: 0.02,
};

export const ECONOMICS_TARGETS = {
  retailNetSalesCents: 5_200_000_000,
  dtcNetSalesCents: 2_800_000_000,
  combinedNetSalesCents: 8_000_000_000,
  retailGrossMargin: 0.35,
  dtcGrossMargin: 0.6,
  combinedGrossMargin: 0.4375,
  revenueToleranceRatio: 0.001,
  marginTolerancePp: 0.005,
  avgInventoryTargetCents: 900_000_000,
  avgInventoryToleranceRatio: 0.12,
} as const;
