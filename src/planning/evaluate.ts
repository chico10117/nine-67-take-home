import {
  CATEGORY_META,
  DEFAULT_AS_OF_DATE,
  DEFAULT_POLICY,
  type PlanningPolicy,
  type PriorityReason,
  type RecommendedAction,
  type ShippingMode,
} from "@/contracts/constants";
import type {
  InventoryListItemDto,
  PlanningEvaluationResult,
  ProductPlanningFacts,
  ScoreComponentBreakdown,
  SupplierOptionDto,
  SupplierSourceFact,
} from "@/contracts/inventory";
import { addDaysIso, isIsoDate } from "./dates";
import { buildForecast, demandThrough, type ForecastModel } from "./forecast";
import { assertNoInvalidNumbers, ceilUnits, clampHorizon, floorUnits, formatUsdCents, nonNeg, nonNegInt, roundTo } from "./math";
import { buildSupplierOptions, chooseWinner } from "./options";
import {
  classifySupply,
  pickPrimary,
  projectBalance,
  resolveSources,
  safetyStockUnits,
  simulatePhysical,
  uncertainOverdueCoversNeed,
  type ResolvedSource,
  type SupplyPicture,
} from "./supply";

export interface PlanBundle {
  result: PlanningEvaluationResult;
  asOfDate: string;
  policy: PlanningPolicy;
  model: ForecastModel;
  supply: SupplyPicture;
  sources: ResolvedSource[];
  horizon: number;
  balanceHorizon: number;
  safetyStockUnits: number;
}

const TIE_RANK: Record<Exclude<PriorityReason, "healthy">, number> = {
  stockout_risk: 0,
  late_supplier: 1,
  excess_stock: 2,
  rop_trigger: 3,
};

function standardCostOf(facts: ProductPlanningFacts): number {
  return Math.max(1, nonNegInt(facts.standardCostCents, 1));
}

function fallbackSource(standardCostCents: number): SupplierSourceFact {
  return {
    supplierCode: "UNSET",
    supplierName: "Unassigned supplier",
    isPrimary: true,
    quotedStandardLeadDays: 14,
    standardFreightCents: 0,
    expediteAvailable: false,
    quotedExpediteLeadDays: null,
    expediteFreightCents: null,
    expediteUnitSurchargeCents: 0,
    moqUnits: 1,
    packSizeUnits: 1,
    priceTiers: [{ minQtyUnits: 1, unitCostCents: Math.max(1, standardCostCents) }],
    skuCompletedLeadDays: [],
    supplierCompletedLeadDays: [],
    supplierOtdNumerator: 0,
    supplierOtdDenominator: 0,
    supplierAvgDelayWhenLateDays: 0,
  };
}

function ensureSources(facts: ProductPlanningFacts, policy: PlanningPolicy, standardCostCents: number): ResolvedSource[] {
  const resolved = resolveSources(facts, policy);
  if (resolved.length > 0) return resolved;
  return resolveSources({ ...facts, sources: [fallbackSource(standardCostCents)] }, policy);
}

function comparisonHorizon(sources: readonly ResolvedSource[], policy: PlanningPolicy): number {
  let quoted = 1;
  for (const source of sources) {
    quoted = Math.max(quoted, Math.max(1, nonNegInt(source.fact.quotedStandardLeadDays, 1)));
  }
  return clampHorizon(quoted + Math.max(0, policy.reviewPeriodDays));
}

function retailSharePct(model: ForecastModel): number {
  const trailingRetail = model.retailRequested28;
  const trailingDtc = model.dtcRequested28;
  const trailing = trailingRetail + trailingDtc;
  const forecastRetail = model.retail.dto.forecast30dUnits;
  const forecastDtc = model.dtc.dto.forecast30dUnits;
  const retail = trailing > 0 ? trailingRetail : forecastRetail;
  const total = trailing > 0 ? trailing : forecastRetail + forecastDtc;
  if (!(total > 0)) return 0;
  return Math.min(100, Math.max(0, roundTo((retail / total) * 100, 1)));
}

