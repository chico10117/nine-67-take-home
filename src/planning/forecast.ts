import type { PlanningPolicy } from "@/contracts/constants";
import type { ChannelForecastBreakdown, ProductPlanningFacts } from "@/contracts/inventory";
import { weekdayBack, weekdayForward, weekdayUtc, diffDaysIso, isIsoDate } from "./dates";
import { MAX_HISTORY_BACK, MAX_HORIZON_DAYS, finiteOr, nonNeg, nonNegInt, safeInt } from "./math";

export interface ChannelModel {
  dto: ChannelForecastBreakdown;
  /** Weekday factors indexed 0 = Sunday .. 6 = Saturday. Retail is always 1. */
  seasonality: number[];
  velocity: number;
  trend: number;
}

export interface ForecastModel {
  retail: ChannelModel;
  dtc: ChannelModel;
  sigmaD: number;
  asOfWeekday: number;
  retailDaily: Float64Array;
  dtcDaily: Float64Array;
  demandPrefix: Float64Array;
  annualNetSalesCents: number;
  annualShippedUnits: number;
  retailRequested28: number;
  dtcRequested28: number;
}

interface HistorySeries {
  retail: Float64Array;
  dtc: Float64Array;
  earliestBack: number;
  annualNetSalesCents: number;
  annualShippedUnits: number;
  retailRequested28: number;
  dtcRequested28: number;
  retailShip90: number;
  retailRev90: number;
  retailVar90: number;
  dtcShip90: number;
  dtcRev90: number;
  dtcVar90: number;
  retailShipAll: number;
  retailRevAll: number;
  retailVarAll: number;
  dtcShipAll: number;
  dtcRevAll: number;
  dtcVarAll: number;
}

function demandValue(value: number): number {
  return nonNeg(value);
}

function alignHistory(facts: ProductPlanningFacts, asOfDate: string): HistorySeries {
  const retail = new Float64Array(MAX_HISTORY_BACK + 1);
  const dtc = new Float64Array(MAX_HISTORY_BACK + 1);
  let earliestBack = 0;
  let annualNet = 0;
  let annualShipped = 0;
  let retailRequested28 = 0;
  let dtcRequested28 = 0;
  let retailShip90 = 0;
  let retailRev90 = 0;
  let retailVar90 = 0;
  let dtcShip90 = 0;
  let dtcRev90 = 0;
  let dtcVar90 = 0;
  let retailShipAll = 0;
  let retailRevAll = 0;
  let retailVarAll = 0;
  let dtcShipAll = 0;
  let dtcRevAll = 0;
  let dtcVarAll = 0;

  const history = Array.isArray(facts.salesHistory) ? facts.salesHistory : [];
  for (const day of history) {
    if (!isIsoDate(day.date)) continue;
    const back = diffDaysIso(day.date, asOfDate);
    if (back < 1) continue;
    const retailReq = demandValue(day.retailRequested);
    const dtcReq = demandValue(day.dtcRequested);
    const retailShip = demandValue(day.retailShipped);
    const dtcShip = demandValue(day.dtcShipped);
    const retailRev = finiteOr(day.retailNetRevenueCents);
    const dtcRev = finiteOr(day.dtcNetRevenueCents);
    const retailVar = finiteOr(day.retailVariableCostCents);
    const dtcVar = finiteOr(day.dtcVariableCostCents);

    annualShipped += retailShip + dtcShip;
    annualNet += retailRev + dtcRev;
    retailShipAll += retailShip;
    retailRevAll += retailRev;
    retailVarAll += retailVar;
    dtcShipAll += dtcShip;
    dtcRevAll += dtcRev;
    dtcVarAll += dtcVar;

    if (back <= 90) {
      retailShip90 += retailShip;
      retailRev90 += retailRev;
      retailVar90 += retailVar;
      dtcShip90 += dtcShip;
      dtcRev90 += dtcRev;
      dtcVar90 += dtcVar;
    }
    if (back <= 28) {
      retailRequested28 += retailReq;
      dtcRequested28 += dtcReq;
    }
    if (back <= MAX_HISTORY_BACK) {
      retail[back] = (retail[back] ?? 0) + retailReq;
      dtc[back] = (dtc[back] ?? 0) + dtcReq;
      if (back > earliestBack) earliestBack = back;
    }
  }

  return {
    retail,
    dtc,
    earliestBack,
    annualNetSalesCents: Math.max(0, safeInt(annualNet)),
    annualShippedUnits: nonNegInt(annualShipped),
    retailRequested28,
    dtcRequested28,
    retailShip90,
    retailRev90,
    retailVar90,
    dtcShip90,
    dtcRev90,
    dtcVar90,
    retailShipAll,
    retailRevAll,
    retailVarAll,
    dtcShipAll,
    dtcRevAll,
    dtcVarAll,
  };
}

