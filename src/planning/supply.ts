import type { LeadTimeSource, PlanningPolicy, ShippingMode } from "@/contracts/constants";
import type { DailyBalancePointDto, OpenPoLineDto, ProductPlanningFacts, SupplierSourceFact } from "@/contracts/inventory";
import { addDaysIso, diffDaysIso, isIsoDate } from "./dates";
import type { ForecastModel } from "./forecast";
import { demandThrough } from "./forecast";
import {
  MAX_HORIZON_DAYS,
  ceilUnits,
  clampHorizon,
  finiteOr,
  floorUnits,
  isDeficitClosing,
  nonNeg,
  nonNegInt,
  safeInt,
  sampleMeanStd,
} from "./math";

export interface ResolvedLead {
  mean: number;
  std: number;
  source: LeadTimeSource;
  quotedDays: number;
}

export interface ResolvedSource {
  fact: SupplierSourceFact;
  standard: ResolvedLead;
  expedite: ResolvedLead | null;
  otdRate: number | null;
}

export interface SupplyPicture {
  availableUnits: number;
  standardCostCents: number;
  firmInboundUnits: number;
  uncertainOverdueUnits: number;
  cancellableInboundUnits: number;
  cancellableInboundValueCents: number;
  hasOverdueLine: boolean;
  oldestDaysLate: number;
  lateUnits: number;
  /** Credible remaining units indexed by forecast day (1 = asOf). */
  receipts: Float64Array;
  poNumbers: string[][];
  overdueFollowUp: OpenPoLineDto | null;
}

export interface BalanceProjection {
  points: DailyBalancePointDto[];
  firstDeficitDay: number | null;
  firstDeficitDate: string | null;
}

export interface PhysicalResult {
  unmetRetail: number;
  unmetDtc: number;
  exposureCents: number;
  closing: number;
  inventoryDays: number;
}

function positiveLeadDays(value: number, fallback = 14): number {
  const rounded = nonNegInt(value, fallback);
  return Math.max(1, rounded > 0 ? rounded : fallback);
}

function finiteSamples(values: readonly number[]): number[] {
  const out: number[] = [];
  for (const value of values) {
    if (Number.isFinite(value)) out.push(value);
  }
  return out;
}

export function resolveStandardLead(source: SupplierSourceFact, policy: PlanningPolicy): ResolvedLead {
  const quoted = positiveLeadDays(source.quotedStandardLeadDays, 14);
  const sku = finiteSamples(source.skuCompletedLeadDays ?? []);
  const pooled = finiteSamples(source.supplierCompletedLeadDays ?? []);
  if (sku.length >= policy.minCompletedLinesForSkuLeadTime) {
    const stats = sampleMeanStd(sku);
    return {
      mean: Math.max(1, finiteOr(stats.mean, quoted)),
      std: Math.max(0, finiteOr(stats.std)),
      source: "sku_supplier_history",
      quotedDays: quoted,
    };
  }
  if (pooled.length >= policy.minCompletedLinesForSupplierPool) {
    const stats = sampleMeanStd(pooled);
    return {
      mean: Math.max(1, finiteOr(stats.mean, quoted)),
      std: Math.max(0, finiteOr(stats.std)),
      source: "supplier_pooled",
      quotedDays: quoted,
    };
  }
  const sigma = Math.max(1, Math.round(policy.quotedLeadTimeCvFallback * quoted));
  return {
    mean: quoted,
    std: Number.isFinite(sigma) ? sigma : 1,
    source: "quoted_fallback",
    quotedDays: quoted,
  };
}

export function resolveExpediteLead(source: SupplierSourceFact, standard: ResolvedLead): ResolvedLead | null {
  if (!source.expediteAvailable || source.quotedExpediteLeadDays === null || source.expediteFreightCents === null) {
    return null;
  }
  const quoted = Math.max(1, finiteOr(source.quotedExpediteLeadDays, Math.max(1, Math.round(standard.mean * 0.6))));
  const mean = Math.max(1, quoted);
  const std = Math.max(0, standard.std * (mean / Math.max(1, standard.mean)));
  return {
    mean,
    std: Number.isFinite(std) ? std : 0,
    source: standard.source,
    quotedDays: positiveLeadDays(source.quotedExpediteLeadDays, mean),
  };
}

export function leadForMode(source: ResolvedSource, mode: ShippingMode): ResolvedLead {
  if (mode === "expedite" && source.expedite !== null) return source.expedite;
  return source.standard;
}

export function resolveSources(facts: ProductPlanningFacts, policy: PlanningPolicy): ResolvedSource[] {
  const raw = Array.isArray(facts.sources) ? facts.sources : [];
  return raw.map((fact) => {
    const standard = resolveStandardLead(fact, policy);
    return {
      fact,
      standard,
      expedite: resolveExpediteLead(fact, standard),
      otdRate: null,
    };
  });
}

export function pickPrimary(sources: readonly ResolvedSource[]): ResolvedSource | null {
  for (const source of sources) {
    if (source.fact.isPrimary) return source;
  }
  return sources[0] ?? null;
}