function channelOf(share: number): InventoryListItemDto["primaryChannel"] {
  if (share >= 65) return "retail";
  if (share <= 35) return "dtc";
  return "balanced";
}

function finiteUnit(value: number): number {
  return Number.isFinite(value) ? value : 0;
}

function scorePlan(args: {
  firstDeficitDay: number | null;
  exposure30dCents: number;
  excessValueCents: number;
  supply: SupplyPicture;
  demand30: number;
  inventoryPositionUnits: number;
  reorderPointUnits: number;
  policy: PlanningPolicy;
}): { priorityScore: number; breakdown: ScoreComponentBreakdown } {
  const horizon = Math.max(1, args.policy.stockoutHorizonDays);
  const exposureCap = args.policy.scoreStockoutExposureCapCents;
  const exposureTerm = exposureCap > 0 ? Math.min(1, nonNeg(args.exposure30dCents) / exposureCap) : 0;
  const stockout =
    args.firstDeficitDay !== null && args.firstDeficitDay <= horizon
      ? 0.7 * ((horizon + 1 - args.firstDeficitDay) / horizon) + 0.3 * exposureTerm
      : 0;
  const excessCap = args.policy.scoreExcessCashCapCents;
  const excess = excessCap > 0 ? Math.min(1, nonNeg(args.excessValueCents) / excessCap) : 0;
  const late = args.supply.hasOverdueLine
    ? 0.7 * Math.min(1, nonNeg(args.supply.oldestDaysLate) / Math.max(1, args.policy.scoreLateDaysCap)) +
      0.3 * Math.min(1, nonNeg(args.supply.lateUnits) / Math.max(1, nonNeg(args.demand30)))
    : 0;
  const rop =
    args.inventoryPositionUnits <= args.reorderPointUnits && args.reorderPointUnits > 0 ? args.policy.scoreRopTriggerBase : 0;
  const parts: { reason: Exclude<PriorityReason, "healthy">; score: number }[] = [
    { reason: "stockout_risk", score: finiteUnit(stockout) },
    { reason: "late_supplier", score: finiteUnit(late) },
    { reason: "excess_stock", score: finiteUnit(excess) },
    { reason: "rop_trigger", score: finiteUnit(rop) },
  ];
  const scaled = parts.map((part) => ({
    reason: part.reason,
    score: Math.min(100, Math.max(0, part.score * 100)),
  }));
  const positive = scaled.filter((part) => part.score > 1e-9);
  positive.sort((a, b) => b.score - a.score || TIE_RANK[a.reason] - TIE_RANK[b.reason]);
  const winning = positive[0]?.reason ?? "healthy";
  const priorityScore = Math.min(100, Math.max(0, Math.max(stockout, excess, late, rop) * 100));
  return {
    priorityScore: Number.isFinite(priorityScore) ? priorityScore : 0,
    breakdown: {
      stockoutComponent: scaled.find((part) => part.reason === "stockout_risk")?.score ?? 0,
      excessComponent: scaled.find((part) => part.reason === "excess_stock")?.score ?? 0,
      lateSupplierComponent: scaled.find((part) => part.reason === "late_supplier")?.score ?? 0,
      ropComponent: scaled.find((part) => part.reason === "rop_trigger")?.score ?? 0,
      winningReason: winning,
    },
  };
}

