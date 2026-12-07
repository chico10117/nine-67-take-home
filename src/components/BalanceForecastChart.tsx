"use client";

import { useId, useMemo, useState, type KeyboardEvent } from "react";
import type { DailyBalancePointDto } from "@/contracts";
import { formatDecimal, formatMonthDay, formatShortDate, formatUnits, formatWeekday } from "@/lib/format";
import { cx } from "./ui";

const W = 760;
const H = 260;
const PAD = { top: 16, right: 16, bottom: 30, left: 52 };

function niceStep(range: number): number {
  const raw = range / 5;
  const pow = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
  const n = raw / pow;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * pow;
}

interface Props {
  points: readonly DailyBalancePointDto[];
  firstDeficitDay: number | null;
  /** Optional what-if overlay (read-only simulation). */
  simulated?: readonly DailyBalancePointDto[] | null;
  simulatedFirstDeficitDay?: number | null;
}

export function BalanceForecastChart({ points, firstDeficitDay, simulated, simulatedFirstDeficitDay }: Props) {
  const [view, setView] = useState<"chart" | "table">("chart");
  const [active, setActive] = useState<number | null>(null);
  const clipId = useId().replace(/:/g, "");
  const tablistId = useId();

  const geo = useMemo(() => {
    const all = [...points, ...(simulated ?? [])];
    const values = all.flatMap((p) => [p.closingUnits, p.openingUnits, p.safetyStockUnits]);
    let max = Math.max(0, ...values);
    let min = Math.min(0, ...values);
    if (max === min) max = min + 10;
    const step = niceStep(max - min);
    max = Math.ceil(max / step) * step;
    min = Math.floor(min / step) * step;
    const n = Math.max(1, points.length);
    const innerW = W - PAD.left - PAD.right;
    const innerH = H - PAD.top - PAD.bottom;
    const x = (dayIndex: number) => PAD.left + ((dayIndex - 1) / Math.max(1, n - 1)) * innerW;
    const y = (v: number) => PAD.top + ((max - v) / (max - min)) * innerH;
    const ticks: number[] = [];
    for (let v = min; v <= max + 1e-9; v += step) ticks.push(v);
    const line = (series: readonly DailyBalancePointDto[]) => series.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.dayIndex).toFixed(1)},${y(p.closingUnits).toFixed(1)}`).join(" ");
    const area = (series: readonly DailyBalancePointDto[]) => {
      const first = series[0];
      const last = series[series.length - 1];
      if (!first || !last) return "";
      return `${line(series)} L${x(last.dayIndex).toFixed(1)},${y(0).toFixed(1)} L${x(first.dayIndex).toFixed(1)},${y(0).toFixed(1)} Z`;
    };
    return { x, y, ticks, min, max, innerW, n, line, area, colW: innerW / Math.max(1, n - 1) };
  }, [points, simulated]);

  if (points.length === 0) {
    return <p className="text-[13px] text-ink-3">No projected balance available for this SKU.</p>;
  }

  const ss = points[0]?.safetyStockUnits ?? 0;
  const activePoint = active !== null ? points[active] : null;
  const activeSim = active !== null && simulated ? simulated[active] : null;
  const labelEvery = Math.max(1, Math.ceil(points.length / 8));

  function onKey(e: KeyboardEvent<SVGSVGElement>) {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      setActive((cur) => {
        const base = cur ?? (e.key === "ArrowRight" ? -1 : points.length);
        return Math.min(points.length - 1, Math.max(0, base + (e.key === "ArrowRight" ? 1 : -1)));
      });
    } else if (e.key === "Home") setActive(0);
    else if (e.key === "End") setActive(points.length - 1);
    else if (e.key === "Escape") setActive(null);
  }

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div role="tablist" aria-label="Projected balance view" id={tablistId} className="inline-flex rounded-[3px] border border-hairline bg-subtle p-0.5">
          {(["chart", "table"] as const).map((v) => (
            <button
              key={v}
              type="button"
              role="tab"
              aria-selected={view === v}
              onClick={() => setView(v)}
              className={cx("rounded-[2px] px-2.5 py-1 text-[12px] font-medium", view === v ? "bg-card text-ink shadow-[0_0_0_1px_var(--border-hairline)]" : "text-ink-3 hover:text-ink")}
            >
              {v === "chart" ? "Chart" : "Daily table"}
            </button>
          ))}
        </div>
        <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-ink-3" aria-label="Legend">
          <li className="flex items-center gap-1.5"><span aria-hidden className="h-[2px] w-4 bg-brand" />Projected closing B(t)</li>
          {simulated ? <li className="flex items-center gap-1.5"><span aria-hidden className="h-0 w-4 border-t-2 border-dashed border-warning" />Simulated</li> : null}
          <li className="flex items-center gap-1.5"><span aria-hidden className="h-0 w-4 border-t border-dashed border-ink-3" />Safety stock</li>
          <li className="flex items-center gap-1.5"><span aria-hidden className="h-2 w-2 rotate-45 bg-healthy" />Credible receipt</li>
          <li className="flex items-center gap-1.5"><span aria-hidden className="h-2.5 w-2.5 bg-critical/20" />Deficit</li>
        </ul>
      </div>

      {view === "chart" ? (
        <div className="relative">
          <svg
            viewBox={`0 0 ${W} ${H}`}
            className="h-auto w-full touch-pan-y select-none"
            role="img"
            aria-label={`Projected closing balance over ${points.length} days. ${firstDeficitDay ? `First deficit on day ${firstDeficitDay}.` : "No deficit in horizon."} Use arrow keys to inspect days.`}
            tabIndex={0}
            onKeyDown={onKey}
            onMouseLeave={() => setActive(null)}
            onBlur={() => setActive(null)}
          >
            <defs>
              <clipPath id={`below-${clipId}`}>
                <rect x={PAD.left} y={geo.y(0)} width={geo.innerW} height={Math.max(0, H - PAD.bottom - geo.y(0))} />
              </clipPath>
              <clipPath id={`above-${clipId}`}>
                <rect x={PAD.left} y={PAD.top} width={geo.innerW} height={Math.max(0, geo.y(0) - PAD.top)} />
              </clipPath>
            </defs>

            {geo.ticks.map((t) => (
              <g key={t}>
                <line x1={PAD.left} x2={W - PAD.right} y1={geo.y(t)} y2={geo.y(t)} stroke={t === 0 ? "#17191c" : "#ebe8e1"} strokeWidth={t === 0 ? 1 : 1} />
                <text x={PAD.left - 8} y={geo.y(t) + 3.5} textAnchor="end" fontSize="10.5" fill="#6c737f" className="tabular-nums">
                  {formatUnits(t)}
                </text>
              </g>
            ))}
            {points.map((p, i) =>
              i % labelEvery === 0 || i === points.length - 1 ? (
                <text key={p.dayIndex} x={geo.x(p.dayIndex)} y={H - 10} textAnchor="middle" fontSize="10.5" fill="#6c737f" className="tabular-nums">
                  {formatMonthDay(p.date)}
                </text>
              ) : null,
            )}

            <path d={geo.area(points)} fill="#9f2d20" fillOpacity="0.16" clipPath={`url(#below-${clipId})`} />
            <path d={geo.area(points)} fill="#17365d" fillOpacity="0.05" clipPath={`url(#above-${clipId})`} />

            {ss > 0 ? (
              <g>
                <line x1={PAD.left} x2={W - PAD.right} y1={geo.y(ss)} y2={geo.y(ss)} stroke="#6c737f" strokeDasharray="4 4" strokeWidth="1" />
                <text x={W - PAD.right} y={geo.y(ss) - 4} textAnchor="end" fontSize="10" fill="#6c737f" className="tabular-nums">
                  Safety stock {formatUnits(ss)}
                </text>
              </g>
            ) : null}

            {firstDeficitDay !== null && firstDeficitDay <= points.length ? (
              <g>
                <line x1={geo.x(firstDeficitDay)} x2={geo.x(firstDeficitDay)} y1={PAD.top} y2={H - PAD.bottom} stroke="#9f2d20" strokeWidth="1" strokeDasharray="2 3" />
                <text x={geo.x(firstDeficitDay) + 4} y={PAD.top + 9} fontSize="10.5" fontWeight="600" fill="#9f2d20" className="tabular-nums">
                  Deficit · Day {firstDeficitDay}
                </text>
              </g>
            ) : null}

            {simulated && simulated.length > 0 ? (
              <>
                <path d={geo.line(simulated)} fill="none" stroke="#92560a" strokeWidth="1.75" strokeDasharray="5 3" />
                {simulatedFirstDeficitDay && simulatedFirstDeficitDay !== firstDeficitDay ? (
                  <line x1={geo.x(simulatedFirstDeficitDay)} x2={geo.x(simulatedFirstDeficitDay)} y1={PAD.top + 14} y2={H - PAD.bottom} stroke="#92560a" strokeWidth="1" strokeDasharray="2 3" />
                ) : null}
              </>
            ) : null}

            <path d={geo.line(points)} fill="none" stroke="#17365d" strokeWidth="2" strokeLinejoin="round" />

            {points.map((p) =>
              p.credibleReceiptUnits > 0 ? (
                <g key={`r-${p.dayIndex}`}>
                  <title>{`${p.poNumbersArriving.join(", ") || "Receipt"} · +${formatUnits(p.credibleReceiptUnits)} units on ${formatShortDate(p.date)}`}</title>
                  <line x1={geo.x(p.dayIndex)} x2={geo.x(p.dayIndex)} y1={geo.y(p.closingUnits)} y2={H - PAD.bottom} stroke="#1d5e3a" strokeWidth="1" strokeOpacity="0.5" />
                  <rect x={geo.x(p.dayIndex) - 4.5} y={H - PAD.bottom - 4.5} width="9" height="9" transform={`rotate(45 ${geo.x(p.dayIndex)} ${H - PAD.bottom})`} fill="#1d5e3a" />
                </g>
              ) : null,
            )}

            {activePoint ? (
              <g pointerEvents="none">
                <line x1={geo.x(activePoint.dayIndex)} x2={geo.x(activePoint.dayIndex)} y1={PAD.top} y2={H - PAD.bottom} stroke="#17191c" strokeOpacity="0.35" />
                <circle cx={geo.x(activePoint.dayIndex)} cy={geo.y(activePoint.closingUnits)} r="3.5" fill="#fff" stroke={activePoint.isDeficit ? "#9f2d20" : "#17365d"} strokeWidth="2" />
              </g>
            ) : null}

            {points.map((p, i) => (
              <rect
                key={`hit-${p.dayIndex}`}
                x={geo.x(p.dayIndex) - geo.colW / 2}
                y={PAD.top}
                width={geo.colW}
                height={H - PAD.top - PAD.bottom}
                fill="transparent"
                onMouseEnter={() => setActive(i)}
                onTouchStart={() => setActive(i)}
              />
            ))}
          </svg>

          <div className="tabular-nums mt-2 grid min-h-[44px] grid-cols-3 gap-x-4 gap-y-1 border-t border-hairline pt-2 text-[11.5px] sm:grid-cols-6" aria-live="polite">
            {activePoint ? (
              <>
                <Readout label="Day" value={`${activePoint.dayIndex} · ${formatWeekday(activePoint.date)} ${formatMonthDay(activePoint.date)}`} />
                <Readout label="Opening" value={`${formatUnits(activePoint.openingUnits)} u`} />
                <Readout label="Credible receipts" value={activePoint.credibleReceiptUnits > 0 ? `+${formatUnits(activePoint.credibleReceiptUnits)} u` : "—"} />
                <Readout label="Retail fcst" value={`${formatDecimal(activePoint.retailForecastUnits)} u`} />
                <Readout label="DTC fcst" value={`${formatDecimal(activePoint.dtcForecastUnits)} u`} />
                <Readout label={activeSim ? "Closing (sim)" : "Closing"} value={`${formatUnits(activePoint.closingUnits)}${activeSim ? ` (${formatUnits(activeSim.closingUnits)})` : ""} u`} tone={activePoint.isDeficit ? "critical" : undefined} />
              </>
            ) : (
              <p className="col-span-full self-center text-ink-3">Hover, tap, or focus the chart and use ← → to inspect each day.</p>
            )}
          </div>
        </div>
      ) : (
        <DailyTable points={points} simulated={simulated ?? null} />
      )}
    </div>
  );
}