function windowLength(startBack: number, earliestBack: number, maxLen: number): number {
  if (earliestBack < startBack) return 0;
  return Math.min(maxLen, earliestBack - startBack + 1);
}

function factorAt(factors: readonly number[], weekday: number): number {
  const factor = factors[weekday];
  if (factor === undefined || !Number.isFinite(factor) || factor <= 1e-12) return 1;
  return factor;
}

/** Returns true when weekday seasonality is applied. Factors are written into `out`. */
function computeDtcSeasonality(
  series: Float64Array,
  startBack: number,
  earliestBack: number,
  asOfWeekday: number,
  policy: PlanningPolicy,
  out: number[],
): boolean {
  for (let w = 0; w < 7; w += 1) out[w] = 1;
  const maxLen = Math.max(7, policy.dtcSeasonalityWeeks * 7);
  const window = windowLength(startBack, earliestBack, maxLen);
  if (window < 1) return false;

  let total = 0;
  let active = 0;
  const sumW = [0, 0, 0, 0, 0, 0, 0];
  const cntW = [0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < window; i += 1) {
    const back = startBack + i;
    const value = series[back] ?? 0;
    total += value;
    if (value > 0) active += 1;
    const weekday = weekdayBack(asOfWeekday, back);
    sumW[weekday] = (sumW[weekday] ?? 0) + value;
    cntW[weekday] = (cntW[weekday] ?? 0) + 1;
  }
  const overall = total / window;
  if (active < policy.dtcSeasonalityMinActiveDays || !(overall > 0)) return false;
  const alpha = policy.dtcSeasonalityShrinkageAlpha;
  const denom = overall * (1 + alpha);
  if (!(denom > 0)) return false;

  const raw = [0, 0, 0, 0, 0, 0, 0];
  for (let w = 0; w < 7; w += 1) {
    const count = cntW[w] ?? 0;
    const meanW = count > 0 ? (sumW[w] ?? 0) / count : overall;
    let factor = (meanW + alpha * overall) / denom;
    if (!Number.isFinite(factor)) factor = 1;
    raw[w] = Math.min(policy.dtcSeasonalityMaxFactor, Math.max(policy.dtcSeasonalityMinFactor, factor));
  }
  let sum = 0;
  for (const factor of raw) sum += factor;
  if (!(sum > 0)) return false;
  const scale = 7 / sum;
  for (let w = 0; w < 7; w += 1) out[w] = (raw[w] ?? 1) * scale;
  return true;
}

function support(series: Float64Array, startBack: number, fromOffset: number, toOffset: number): {
  total: number;
  active: number;
} {
  let total = 0;
  let active = 0;
  for (let offset = fromOffset; offset <= toOffset; offset += 1) {
    const value = series[startBack + offset - 1] ?? 0;
    total += value;
    if (value > 0) active += 1;
  }
  return { total, active };
}

