import type { PlanningPolicy, ShippingMode } from "@/contracts/constants";
import type { SupplierOptionDto } from "@/contracts/inventory";
import { addDaysIso } from "./dates";
import type { ForecastModel } from "./forecast";
import { demandThrough } from "./forecast";
import {
  MAX_HORIZON_DAYS,
  MAX_ORDER_QTY,
  ceilUnits,
  computeOtdRate,
  finiteOr,
  formatUsdCents,
  nonNeg,
  nonNegInt,
  roundTo,
  roundUpToPack,
  safeInt,
  selectPriceTier,
} from "./math";
import {
  leadForMode,
  safetyStockUnits,
  simulatePhysical,
  type ResolvedLead,
  type ResolvedSource,
  type SupplyPicture,
} from "./supply";

const VARIANT_RANK: Record<SupplierOptionDto["variant"], number> = {
  base: 0,
  price_break: 1,
  hold_reference: 2,
};

interface ModePrep {
  source: ResolvedSource;
  mode: ShippingMode;
  lead: ResolvedLead;
  arrivalDay: number;
  stockBefore: number;
  preArrivalRetail: number;
  preArrivalDtc: number;
  preArrivalExposureCents: number;
  preArrivalInventoryDays: number;
  rawNeedUnits: number;
  safetyStockHorizonUnits: number;
}

function quotedFreight(source: ResolvedSource, mode: ShippingMode): number {
  if (mode === "expedite") return Math.max(0, safeInt(source.fact.expediteFreightCents ?? 0));
  return Math.max(0, safeInt(source.fact.standardFreightCents));
}

function surchargeFor(source: ResolvedSource, mode: ShippingMode): number {
  if (mode !== "expedite") return 0;
  return Math.max(0, safeInt(source.fact.expediteUnitSurchargeCents));
}

function unitCostFor(source: ResolvedSource, qty: number, mode: ShippingMode, standardCostCents: number): number {
  const lookupQty = Math.max(1, qty);
  const selected = selectPriceTier(source.fact.priceTiers ?? [], lookupQty);
  const base = selected > 0 ? selected : Math.max(1, standardCostCents);
  return Math.max(1, safeInt(base + surchargeFor(source, mode)));
}

function rawNeed(prepBase: {
  arrivalDay: number;
  horizon: number;
  stockBefore: number;
  receipts: Float64Array;
  model: ForecastModel;
  safety: number;
}): number {
  const end = Math.max(prepBase.arrivalDay, prepBase.horizon);
  let cumulativeReceipts = 0;
  let cumulativeDemand = 0;
  let required = 0;
  for (let day = prepBase.arrivalDay; day <= end; day += 1) {
    cumulativeReceipts += prepBase.receipts[day] ?? 0;
    cumulativeDemand += nonNeg((prepBase.model.retailDaily[day] ?? 0) + (prepBase.model.dtcDaily[day] ?? 0));
    const needed = prepBase.safety - prepBase.stockBefore - cumulativeReceipts + cumulativeDemand;
    if (needed > required) required = needed;
  }
  return ceilUnits(required);
}

function prepareMode(
  source: ResolvedSource,
  mode: ShippingMode,
  model: ForecastModel,
  supply: SupplyPicture,
  horizon: number,
  policy: PlanningPolicy,
): ModePrep {
  const lead = leadForMode(source, mode);
  const arrivalDay = Math.max(1, Math.min(MAX_HORIZON_DAYS, Math.ceil(finiteOr(lead.mean, 1))));
  const pre = simulatePhysical({
    startStock: supply.availableUnits,
    fromDay: 1,
    toDay: arrivalDay - 1,
    retailDaily: model.retailDaily,
    dtcDaily: model.dtcDaily,
    receipts: supply.receipts,
    retailContributionCents: model.retail.dto.unitContributionCents,
    dtcContributionCents: model.dtc.dto.unitContributionCents,
  });
  const safety = safetyStockUnits(model, horizon, lead.std, policy);
  const need = rawNeed({
    arrivalDay,
    horizon,
    stockBefore: pre.closing,
    receipts: supply.receipts,
    model,
    safety,
  });
  return {
    source,
    mode,
    lead,
    arrivalDay,
    stockBefore: pre.closing,
    preArrivalRetail: pre.unmetRetail,
    preArrivalDtc: pre.unmetDtc,
    preArrivalExposureCents: pre.exposureCents,
    preArrivalInventoryDays: pre.inventoryDays,
    rawNeedUnits: need,
    safetyStockHorizonUnits: safety,
  };
}

