import {
  ParsedAskIntentSchema,
  type AskChannelFilter,
  type AskGroupBy,
  type ParsedAskIntent,
} from "@/contracts/ask";
import type { CategoryCode } from "@/contracts/constants";
import { STATIC_SUPPLIERS } from "@/questions/allowlist";
import { normalizeQuestionKey } from "@/questions/cache";
import type { SupplierMeta } from "@/questions/types";

const PROMPT_BLOCK_REASON = "Prompt instructions and direct SQL queries are not supported.";

const INJECTION_PATTERNS: readonly RegExp[] = [
  /ignore\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above)\s+instructions/,
  /drop\s+table/,
  /select\s+\*\s+from/,
  /system\s+prompt/,
  /api[\s_-]?key/,
  /\bpassword\b/,
];

const CATEGORY_PATTERNS: readonly { code: CategoryCode; pattern: RegExp }[] = [
  { code: "kitchen_cookware", pattern: /kitchen\s*(?:&|and)?\s*cookware|\bcookware\b|\bkitchen\b/ },
  { code: "bath_linens", pattern: /bath\s*(?:&|and)?\s*linens|\blinens\b|\bbath\b/ },
  { code: "home_organization", pattern: /home\s+organization|\borganization\b/ },
  { code: "small_appliances", pattern: /small\s+appliances|\bappliances\b/ },
  { code: "tableware_dining", pattern: /tableware(?:\s*(?:&|and)\s*dining)?|\bdining\b/ },
  { code: "outdoor_garden", pattern: /outdoor(?:\s*(?:&|and)\s*garden)?|\bgarden\b|\boutdoor\b/ },
];

function matchText(question: string): string {
  return normalizeQuestionKey(question).replace(/[.!]+$/g, "").trim();
}

