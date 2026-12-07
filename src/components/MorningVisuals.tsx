"use client";

import { useMemo, useState } from "react";
import { X } from "lucide-react";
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
const VB_H = 136;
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

  const ticks = [
    { day: 0, label: "Today" },
    { day: 7, label: `D7 · ${formatMonthDay(addDaysIso(asOfDate, 6))}` },
    { day: 14, label: `D14 · ${formatMonthDay(addDaysIso(asOfDate, 13))}` },
    { day: 21, label: `D21 · ${formatMonthDay(addDaysIso(asOfDate, 20))}` },
    { day: 30, label: `D30 · ${formatMonthDay(addDaysIso(asOfDate, 29))}` },
  ];

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12" data-testid="morning-visuals">
      {/* 1. 30-Day Stockout Runway */}
      <section
        aria-labelledby="runway-heading"
        className="flex flex-col justify-between rounded-[3px] border border-hairline bg-card px-4 py-3 lg:col-span-7 lg:px-5"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 id="runway-heading" className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-3">
            30-day stockout runway
          </h2>
          <p className="tabular-nums truncate text-[11.5px] text-ink-2" aria-live="polite">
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
                <span className="hidden text-ink-3 sm:inline"> · click a dot to inspect</span>
              </>
            )}
          </p>
        </div>

        <div className="mt-1.5">
          {dots.length === 0 ? (
            <p className="py-10 text-center text-[12.5px] text-ink-3">No SKUs projected to stock out in the next 30 days.</p>
          ) : (
            <svg
              viewBox={`0 0 ${VB_W} ${VB_H}`}
              role="img"
              aria-label={`30-day stockout runway showing ${stockoutPoints.length} at-risk SKUs from Day 1 to Day 30`}
              className="h-[132px] w-full overflow-visible"
            >
              {/* Immediate 10-day urgency band */}
              <rect
                x={xForDay(0)}
                y={8}
                width={xForDay(10) - xForDay(0)}
                height={BASE_Y - 8}
                fill="#fdf2f0"
                opacity={0.75}
              />
              <text
                x={xForDay(0) + 5}
                y={19}
                className="fill-critical/70 text-[8.5px] font-semibold uppercase tracking-[0.06em]"
              >
                Urgent ≤10d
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
                    onClick={() => onOpenSku(dot.sku)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onOpenSku(dot.sku);
                      }
                    }}
                  >
                    <circle
                      cx={dot.cx}
                      cy={dot.cy}
                      r={isSelected ? dot.r + 2 : dot.r}
                      fill={fill}
                      fillOpacity={dimmed ? 0.15 : isSelected ? 1 : 0.84}
                      stroke={isSelected ? "#17365d" : "#ffffff"}
                      strokeWidth={isSelected ? 1.8 : 1}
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
                  y={BASE_Y + 15}
                  textAnchor={i === 0 ? "start" : i === ticks.length - 1 ? "end" : "middle"}
                  className="tabular-nums fill-ink-3 text-[9px]"
                >
                  {t.label}
                </text>
              ))}
            </svg>
          )}
        </div>
      </section>

      {/* 2. Category Risk Split (independent scales — Exposure & Excess never summed) */}
      <section
        aria-labelledby="cat-risk-heading"
        className="flex flex-col justify-between rounded-[3px] border border-hairline bg-card px-4 py-3 lg:col-span-5 lg:px-5"
      >
        <div className="flex items-center justify-between gap-2">
          <h2 id="cat-risk-heading" className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-3">
            Risk by category
          </h2>
          {selectedCategory ? (
            <button
              type="button"
              onClick={() => onSelectCategory("")}
              className="inline-flex items-center gap-1 text-[11px] font-medium text-brand hover:underline hover:underline-offset-2"
            >
              <X size={11} aria-hidden /> Clear filter
            </button>
          ) : (
            <div className="flex items-center gap-3 text-[10.5px] text-ink-3">
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-[1px] bg-critical" aria-hidden /> Exposure
              </span>
              <span className="inline-flex items-center gap-1">
                <span className="h-2 w-2 rounded-[1px] bg-[#8c6223]" aria-hidden /> Excess
              </span>
            </div>
          )}
        </div>

        <ul className="mt-2 space-y-1" aria-label="Category exposure and excess breakdown">
          {categoryRisk.map((cat) => {
            const active = selectedCategory === cat.code;
            const expPct = cat.exposure30dCents > 0 ? Math.max(4, Math.round((cat.exposure30dCents / maxCatExposure) * 100)) : 0;
            const excPct = cat.excessCashCents > 0 ? Math.max(4, Math.round((cat.excessCashCents / maxCatExcess) * 100)) : 0;
            return (
              <li key={cat.code}>
                <button
                  type="button"
                  aria-pressed={active}
                  onClick={() => onSelectCategory(active ? "" : cat.code)}
                  title={`${cat.label} — Exposure ${formatCurrencyCents(cat.exposure30dCents, { compact: true })} (${cat.stockoutCount} SKUs) · Excess ${formatCurrencyCents(cat.excessCashCents, { compact: true })} (${cat.excessCount} SKUs)`}
                  className={cx(
                    "grid w-full grid-cols-[96px_1fr_1px_1fr] items-center gap-2 rounded-[2px] px-1.5 py-[3px] text-left transition-colors",
                    active
                      ? "bg-brand-soft ring-1 ring-brand/40"
                      : "hover:bg-subtle/80",
                    selectedCategory && !active && "opacity-50",
                  )}
                >
                  <span className={cx("truncate text-[11.5px]", active ? "font-semibold text-brand" : "text-ink-2")}>
                    {SHORT_CATEGORY[cat.code]}
                  </span>

                  {/* Independent scale: 30d Exposure */}
                  <div className="flex items-center gap-1.5">
                    <span className="tabular-nums w-[40px] shrink-0 text-right text-[10.5px] font-medium text-critical">
                      {cat.exposure30dCents > 0 ? formatCurrencyCents(cat.exposure30dCents, { compact: true }) : "—"}
                    </span>
                    <div className="h-[7px] flex-1 overflow-hidden rounded-[1px] bg-subtle">
                      {expPct > 0 ? (
                        <div className="h-full rounded-[1px] bg-critical/90" style={{ width: `${expPct}%` }} />
                      ) : null}
                    </div>
                  </div>

                  <span className="h-3.5 w-px bg-hairline" aria-hidden />

                  {/* Independent scale: Excess Cash */}
                  <div className="flex items-center gap-1.5">
                    <div className="h-[7px] flex-1 overflow-hidden rounded-[1px] bg-subtle">
                      {excPct > 0 ? (
                        <div className="h-full rounded-[1px] bg-[#8c6223]/85" style={{ width: `${excPct}%` }} />
                      ) : null}
                    </div>
                    <span className="tabular-nums w-[42px] shrink-0 text-right text-[10.5px] font-medium text-excess">
                      {cat.excessCashCents > 0 ? formatCurrencyCents(cat.excessCashCents, { compact: true }) : "—"}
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
