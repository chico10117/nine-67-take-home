/**
 * Display-only formatting helpers. No business math lives here — every input number
 * originates from PostgreSQL / `src/planning` (or `src/contracts/fixtures.ts` in T3).
 * All date formatting is UTC-safe so SSR and browser output never diverge.
 */

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const WEEKDAYS_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

const integerFormatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

export interface CurrencyFormatOptions {
  /** `$42.8k`, `$1.84M` instead of `$42,800` */
  compact?: boolean;
  /** Prefix `+` for positive values (deltas). */
  signed?: boolean;
  /** Show cents (`$34.00`). Ignored when `compact`. */
  showCents?: boolean;
}

export function formatCurrencyCents(cents: number, options: CurrencyFormatOptions = {}): string {
  if (!Number.isFinite(cents)) return "—";
  const { compact = false, signed = false, showCents = false } = options;
  const negative = cents < 0;
  const dollars = Math.abs(cents) / 100;
  let body: string;
  if (compact) {
    if (dollars >= 1_000_000_000) body = `${(Math.round(Math.abs(cents) / 1_000_000_000) / 100).toFixed(2)}B`;
    else if (dollars >= 1_000_000) {
      body =
        dollars >= 100_000_000
          ? `${Math.round(dollars / 1_000_000)}M`
          : `${(Math.round(Math.abs(cents) / 1_000_000) / 100).toFixed(2)}M`;
    } else if (dollars >= 1_000) body = `${(Math.round(Math.abs(cents) / 10_000) / 10).toFixed(1)}k`;
    else body = Math.round(dollars).toFixed(0);
  } else if (showCents) {
    body = dollars.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  } else {
    body = integerFormatter.format(Math.round(dollars));
  }
  const sign = negative ? "−" : signed && cents > 0 ? "+" : "";
  return `${sign}$${body}`;
}

export function formatUnits(units: number, options: { suffix?: boolean; signed?: boolean } = {}): string {
  if (!Number.isFinite(units)) return "—";
  const rounded = Math.round(units);
  const sign = rounded < 0 ? "−" : options.signed && rounded > 0 ? "+" : "";
  const body = integerFormatter.format(Math.abs(rounded));
  return `${sign}${body}${options.suffix ? " units" : ""}`;
}

export function formatDecimal(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) return "—";
  return value.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

export function formatDos(dos: number | null): string {
  if (dos === null || !Number.isFinite(dos)) return "No forecast demand";
  return `${formatDecimal(dos, 1)} d`;
}

/** `pct` is already expressed in percent (e.g. `35.03` → `35.0%`). */
export function formatPercent(pct: number, decimals = 1): string {
  if (!Number.isFinite(pct)) return "—";
  return `${formatDecimal(pct, decimals)}%`;
}

/** `rate` is a 0..1 ratio. Always shows the `n/d` sample size. */
export function formatOtd(rate: number | null, numerator: number, denominator: number): string {
  if (rate === null || denominator === 0) return `N/A (${numerator}/${denominator})`;
  return `${Math.round(rate * 100)}% (${numerator}/${denominator})`;
}

function parseIsoDate(isoDate: string): { y: number; m: number; d: number; weekday: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  return { y, m, d, weekday };
}

/** `2026-12-07` → `Dec 7, 2026` (pure string math; never shifted by local timezone). */
export function formatShortDate(isoDate: string | null | undefined): string {
  if (!isoDate) return "—";
  const p = parseIsoDate(isoDate);
  if (!p) return isoDate;
  return `${MONTHS_SHORT[p.m - 1] ?? "?"} ${p.d}, ${p.y}`;
}

/** `2026-12-07` → `Dec 7` */
export function formatMonthDay(isoDate: string | null | undefined): string {
  if (!isoDate) return "—";
  const p = parseIsoDate(isoDate);
  if (!p) return isoDate;
  return `${MONTHS_SHORT[p.m - 1] ?? "?"} ${p.d}`;
}

/** `2026-12-07` → `Mon` */
export function formatWeekday(isoDate: string): string {
  const p = parseIsoDate(isoDate);
  return p ? (WEEKDAYS_SHORT[p.weekday] ?? "") : "";
}

/** Whole calendar days between two ISO dates (b − a), UTC. */
export function daysBetween(a: string, b: string): number {
  const pa = parseIsoDate(a);
  const pb = parseIsoDate(b);
  if (!pa || !pb) return 0;
  return Math.round((Date.UTC(pb.y, pb.m - 1, pb.d) - Date.UTC(pa.y, pa.m - 1, pa.d)) / 86_400_000);
}

/** Add whole days to an ISO date (UTC) — pure calendar math, never shifted by local timezone. */
export function addDaysIso(isoDate: string, days: number): string {
  const p = parseIsoDate(isoDate);
  if (!p) return isoDate;
  const dt = new Date(Date.UTC(p.y, p.m - 1, p.d + days));
  return dt.toISOString().slice(0, 10);
}

/** Current calendar date (`YYYY-MM-DD`) in the business timezone (defaults to US Eastern). */
export function todayBusinessIso(timeZone = "America/New_York", now: Date = new Date()): string {
  try {
    const formatted = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(now);
    if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) return formatted;
  } catch {
    // Fall back to UTC ISO date if the runtime lacks timezone data.
  }
  return now.toISOString().slice(0, 10);
}

const CSV_FORMULA_TRIGGERS = ["=", "+", "-", "@", "\t", "\r"] as const;

/**
 * RFC 4180 cell encoding with spreadsheet formula-injection neutralization:
 * any string beginning with `= + - @ \t \r` is prefixed with `'` so Excel/Sheets
 * treat it as text. Numbers and booleans are emitted raw.
 */
export function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  if (typeof value === "boolean") return value ? "true" : "false";
  let text = value;
  const trimmedStart = text.trimStart();
  if (
    CSV_FORMULA_TRIGGERS.some((trigger) => text.startsWith(trigger)) ||
    (trimmedStart.length > 0 && CSV_FORMULA_TRIGGERS.some((trigger) => trimmedStart.startsWith(trigger)))
  ) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text) || text !== text.trim()) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

export type CsvCell = string | number | boolean | null | undefined;

export function buildCsv(headers: readonly string[], rows: readonly (readonly CsvCell[])[]): string {
  const lines = [headers.map(escapeCsvCell).join(",")];
  for (const row of rows) lines.push(row.map(escapeCsvCell).join(","));
  return `${lines.join("\r\n")}\r\n`;
}

/** Browser-only helper: triggers a CSV download via Blob URL (CSP: blob: allowed for img; downloads use anchor). */
export function downloadCsv(filename: string, csv: string): void {
  if (typeof window === "undefined") return;
  const blob = new Blob([`﻿${csv}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export const REASON_LABELS = {
  stockout_risk: "Stockout risk",
  excess_stock: "Excess stock",
  late_supplier: "Late supplier",
  rop_trigger: "ROP trigger",
  healthy: "Healthy",
} as const;

export const ACTION_LABELS = {
  reorder: "Reorder",
  confirm_or_expedite_po: "Confirm / Expedite PO",
  hold: "Hold",
  stop_buying: "Stop buying",
} as const;

export const LEAD_SOURCE_LABELS = {
  sku_supplier_history: "history",
  supplier_pooled: "pooled",
  quoted_fallback: "quoted",
} as const;
