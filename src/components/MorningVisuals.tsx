"use client";

import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { Maximize2, Minimize2, X } from "lucide-react";
import type { CategoryCode } from "@/contracts";
import { formatCurrencyCents, formatMonthDay } from "@/lib/format";
import { cx } from "./ui";

export interface StockoutRunwayPoint {
  readonly sku: string;
  readonly name: string;
  readonly category: CategoryCode;
  readonly day: number;
  readonly date: string | null;
  readonly exposure30dCents: number;
  readonly availableUnits: number;
}

export interface CategoryRiskRow {
  readonly code: CategoryCode;
  readonly label: string;
  readonly stockoutCount: number;
  readonly excessCount: number;
  readonly exposure30dCents: number;
  readonly excessCashCents: number;
}

const SHORT_CATEGORY: Record<CategoryCode, string> = {
  kitchen_cookware: "Kitchen",
  bath_linens: "Bath & Linens",
  home_organization: "Home Org",
  small_appliances: "Appliances",
  tableware_dining: "Tableware",
  outdoor_garden: "Outdoor",
};

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  if (!y || !m || !d) return "";
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

interface PositionedDot extends StockoutRunwayPoint {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
}

const VB_W = 720;
const VB_H = 140;
const PAD_L = 10;
const PAD_R = 14;
const BASE_Y = 110;
const PLOT_W = VB_W - PAD_L - PAD_R;

function xForDay(day: number): number {
  const clamped = Math.max(0, Math.min(30, day));
  return PAD_L + (clamped / 30) * PLOT_W;
}

function layoutRunwayDots(points: readonly StockoutRunwayPoint[]): PositionedDot[] {
  if (points.length === 0) return [];
  const maxExp = Math.max(1, ...points.map((p) => p.exposure30dCents));
  const byDay = new Map<number, StockoutRunwayPoint[]>();
  for (const p of points) {
    const list = byDay.get(p.day) ?? [];
    list.push(p);
    byDay.set(p.day, list);
  }
  const placed: PositionedDot[] = [];
  for (const [day, group] of [...byDay.entries()].sort((a, b) => a[0] - b[0])) {
    // Largest exposure closest to baseline so key risks anchor the stack visually.
    const sorted = [...group].sort((a, b) => b.exposure30dCents - a.exposure30dCents || a.sku.localeCompare(b.sku));
    const cxPos = xForDay(day);
    let cursorY = BASE_Y - 10;
    for (const item of sorted) {
      const ratio = Math.sqrt(Math.max(0, item.exposure30dCents) / maxExp);
      const r = Number((4.0 + ratio * 7.5).toFixed(1));
      const cy = Math.max(12 + r, cursorY - r);
      placed.push({ ...item, cx: Number(cxPos.toFixed(1)), cy: Number(cy.toFixed(1)), r });
      cursorY = cy - r - 2.6;
    }
  }
  return placed;
}

/**
 * Slim editorial visual strip right below the KPI band:
 *  - Left: 30-day stockout runway (each dot = one at-risk SKU, sized by exposure, click → drawer)
 *  - Right: Category risk split (Exposure vs. Excess on independent bar scales — never summed)
 */