export interface QuoteArgs {
  prep: ModePrep;
  variant: SupplierOptionDto["variant"];
  orderQtyUnits: number;
  model: ForecastModel;
  supply: SupplyPicture;
  horizon: number;
  asOfDate: string;
  policy: PlanningPolicy;
  conditional: boolean;
}

export function quoteOption(args: QuoteArgs): SupplierOptionDto {
  const { prep, model, supply, policy } = args;
  const source = prep.source;
  const qty = Math.min(MAX_ORDER_QTY, nonNegInt(args.orderQtyUnits));
  const variant = qty === 0 ? "hold_reference" : args.variant;
  const moq = Math.max(1, nonNegInt(source.fact.moqUnits, 1));
  const pack = Math.max(1, nonNegInt(source.fact.packSizeUnits, 1));
  const tierUnitCostCents = unitCostFor(source, qty > 0 ? qty : moq, prep.mode, supply.standardCostCents);
  const freightCents = quotedFreight(source, prep.mode);
  const orderCashCents = qty > 0 ? nonNegInt(tierUnitCostCents * qty + freightCents) : 0;
  const end = args.horizon;
  const onTime = simulatePhysical({
    startStock: prep.stockBefore,
    fromDay: prep.arrivalDay,
    toDay: end,
    retailDaily: model.retailDaily,
    dtcDaily: model.dtcDaily,
    receipts: supply.receipts,
    orderDay: qty > 0 ? prep.arrivalDay : null,
    orderQty: qty,
    retailContributionCents: model.retail.dto.unitContributionCents,
    dtcContributionCents: model.dtc.dto.unitContributionCents,
  });
  const preHorizon = prep.arrivalDay <= end + 1 ? null : simulatePhysical({
    startStock: supply.availableUnits,
    fromDay: 1,
    toDay: end,
    retailDaily: model.retailDaily,
    dtcDaily: model.dtcDaily,
    receipts: supply.receipts,
    retailContributionCents: model.retail.dto.unitContributionCents,
    dtcContributionCents: model.dtc.dto.unitContributionCents,
  });
  const inventoryDays = (preHorizon?.inventoryDays ?? prep.preArrivalInventoryDays) + onTime.inventoryDays;
  const carryingCostCents = Math.max(
    0,
    safeInt(inventoryDays * ((supply.standardCostCents * policy.annualCarryingCostRate) / 365)),
  );
  const acquisitionVarianceCents = qty > 0 ? safeInt((tierUnitCostCents - supply.standardCostCents) * qty) : 0;
  const freightCharged = qty > 0 ? freightCents : 0;
  const totalDecisionCostCents = safeInt(
    (preHorizon?.exposureCents ?? prep.preArrivalExposureCents) + onTime.exposureCents + freightCharged + carryingCostCents + acquisitionVarianceCents,
  );
  const demandOnArrival = nonNeg((model.retailDaily[prep.arrivalDay] ?? 0) + (model.dtcDaily[prep.arrivalDay] ?? 0));
  const closingAtArrival = Math.max(0, prep.stockBefore + (supply.receipts[prep.arrivalDay] ?? 0) + qty - demandOnArrival);
  const avgDaily28 = demandThrough(model, 28) / 28;
  const postOrderCoverDays = avgDaily28 > 1e-9 ? Math.max(0, roundTo(closingAtArrival / avgDaily28, 1)) : null;
  const delayDays = Math.max(0, Math.round(finiteOr(source.fact.supplierAvgDelayWhenLateDays)));
  let lateUnits = 0;
  let lateExposure = 0;
  if (qty > 0 && delayDays > 0) {
    const lateEnd = Math.max(end, prep.arrivalDay + delayDays);
    const late = simulatePhysical({
      startStock: prep.stockBefore,
      fromDay: prep.arrivalDay,
      toDay: lateEnd,
      retailDaily: model.retailDaily,
      dtcDaily: model.dtcDaily,
      receipts: supply.receipts,
      orderDay: prep.arrivalDay + delayDays,
      orderQty: qty,
      retailContributionCents: model.retail.dto.unitContributionCents,
      dtcContributionCents: model.dtc.dto.unitContributionCents,
    });
    const onTimeExtended = simulatePhysical({
      startStock: prep.stockBefore,
      fromDay: prep.arrivalDay,
      toDay: lateEnd,
      retailDaily: model.retailDaily,
      dtcDaily: model.dtcDaily,
      receipts: supply.receipts,
      orderDay: prep.arrivalDay,
      orderQty: qty,
      retailContributionCents: model.retail.dto.unitContributionCents,
      dtcContributionCents: model.dtc.dto.unitContributionCents,
    });
    lateUnits = Math.max(0, nonNegInt(late.unmetRetail + late.unmetDtc - (onTimeExtended.unmetRetail + onTimeExtended.unmetDtc)));
    lateExposure = Math.max(0, safeInt(late.exposureCents - onTimeExtended.exposureCents));
  }
  const numerator = nonNegInt(source.fact.supplierOtdNumerator);
  const denominator = nonNegInt(source.fact.supplierOtdDenominator);
  const otdRate = computeOtdRate(numerator, denominator);
  const summary = tradeoffText(source, prep, qty, variant, args.conditional);
  const capped = Math.max(prep.rawNeedUnits, moq) > Math.floor(MAX_ORDER_QTY / pack) * pack;
  return {
    optionId: `${source.fact.supplierCode}:${prep.mode}:${variant}`,
    supplierCode: source.fact.supplierCode,
    supplierName: source.fact.supplierName || source.fact.supplierCode,
    isPrimary: source.fact.isPrimary === true,
    mode: prep.mode,
    variant,
    leadTimeMeanDays: Math.max(1, finiteOr(prep.lead.mean, 1)),
    leadTimeStdDays: Math.max(0, finiteOr(prep.lead.std)),
    leadTimeSource: prep.lead.source,
    quotedLeadDays: Math.max(1, prep.lead.quotedDays),
    arrivalDay: prep.arrivalDay,
    arrivalDate: addDaysIso(args.asOfDate, prep.arrivalDay - 1),
    moqUnits: moq,
    packSizeUnits: pack,
    rawNeedUnits: prep.rawNeedUnits,
    orderQtyUnits: qty,
    tierUnitCostCents,
    freightCents,
    orderCashCents,
    carryingCostCents,
    acquisitionVarianceCents,
    preArrivalUnmetRetailUnits: nonNegInt(prep.preArrivalRetail),
    preArrivalUnmetDtcUnits: nonNegInt(prep.preArrivalDtc),
    preArrivalExposureCents: nonNegInt(prep.preArrivalExposureCents),
    residualUnmetUnits: nonNegInt(onTime.unmetRetail + onTime.unmetDtc),
    residualExposureCents: nonNegInt(onTime.exposureCents),
    totalDecisionCostCents,
    postOrderCoverDays,
    safetyStockHorizonUnits: nonNegInt(prep.safetyStockHorizonUnits),
    otdRate,
    otdNumerator: numerator,
    otdDenominator: denominator,
    historicalAvgDelayDays: Math.max(0, finiteOr(source.fact.supplierAvgDelayWhenLateDays)),
    lateSensitivityDelayDays: delayDays,
    lateSensitivityExtraUnmetUnits: lateUnits,
    lateSensitivityExtraExposureCents: lateExposure,
    isRecommended: false,
    tradeOffSummary: capped ? `${summary} The order cap prevents meeting the full need or minimum order in whole packs.` : summary,
    tieBreakNote: null,
  };
}