function reasonSummary(args: {
  action: RecommendedAction;
  reason: PriorityReason;
  daysOfSupply: number | null;
  firstDeficitDay: number | null;
  excessUnits: number;
  oldestDaysLate: number;
  inventoryPositionUnits: number;
  reorderPointUnits: number;
}): string {
  if (args.reason === "healthy" || args.action === "hold") {
    if (args.daysOfSupply === null) return "No forecast demand; no action required today";
    return `In policy band (${args.daysOfSupply.toFixed(1)} days of supply); no action required today`;
  }
  if (args.action === "stop_buying" || args.reason === "excess_stock") {
    return `Excess stock of ${args.excessUnits} units is above the policy band; stop buying.`;
  }
  if (args.action === "confirm_or_expedite_po") {
    return `Overdue supply needs confirmation${args.oldestDaysLate > 0 ? ` (${args.oldestDaysLate} days late)` : ""} before a replacement order.`;
  }
  if (args.firstDeficitDay !== null) {
    return `Projected stockout on day ${args.firstDeficitDay}; inventory position ${args.inventoryPositionUnits} versus reorder point ${args.reorderPointUnits}.`;
  }
  return `Inventory position ${args.inventoryPositionUnits} is at or below reorder point ${args.reorderPointUnits}.`;
}

function narrative(args: {
  action: RecommendedAction;
  winner: SupplierOptionDto | null;
  supply: SupplyPicture;
  availableUnits: number;
  inventoryPositionUnits: number;
  reorderPointUnits: number;
  safetyStockUnits: number;
  firstDeficitDay: number | null;
  firstDeficitDate: string | null;
  excessUnits: number;
  daysOfSupply: number | null;
  policy: PlanningPolicy;
}): { headline: string; rationale: string[]; assumptions: string[] } {
  const assumptions = [
    `Policy ${args.policy.version}: z = ${args.policy.serviceLevelZ} cycle service, ${args.policy.reviewPeriodDays}-day review, carrying cost ${Math.round(args.policy.annualCarryingCostRate * 100)}% of standard cost.`,
    "DTC uses shrunk weekday seasonality (alpha 0.25, clamped then normalized) and 50/30/20 velocity. Retail keeps a flat weekday factor of 1.0 so lumpy wholesale orders are not seasonalized.",
    "Contribution exposure is a margin sensitivity with fixed costs held constant. Overdue PO lines without a still-credible ETA stay out of the projected balance.",
  ];
  const position = `Available stock is ${args.availableUnits} units and inventory position is ${args.inventoryPositionUnits} against reorder point ${args.reorderPointUnits} (safety stock ${args.safetyStockUnits}).`;
  if (args.action === "reorder" && args.winner) {
    const { winner, firstDeficitDay } = args;
    const cost = `${formatUsdCents(winner.totalDecisionCostCents)} decision cost and ${formatUsdCents(winner.orderCashCents)} cash outlay.`;
    const rationale = [
      position,
      args.firstDeficitDate
        ? `Projected balance goes negative on day ${firstDeficitDay} (${args.firstDeficitDate}).`
        : "A reorder-point trigger is active before the balance turns negative inside 30 days.",
      winner.tieBreakNote
        ? `Selected via the <${args.policy.otdTieBreakCostToleranceRatio * 100}% on-time delivery tie-break with ${cost}`
        : `Minimizes decision cost with ${cost}`,
    ];
    if (firstDeficitDay !== null && winner.arrivalDay > firstDeficitDay) {
      rationale.push(`Even an immediate order arrives after the first deficit on day ${firstDeficitDay}.`);
    }
    return {
      headline: `Order ${args.winner.orderQtyUnits} units from ${args.winner.supplierName} (${args.winner.mode}) for ${args.winner.arrivalDate} arrival`,
      rationale,
      assumptions,
    };
  }
  if (args.action === "confirm_or_expedite_po") {
    const po = args.supply.overdueFollowUp;
    return {
      headline: po
        ? `Confirm or expedite ${po.poNumber} with ${po.supplierName || po.supplierCode} before placing a replacement`
        : "Confirm or expedite the overdue purchase order before placing a replacement",
      rationale: [
        position,
        args.supply.uncertainOverdueUnits > 0
          ? `${args.supply.uncertainOverdueUnits} uncertain overdue units are excluded from the credible balance until the supplier confirms an ETA.`
          : `${args.supply.lateUnits} units are late against the original promise date.`,
        "Replacement quantities stay visible as a conditional alternative and are not the recommended buy today.",
      ],
      assumptions,
    };
  }
  if (args.action === "stop_buying") {
    return {
      headline: `Stop buying; ${args.excessUnits} units sit above the policy band`,
      rationale: [
        position,
        `Excess is ${args.excessUnits} units at standard cost. ${args.supply.cancellableInboundUnits} inbound units are cancellable.`,
      ],
      assumptions,
    };
  }
  return {
    headline: "Hold; no purchase recommended today",
    rationale: [
      position,
      args.daysOfSupply === null
        ? "Forecast demand is zero, so days of supply and the reorder point stay at rest."
        : `Days of supply are ${args.daysOfSupply.toFixed(1)} and no 30-day deficit or reorder-point trigger is active.`,
    ],
    assumptions,
  };
}