function meanRange(
  series: Float64Array,
  startBack: number,
  fromOffset: number,
  toOffset: number,
  asOfWeekday: number,
  seasonality: readonly number[] | null,
): number {
  let sum = 0;
  const count = toOffset - fromOffset + 1;
  if (count <= 0) return 0;
  for (let offset = fromOffset; offset <= toOffset; offset += 1) {
    const back = startBack + offset - 1;
    const value = series[back] ?? 0;
    if (seasonality) {
      const factor = factorAt(seasonality, weekdayBack(asOfWeekday, back));
      sum += value / factor;
    } else {
      sum += value;
    }
  }
  return sum / count;
}

interface ChannelFit {
  velocity: number;
  method: ChannelForecastBreakdown["velocityMethod"];
  seasonality: number[];
  seasonalityApplied: boolean;
  trend: number;
  trendApplied: boolean;
  trendSkipReason: string | null;
}

function fitChannel(
  channel: "retail" | "dtc",
  series: Float64Array,
  startBack: number,
  earliestBack: number,
  asOfWeekday: number,
  policy: PlanningPolicy,
): ChannelFit {
  const seasonality = [1, 1, 1, 1, 1, 1, 1];
  let seasonalityApplied = false;
  if (channel === "dtc") {
    seasonalityApplied = computeDtcSeasonality(series, startBack, earliestBack, asOfWeekday, policy, seasonality);
  }
  const adjust = channel === "dtc" ? seasonality : null;
  const m7 = meanRange(series, startBack, 1, 7, asOfWeekday, adjust);
  const m8 = meanRange(series, startBack, 8, 28, asOfWeekday, adjust);
  const m29 = meanRange(series, startBack, 29, 56, asOfWeekday, adjust);
  const m128 = meanRange(series, startBack, 1, 28, asOfWeekday, adjust);
  const m2956 = m29;

  let velocity = 0;
  let method: ChannelForecastBreakdown["velocityMethod"] = channel === "dtc" ? "dtc_50_30_20" : "retail_flat_56d";
  if (channel === "dtc") {
    const [w1, w2, w3] = policy.dtcVelocityWeights;
    velocity = (w1 ?? 0) * m7 + (w2 ?? 0) * m8 + (w3 ?? 0) * m29;
    method = "dtc_50_30_20";
  } else {
    const active56 = support(series, startBack, 1, 56).active;
    if (active56 >= policy.retailMinActivePoDaysForWeighted) {
      const [w1, w2, w3] = policy.retailVelocityWeights;
      velocity = (w1 ?? 0) * m7 + (w2 ?? 0) * m8 + (w3 ?? 0) * m29;
      method = "retail_15_45_40";
    } else {
      velocity = meanRange(series, startBack, 1, 56, asOfWeekday, null);
      method = "retail_flat_56d";
    }
  }
  if (!Number.isFinite(velocity) || velocity < 0) velocity = 0;

  const gateA = support(series, startBack, 1, 28);
  const gateB = support(series, startBack, 29, 56);
  const activeOk = gateA.active >= policy.trendMinActiveDaysPerWindow && gateB.active >= policy.trendMinActiveDaysPerWindow;
  const unitsOk = gateA.total >= policy.trendMinUnitsPerWindow && gateB.total >= policy.trendMinUnitsPerWindow;
  let trend = 0;
  let trendApplied = false;
  let trendSkipReason: string | null = null;
  if (activeOk && unitsOk && m128 > 0 && m2956 > 0) {
    const raw = Math.pow(m128 / m2956, 1 / policy.trendProjectionCapDays) - 1;
    trend = Number.isFinite(raw) ? Math.min(policy.trendDailyClipAbs, Math.max(-policy.trendDailyClipAbs, raw)) : 0;
    trendApplied = true;
  } else if (!activeOk) {
    trendSkipReason = `Insufficient active days (<${policy.trendMinActiveDaysPerWindow}) in trailing 28d or prior 28d window`;
  } else if (!unitsOk) {
    trendSkipReason = `Fewer than ${policy.trendMinUnitsPerWindow} requested units in one or both 28d windows`;
  } else {
    trendSkipReason = "Non-positive mean in one or both 28-day windows";
  }

  return { velocity, method, seasonality, seasonalityApplied, trend, trendApplied, trendSkipReason };
}