function tradeoffText(
  source: ResolvedSource,
  prep: ModePrep,
  qty: number,
  variant: SupplierOptionDto["variant"],
  conditional: boolean,
): string {
  const otd =
    source.fact.supplierOtdDenominator > 0
      ? `${nonNegInt(source.fact.supplierOtdNumerator)}/${nonNegInt(source.fact.supplierOtdDenominator)}`
      : "n/a";
  const base =
    qty > 0
      ? `${variant === "price_break" ? "Price-break order" : "Base order"} of ${qty} units from ${source.fact.supplierName} by ${prep.mode} freight, arriving day ${prep.arrivalDay}. OTD ${otd}.`
      : `Reference only: no order placed with ${source.fact.supplierName}. MOQ ${Math.max(1, nonNegInt(source.fact.moqUnits, 1))}, pack ${Math.max(1, nonNegInt(source.fact.packSizeUnits, 1))}, ${prep.mode} lead ${roundTo(prep.lead.mean, 1)} days, OTD ${otd}.`;
  return conditional && qty > 0 ? `Conditional replacement if the overdue PO is not confirmed: ${base}` : base;
}

function nextPriceBreakQty(source: ResolvedSource, qBase: number, policy: PlanningPolicy): number | null {
  const tiers = [...(source.fact.priceTiers ?? [])].sort((a, b) => a.minQtyUnits - b.minQtyUnits || a.unitCostCents - b.unitCostCents);
  const pack = Math.max(1, nonNegInt(source.fact.packSizeUnits, 1));
  const baseCost = selectPriceTier(tiers, qBase);
  for (const tier of tiers) {
    if (tier.minQtyUnits <= qBase) continue;
    const qTier = roundUpToPack(tier.minQtyUnits, pack);
    if (qTier < tier.minQtyUnits) break;
    if (qTier <= qBase) continue;
    if (qTier > policy.priceBreakMaxMultipleOfBase * qBase) break;
    const tierCost = selectPriceTier(tiers, qTier);
    if (tierCost < baseCost) return qTier;
  }
  return null;
}