function Readout({ label, value, tone }: { label: string; value: string; tone?: "critical" }) {
  return (
    <div>
      <div className="text-[10px] uppercase tracking-[0.06em] text-ink-3">{label}</div>
      <div className={cx("font-semibold", tone === "critical" ? "text-critical" : "text-ink")}>{value}</div>
    </div>
  );
}

function DailyTable({ points, simulated }: { points: readonly DailyBalancePointDto[]; simulated: readonly DailyBalancePointDto[] | null }) {
  return (
    <div className="max-h-[320px] overflow-auto rounded-[3px] border border-hairline" tabIndex={0} role="region" aria-label="Daily projected balance table">
      <table className="tabular-nums w-full min-w-[640px] text-[12px]">
        <caption className="sr-only">Daily projected balance with receipts and channel forecast</caption>
        <thead className="sticky top-0 bg-subtle text-[10.5px] uppercase tracking-[0.05em] text-ink-3">
          <tr>
            <th scope="col" className="px-2 py-1.5 text-left font-semibold">Day</th>
            <th scope="col" className="px-2 py-1.5 text-left font-semibold">Date</th>
            <th scope="col" className="px-2 py-1.5 text-right font-semibold">Opening</th>
            <th scope="col" className="px-2 py-1.5 text-right font-semibold">Receipts</th>
            <th scope="col" className="px-2 py-1.5 text-right font-semibold">Retail</th>
            <th scope="col" className="px-2 py-1.5 text-right font-semibold">DTC</th>
            <th scope="col" className="px-2 py-1.5 text-right font-semibold">Closing</th>
            {simulated ? <th scope="col" className="px-2 py-1.5 text-right font-semibold">Sim. closing</th> : null}
            <th scope="col" className="px-2 py-1.5 text-left font-semibold">PO</th>
          </tr>
        </thead>
        <tbody>
          {points.map((p, i) => (
            <tr key={p.dayIndex} className={cx("border-t border-hairline", p.isDeficit && "bg-critical-soft/70")}>
              <td className="px-2 py-1">{p.dayIndex}</td>
              <td className="whitespace-nowrap px-2 py-1">{formatWeekday(p.date)} {formatMonthDay(p.date)}</td>
              <td className="px-2 py-1 text-right">{formatUnits(p.openingUnits)}</td>
              <td className="px-2 py-1 text-right text-healthy">{p.credibleReceiptUnits > 0 ? `+${formatUnits(p.credibleReceiptUnits)}` : "—"}</td>
              <td className="px-2 py-1 text-right">{formatDecimal(p.retailForecastUnits)}</td>
              <td className="px-2 py-1 text-right">{formatDecimal(p.dtcForecastUnits)}</td>
              <td className={cx("px-2 py-1 text-right font-semibold", p.isDeficit ? "text-critical" : "text-ink")}>{formatUnits(p.closingUnits)}</td>
              {simulated ? <td className={cx("px-2 py-1 text-right", (simulated[i]?.closingUnits ?? 0) < 0 ? "text-critical" : "text-ink-2")}>{simulated[i] ? formatUnits(simulated[i].closingUnits) : "—"}</td> : null}
              <td className="px-2 py-1 font-mono text-[11px] text-ink-3">{p.poNumbersArriving.join(", ")}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