function unitEconomics(
  ship90: number,
  rev90: number,
  var90: number,
  shipAll: number,
  revAll: number,
  varAll: number,
  defaultPrice: number,
  defaultVariable: number,
  standardCostCents: number,
): { avgNetPriceCents: number; avgVariableCostCents: number; unitContributionCents: number } {
  const shipped = ship90 > 0 ? ship90 : shipAll;
  const revenue = ship90 > 0 ? rev90 : revAll;
  const variable = ship90 > 0 ? var90 : varAll;
  let avgNet = 0;
  let avgVar = 0;
  if (shipped > 0) {
    avgNet = Math.max(0, safeInt(revenue / shipped));
    avgVar = Math.max(0, safeInt(variable / shipped));
  } else {
    avgNet = Math.max(0, safeInt(defaultPrice));
    avgVar = Math.max(0, safeInt(defaultVariable));
  }
  return {
    avgNetPriceCents: avgNet,
    avgVariableCostCents: avgVar,
    unitContributionCents: safeInt(avgNet - standardCostCents - avgVar),
  };
}

function predictPooled(
  history: HistorySeries,
  daysBack: number,
  asOfWeekday: number,
  policy: PlanningPolicy,
): number {
  const startBack = daysBack + 1;
  const retailFit = fitChannel("retail", history.retail, startBack, history.earliestBack, asOfWeekday, policy);
  const dtcFit = fitChannel("dtc", history.dtc, startBack, history.earliestBack, asOfWeekday, policy);
  const weekday = weekdayBack(asOfWeekday, daysBack);
  const retail = retailFit.velocity * factorAt(retailFit.seasonality, weekday) * (1 + retailFit.trend);
  const dtc = dtcFit.velocity * factorAt(dtcFit.seasonality, weekday) * (1 + dtcFit.trend);
  const pooled = nonNeg(retail) + nonNeg(dtc);
  return Number.isFinite(pooled) ? pooled : 0;
}

function pooledResidualStd(history: HistorySeries, asOfWeekday: number, policy: PlanningPolicy): number {
  const residuals: number[] = [];
  for (let back = 56; back >= 1; back -= 1) {
    const predicted = predictPooled(history, back, asOfWeekday, policy);
    const actual = (history.retail[back] ?? 0) + (history.dtc[back] ?? 0);
    const residual = actual - predicted;
    residuals.push(Number.isFinite(residual) ? residual : 0);
  }
  if (residuals.length < 2) return 0;
  let sum = 0;
  for (const residual of residuals) sum += residual;
  const mean = sum / residuals.length;
  let square = 0;
  for (const residual of residuals) {
    const delta = residual - mean;
    square += delta * delta;
  }
  const std = Math.sqrt(square / (residuals.length - 1));
  return Number.isFinite(std) && std > 0 ? std : 0;
}

function fillDaily(fit: ChannelFit, asOfWeekday: number, trendCapDays: number, out: Float64Array): number {
  const trendCap = Math.max(1, Math.trunc(trendCapDays));
  let growth = 1 + fit.trend;
  if (!Number.isFinite(growth) || growth <= 0) growth = 1;
  const scaleAtCap = fit.trend === 0 ? 1 : Math.pow(growth, trendCap);
  let forecast30 = 0;
  for (let t = 1; t <= MAX_HORIZON_DAYS; t += 1) {
    const season = factorAt(fit.seasonality, weekdayForward(asOfWeekday, t));
    const growthScale = t >= trendCap ? scaleAtCap : fit.trend === 0 ? 1 : Math.pow(growth, Math.min(t, trendCap));
    const forecast = nonNeg(fit.velocity * season * (Number.isFinite(growthScale) ? growthScale : 1));
    out[t] = forecast;
    if (t <= 30) forecast30 += forecast;
  }
  return forecast30;
}