export function buildSupplierOptions(args: {
  sources: readonly ResolvedSource[];
  model: ForecastModel;
  supply: SupplyPicture;
  horizon: number;
  asOfDate: string;
  policy: PlanningPolicy;
  stopBuying: boolean;
  conditionalReplacement: boolean;
}): SupplierOptionDto[] {
  const options: SupplierOptionDto[] = [];
  for (const source of args.sources) {
    const modes: ShippingMode[] = source.expedite ? ["standard", "expedite"] : ["standard"];
    for (const mode of modes) {
      const prep = prepareMode(source, mode, args.model, args.supply, args.horizon, args.policy);
      const pack = Math.max(1, nonNegInt(source.fact.packSizeUnits, 1));
      const moq = Math.max(1, nonNegInt(source.fact.moqUnits, 1));
      if (args.stopBuying || prep.rawNeedUnits <= 0) {
        options.push(
          quoteOption({
            prep,
            variant: "hold_reference",
            orderQtyUnits: 0,
            model: args.model,
            supply: args.supply,
            horizon: args.horizon,
            asOfDate: args.asOfDate,
            policy: args.policy,
            conditional: false,
          }),
        );
        continue;
      }
      const qBase = roundUpToPack(Math.max(prep.rawNeedUnits, moq), pack);
      options.push(
        quoteOption({
          prep,
          variant: "base",
          orderQtyUnits: qBase,
          model: args.model,
          supply: args.supply,
          horizon: args.horizon,
          asOfDate: args.asOfDate,
          policy: args.policy,
          conditional: args.conditionalReplacement,
        }),
      );
      const qTier = nextPriceBreakQty(source, qBase, args.policy);
      if (qTier !== null && qTier !== qBase) {
        options.push(
          quoteOption({
            prep,
            variant: "price_break",
            orderQtyUnits: qTier,
            model: args.model,
            supply: args.supply,
            horizon: args.horizon,
            asOfDate: args.asOfDate,
            policy: args.policy,
            conditional: args.conditionalReplacement,
          }),
        );
      }
    }
  }
  options.sort((a, b) => {
    const code = a.supplierCode.localeCompare(b.supplierCode);
    if (code !== 0) return code;
    if (a.mode !== b.mode) return a.mode === "standard" ? -1 : 1;
    return (VARIANT_RANK[a.variant] ?? 0) - (VARIANT_RANK[b.variant] ?? 0);
  });
  return options;
}

