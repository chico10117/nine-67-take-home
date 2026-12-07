import { describe, expect, it } from "vitest";
import {
  buildCsv,
  escapeCsvCell,
  formatCurrencyCents,
  formatDos,
  formatOtd,
  formatShortDate,
  todayBusinessIso,
} from "@/lib/format";

describe("format helpers", () => {
  it("neutralizes spreadsheet formula-injection prefixes and quotes per RFC 4180", () => {
    expect(escapeCsvCell("=CMD|' /C calc'!A0")).toBe("'=CMD|' /C calc'!A0");
    expect(escapeCsvCell("+SUM(A1:A2)")).toBe("'+SUM(A1:A2)");
    expect(escapeCsvCell("-1+1")).toBe("'-1+1");
    expect(escapeCsvCell("@HYPERLINK(\"x\")")).toBe("\"'@HYPERLINK(\"\"x\"\")\"");
    expect(escapeCsvCell("\t=1+1")).toBe("'\t=1+1");
    expect(escapeCsvCell("\r=1+1")).toBe("\"'\r=1+1\"");
    expect(escapeCsvCell("  =CMD()")).toBe("'  =CMD()");
    expect(escapeCsvCell("Plain, Name")).toBe('"Plain, Name"');
    expect(escapeCsvCell(null)).toBe("");
    expect(escapeCsvCell(undefined)).toBe("");
    expect(escapeCsvCell(42)).toBe("42");
    expect(escapeCsvCell(Number.NaN)).toBe("");
  });

  it("builds CRLF CSV documents", () => {
    const csv = buildCsv(["SKU", "Note"], [["SKU-1", "=2+2"]]);
    expect(csv).toBe("SKU,Note\r\nSKU-1,'=2+2\r\n");
  });

  it("formats ISO dates in pure UTC without timezone drift", () => {
    expect(formatShortDate("2026-12-07")).toBe("Dec 7, 2026");
    expect(formatShortDate("2026-01-01")).toBe("Jan 1, 2026");
    expect(formatShortDate(null)).toBe("—");
  });

  it("computes the business calendar ISO date in the requested timezone", () => {
    // 2026-12-08T03:30:00Z is still 2026-12-07 22:30 EST in America/New_York.
    const lateEst = new Date("2026-12-08T03:30:00Z");
    expect(todayBusinessIso("America/New_York", lateEst)).toBe("2026-12-07");
    expect(todayBusinessIso("UTC", lateEst)).toBe("2026-12-08");
    // 2026-12-08T05:05:00Z is 2026-12-08 00:05 EST in America/New_York.
    expect(todayBusinessIso("America/New_York", new Date("2026-12-08T05:05:00Z"))).toBe("2026-12-08");
  });

  it("formats DOS null sentinel, OTD sample sizes, and currency cents", () => {
    expect(formatDos(null)).toBe("No forecast demand");
    expect(formatDos(6.34)).toBe("6.3 d");
    expect(formatOtd(16 / 19, 16, 19)).toBe("84% (16/19)");
    expect(formatOtd(null, 0, 0)).toBe("N/A (0/0)");
    expect(formatCurrencyCents(4_280_000, { compact: true })).toBe("$42.8k");
    expect(formatCurrencyCents(184_500_000, { compact: true })).toBe("$1.85M");
    expect(formatCurrencyCents(-5000)).toBe("−$50");
  });
});
