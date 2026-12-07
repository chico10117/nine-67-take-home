import type { PriceTier } from "@/contracts/inventory";

export const MAX_HORIZON_DAYS = 366;
export const MAX_HISTORY_BACK = 420;
export const MAX_ORDER_QTY = 1_000_000;

export function finiteOr(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

export function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  return Math.min(hi, Math.max(lo, value));
}

export function roundTo(value: number, decimals: number): number {
  if (!Number.isFinite(value)) return 0;
  const places = Math.max(0, Math.trunc(decimals));
  const scale = 10 ** places;
  return Math.round(value * scale) / scale;
}

export function safeInt(value: number, fallback = 0): number {
  if (!Number.isFinite(value)) return fallback;
  const rounded = Math.round(value);
  if (rounded > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  if (rounded < -Number.MAX_SAFE_INTEGER) return -Number.MAX_SAFE_INTEGER;
  return rounded;
}

export function nonNegInt(value: number, fallback = 0): number {
  const rounded = safeInt(value, fallback);
  return rounded > 0 ? rounded : 0;
}

export function nonNeg(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return value;
}

export function ceilUnits(value: number): number {
  if (!Number.isFinite(value) || value <= 1e-9) return 0;
  const ceiled = Math.ceil(value - 1e-9);
  if (!Number.isFinite(ceiled) || ceiled <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, ceiled);
}

export function floorUnits(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const floored = Math.floor(value + 1e-9);
  if (!Number.isFinite(floored) || floored <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, floored);
}

/** Exact zero is not a deficit. Ignore binary dust such as -1e-15. */
export function isDeficitClosing(closing: number): boolean {
  return Number.isFinite(closing) && closing < -1e-9;
}

export function roundUpToPack(qty: number, pack: number): number {
  const packUnits = Math.max(1, nonNegInt(pack, 1));
  if (!Number.isFinite(qty) || qty <= 1e-9) return 0;
  const multiples = Math.ceil(qty / packUnits - 1e-12);
  const maxPacks = Math.floor(MAX_ORDER_QTY / packUnits);
  return Math.min(maxPacks, Math.max(0, multiples)) * packUnits;
}

export function formatUsdCents(cents: number): string {
  const absolute = Math.abs(cents);
  const dollars = Math.floor(absolute / 100).toLocaleString("en-US");
  return `${cents < 0 ? "-" : ""}$${dollars}.${String(absolute % 100).padStart(2, "0")}`;
}

export function sampleMeanStd(values: readonly number[]): { mean: number; std: number } {
  let n = 0;
  let sum = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    n += 1;
    sum += value;
  }
  if (n === 0) return { mean: 0, std: 0 };
  const mean = sum / n;
  if (n < 2 || !Number.isFinite(mean)) return { mean: Number.isFinite(mean) ? mean : 0, std: 0 };
  let square = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    const delta = value - mean;
    square += delta * delta;
  }
  const variance = square / (n - 1);
  const std = Math.sqrt(variance);
  return {
    mean,
    std: Number.isFinite(std) ? std : 0,
  };
}

/**
 * Highest price break whose `minQtyUnits` is still <= `qtyUnits`.
 * Quantities below every tier use the lowest tier. Empty tiers return 0.
 */
export function selectPriceTier(tiers: readonly PriceTier[], qtyUnits: number): number {
  const qty = Number.isFinite(qtyUnits) ? qtyUnits : 0;
  let bestMin = Number.NEGATIVE_INFINITY;
  let bestCost = 0;
  let lowestMin = Number.POSITIVE_INFINITY;
  let lowestCost = 0;
  let found = false;
  for (const tier of tiers) {
    if (!Number.isFinite(tier.minQtyUnits) || !Number.isFinite(tier.unitCostCents)) continue;
    found = true;
    if (tier.minQtyUnits < lowestMin || (tier.minQtyUnits === lowestMin && tier.unitCostCents < lowestCost)) {
      lowestMin = tier.minQtyUnits;
      lowestCost = tier.unitCostCents;
    }
    if (tier.minQtyUnits <= qty && (tier.minQtyUnits > bestMin || (tier.minQtyUnits === bestMin && tier.unitCostCents < bestCost))) {
      bestMin = tier.minQtyUnits;
      bestCost = tier.unitCostCents;
    }
  }
  if (!found) return 0;
  if (bestMin === Number.NEGATIVE_INFINITY) return lowestCost;
  return bestCost;
}

/** OTD rate in `[0, 1]`, or null when the denominator is not positive. */
export function computeOtdRate(numerator: number, denominator: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) return null;
  const rate = numerator / denominator;
  if (!Number.isFinite(rate)) return null;
  return clamp(rate, 0, 1);
}

export function assertNoInvalidNumbers(value: unknown, path = "root"): void {
  walkNumbers(value, path, 0);
}

function walkNumbers(value: unknown, path: string, depth: number): void {
  if (depth > 12) return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid number at ${path}: ${String(value)}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      walkNumbers(value[i], `${path}[${i}]`, depth + 1);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      walkNumbers(child, `${path}.${key}`, depth + 1);
    }
  }
}

export function clampHorizon(days: number): number {
  if (!Number.isFinite(days) || days < 1) return 1;
  return Math.min(MAX_HORIZON_DAYS, Math.ceil(days));
}
