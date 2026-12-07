const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const MS_PER_DAY = 86_400_000;

interface UtcParts {
  y: number;
  m: number;
  d: number;
}

/** Parse a real UTC calendar day. Invalid dates (including Feb 31) return null. */
export function parseIsoUtc(iso: string): UtcParts | null {
  const match = ISO_DATE.exec(iso);
  if (!match) return null;
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const utc = new Date(Date.UTC(y, m - 1, d));
  if (utc.getUTCFullYear() !== y || utc.getUTCMonth() !== m - 1 || utc.getUTCDate() !== d) {
    return null;
  }
  return { y, m, d };
}

export function isIsoDate(iso: string | null | undefined): iso is string {
  return typeof iso === "string" && parseIsoUtc(iso) !== null;
}

function formatUtc(utc: Date): string {
  const y = utc.getUTCFullYear();
  const m = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const d = String(utc.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** Add a whole number of UTC calendar days to an ISO date. */
export function addDaysIso(iso: string, days: number): string {
  const parsed = parseIsoUtc(iso);
  if (!parsed || !Number.isFinite(days)) return iso;
  const utc = new Date(Date.UTC(parsed.y, parsed.m - 1, parsed.d + Math.trunc(days)));
  return formatUtc(utc);
}

/** Calendar days from `fromIso` to `toIso` (positive when `toIso` is later). */
export function diffDaysIso(fromIso: string, toIso: string): number {
  const from = parseIsoUtc(fromIso);
  const to = parseIsoUtc(toIso);
  if (!from || !to) return 0;
  const ms = Date.UTC(to.y, to.m - 1, to.d) - Date.UTC(from.y, from.m - 1, from.d);
  return Math.round(ms / MS_PER_DAY);
}

/** 0 = Sunday .. 6 = Saturday, from the UTC calendar date. */
export function weekdayUtc(iso: string): number {
  const parsed = parseIsoUtc(iso);
  if (!parsed) return 0;
  return new Date(Date.UTC(parsed.y, parsed.m - 1, parsed.d)).getUTCDay();
}

/** Weekday of a historical day `daysBack` before `asOf` (daysBack = 1 is yesterday). */
export function weekdayBack(asOfWeekday: number, daysBack: number): number {
  const shift = ((daysBack % 7) + 7) % 7;
  return (asOfWeekday - shift + 7) % 7;
}

/** Weekday of forecast day index t where t = 1 is `asOf`. */
export function weekdayForward(asOfWeekday: number, dayIndex: number): number {
  const shift = (((dayIndex - 1) % 7) + 7) % 7;
  return (asOfWeekday + shift) % 7;
}