export function demandThrough(model: ForecastModel, horizon: number): number {
  if (!Number.isFinite(horizon) || horizon <= 0) return 0;
  const day = Math.min(MAX_HORIZON_DAYS, Math.ceil(horizon));
  return model.demandPrefix[day] ?? 0;
}

export function buildForecast(
  facts: ProductPlanningFacts,
  asOfDate: string,
  policy: PlanningPolicy,
  standardCostCents: number,
): ForecastModel {
  const history = alignHistory(facts, asOfDate);
  const asOfWeekday = weekdayUtc(asOfDate);
  const retailFit = fitChannel("retail", history.retail, 1, history.earliestBack, asOfWeekday, policy);
  const dtcFit = fitChannel("dtc", history.dtc, 1, history.earliestBack, asOfWeekday, policy);
  const retailDaily = new Float64Array(MAX_HORIZON_DAYS + 1);
  const dtcDaily = new Float64Array(MAX_HORIZON_DAYS + 1);
  const retail30 = fillDaily(retailFit, asOfWeekday, policy.trendProjectionCapDays, retailDaily);
  const dtc30 = fillDaily(dtcFit, asOfWeekday, policy.trendProjectionCapDays, dtcDaily);
  const demandPrefix = new Float64Array(MAX_HORIZON_DAYS + 1);
  for (let t = 1; t <= MAX_HORIZON_DAYS; t += 1) {
    demandPrefix[t] = (demandPrefix[t - 1] ?? 0) + (retailDaily[t] ?? 0) + (dtcDaily[t] ?? 0);
  }

  const retailEcon = unitEconomics(
    history.retailShip90,
    history.retailRev90,
    history.retailVar90,
    history.retailShipAll,
    history.retailRevAll,
    history.retailVarAll,
    facts.defaultRetailNetPriceCents,
    facts.defaultRetailVariableCostCents,
    standardCostCents,
  );
  const dtcEcon = unitEconomics(
    history.dtcShip90,
    history.dtcRev90,
    history.dtcVar90,
    history.dtcShipAll,
    history.dtcRevAll,
    history.dtcVarAll,
    facts.defaultDtcNetPriceCents,
    facts.defaultDtcVariableCostCents,
    standardCostCents,
  );

  const sigmaD = pooledResidualStd(history, asOfWeekday, policy);
  const retailTrailing = history.retailRequested28 / 28;
  const dtcTrailing = history.dtcRequested28 / 28;

  return {
    asOfWeekday,
    sigmaD,
    retailDaily,
    dtcDaily,
    demandPrefix,
    annualNetSalesCents: history.annualNetSalesCents,
    annualShippedUnits: history.annualShippedUnits,
    retailRequested28: history.retailRequested28,
    dtcRequested28: history.dtcRequested28,
    retail: {
      dto: {
        channel: "retail",
        trailing28dRawDailyUnits: nonNeg(retailTrailing),
        weightedBaseVelocity: retailFit.velocity,
        velocityMethod: retailFit.method,
        seasonalityApplied: false,
        dailyTrendRate: retailFit.trend,
        trendApplied: retailFit.trendApplied,
        trendSkipReason: retailFit.trendSkipReason,
        forecast30dUnits: nonNeg(retail30),
        ...retailEcon,
      },
      seasonality: retailFit.seasonality,
      velocity: retailFit.velocity,
      trend: retailFit.trend,
    },
    dtc: {
      dto: {
        channel: "dtc",
        trailing28dRawDailyUnits: nonNeg(dtcTrailing),
        weightedBaseVelocity: dtcFit.velocity,
        velocityMethod: "dtc_50_30_20",
        seasonalityApplied: dtcFit.seasonalityApplied,
        dailyTrendRate: dtcFit.trend,
        trendApplied: dtcFit.trendApplied,
        trendSkipReason: dtcFit.trendSkipReason,
        forecast30dUnits: nonNeg(dtc30),
        ...dtcEcon,
      },
      seasonality: dtcFit.seasonality,
      velocity: dtcFit.velocity,
      trend: dtcFit.trend,
    },
  };
}