export function safetyStockUnits(
  model: ForecastModel,
  horizonDays: number,
  sigmaL: number,
  policy: PlanningPolicy,
): number {
  const hEff = Math.max(1, clampHorizon(horizonDays));
  const demand = nonNeg(demandThrough(model, hEff));
  const avg = demand / hEff;
  const sigmaD = Math.max(0, finiteOr(model.sigmaD));
  const sigmaLead = Math.max(0, finiteOr(sigmaL));
  if (demand === 0 && sigmaD === 0) return 0;
  const inside = hEff * sigmaD * sigmaD + avg * avg * sigmaLead * sigmaLead;
  if (!Number.isFinite(inside) || inside <= 0) return 0;
  const raw = policy.serviceLevelZ * Math.sqrt(inside);
  return ceilUnits(raw);
}

function remainingUnits(line: OpenPoLineDto): number {
  const ordered = finiteOr(line.orderedUnits);
  const received = finiteOr(line.receivedUnits);
  return nonNegInt(ordered - received);
}

/**
 * Credible ETA:
 * - confirmed date on or after asOf wins;
 * - otherwise the original promise, but only when it is still on or after asOf and no confirmed date exists;
 * - a confirmed date that has already slipped past asOf is uncertain (do not fall back to the original promise).
 */
export function credibleEta(line: OpenPoLineDto, asOfDate: string): string | null {
  if (isIsoDate(line.confirmedEtaDate) && line.confirmedEtaDate >= asOfDate) return line.confirmedEtaDate;
  if (line.confirmedEtaDate === null && isIsoDate(line.originalPromiseDate) && line.originalPromiseDate >= asOfDate) {
    return line.originalPromiseDate;
  }
  return null;
}

export function classifySupply(facts: ProductPlanningFacts, asOfDate: string, standardCostCents: number): SupplyPicture {
  const onHand = nonNeg(finiteOr(facts.onHandUnits));
  const reserved = nonNeg(finiteOr(facts.reservedUnits));
  const availableUnits = nonNegInt(onHand - reserved);
  const receipts = new Float64Array(MAX_HORIZON_DAYS + 1);
  const poNumbers: string[][] = Array.from({ length: MAX_HORIZON_DAYS + 1 }, () => []);
  let firm = 0;
  let uncertain = 0;
  let cancellableUnits = 0;
  let cancellableValue = 0;
  let hasOverdue = false;
  let oldest = 0;
  let lateUnits = 0;
  let followUp: { line: OpenPoLineDto; daysLate: number; remaining: number; uncertain: boolean } | null = null;

  const lines = Array.isArray(facts.openPoLines) ? facts.openPoLines : [];
  for (const line of lines) {
    const remaining = remainingUnits(line);
    if (remaining <= 0) continue;
    const originalOk = isIsoDate(line.originalPromiseDate);
    const isLate = originalOk && line.originalPromiseDate < asOfDate;
    const daysLate = isLate ? Math.max(0, diffDaysIso(line.originalPromiseDate, asOfDate)) : 0;
    const eta = credibleEta(line, asOfDate);
    if (isLate) {
      const candidate = { line, daysLate, remaining, uncertain: eta === null };
      if (
        !followUp ||
        (Number(followUp.uncertain) - Number(candidate.uncertain) ||
          followUp.daysLate - candidate.daysLate ||
          followUp.remaining - candidate.remaining ||
          candidate.line.poNumber.localeCompare(followUp.line.poNumber)) < 0
      ) {
        followUp = candidate;
      }
      hasOverdue = true;
      lateUnits += remaining;
      if (daysLate > oldest) oldest = daysLate;
    }
    if (line.isCancellable) {
      cancellableUnits += remaining;
      const unitCost = Math.max(0, safeInt(line.unitCostCents));
      const added = remaining * unitCost;
      cancellableValue = Number.isFinite(cancellableValue + added) ? cancellableValue + added : Number.MAX_SAFE_INTEGER;
    }
    if (eta === null) {
      uncertain += remaining;
      continue;
    }
    firm += remaining;
    const day = diffDaysIso(asOfDate, eta) + 1;
    if (day >= 1 && day <= MAX_HORIZON_DAYS) {
      receipts[day] = (receipts[day] ?? 0) + remaining;
      const bucket = poNumbers[day];
      if (bucket && line.poNumber) bucket.push(line.poNumber);
    }
  }

  return {
    availableUnits,
    standardCostCents,
    firmInboundUnits: nonNegInt(firm),
    uncertainOverdueUnits: nonNegInt(uncertain),
    cancellableInboundUnits: nonNegInt(cancellableUnits),
    cancellableInboundValueCents: nonNegInt(cancellableValue),
    hasOverdueLine: hasOverdue,
    oldestDaysLate: nonNegInt(oldest),
    lateUnits: nonNegInt(lateUnits),
    receipts,
    poNumbers,
    overdueFollowUp: followUp?.line ?? null,
  };
}

