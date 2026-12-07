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

export function isInjectionQuestion(question: string): boolean {
  return isInjection(matchText(question));
}

function cleanQuery(raw: string): string {
  return raw
    .replace(/[?.!,;:]+$/g, "")
    .replace(/^(?:the|our|a|an)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

const CORPORATE_SUFFIX = /\s+(?:mfg|co|inc|ltd|llc|textiles|corp|group|tech|works|foundry|supply|goods)$/;

function supplierNameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function findSupplierCode(
  text: string,
  suppliers: readonly SupplierMeta[],
): string | null | undefined {
  const from = /\bfrom\s+([^?!,;]+?)(?=\s+(?:in|for|over|within|by|with|on|that|which|next|top|will|run(?:ning)? out|slips?|is late)\b|[?!,;]|$)/.exec(text);
  if (from?.[1]) {
    const query = supplierNameKey(cleanQuery(from[1]));
    const exact = suppliers.filter((supplier) =>
      supplierNameKey(supplier.name) === query || supplierNameKey(supplier.supplierCode) === query,
    );
    if (exact.length === 1) return exact[0]?.supplierCode.toUpperCase();
    if (exact.length > 1 || !query) return null;
    const prefixes = suppliers.filter((supplier) => supplierNameKey(supplier.name).startsWith(`${query} `));
    return prefixes.length === 1 ? prefixes[0]?.supplierCode.toUpperCase() : null;
  }

  const codes = [...new Set(text.match(/\bsup-\d{2}\b/g) ?? [])];
  if (codes.length > 1) return null;
  if (codes[0]) return codes[0].toUpperCase();

  const phrase = ` ${supplierNameKey(text)} `;
  const matchingNames = (coreOnly: boolean) => suppliers.filter((supplier) => {
    const fullName = supplierNameKey(supplier.name);
    const name = coreOnly ? fullName.replace(CORPORATE_SUFFIX, "") : fullName;
    return name.length >= 4 && (!coreOnly || name !== fullName) && phrase.includes(` ${name} `);
  });
  const exact = matchingNames(false);
  const matches = exact.length > 0 ? exact : matchingNames(true);
  if (matches.length > 1) return null;
  return matches[0]?.supplierCode.toUpperCase();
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

const SMALL_NUMBERS = [
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen",
];
const TENS = ["twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const DURATION = new RegExp(
  `(?<![\\w.-])(-?\\d+(?:\\.\\d+)?|(?:${TENS.join("|")})(?:[ -](?:${SMALL_NUMBERS.slice(1, 10).join("|")}))?|[a-z]+)[ -]+(day|week|month|fortnight)s?\\b`,
  "g",
);

function durationDays(amount: string, unit: string, preceding: string): number | null {
  if (/\b(?:half|quarter|hundred|thousand|million)(?:\s+and)?\s+$/.test(preceding)) return null;
  let number = Number(amount);
  if (amount === "a" || amount === "an") {
    number = 1;
  } else if (Number.isNaN(number)) {
    const [head = "", ones] = amount.split(/[ -]/);
    const small = SMALL_NUMBERS.indexOf(head);
    const tens = TENS.indexOf(head);
    if (small >= 0) number = small;
    if (tens >= 0) number = (tens + 2) * 10 + (ones ? SMALL_NUMBERS.indexOf(ones) : 0);
  }
  if (!Number.isInteger(number)) return null;
  return number * (unit === "week" ? 7 : unit === "month" ? 30 : unit === "fortnight" ? 14 : 1);
}

function findDayCount(text: string): number | null | undefined {
  const match = [...text.matchAll(DURATION)][0];
  return match?.[1] && match[2] ? durationDays(match[1], match[2], text.slice(0, match.index)) : undefined;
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
  const aboutSlip = /\b(?:delay(?:ed)?|slips?|slipped|late)\b/.test(text);
  if (!aboutSlip) return false;
  return /\b(?:if|delayed|slips?|slipped)\b/.test(text) ||
    [...text.matchAll(DURATION)].some((match) => /^\s+(?:late|delay)\b/.test(text.slice(match.index + match[0].length))) ||
    /\bdelay\s+(?:by\s+)?(?:\w+[ -])+?(?:days?|weeks?|months?|fortnights?)\b/.test(text);
}

const UNSUPPORTED_TIME_UNIT = /\b(?:hours?|hrs?|minutes?|mins?|seconds?|secs?|years?|yrs?|quarters?|decades?)\b/;

function delayDurations(text: string): { delay: number | null | undefined; horizon: number | null | undefined } {
  if (UNSUPPORTED_TIME_UNIT.test(text)) {
    return { delay: null, horizon: undefined };
  }
  let delay: number | null | undefined;
  let horizon: number | null | undefined;
  for (const match of text.matchAll(DURATION)) {
    const [, amount, unit] = match;
    if (!amount || !unit) continue;
    const preceding = text.slice(0, match.index);
    const value = durationDays(amount, unit, preceding);
    if (/\b(?:next|within|over|inside|horizon(?:\s+of)?)\s+(?:(?:the|a)\s+)?$/.test(preceding)) {
      if (horizon !== undefined) return { delay: null, horizon };
      horizon = value;
    } else if (delay === undefined) {
      delay = value;
    } else {
      return { delay: null, horizon };
    }
  }
  return { delay, horizon };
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
  if (/stock\s*-?\s*outs?/.test(text) || /run(?:ning)?[ -]+out/.test(text) || /out\s+of\s+stock/.test(text) || /\bshortages?\b/.test(text)) {
    return true;
  }
  if (loose && (/running\s+low/.test(text) || /below\s+zero/.test(text))) {
    return true;
  }
  return false;
}

function isExcessQuestion(text: string, loose: boolean): boolean {
  if (/\bexcess\s+(cash|stock|inventory|products?|units?)\b/.test(text)) return true;
  if (/excess\s+by\s+(supplier|category|sku)/.test(text)) return true;
  if (/slow\s+movers?/.test(text)) return true;
  if (/tying\s+up\s+cash/.test(text)) return true;
  if (/tied\s+up/.test(text) && /(excess|cash|inventory|stock)/.test(text)) return true;
  if (/\boverstock(?:ed)?\b/.test(text)) return true;
  if (loose && (/too\s+much\s+(inventory|stock)/.test(text) || /cash\s+tied/.test(text))) {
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
  const { delay, horizon } = delayDurations(text);
  if (delay === null || horizon === null) return null;
  const extraDelayDays = delay ?? 7;
  if (extraDelayDays < 1 || extraDelayDays > 60) return { intent: "unsupported", reason: "delay_out_of_range" };
  const horizonDays = horizon ?? 30;
  if (horizonDays < 7 || horizonDays > 90) return { intent: "unsupported", reason: "delay_horizon_out_of_range" };
  const supplierCode = findSupplierCode(text, suppliers);
  const sku = skuCodes(original)[0];
  if (supplierCode === null || (!supplierCode && !sku)) return null;
  const payload: Record<string, unknown> = {
    intent: "delay_sensitivity",
    extraDelayDays,
    horizonDays,
    limit: findLimit(text, 30, 15),
  };
  if (supplierCode) payload.supplierCode = supplierCode;
  if (sku) payload.skuQuery = sku;
  return asIntent(payload);
}

function tryChannel(text: string, loose: boolean): ParsedAskIntent | null {
  if (!isChannelQuestion(text, loose)) return null;
  const stated = findDayCount(text);
  if (stated === null) return null;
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
  text: string,
  suppliers: readonly SupplierMeta[],
): ParsedAskIntent | null {
  const sortBy = /\botd\b/.test(text) ? "otd_asc" : /\blate\s+lines\b/.test(text) ? "late_lines" : "overdue_exposure";
  const payload: Record<string, unknown> = {
    intent: "supplier_reliability",
    onlyLate: /\b(overdue|past\s+due|late\s+suppliers?)\b/.test(text),
    sortBy,
    limit: findLimit(text, 15, 15),
  };
  const supplierCode = findSupplierCode(text, suppliers);
  if (supplierCode === null) return null;
  if (supplierCode) payload.supplierCode = supplierCode;
  return asIntent(payload);
}

function tryExcess(
  text: string,
  suppliers: readonly SupplierMeta[],
): ParsedAskIntent | null {
  const payload: Record<string, unknown> = {
    intent: "excess_cash",
    groupBy: findGroupBy(text),
    limit: findLimit(text, 50, 20),
  };
  const category = findCategory(text);
  if (category) payload.category = category;
  const supplierCode = findSupplierCode(text, suppliers);
  if (supplierCode === null) return null;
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
  text: string,
  suppliers: readonly SupplierMeta[],
): ParsedAskIntent | null {
  const stated = findDayCount(text);
  if (stated === null) return null;
  const days = stated ?? 30;
  if (days < 1 || days > 90) return { intent: "unsupported", reason: "horizon_out_of_range" };
  const payload: Record<string, unknown> = {
    intent: "stockouts",
    days,
    channel: findChannel(text),
    groupBy: findGroupBy(text),
    sortBy: stockoutSort(text),
    limit: findLimit(text, 50, 20),
  };
  const category = findCategory(text);
  if (category) payload.category = category;
  const supplierCode = findSupplierCode(text, suppliers);
  if (supplierCode === null) return null;
  if (supplierCode) payload.supplierCode = supplierCode;
  return asIntent(payload);
}

function parseEither(question: string, suppliers: readonly SupplierMeta[], loose: boolean): ParsedAskIntent | null {
  const text = matchText(question);
  if (text.length < 3) return null;
  if (isInjection(text)) return { intent: "unsupported", reason: "prompt_injection" };
  if (isDelayQuestion(text)) return tryDelay(question, text, suppliers);
  if (isStockoutQuestion(text, loose)) return tryStockouts(text, suppliers);
  if (isExcessQuestion(text, loose)) return tryExcess(text, suppliers);
  return (
    tryChannel(text, loose) ??
    tryComparison(question, text) ??
    tryReorder(question, text, loose) ??
    (isSupplierQuestion(text, loose) ? trySupplier(text, suppliers) : null)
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
      reason: "outside_supported_scope",
    }
  );
}