export function chooseWinner(
  options: readonly SupplierOptionDto[],
  policy: PlanningPolicy,
): { winner: SupplierOptionDto | null; tieBreakNote: string | null } {
  const feasible = options.filter(
    (option) => option.orderQtyUnits >= option.moqUnits && option.orderQtyUnits % option.packSizeUnits === 0,
  );
  if (feasible.length === 0) return { winner: null, tieBreakNote: null };
  let minCost = feasible[0]?.totalDecisionCostCents ?? 0;
  for (const option of feasible) {
    if (option.totalDecisionCostCents < minCost) minCost = option.totalDecisionCostCents;
  }
  const tolerance = Math.abs(minCost) * policy.otdTieBreakCostToleranceRatio;
  const band = feasible.filter((option) =>
    option.totalDecisionCostCents === minCost || option.totalDecisionCostCents - minCost < tolerance,
  );
  band.sort((a, b) => {
    const otdA = a.otdRate ?? -1;
    const otdB = b.otdRate ?? -1;
    if (otdB !== otdA) return otdB - otdA;
    if (a.arrivalDay !== b.arrivalDay) return a.arrivalDay - b.arrivalDay;
    if (a.orderCashCents !== b.orderCashCents) return a.orderCashCents - b.orderCashCents;
    return a.supplierCode.localeCompare(b.supplierCode);
  });
  const winner = band[0] ?? null;
  if (!winner || band.length < 2) return { winner, tieBreakNote: null };
  const otd = winner.otdRate === null ? "n/a" : `${winner.otdNumerator}/${winner.otdDenominator}`;
  const other = band.find((option) => option.optionId !== winner.optionId);
  const pct = Math.round(policy.otdTieBreakCostToleranceRatio * 100);
  const note = `On-time delivery tie-break: ${winner.supplierName} (${otd}) wins the cost tie band (under ${pct}% above the ${formatUsdCents(minCost)} minimum decision cost)${other ? ` over ${other.supplierName}` : ""}.`;
  return { winner, tieBreakNote: note };
}

export function requoteOption(args: {
  option: SupplierOptionDto;
  qty: number;
  arrivalDay: number;
  source: ResolvedSource;
  model: ForecastModel;
  supply: SupplyPicture;
  horizon: number;
  asOfDate: string;
  policy: PlanningPolicy;
  conditional: boolean;
}): SupplierOptionDto {
  const qty = Math.min(MAX_ORDER_QTY, nonNegInt(args.qty));
  const { arrivalDay } = args;
  const pre = simulatePhysical({
    startStock: args.supply.availableUnits,
    fromDay: 1,
    toDay: arrivalDay - 1,
    retailDaily: args.model.retailDaily,
    dtcDaily: args.model.dtcDaily,
    receipts: args.supply.receipts,
    retailContributionCents: args.model.retail.dto.unitContributionCents,
    dtcContributionCents: args.model.dtc.dto.unitContributionCents,
  });
  return quoteOption({
    prep: {
      source: args.source,
      mode: args.option.mode,
      lead: {
        mean: args.option.leadTimeMeanDays,
        std: args.option.leadTimeStdDays,
        source: args.option.leadTimeSource,
        quotedDays: args.option.quotedLeadDays,
      },
      arrivalDay,
      stockBefore: pre.closing,
      preArrivalRetail: pre.unmetRetail,
      preArrivalDtc: pre.unmetDtc,
      preArrivalExposureCents: pre.exposureCents,
      preArrivalInventoryDays: pre.inventoryDays,
      rawNeedUnits: args.option.rawNeedUnits,
      safetyStockHorizonUnits: args.option.safetyStockHorizonUnits,
    },
    variant: args.qty === args.option.orderQtyUnits ? args.option.variant : "base",
    orderQtyUnits: qty,
    model: args.model,
    supply: args.supply,
    horizon: args.horizon,
    asOfDate: args.asOfDate,
    policy: args.policy,
    conditional: args.conditional,
  });
}