export function simulatePhysical(args: {
  startStock: number;
  fromDay: number;
  toDay: number;
  retailDaily: Float64Array;
  dtcDaily: Float64Array;
  receipts: Float64Array;
  orderDay?: number | null;
  orderQty?: number;
  retailContributionCents: number;
  dtcContributionCents: number;
}): PhysicalResult {
  let stock = Math.max(0, finiteOr(args.startStock));
  let unmetRetail = 0;
  let unmetDtc = 0;
  let inventoryDays = 0;
  const fromDay = Math.max(1, Math.trunc(args.fromDay));
  const toDay = Math.min(MAX_HORIZON_DAYS, Math.trunc(args.toDay));
  const retailMargin = Math.max(0, finiteOr(args.retailContributionCents));
  const dtcMargin = Math.max(0, finiteOr(args.dtcContributionCents));
  if (toDay >= fromDay) {
    for (let day = fromDay; day <= toDay; day += 1) {
      const extra = args.orderDay === day ? Math.max(0, finiteOr(args.orderQty ?? 0)) : 0;
      const available = stock + (args.receipts[day] ?? 0) + extra;
      const retailDemand = nonNeg(args.retailDaily[day] ?? 0);
      const dtcDemand = nonNeg(args.dtcDaily[day] ?? 0);
      const takeRetail = Math.min(Math.max(0, available), retailDemand);
      const takeDtc = Math.min(Math.max(0, available - takeRetail), dtcDemand);
      unmetRetail += Math.max(0, retailDemand - takeRetail);
      unmetDtc += Math.max(0, dtcDemand - takeDtc);
      stock = Math.max(0, available - takeRetail - takeDtc);
      inventoryDays += floorUnits(stock);
    }
  }
  const exposure = unmetRetail * retailMargin + unmetDtc * dtcMargin;
  return {
    unmetRetail,
    unmetDtc,
    exposureCents: Math.max(0, safeInt(exposure)),
    closing: stock,
    inventoryDays,
  };
}

export function projectBalance(args: {
  asOfDate: string;
  horizon: number;
  opening: number;
  receipts: Float64Array;
  poNumbers: readonly (readonly string[])[];
  retailDaily: Float64Array;
  dtcDaily: Float64Array;
  safetyStockUnits: number;
  extraReceipt?: { day: number; units: number; label: string } | null;
}): BalanceProjection {
  const horizon = clampHorizon(args.horizon);
  const points: DailyBalancePointDto[] = [];
  let running = finiteOr(args.opening);
  let firstDeficitDay: number | null = null;
  for (let day = 1; day <= horizon; day += 1) {
    const opening = running;
    const baseReceipt = nonNegInt(args.receipts[day] ?? 0);
    const extra = args.extraReceipt && args.extraReceipt.day === day ? nonNegInt(args.extraReceipt.units) : 0;
    const credibleReceiptUnits = nonNegInt(baseReceipt + extra);
    const retailForecastUnits = nonNeg(args.retailDaily[day] ?? 0);
    const dtcForecastUnits = nonNeg(args.dtcDaily[day] ?? 0);
    const totalForecastUnits = nonNeg(retailForecastUnits + dtcForecastUnits);
    const closing = opening + credibleReceiptUnits - totalForecastUnits;
    const deficit = isDeficitClosing(closing);
    if (deficit && firstDeficitDay === null) firstDeficitDay = day;
    const names = [...(args.poNumbers[day] ?? [])];
    if (extra > 0 && args.extraReceipt?.label) names.push(args.extraReceipt.label);
    points.push({
      dayIndex: day,
      date: addDaysIso(args.asOfDate, day - 1),
      openingUnits: Number.isFinite(opening) ? opening : 0,
      credibleReceiptUnits,
      retailForecastUnits,
      dtcForecastUnits,
      totalForecastUnits,
      closingUnits: Number.isFinite(closing) ? closing : 0,
      safetyStockUnits: nonNegInt(args.safetyStockUnits),
      isDeficit: deficit,
      poNumbersArriving: names,
    });
    running = Number.isFinite(closing) ? closing : 0;
  }
  return {
    points,
    firstDeficitDay,
    firstDeficitDate: firstDeficitDay === null ? null : addDaysIso(args.asOfDate, firstDeficitDay - 1),
  };
}

/** True when treating uncertain overdue units as a day-1 receipt keeps stock at or above safety stock through K. */
export function uncertainOverdueCoversNeed(args: {
  availableUnits: number;
  uncertainUnits: number;
  receipts: Float64Array;
  model: ForecastModel;
  horizon: number;
  safetyStockUnits: number;
}): boolean {
  if (args.uncertainUnits <= 0) return false;
  const horizon = clampHorizon(args.horizon);
  let balance = args.availableUnits;
  for (let day = 1; day <= horizon; day += 1) {
    const demand = nonNeg((args.model.retailDaily[day] ?? 0) + (args.model.dtcDaily[day] ?? 0));
    const inbound = (args.receipts[day] ?? 0) + (day === 1 ? args.uncertainUnits : 0);
    balance = balance + inbound - demand;
    if (balance < args.safetyStockUnits - 1e-6) return false;
  }
  return true;
}