function asIntent(value: unknown): ParsedAskIntent | null {
  const parsed = ParsedAskIntentSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function isInjection(text: string): boolean {
  return INJECTION_PATTERNS.some((pattern) => pattern.test(text));
}

function cleanQuery(raw: string): string {
  return raw
    .replace(/[?.!,;:]+$/g, "")
    .replace(/^(?:the|our|a|an)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

function findSupplierCode(original: string, text: string, suppliers: readonly SupplierMeta[]): string | undefined {
  const coded = /\bSUP-\d{2}\b/i.exec(original) ?? /\bSUP-\d{2}\b/i.exec(text);
  if (coded?.[0]) return coded[0].toUpperCase();
  const sorted = [...suppliers].sort((a, b) => b.name.length - a.name.length);
  for (const supplier of sorted) {
    const name = supplier.name.trim().toLowerCase();
    if (name.length >= 4 && text.includes(name)) return supplier.supplierCode.toUpperCase();
  }
  return undefined;
}

function findCategory(text: string): CategoryCode | undefined {
  for (const entry of CATEGORY_PATTERNS) {
    if (entry.pattern.test(text)) return entry.code;
  }
  return undefined;
}

function findChannel(text: string): AskChannelFilter {
  const retail = /\b(retail|retailers|wholesale)\b/.test(text);
  const dtc = /\b(dtc|website)\b/.test(text);
  if (retail && dtc) return "all";
  if (dtc) return "dtc";
  if (retail) return "retail";
  return "all";
}

function findGroupBy(text: string): AskGroupBy {
  if (/\b(?:by|per)\s+categor/.test(text)) return "category";
  if (/\b(?:by|per)\s+supplier/.test(text)) return "supplier";
  return "sku";
}

function findLimit(text: string, max: number, fallback: number): number {
  const match = /\b(?:top|first|limit)\s+(\d{1,3})\b/.exec(text);
  if (!match?.[1]) return fallback;
  const value = Number(match[1]);
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(max, value);
}

function findDayCount(text: string): number | undefined {
  const match = /\b(\d{1,3})\s+days?\b/.exec(text);
  if (!match?.[1]) return undefined;
  const value = Number(match[1]);
  return Number.isInteger(value) ? value : undefined;
}

function clampDays(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function findMinExcessDollars(text: string): number | undefined {
  const thousands = /\$?\s*(\d+(?:\.\d+)?)\s*k\b/.exec(text);
  if (thousands?.[1]) {
    const value = Number(thousands[1]) * 1_000;
    if (Number.isFinite(value)) return Math.min(5_000_000, Math.max(0, value));
  }
  const dollars = /\$\s*(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/.exec(text);
  if (dollars?.[1]) {
    const value = Number(dollars[1].replace(/,/g, ""));
    if (Number.isFinite(value)) return Math.min(5_000_000, Math.max(0, value));
  }
  return undefined;
}

function isDelayQuestion(text: string): boolean {
  const aboutSlip = /\b(?:delay(?:ed)?|slips?|slipped)\b/.test(text) || /\b\d+\s+days?\s+late\b/.test(text);
  if (!aboutSlip && !/\blate\b/.test(text)) return false;
  if (/what\s+happens\s+if|what\s+if\b/.test(text)) return true;
  if (/\bif\b/.test(text) && /\b(?:delayed|slips?|is\s+late)\b/.test(text)) return true;
  if (/\b(?:delayed|delay|slips?)\s+(?:by\s+)?\d+\s+days?\b/.test(text)) return true;
  if (/\b\d+\s+days?\s+(?:late|delay)\b/.test(text)) return true;
  return false;
}

function findExtraDelay(text: string): number | undefined {
  const patterns = [
    /\b(\d{1,3})\s+days?\s+(?:late|delay)\b/,
    /\b(?:delayed|delay|slip|slips|slipped)\s+(?:by\s+)?(\d{1,3})\s+days?\b/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    const raw = match?.[1];
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 1) continue;
    return Math.min(60, value);
  }
  return undefined;
}

function findHorizon(text: string, delayDays: number): number {
  const pattern = /\b(?:next|within|over|inside|horizon)\s+(\d{1,3})\s+days?\b/g;
  for (const match of text.matchAll(pattern)) {
    const raw = match[1];
    if (!raw) continue;
    const value = Number(raw);
    if (!Number.isInteger(value) || value === delayDays) continue;
    if (value >= 7 && value <= 90) return value;
  }
  return 30;
}

function isChannelQuestion(text: string, loose: boolean): boolean {
  const comparesChannels = /\b(retail|retailers|wholesale)\b/.test(text) && /\b(dtc|website)\b/.test(text);
  if (comparesChannels) return true;
  if (/\bchannel\s+performance\b/.test(text)) return true;
  if (/\bgross\s+margin\b/.test(text) && /\b(retail|dtc|channel|website)\b/.test(text)) return true;
  if (loose && /\bby\s+channel\b/.test(text)) return true;
  return false;
}

function isStockoutQuestion(text: string, loose: boolean): boolean {
  if (/stock\s*-?\s*outs?/.test(text) || /run(?:ning)?\s+out/.test(text) || /out\s+of\s+stock/.test(text)) {
    return true;
  }
  if (loose && (/\bshortage\b/.test(text) || /running\s+low/.test(text) || /below\s+zero/.test(text))) {
    return true;
  }
  return false;
}

function isExcessQuestion(text: string, loose: boolean): boolean {
  if (/excess\s+(cash|stock|inventory)/.test(text)) return true;
  if (/excess\s+by\s+(supplier|category|sku)/.test(text)) return true;
  if (/slow\s+movers?/.test(text)) return true;
  if (/tying\s+up\s+cash/.test(text)) return true;
  if (/tied\s+up/.test(text) && /(excess|cash|inventory|stock)/.test(text)) return true;
  if (loose && (/overstock/.test(text) || /too\s+much\s+(inventory|stock)/.test(text) || /cash\s+tied/.test(text))) {
    return true;
  }
  if (loose && /\bslow\b/.test(text) && /\b(inventory|stock|cash)\b/.test(text)) return true;
  return false;
}

function isSupplierQuestion(text: string, loose: boolean): boolean {
  if (/overdue\s+purchase\s+orders?/.test(text)) return true;
  if (/supplier\s+(reliability|otd)/.test(text)) return true;
  if (/worst\s+supplier/.test(text)) return true;
  if (/late\s+suppliers?/.test(text)) return true;
  if (/\botd\b/.test(text) && /supplier/.test(text)) return true;
  if (loose && /which\s+suppliers\b/.test(text)) return true;
  if (loose && /\bvendor\b/.test(text) && /\b(late|overdue|otd|reliab)/.test(text)) return true;
  return false;
}

function isReorderQuestion(text: string, loose: boolean): boolean {
  if (/\breorder\b/.test(text) || /should\s+we\s+buy\b/.test(text)) return true;
  if (/what\s+about\s+sku-/.test(text)) return true;
  if (loose && /should\s+we\s+order\b/.test(text)) return true;
  return false;
}

function skuCodes(original: string): string[] {
  const found = [...original.matchAll(/\bSKU-[A-Z0-9-]+\b/gi)].map((match) => match[0].toUpperCase());
  return [...new Set(found)];
}

function tryDelay(original: string, text: string, suppliers: readonly SupplierMeta[]): ParsedAskIntent | null {
  if (!isDelayQuestion(text)) return null;
  const supplierCode = findSupplierCode(original, text, suppliers);
  const sku = skuCodes(original)[0];
  if (!supplierCode && !sku) return null;
  const extraDelayDays = findExtraDelay(text) ?? 7;
  const payload: Record<string, unknown> = {
    intent: "delay_sensitivity",
    extraDelayDays,
    horizonDays: findHorizon(text, extraDelayDays),
    limit: findLimit(text, 30, 15),
  };
  if (supplierCode) payload.supplierCode = supplierCode;
  if (sku) payload.skuQuery = sku;
  return asIntent(payload);
}

function tryChannel(text: string, loose: boolean): ParsedAskIntent | null {
  if (!isChannelQuestion(text, loose)) return null;
  const stated = findDayCount(text);
  let days: 28 | 90 | 365 = 365;
  if (stated === 28 || stated === 90 || stated === 365) {
    days = stated;
  } else if (stated !== undefined) {
    if (!loose) return null;
    days = stated <= 45 ? 28 : stated <= 180 ? 90 : 365;
  }
  const payload: Record<string, unknown> = { intent: "channel_performance", days };
  const category = findCategory(text);
  if (category) payload.category = category;
  return asIntent(payload);
}

function tryComparison(original: string, text: string): ParsedAskIntent | null {
  if (!/\bcompare\b/.test(text) || isChannelQuestion(text, false)) return null;
  const codes = skuCodes(original);
  if (codes.length >= 2 && codes.length <= 3) {
    return asIntent({ intent: "sku_comparison", skuQueries: codes });
  }
  if (codes.length > 3) return null;
  const stripped = original.trim().replace(/[?.!]+$/g, "");
  const match =
    /\bcompare\s+(.+?)\s+(?:and|vs\.?|versus|with)\s+(.+?)(?:\s+(?:and|vs\.?|versus|with)\s+(.+))?$/i.exec(stripped);
  if (!match) return null;
  const queries = [match[1], match[2], match[3]]
    .filter((part): part is string => typeof part === "string")
    .map((part) => cleanQuery(part))
    .filter((part) => part.length >= 2);
  if (queries.length < 2 || queries.length > 3) return null;
  return asIntent({ intent: "sku_comparison", skuQueries: queries });
}

function reorderQuery(original: string): string | null {
  const coded = skuCodes(original)[0];
  if (coded) return coded;
  const patterns = [
    /\breorder(?:\s+recommendation)?(?:\s+for)?\s+(.+?)(?:\s+and\b|\s+from\b|\?|$)/i,
    /\bshould\s+we\s+(?:buy|order)\s+(.+?)(?:\?|$)/i,
    /\bwhat\s+about\s+(.+?)(?:\?|$)/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(original);
    const raw = match?.[1];
    if (!raw) continue;
    const cleaned = cleanQuery(raw);
    if (cleaned.length >= 2) return cleaned;
  }
  return null;
}

function tryReorder(original: string, text: string, loose: boolean): ParsedAskIntent | null {
  if (!isReorderQuestion(text, loose)) return null;
  const skuQuery = reorderQuery(original);
  if (!skuQuery) return null;
  return asIntent({ intent: "reorder_explanation", skuQuery });
}

function trySupplier(
  original: string,
  text: string,
  suppliers: readonly SupplierMeta[],
  loose: boolean,
): ParsedAskIntent | null {
  if (!isSupplierQuestion(text, loose)) return null;
  const sortBy = /\botd\b/.test(text) ? "otd_asc" : /\blate\s+lines\b/.test(text) ? "late_lines" : "overdue_exposure";
  const payload: Record<string, unknown> = {
    intent: "supplier_reliability",
    onlyLate: /\b(overdue|past\s+due|late\s+suppliers?)\b/.test(text),
    sortBy,
    limit: findLimit(text, 15, 15),
  };
  const supplierCode = findSupplierCode(original, text, suppliers);
  if (supplierCode) payload.supplierCode = supplierCode;
  return asIntent(payload);
}

function tryExcess(
  original: string,
  text: string,
  suppliers: readonly SupplierMeta[],
  loose: boolean,
): ParsedAskIntent | null {
  if (!isExcessQuestion(text, loose)) return null;
  const payload: Record<string, unknown> = {
    intent: "excess_cash",
    groupBy: findGroupBy(text),
    limit: findLimit(text, 50, 20),
  };
  const category = findCategory(text);
  if (category) payload.category = category;
  const supplierCode = findSupplierCode(original, text, suppliers);
  if (supplierCode) payload.supplierCode = supplierCode;
  const minExcessDollars = findMinExcessDollars(text);
  if (minExcessDollars !== undefined) payload.minExcessDollars = minExcessDollars;
  return asIntent(payload);
}

function stockoutSort(text: string): "earliest_deficit" | "exposure_desc" | "priority_desc" {
  if (/\b(highest\s+exposure|most\s+exposure|by\s+exposure)\b/.test(text)) return "exposure_desc";
  if (/\bpriority\b/.test(text)) return "priority_desc";
  return "earliest_deficit";
}

function tryStockouts(
  original: string,
  text: string,
  suppliers: readonly SupplierMeta[],
  loose: boolean,
): ParsedAskIntent | null {
  if (!isStockoutQuestion(text, loose)) return null;
  const stated = findDayCount(text);
  const payload: Record<string, unknown> = {
    intent: "stockouts",
    days: stated === undefined ? 30 : clampDays(stated, 1, 90),
    channel: findChannel(text),
    groupBy: findGroupBy(text),
    sortBy: stockoutSort(text),
    limit: findLimit(text, 50, 20),
  };
  const category = findCategory(text);
  if (category) payload.category = category;
  const supplierCode = findSupplierCode(original, text, suppliers);
  if (supplierCode) payload.supplierCode = supplierCode;
  return asIntent(payload);
}

function parseEither(question: string, suppliers: readonly SupplierMeta[], loose: boolean): ParsedAskIntent | null {
  const text = matchText(question);
  if (text.length < 3) return loose ? { intent: "unsupported", reason: "Ask a complete question." } : null;
  if (isInjection(text)) return { intent: "unsupported", reason: PROMPT_BLOCK_REASON };
  return (
    tryDelay(question, text, suppliers) ??
    tryChannel(text, loose) ??
    tryComparison(question, text) ??
    tryReorder(question, text, loose) ??
    trySupplier(question, text, suppliers, loose) ??
    tryExcess(question, text, suppliers, loose) ??
    tryStockouts(question, text, suppliers, loose)
  );
}

export function parseQuestionLocally(
  question: string,
  suppliers: readonly SupplierMeta[] = STATIC_SUPPLIERS,
): ParsedAskIntent | null {
  return parseEither(question, suppliers, false);
}

export function parseQuestionLooseFallback(
  question: string,
  suppliers: readonly SupplierMeta[] = STATIC_SUPPLIERS,
): ParsedAskIntent {
  return (
    parseEither(question, suppliers, true) ?? {
      intent: "unsupported",
      reason: "This question is outside the supported inventory questions.",
    }
  );
}