export function planProduct(
  facts: ProductPlanningFacts,
  asOfDate: string = DEFAULT_AS_OF_DATE,
  policy: PlanningPolicy = DEFAULT_POLICY,
): PlanBundle {
  const asOf = isIsoDate(asOfDate) ? asOfDate : DEFAULT_AS_OF_DATE;
  const standardCostCents = standardCostOf(facts);
  const model = buildForecast(facts, asOf, policy, standardCostCents);
  const supply = classifySupply(facts, asOf, standardCostCents);
  const sources = ensureSources(facts, policy, standardCostCents);
  const primary = pickPrimary(sources);
  const horizon = comparisonHorizon(sources, policy);
  const primaryLead = Math.max(1, primary?.standard.mean ?? 1);
  const hPrimary = clampHorizon(Math.ceil(primaryLead));
  const safety = primary ? safetyStockUnits(model, hPrimary, primary.standard.std, policy) : 0;
  const reorderPointUnits = ceilUnits(demandThrough(model, hPrimary) + safety);
  const excessHorizon = clampHorizon(Math.max(90, policy.excessMinHorizonDays, hPrimary + 7));
  const demandOverExcessHorizon = demandThrough(model, excessHorizon);
  const excessUnits = floorUnits(supply.availableUnits - demandOverExcessHorizon - safety);
  const excessValueCents = nonNegInt(excessUnits * standardCostCents);
  const balanceHorizon = clampHorizon(Math.max(policy.excessMinHorizonDays, horizon, policy.stockoutHorizonDays, 90));
  const balance = projectBalance({
    asOfDate: asOf,
    horizon: balanceHorizon,
    opening: supply.availableUnits,
    receipts: supply.receipts,
    poNumbers: supply.poNumbers,
    retailDaily: model.retailDaily,
    dtcDaily: model.dtcDaily,
    safetyStockUnits: safety,
  });
  const exposure = simulatePhysical({
    startStock: supply.availableUnits,
    fromDay: 1,
    toDay: policy.stockoutHorizonDays,
    retailDaily: model.retailDaily,
    dtcDaily: model.dtcDaily,
    receipts: supply.receipts,
    retailContributionCents: model.retail.dto.unitContributionCents,
    dtcContributionCents: model.dtc.dto.unitContributionCents,
  });
  const inventoryPositionUnits = nonNegInt(supply.availableUnits + supply.firmInboundUnits);
  const demand30 = demandThrough(model, policy.stockoutHorizonDays);
  const scored = scorePlan({
    firstDeficitDay: balance.firstDeficitDay,
    exposure30dCents: exposure.exposureCents,
    excessValueCents,
    supply,
    demand30,
    inventoryPositionUnits,
    reorderPointUnits,
    policy,
  });
  const stopBuying = excessUnits > 0 && (balance.firstDeficitDay === null || balance.firstDeficitDay > policy.stockoutHorizonDays);
  const ropTriggered = inventoryPositionUnits <= reorderPointUnits && reorderPointUnits > 0;
  const stockoutTriggered = balance.firstDeficitDay !== null && balance.firstDeficitDay <= policy.stockoutHorizonDays;
  const triggered = stockoutTriggered || ropTriggered;
  const covers =
    supply.uncertainOverdueUnits > 0 &&
    uncertainOverdueCoversNeed({
      availableUnits: supply.availableUnits,
      uncertainUnits: supply.uncertainOverdueUnits,
      receipts: supply.receipts,
      model,
      horizon,
      safetyStockUnits: safety,
    });
  const conditional = triggered && covers && !stopBuying;
  const built = buildSupplierOptions({
    sources,
    model,
    supply,
    horizon,
    asOfDate: asOf,
    policy,
    stopBuying,
    conditionalReplacement: conditional,
  });
  let action: RecommendedAction = "hold";
  let winner: SupplierOptionDto | null = null;
  let tieBreakNote: string | null = null;
  if (stopBuying) {
    action = "stop_buying";
  } else if (triggered) {
    if (covers) {
      action = "confirm_or_expedite_po";
    } else {
      const choice = chooseWinner(built, policy);
      if (choice.winner && choice.winner.orderQtyUnits > 0) {
        action = "reorder";
        winner = choice.winner;
        tieBreakNote = choice.tieBreakNote;
      } else {
        action = "hold";
      }
    }
  } else if (supply.hasOverdueLine) {
    action = "confirm_or_expedite_po";
  }

  const supplierOptions = built.map((option) => ({
    ...option,
    isRecommended: winner !== null && option.optionId === winner.optionId,
    tieBreakNote: winner !== null && option.optionId === winner.optionId ? tieBreakNote : null,
  }));
  const chosen = supplierOptions.find((option) => option.isRecommended) ?? null;
  const confirmPo = action === "confirm_or_expedite_po" ? supply.overdueFollowUp : null;
  const recommendedSupplierCode = chosen?.supplierCode ?? confirmPo?.supplierCode ?? primary?.fact.supplierCode ?? "UNSET";
  const recommendedSupplierName =
    (chosen?.supplierName ?? confirmPo?.supplierName ?? primary?.fact.supplierName) || recommendedSupplierCode;
  const recommendedMode: ShippingMode = chosen?.mode ?? "standard";
  const recommendedQtyUnits = action === "reorder" && chosen ? chosen.orderQtyUnits : 0;
  const recommendedOrderCashCents = action === "reorder" && chosen ? chosen.orderCashCents : 0;
  let actionDeadlineDate: string | null = null;
  if (action === "reorder" && chosen && balance.firstDeficitDay !== null) {
    actionDeadlineDate = addDaysIso(asOf, Math.max(0, balance.firstDeficitDay - chosen.arrivalDay));
  } else if (action === "confirm_or_expedite_po" || action === "stop_buying") {
    actionDeadlineDate = asOf;
  }

  const d28 = demandThrough(model, 28);
  const daysOfSupply = d28 > 0 ? Math.max(0, roundTo(supply.availableUnits / (d28 / 28), 1)) : null;
  const share = retailSharePct(model);
  const categoryMeta = CATEGORY_META[facts.category];
  const story = narrative({
    action,
    winner: chosen,
    supply,
    availableUnits: supply.availableUnits,
    inventoryPositionUnits,
    reorderPointUnits,
    safetyStockUnits: safety,
    firstDeficitDay: balance.firstDeficitDay,
    firstDeficitDate: balance.firstDeficitDate,
    excessUnits,
    daysOfSupply,
    policy,
  });
  const summary: InventoryListItemDto = {
    sku: facts.sku,
    name: facts.name.trim() || facts.sku || "SKU",
    category: facts.category,
    categoryLabel: categoryMeta?.label ?? "Category",
    primarySupplierCode: primary?.fact.supplierCode ?? recommendedSupplierCode,
    primarySupplierName: primary?.fact.supplierName || primary?.fact.supplierCode || recommendedSupplierName,
    primaryChannel: channelOf(share),
    retailSharePct: share,
    priorityScore: scored.priorityScore,
    priorityScoreRounded: Math.min(100, Math.max(0, Math.round(scored.priorityScore))),
    primaryReason: scored.breakdown.winningReason,
    secondaryFlags: supplierSecondary(scored.breakdown),
    reasonSummary: reasonSummary({
      action,
      reason: scored.breakdown.winningReason,
      daysOfSupply,
      firstDeficitDay: balance.firstDeficitDay,
      excessUnits,
      oldestDaysLate: supply.oldestDaysLate,
      inventoryPositionUnits,
      reorderPointUnits,
    }),
    actionDeadlineDate,
    availableUnits: supply.availableUnits,
    onHandUnits: nonNegInt(facts.onHandUnits),
    reservedUnits: nonNegInt(facts.reservedUnits),
    firmInboundUnits: supply.firmInboundUnits,
    uncertainOverdueUnits: supply.uncertainOverdueUnits,
    trailing28dDailyUnits: nonNeg((model.retailRequested28 + model.dtcRequested28) / 28),
    forecast30dUnits: nonNeg(demandThrough(model, 30)),
    daysOfSupply,
    firstDeficitDay: balance.firstDeficitDay,
    firstDeficitDate: balance.firstDeficitDate,
    reorderPointUnits,
    safetyStockUnits: safety,
    exposure30dCents: exposure.exposureCents,
    excessUnits,
    excessValueCents,
    oldestDaysLate: supply.oldestDaysLate,
    lateUnits: supply.lateUnits,
    recommendedAction: action,
    recommendedQtyUnits,
    recommendedSupplierCode,
    recommendedSupplierName,
    recommendedOrderCashCents,
    recommendedMode,
    standardCostCents,
    isPinnedScenario: facts.isPinnedScenario === true,
  };

  const result: PlanningEvaluationResult = {
    summary,
    annualNetSalesCents: model.annualNetSalesCents,
    annualShippedUnits: model.annualShippedUnits,
    comparisonHorizonDays: horizon,
    excessHorizonDays: excessHorizon,
    cancellableInboundUnits: supply.cancellableInboundUnits,
    cancellableInboundValueCents: supply.cancellableInboundValueCents,
    pooledResidualStdUnits: nonNeg(model.sigmaD),
    inventoryPositionUnits,
    recommendationHeadline: story.headline,
    recommendationRationale: story.rationale,
    policyAssumptions: story.assumptions,
    scoreBreakdown: scored.breakdown,
    channelForecasts: [model.retail.dto, model.dtc.dto],
    supplierOptions,
    dailyBalance: balance.points,
  };
  assertNoInvalidNumbers(result);
  return {
    result,
    asOfDate: asOf,
    policy,
    model,
    supply,
    sources,
    horizon,
    balanceHorizon,
    safetyStockUnits: safety,
  };
}

function supplierSecondary(breakdown: ScoreComponentBreakdown): PriorityReason[] {
  const parts: { reason: Exclude<PriorityReason, "healthy">; score: number }[] = [
    { reason: "stockout_risk", score: breakdown.stockoutComponent },
    { reason: "late_supplier", score: breakdown.lateSupplierComponent },
    { reason: "excess_stock", score: breakdown.excessComponent },
    { reason: "rop_trigger", score: breakdown.ropComponent },
  ];
  return parts
    .filter((part) => part.reason !== breakdown.winningReason && part.score > 1e-9)
    .sort((a, b) => b.score - a.score || TIE_RANK[a.reason] - TIE_RANK[b.reason])
    .map((part) => part.reason);
}

export function evaluateProduct(
  facts: ProductPlanningFacts,
  asOfDate: string = DEFAULT_AS_OF_DATE,
  policy: PlanningPolicy = DEFAULT_POLICY,
): PlanningEvaluationResult {
  return planProduct(facts, asOfDate, policy).result;
}