export function MorningVisuals({
  asOfDate,
  totalExposure30dCents,
  stockoutPoints,
  categoryRisk,
  selectedCategory,
  onSelectCategory,
  onOpenSku,
}: {
  asOfDate: string;
  totalExposure30dCents: number;
  stockoutPoints: readonly StockoutRunwayPoint[];
  categoryRisk: readonly CategoryRiskRow[];
  selectedCategory: CategoryCode | "";
  onSelectCategory: (cat: CategoryCode | "") => void;
  onOpenSku: (sku: string) => void;
}) {
  const [hovered, setHovered] = useState<StockoutRunwayPoint | null>(null);
  const [expanded, setExpanded] = useState<"runway" | "category" | null>(null);

  useEffect(() => {
    if (!expanded) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape" && !document.querySelector('[role="dialog"]')) {
        setExpanded(null);
      }
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  function toggleExpanded(card: "runway" | "category") {
    setExpanded((cur) => (cur === card ? null : card));
  }

  function handleCardClick(card: "runway" | "category", e: MouseEvent<HTMLElement>) {
    if ((e.target as HTMLElement).closest("button, a, [role='button']")) return;
    toggleExpanded(card);
  }

  const dots = useMemo(() => layoutRunwayDots(stockoutPoints), [stockoutPoints]);
  const topDot = useMemo(() => {
    const pool = selectedCategory ? dots.filter((d) => d.category === selectedCategory) : dots;
    return pool.reduce<PositionedDot | null>(
      (best, cur) => (!best || cur.exposure30dCents > best.exposure30dCents ? cur : best),
      null,
    );
  }, [dots, selectedCategory]);

  const maxCatExposure = Math.max(1, ...categoryRisk.map((c) => c.exposure30dCents));
  const maxCatExcess = Math.max(1, ...categoryRisk.map((c) => c.excessCashCents));

  const activePoints = selectedCategory
    ? stockoutPoints.filter((p) => p.category === selectedCategory)
    : stockoutPoints;
  const activeExposure = selectedCategory
    ? activePoints.reduce((s, p) => s + p.exposure30dCents, 0)
    : totalExposure30dCents;

  const runwayBands = useMemo(() => {
    const defs = [
      { key: "urgent", label: "Days 1–10 · urgent", min: 1, max: 10, dotClass: "bg-[#9f2d20]", textClass: "text-critical" },
      { key: "near", label: "Days 11–20 · near-term", min: 11, max: 20, dotClass: "bg-[#b84534]", textClass: "text-critical" },
      { key: "watch", label: "Days 21–30 · watch", min: 21, max: 30, dotClass: "bg-[#92560a]", textClass: "text-excess" },
    ] as const;
    return defs.map((band) => {
      const items = activePoints.filter((p) => p.day >= band.min && p.day <= band.max);
      const exposureCents = items.reduce((sum, p) => sum + p.exposure30dCents, 0);
      return { ...band, count: items.length, exposureCents };
    });
  }, [activePoints]);

  const runwayExpanded = expanded === "runway";
  const categoryExpanded = expanded === "category";

  const ticks = [
    { day: 0, label: "Today" },
    { day: 7, label: formatMonthDay(addDaysIso(asOfDate, 6)) },
    { day: 14, label: formatMonthDay(addDaysIso(asOfDate, 13)) },
    { day: 21, label: formatMonthDay(addDaysIso(asOfDate, 20)) },
    { day: 30, label: formatMonthDay(addDaysIso(asOfDate, 29)) },
  ];

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12" data-testid="morning-visuals">
      {/* 1. 30-Day Stockout Runway */}
      <section
        aria-labelledby="runway-heading"
        data-expanded={runwayExpanded ? "true" : "false"}
        onClick={(e) => handleCardClick("runway", e)}
        className={cx(
          "group/card flex cursor-pointer flex-col justify-between rounded-xl border bg-card transition-all duration-300 ease-out motion-reduce:transition-none",
          runwayExpanded
            ? "visual-panel-expanded order-first border-brand/35 px-5 py-5 shadow-[0_16px_38px_-20px_rgba(23,54,93,0.22)] ring-1 ring-brand/10 lg:col-span-12 lg:px-7"
            : expanded !== null
              ? "border-hairline px-4 py-3 hover:-translate-y-0.5 hover:border-brand/35 hover:shadow-[0_12px_28px_-16px_rgba(23,54,93,0.2)] motion-reduce:hover:translate-y-0 lg:col-span-12 lg:px-5"
              : "border-hairline px-4 py-3 hover:-translate-y-[3px] hover:border-brand/35 hover:shadow-[0_14px_30px_-16px_rgba(23,54,93,0.22)] motion-reduce:hover:translate-y-0 lg:col-span-7 lg:px-5",
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2
            id="runway-heading"
            className={cx(
              "font-semibold uppercase transition-all duration-200",
              runwayExpanded
                ? "text-[14px] tracking-[0.07em] text-ink"
                : "text-[11px] tracking-[0.08em] text-ink-3 group-hover/card:text-ink-2",
            )}
          >
            30-day stockout runway
          </h2>
          <div className="flex min-w-0 items-center gap-2.5">
            <p
              className={cx(
                "tabular-nums truncate text-ink-2 transition-all duration-200",
                runwayExpanded ? "text-[14px]" : "text-[11.5px]",
              )}
              aria-live="polite"
            >
              {hovered ? (
                <>
                  <span className="font-mono font-semibold text-brand">{hovered.sku}</span>
                  {" · "}Day {hovered.day}
                  {hovered.date ? ` (${formatMonthDay(hovered.date)})` : ""}
                  {" · "}
                  <strong className="text-critical">{formatCurrencyCents(hovered.exposure30dCents, { compact: true })}</strong>
                </>
              ) : (
                <>
                  <strong className="text-ink">{activePoints.length}</strong> SKUs ·{" "}
                  <strong className="text-critical">{formatCurrencyCents(activeExposure, { compact: true })}</strong>
                </>
              )}
            </p>
            <button
              type="button"
              aria-expanded={runwayExpanded}
              aria-label={runwayExpanded ? "Collapse 30-day stockout runway" : "Expand 30-day stockout runway"}
              title={runwayExpanded ? "Collapse chart (Esc)" : "Expand chart"}
              onClick={(e) => {
                e.stopPropagation();
                toggleExpanded("runway");
              }}
              className={cx(
                "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-3 transition-all duration-200 hover:bg-subtle hover:text-brand",
                runwayExpanded
                  ? "bg-brand-soft text-brand"
                  : "opacity-45 group-hover/card:scale-105 group-hover/card:text-brand group-hover/card:opacity-100",
              )}
            >
              {runwayExpanded ? <Minimize2 size={12} aria-hidden /> : <Maximize2 size={12} aria-hidden />}
            </button>
          </div>
        </div>

        <div className={cx("transition-all duration-300", runwayExpanded ? "mt-3" : "mt-1.5")}>
          {dots.length === 0 ? (
            <p className="py-10 text-center text-[12.5px] text-ink-3">No SKUs projected to stock out in the next 30 days.</p>
          ) : (
            <svg
              viewBox={`0 0 ${VB_W} ${VB_H}`}
              role="img"
              aria-label={`30-day stockout runway showing ${stockoutPoints.length} at-risk SKUs from Day 1 to Day 30`}
              className={cx(
                "w-full overflow-visible transition-[height] duration-300 ease-out motion-reduce:transition-none",
                runwayExpanded ? "h-[190px] sm:h-[235px] lg:h-[250px]" : "h-[138px]",
              )}
            >
              {/* Immediate 10-day urgency band */}
              <rect
                x={xForDay(0)}
                y={8}
                width={xForDay(10) - xForDay(0)}
                height={BASE_Y - 8}
                fill="#fdf2f0"
                className="opacity-75 transition-opacity duration-300 group-hover/card:opacity-100"
              />
              <text
                x={xForDay(0) + 5}
                y={19}
                className="fill-critical/70 text-[8.5px] font-semibold uppercase tracking-[0.06em]"
              >
                ≤10 days
              </text>

              {/* Vertical guide ticks */}
              {[7, 14, 21, 30].map((d) => (
                <line
                  key={d}
                  x1={xForDay(d)}
                  y1={8}
                  x2={xForDay(d)}
                  y2={BASE_Y}
                  stroke="#e2dfd7"
                  strokeWidth={0.8}
                  strokeDasharray={d === 30 ? undefined : "2 3"}
                />
              ))}

              {/* Baseline */}
              <line x1={PAD_L} y1={BASE_Y} x2={VB_W - PAD_R} y2={BASE_Y} stroke="#c9c4b8" strokeWidth={1} />

              {/* Stems per active day */}
              {[...new Set(dots.map((d) => d.day))].map((day) => {
                const group = dots.filter((d) => d.day === day);
                const topY = Math.min(...group.map((d) => d.cy));
                const anyMatch = !selectedCategory || group.some((d) => d.category === selectedCategory);
                return (
                  <line
                    key={`stem-${day}`}
                    x1={xForDay(day)}
                    y1={topY}
                    x2={xForDay(day)}
                    y2={BASE_Y}
                    stroke={day <= 10 ? "#9f2d20" : "#b8b2a5"}
                    strokeWidth={0.8}
                    opacity={anyMatch ? 0.35 : 0.12}
                    className="transition-opacity duration-200"
                  />
                );
              })}

              {/* Clickable SKU bubbles */}
              {dots.map((dot) => {
                const isSelected = hovered?.sku === dot.sku;
                const dimmed = selectedCategory !== "" && dot.category !== selectedCategory;
                const fill = dot.day <= 10 ? "#9f2d20" : dot.day <= 20 ? "#b84534" : "#92560a";
                return (
                  <g
                    key={dot.sku}
                    role="button"
                    tabIndex={0}
                    aria-label={`${dot.sku}, ${dot.name}, deficit Day ${dot.day}, 30-day exposure ${formatCurrencyCents(dot.exposure30dCents, { compact: true })}`}
                    className="cursor-pointer outline-none"
                    onMouseEnter={() => setHovered(dot)}
                    onMouseLeave={() => setHovered((cur) => (cur?.sku === dot.sku ? null : cur))}
                    onFocus={() => setHovered(dot)}
                    onBlur={() => setHovered((cur) => (cur?.sku === dot.sku ? null : cur))}
                    onClick={(e) => {
                      e.stopPropagation();
                      onOpenSku(dot.sku);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        e.stopPropagation();
                        onOpenSku(dot.sku);
                      }
                    }}
                  >
                    <circle
                      cx={dot.cx}
                      cy={dot.cy}
                      r={isSelected ? dot.r + 2.2 : dot.r}
                      fill={fill}
                      fillOpacity={dimmed ? 0.15 : isSelected ? 1 : 0.84}
                      stroke={isSelected ? "#17365d" : "#ffffff"}
                      strokeWidth={isSelected ? 1.8 : 1}
                      className="transition-[r,fill-opacity,stroke-width] duration-200 ease-out"
                    />
                  </g>
                );
              })}

              {/* Direct annotation above highest-exposure dot in open whitespace (zero overlap) */}
              {topDot ? (() => {
                const stackTop = Math.min(...dots.filter((d) => d.day === topDot.day).map((d) => d.cy - d.r));
                const labelY = Math.max(22, stackTop - 16);
                const anchor = topDot.cx < 110 ? "start" : topDot.cx > VB_W - 110 ? "end" : "middle";
                return (
                  <g className="pointer-events-none">
                    <line
                      x1={topDot.cx}
                      y1={labelY + 4}
                      x2={topDot.cx}
                      y2={stackTop - 3}
                      stroke="#9f2d20"
                      strokeWidth={0.9}
                      strokeDasharray="2 2"
                    />
                    <text
                      x={topDot.cx}
                      y={labelY}
                      textAnchor={anchor}
                      className="fill-ink font-mono text-[9.5px] font-semibold"
                    >
                      {topDot.sku} · {formatCurrencyCents(topDot.exposure30dCents, { compact: true })}
                    </text>
                  </g>
                );
              })() : null}

              {/* X-axis tick labels */}
              {ticks.map((t, i) => (
                <text
                  key={t.day}
                  x={xForDay(t.day)}
                  y={BASE_Y + 20}
                  textAnchor={i === 0 ? "start" : i === ticks.length - 1 ? "end" : "middle"}
                  className="tabular-nums fill-ink-2 text-[13px] font-medium"
                >
                  {t.label}
                </text>
              ))}
            </svg>
          )}
        </div>

        {runwayExpanded ? (
          <div className="visual-detail-in mt-4 grid grid-cols-1 gap-2 border-t border-hairline pt-3 sm:grid-cols-3">
            {runwayBands.map((band) => (
              <div key={band.key} className="flex items-center justify-between rounded-lg bg-subtle/60 px-3 py-2 text-[12px]">
                <span className="inline-flex items-center gap-2 text-ink-2">
                  <span className={cx("h-2 w-2 rounded-full", band.dotClass)} aria-hidden />
                  {band.label}
                </span>
                <span className="tabular-nums font-medium text-ink">
                  {band.count} {band.count === 1 ? "SKU" : "SKUs"} ·{" "}
                  <span className={band.count > 0 ? band.textClass : "text-ink-3"}>
                    {band.count > 0 ? formatCurrencyCents(band.exposureCents, { compact: true }) : "$0"}
                  </span>
                </span>
              </div>
            ))}
          </div>
        ) : null}
      </section>

      {/* 2. Category Risk Split (independent scales — Exposure & Excess never summed) */}
      <section
        aria-labelledby="cat-risk-heading"
        data-expanded={categoryExpanded ? "true" : "false"}
        onClick={(e) => handleCardClick("category", e)}
        className={cx(
          "group/card flex cursor-pointer flex-col justify-between rounded-xl border bg-card transition-all duration-300 ease-out motion-reduce:transition-none",
          categoryExpanded
            ? "visual-panel-expanded order-first border-brand/35 px-5 py-5 shadow-[0_16px_38px_-20px_rgba(23,54,93,0.22)] ring-1 ring-brand/10 lg:col-span-12 lg:px-7"
            : expanded !== null
              ? "border-hairline px-4 py-3 hover:-translate-y-0.5 hover:border-brand/35 hover:shadow-[0_12px_28px_-16px_rgba(23,54,93,0.2)] motion-reduce:hover:translate-y-0 lg:col-span-12 lg:px-5"
              : "border-hairline px-4 py-3 hover:-translate-y-[3px] hover:border-brand/35 hover:shadow-[0_14px_30px_-16px_rgba(23,54,93,0.22)] motion-reduce:hover:translate-y-0 lg:col-span-5 lg:px-5",
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <h2
            id="cat-risk-heading"
            className={cx(
              "font-semibold uppercase transition-all duration-200",
              categoryExpanded
                ? "text-[14px] tracking-[0.07em] text-ink"
                : "text-[11px] tracking-[0.08em] text-ink-3 group-hover/card:text-ink-2",
            )}
          >
            Risk by category
          </h2>
          <div className="flex items-center gap-3">
            {selectedCategory ? (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onSelectCategory("");
                }}
                className={cx(
                  "inline-flex items-center gap-1 font-medium text-brand hover:underline hover:underline-offset-2",
                  categoryExpanded ? "text-[13.5px]" : "text-[11px]",
                )}
              >
                <X size={categoryExpanded ? 13 : 11} aria-hidden /> Clear filter
              </button>
            ) : (
              <div
                className={cx(
                  "flex items-center transition-all duration-200",
                  categoryExpanded ? "gap-4 text-[13.5px] font-medium text-ink-2" : "gap-3 text-[11px] text-ink-3",
                )}
              >
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className={cx("rounded-full bg-critical", categoryExpanded ? "h-2.5 w-2.5" : "h-2 w-2")}
                    aria-hidden
                  />{" "}
                  Exposure
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span
                    className={cx("rounded-full bg-[#8c6223]", categoryExpanded ? "h-2.5 w-2.5" : "h-2 w-2")}
                    aria-hidden
                  />{" "}
                  Excess
                </span>
              </div>
            )}
            <button
              type="button"
              aria-expanded={categoryExpanded}
              aria-label={categoryExpanded ? "Collapse risk by category" : "Expand risk by category"}
              title={categoryExpanded ? "Collapse chart (Esc)" : "Expand chart"}
              onClick={(e) => {
                e.stopPropagation();
                toggleExpanded("category");
              }}
              className={cx(
                "inline-flex shrink-0 items-center justify-center rounded-md text-ink-3 transition-all duration-200 hover:bg-subtle hover:text-brand",
                categoryExpanded
                  ? "h-7 w-7 bg-brand-soft text-brand"
                  : "h-6 w-6 opacity-45 group-hover/card:scale-105 group-hover/card:text-brand group-hover/card:opacity-100",
              )}
            >
              {categoryExpanded ? <Minimize2 size={14} aria-hidden /> : <Maximize2 size={12} aria-hidden />}
            </button>
          </div>
        </div>

        <ul
          className={cx("transition-all duration-300", categoryExpanded ? "mt-4 space-y-2.5" : "mt-2 space-y-1")}
          aria-label="Category exposure and excess breakdown"
        >
          {categoryRisk.map((cat) => {
            const active = selectedCategory === cat.code;
            const expPct = cat.exposure30dCents > 0 ? Math.max(4, Math.round((cat.exposure30dCents / maxCatExposure) * 100)) : 0;
            const excPct = cat.excessCashCents > 0 ? Math.max(4, Math.round((cat.excessCashCents / maxCatExcess) * 100)) : 0;
            return (
              <li key={cat.code}>
                <button
                  type="button"
                  aria-pressed={active}
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectCategory(active ? "" : cat.code);
                  }}
                  title={`${cat.label} — Exposure ${formatCurrencyCents(cat.exposure30dCents, { compact: true })} (${cat.stockoutCount} ${cat.stockoutCount === 1 ? "SKU" : "SKUs"}) · Excess ${formatCurrencyCents(cat.excessCashCents, { compact: true })} (${cat.excessCount} ${cat.excessCount === 1 ? "SKU" : "SKUs"})`}
                  className={cx(
                    "group/row grid w-full items-center gap-2 rounded-lg text-left transition-all duration-200 ease-out motion-reduce:transition-none",
                    categoryExpanded
                      ? "grid-cols-[110px_1fr_1px_1fr] px-2.5 py-2.5 sm:grid-cols-[205px_1fr_1px_1fr] sm:gap-4 sm:px-3"
                      : "grid-cols-[96px_1fr_1px_1fr] px-1.5 py-[3px]",
                    active
                      ? "bg-brand-soft ring-1 ring-brand/40"
                      : "hover:translate-x-0.5 hover:bg-subtle/85 motion-reduce:hover:translate-x-0",
                    selectedCategory && !active && "opacity-50",
                  )}
                >
                  <span
                    className={cx(
                      "truncate transition-colors",
                      categoryExpanded ? "text-[13.5px] font-medium sm:text-[15.5px]" : "text-[11.5px]",
                      active ? "font-semibold text-brand" : "text-ink-2 group-hover/row:text-ink",
                    )}
                  >
                    {categoryExpanded ? cat.label : SHORT_CATEGORY[cat.code]}
                  </span>

                  {/* Independent scale: 30d Exposure */}
                  <div className={cx("flex items-center", categoryExpanded ? "gap-3" : "gap-2")}>
                    <span
                      className={cx(
                        "tabular-nums shrink-0 text-right text-critical",
                        categoryExpanded
                          ? "w-[48px] text-[13px] font-semibold sm:inline-flex sm:w-[140px] sm:items-baseline sm:justify-end sm:gap-2.5 sm:text-[15px]"
                          : "w-[40px] text-[11px] font-medium",
                      )}
                    >
                      {categoryExpanded ? (
                        <>
                          <span className="hidden text-[13px] font-normal text-ink-3 sm:inline">
                            {cat.stockoutCount} {cat.stockoutCount === 1 ? "SKU" : "SKUs"}
                          </span>
                          <span className="sm:w-[58px] sm:text-right">
                            {cat.exposure30dCents > 0 ? formatCurrencyCents(cat.exposure30dCents, { compact: true }) : "—"}
                          </span>
                        </>
                      ) : cat.exposure30dCents > 0 ? (
                        formatCurrencyCents(cat.exposure30dCents, { compact: true })
                      ) : (
                        "—"
                      )}
                    </span>
                    <div
                      className={cx(
                        "flex-1 overflow-hidden rounded-full bg-subtle transition-[height] duration-300",
                        categoryExpanded ? "h-[13px]" : "h-[7px]",
                      )}
                    >
                      {expPct > 0 ? (
                        <div
                          className="h-full rounded-full bg-critical/85 transition-all duration-300 group-hover/row:bg-critical"
                          style={{ width: `${expPct}%` }}
                        />
                      ) : null}
                    </div>
                  </div>

                  <span className={cx("w-px bg-hairline", categoryExpanded ? "h-6" : "h-3.5")} aria-hidden />

                  {/* Independent scale: Excess Cash */}
                  <div className={cx("flex items-center", categoryExpanded ? "gap-3" : "gap-2")}>
                    <div
                      className={cx(
                        "flex-1 overflow-hidden rounded-full bg-subtle transition-[height] duration-300",
                        categoryExpanded ? "h-[13px]" : "h-[7px]",
                      )}
                    >
                      {excPct > 0 ? (
                        <div
                          className="h-full rounded-full bg-[#8c6223]/80 transition-all duration-300 group-hover/row:bg-[#8c6223]"
                          style={{ width: `${excPct}%` }}
                        />
                      ) : null}
                    </div>
                    <span
                      className={cx(
                        "tabular-nums shrink-0 text-right text-excess",
                        categoryExpanded
                          ? "w-[52px] text-[13px] font-semibold sm:inline-flex sm:w-[146px] sm:items-baseline sm:justify-start sm:gap-2.5 sm:text-[15px]"
                          : "w-[42px] text-[11px] font-medium",
                      )}
                    >
                      <span className={categoryExpanded ? "sm:w-[66px] sm:text-right" : undefined}>
                        {cat.excessCashCents > 0 ? formatCurrencyCents(cat.excessCashCents, { compact: true }) : "—"}
                      </span>
                      {categoryExpanded ? (
                        <span className="hidden text-[13px] font-normal text-ink-3 sm:inline">
                          {cat.excessCount} {cat.excessCount === 1 ? "SKU" : "SKUs"}
                        </span>
                      ) : null}
                    </span>
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    </div>
  );
}
