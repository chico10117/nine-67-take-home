"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { AlertTriangle, ChevronDown, ChevronRight, Loader2, RotateCcw } from "lucide-react";
import type { DailyDemandHistoryPointDto, OpenPoLineDto, ShippingMode, SimulateDelayScope, SimulateRequest, SimulateResponseDto, SkuDetailDto, SupplierOptionDto } from "@/contracts";
import { describeError, simulateSku } from "@/lib/data-source";
import {
  formatCurrencyCents,
  formatDecimal,
  formatDos,
  formatMonthDay,
  formatOtd,
  formatShortDate,
  formatUnits,
  LEAD_SOURCE_LABELS,
  REASON_LABELS,
} from "@/lib/format";
import { BalanceForecastChart } from "./BalanceForecastChart";
import { ActionPill, buttonClass, cx, ErrorBanner, inputClass, REASON_TONE, Stat, Tag } from "./ui";

export function SkuDetailContent({ detail, headingLevel = "h2" }: { detail: SkuDetailDto; headingLevel?: "h1" | "h2" }) {
  const s = detail.summary;
  const [sim, setSim] = useState<SimulateResponseDto | null>(null);

  return (
    <div className="space-y-6">
      <DetailHeader detail={detail} headingLevel={headingLevel} />

      <Section title="Projected balance" meta={`${detail.dailyBalance.length} days`}>
        <BalanceForecastChart
          points={detail.dailyBalance}
          firstDeficitDay={s.firstDeficitDay}
          simulated={sim ? sim.simulatedBalance : null}
          simulatedFirstDeficitDay={sim?.simulatedFirstDeficitDay ?? null}
        />
      </Section>

      <Section title="Suppliers & what-if" meta={`K = ${detail.comparisonHorizonDays}d`}>
        <Simulator detail={detail} onResult={setSim} />
        <SupplierMatrix options={sim?.supplierOptions ?? detail.supplierOptions} selectedId={sim?.selectedOption?.optionId ?? null} comparisonHorizonDays={detail.comparisonHorizonDays} />
      </Section>

      <Collapsible title="Demand & forecast by channel">
        <ChannelBreakdown detail={detail} />
        <DemandBars history={detail.recentHistory} />
      </Collapsible>

      <Section title="Open purchase orders" meta={`${detail.openPoLines.length} line${detail.openPoLines.length === 1 ? "" : "s"}`}>
        <PoTable lines={detail.openPoLines} />
        {detail.cancellableInboundUnits > 0 ? (
          <p className="tabular-nums mt-2 text-[12px] text-excess">
            Cancellable inbound: {formatUnits(detail.cancellableInboundUnits)} u · {formatCurrencyCents(detail.cancellableInboundValueCents)} at PO cost
          </p>
        ) : null}
      </Section>

      <PolicyFooter detail={detail} />
    </div>
  );
}

function Section({ title, meta, children }: { title: string; meta?: string; children: ReactNode }) {
  return (
    <section className="border-t border-hairline pt-5">
      <div className="mb-3 flex items-baseline justify-between gap-3">
        <h3 className="font-display text-[17px] font-semibold text-ink">{title}</h3>
        {meta ? <span className="tabular-nums text-[12px] text-ink-3">{meta}</span> : null}
      </div>
      {children}
    </section>
  );
}

/** Progressive disclosure for audit math: closed by default, one quiet entry point. */
function Collapsible({ title, children, className }: { title: ReactNode; children: ReactNode; className?: string }) {
  return (
    <details className={cx("group border-t border-hairline pt-4", className)}>
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[13px] font-medium text-ink-2 hover:text-ink [&::-webkit-details-marker]:hidden">
        <ChevronRight size={14} aria-hidden className="transition-transform group-open:rotate-90" />
        {title}
      </summary>
      <div className="mt-3">{children}</div>
    </details>
  );
}

function DetailHeader({ detail, headingLevel }: { detail: SkuDetailDto; headingLevel: "h1" | "h2" }) {
  const s = detail.summary;
  const H = headingLevel;
  const bannerTone =
    s.recommendedAction === "reorder"
      ? "border-brand/30 bg-brand-soft"
      : s.recommendedAction === "confirm_or_expedite_po"
        ? "border-warning/30 bg-warning-soft"
        : s.recommendedAction === "stop_buying"
          ? "border-excess/30 bg-excess-soft"
          : "border-healthy/30 bg-healthy-soft";

  const tone = REASON_TONE[s.primaryReason];
  const channel = s.primaryChannel === "dtc" ? "DTC" : s.primaryChannel === "retail" ? "Retail" : "Balanced";
  const belowRop = detail.inventoryPositionUnits <= s.reorderPointUnits;
  const showExposure = s.exposure30dCents > 0;

  return (
    <div className="space-y-5">
      <div>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-ink-3">
          <span className="font-mono font-semibold text-ink-2">{s.sku}</span>
          <span aria-hidden>·</span>
          <span className={cx("inline-flex items-center gap-1.5 font-medium", tone.text)}>
            <span aria-hidden className={cx("h-1.5 w-1.5 rounded-full", tone.dot)} />
            {REASON_LABELS[s.primaryReason]}
          </span>
          <span aria-hidden>·</span>
          <span>{s.categoryLabel} · {channel}</span>
          {s.isPinnedScenario ? <span className="text-brand">· Pinned scenario</span> : null}
        </p>
        <H className="font-display mt-1.5 text-[24px] font-semibold leading-tight text-ink">{s.name}</H>
        <p className="mt-1 max-w-3xl text-[13px] text-ink-3">{detail.description}</p>
      </div>

      <div className={cx("rounded-xl border px-4 py-3.5", bannerTone)}>
        <div className="flex flex-wrap items-center gap-2">
          <ActionPill action={s.recommendedAction} />
          {s.actionDeadlineDate ? <span className="tabular-nums text-[12.5px] text-ink-2">by <strong className="font-semibold text-ink">{formatShortDate(s.actionDeadlineDate)}</strong></span> : null}
        </div>
        <p className="font-display mt-1.5 text-[17px] font-semibold leading-snug text-ink">{detail.recommendationHeadline}</p>
        {detail.recommendationRationale.length > 0 ? (
          <details className="group mt-2">
            <summary className="inline-flex cursor-pointer list-none items-center gap-1 text-[12.5px] font-medium text-ink-2 hover:text-ink [&::-webkit-details-marker]:hidden">
              <ChevronRight size={13} aria-hidden className="transition-transform group-open:rotate-90" /> Why
            </summary>
            <ul className="mt-1.5 space-y-1 text-[13px] text-ink-2" data-testid="recommendation-rationale">
              {detail.recommendationRationale.map((r) => (
                <li key={r} className="flex gap-2">
                  <span aria-hidden className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-ink-3" />
                  <span className="tabular-nums">{r}</span>
                </li>
              ))}
            </ul>
          </details>
        ) : null}
      </div>

      <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-5">
        <Stat label="Available" value={formatUnits(s.availableUnits)} />
        <Stat label="Firm inbound" value={formatUnits(s.firmInboundUnits)} />
        <Stat label="Reorder point" value={formatUnits(s.reorderPointUnits)} sub={belowRop ? "Position at or below" : undefined} tone={belowRop ? "warning" : undefined} />
        <Stat label="Days of supply" value={formatDos(s.daysOfSupply)} tone={s.daysOfSupply !== null && s.daysOfSupply < 14 ? "critical" : undefined} />
        <Stat
          label={showExposure ? "Exposure · 30d" : "Excess"}
          value={formatCurrencyCents(showExposure ? s.exposure30dCents : s.excessValueCents)}
          tone={showExposure ? "critical" : s.excessValueCents > 0 ? "excess" : undefined}
        />
      </dl>
      {s.uncertainOverdueUnits > 0 ? (
        <p className="tabular-nums -mt-2 flex items-center gap-1.5 text-[12px] text-warning">
          <AlertTriangle size={12} aria-hidden /> {formatUnits(s.uncertainOverdueUnits)} u uncertain overdue, not counted in the balance
        </p>
      ) : null}

      <details className="group rounded-lg border border-hairline px-3 py-2.5">
        <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[12.5px] text-ink-2 hover:text-ink [&::-webkit-details-marker]:hidden">
          <ChevronRight size={13} aria-hidden className="transition-transform group-open:rotate-90" />
          Priority score <span className="tabular-nums font-display text-[16px] font-semibold text-ink">{s.priorityScoreRounded}</span>
          <span className="text-ink-3">· stock math</span>
        </summary>
        <div className="mt-3 space-y-3">
          <ScoreBar detail={detail} />
          <dl className="tabular-nums grid grid-cols-2 gap-x-6 gap-y-1 text-[12px] sm:grid-cols-3">
            <MathRow label="On hand" value={`${formatUnits(s.onHandUnits)} u`} />
            <MathRow label="Reserved" value={`${formatUnits(s.reservedUnits)} u`} />
            <MathRow label="Position (A + inbound)" value={`${formatUnits(detail.inventoryPositionUnits)} u`} />
            <MathRow label="Safety stock (95%, z 1.645)" value={`${formatUnits(s.safetyStockUnits)} u`} />
            <MathRow label="Trailing 28d" value={`${formatDecimal(s.trailing28dDailyUnits)} u/day`} />
            <MathRow label="Uncertain overdue" value={`${formatUnits(s.uncertainOverdueUnits)} u`} />
            {s.excessUnits > 0 ? <MathRow label="Excess units" value={`${formatUnits(s.excessUnits)} u`} /> : null}
          </dl>
        </div>
      </details>
    </div>
  );
}

function MathRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3 border-b border-hairline/70 py-1">
      <dt className="text-ink-3">{label}</dt>
      <dd className="text-ink">{value}</dd>
    </div>
  );
}

function ScoreBar({ detail }: { detail: SkuDetailDto }) {
  const b = detail.scoreBreakdown;
  const parts = [
    { key: "stockout_risk", label: "Stockout s", value: b.stockoutComponent, color: "bg-critical" },
    { key: "excess_stock", label: "Excess x", value: b.excessComponent, color: "bg-excess" },
    { key: "late_supplier", label: "Late l", value: b.lateSupplierComponent, color: "bg-warning" },
    { key: "rop_trigger", label: "ROP r", value: b.ropComponent, color: "bg-rop" },
  ] as const;
  return (
    <div>
      <p className="text-[12px] text-ink-3">100 × max(s, x, l, r) · driven by {REASON_LABELS[b.winningReason]}</p>
      <div className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 sm:grid-cols-4">
        {parts.map((p) => (
          <div key={p.key}>
            <div className="tabular-nums flex justify-between text-[11px] text-ink-3">
              <span>{p.label}</span>
              <span className={cx(p.key === b.winningReason && "font-semibold text-ink")}>{formatDecimal(p.value)}</span>
            </div>
            <div className="mt-0.5 h-1.5 overflow-hidden rounded-full bg-hairline" role="meter" aria-label={`${p.label} component`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={p.value}>
              <div className={cx("h-full", p.color, p.key !== b.winningReason && "opacity-45")} style={{ width: `${Math.min(100, p.value)}%` }} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ─────────────────────────────── Simulator ───────────────────────────────

function Simulator({ detail, onResult }: { detail: SkuDetailDto; onResult: (r: SimulateResponseDto | null) => void }) {
  const [mode, setMode] = useState<ShippingMode>("standard");
  const [delay, setDelay] = useState(0);
  const [supplier, setSupplier] = useState("");
  const [delayScope, setDelayScope] = useState<SimulateDelayScope>("both");
  const [includeReplacement, setIncludeReplacement] = useState(false);
  const [qtyText, setQtyText] = useState("");
  const [result, setResult] = useState<SimulateResponseDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const sku = detail.summary.sku;
  const suppliers = useMemo(() => [...new Map(detail.supplierOptions.map((o) => [o.supplierCode, o.supplierName])).entries()], [detail.supplierOptions]);
  const offersConditionalReplacement = detail.summary.recommendedAction === "confirm_or_expedite_po";
  // Expedite is offered only when the chosen source (or any approved source for "All approved") supports it.
  const expediteAvailable = detail.supplierOptions.some((o) => o.mode === "expedite" && (supplier === "" || o.supplierCode === supplier));
  const expediteTitle = expediteAvailable ? undefined : supplier ? `${supplier} does not offer expedite` : "No approved source offers expedite";
  const overrideQty = useMemo(() => {
    if (qtyText.trim() === "") return null;
    const n = Number(qtyText);
    return Number.isInteger(n) && n >= 0 && n <= 1_000_000 ? n : null;
  }, [qtyText]);
  const qtyInvalid = qtyText.trim() !== "" && overrideQty === null;
  // Delay scope only matters when a delay is applied — changing it at 0d never triggers a request.
  const effectiveScope: SimulateDelayScope | null = delay > 0 ? delayScope : null;
  const replacementRequested = offersConditionalReplacement && includeReplacement;
  const isBaseline = mode === "standard" && delay === 0 && supplier === "" && overrideQty === null && !replacementRequested;

  useEffect(() => {
    if (isBaseline) {
      setResult(null);
      onResult(null);
      return;
    }
    if (qtyInvalid) return;
    let active = true;
    setPending(true);
    const t = window.setTimeout(() => {
      const input: SimulateRequest = {
        mode,
        extraDelayDays: delay,
        ...(supplier ? { supplierCode: supplier } : {}),
        ...(effectiveScope ? { delayScope: effectiveScope } : {}),
        ...(overrideQty !== null ? { overrideOrderQtyUnits: overrideQty } : {}),
        ...(replacementRequested ? { includeConditionalReplacement: true } : {}),
      };
      simulateSku(sku, input)
        .then((r) => {
          if (!active) return;
          setResult(r);
          onResult(r);
          setError(r ? null : "Simulation unavailable for this SKU.");
        })
        .catch((err: unknown) => active && setError(describeError(err, "Simulation failed. Try again.")))
        .finally(() => active && setPending(false));
    }, 200);
    return () => {
      active = false;
      window.clearTimeout(t);
    };
  }, [sku, mode, delay, supplier, effectiveScope, overrideQty, replacementRequested, qtyInvalid, isBaseline, onResult, attempt]);

  function reset() {
    setMode("standard");
    setDelay(0);
    setDelayScope("both");
    setSupplier("");
    setIncludeReplacement(false);
    setQtyText("");
    setError(null);
  }

  function changeSupplier(code: string) {
    setSupplier(code);
    // Switching to a standard-only source must not leave an impossible expedite request behind.
    if (mode === "expedite" && !detail.supplierOptions.some((o) => o.mode === "expedite" && (code === "" || o.supplierCode === code))) setMode("standard");
  }

  const scenarioWarning = result?.scenarioWarning?.trim() ? result.scenarioWarning.trim() : null;

  const exposureDelta = result ? result.simulatedExposure30dCents - result.baselineExposure30dCents : 0;

  return (
    <div className="mb-4 rounded-xl bg-subtle/60 p-3.5">
      <div className="flex flex-wrap items-end gap-x-5 gap-y-3">
        <fieldset>
          <legend className="mb-1 text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">Shipping mode</legend>
          <div className="inline-flex rounded-lg border border-hairline bg-card p-0.5">
            {(["standard", "expedite"] as const).map((m) => (
              <button
                key={m}
                type="button"
                aria-pressed={mode === m}
                disabled={m === "expedite" && !expediteAvailable}
                onClick={() => setMode(m)}
                title={m === "expedite" ? expediteTitle : undefined}
                className={cx("rounded-md px-2.5 py-1 text-[12px] font-medium capitalize disabled:opacity-40", mode === m ? "bg-brand text-white" : "text-ink-2 hover:text-ink")}
              >
                {m}
              </button>
            ))}
          </div>
          {!expediteAvailable && supplier ? <p className="mt-0.5 text-[11px] text-ink-3">Standard only for {supplier}</p> : null}
        </fieldset>

        <div>
          <label htmlFor={`delay-${sku}`} className="mb-1 block text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">
            Extra delay
          </label>
          <div className="flex items-center gap-2">
            <input id={`delay-${sku}`} type="range" min={0} max={60} step={1} value={delay} onChange={(e) => setDelay(Number(e.target.value))} className="w-32" aria-valuetext={`${delay} days`} />
            <input
              type="number"
              min={0}
              max={60}
              value={delay}
              aria-label="Extra delay days"
              onChange={(e) => setDelay(Math.min(60, Math.max(0, Math.round(Number(e.target.value) || 0))))}
              className={cx(inputClass, "tabular-nums w-14 text-right")}
            />
            <span className="text-[12px] text-ink-3">days</span>
            <div className="flex gap-1">
              {[0, 7, 14].map((d) => (
                <button key={d} type="button" onClick={() => setDelay(d)} aria-pressed={delay === d} className={cx("tabular-nums rounded-md border px-1.5 py-0.5 text-[11px]", delay === d ? "border-brand bg-brand-soft text-brand" : "border-hairline bg-card text-ink-2")}>
                  {d === 0 ? "0d" : `+${d}d`}
                </button>
              ))}
            </div>
          </div>
        </div>

        <div>
          <label htmlFor={`scope-${sku}`} className="mb-1 block text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">
            Delay applies to
          </label>
          <select
            id={`scope-${sku}`}
            value={delayScope}
            onChange={(e) => setDelayScope(e.target.value as SimulateDelayScope)}
            disabled={delay === 0}
            title={delay === 0 ? "Set an extra delay to choose where it applies" : undefined}
            className={cx(inputClass, "disabled:opacity-50")}
          >
            <option value="both">POs + new order</option>
            <option value="existing_pos">Existing POs only</option>
            <option value="proposed_receipt">Proposed receipt only</option>
          </select>
        </div>

        <div>
          <label htmlFor={`sup-${sku}`} className="mb-1 block text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">
            Supplier
          </label>
          <select id={`sup-${sku}`} value={supplier} onChange={(e) => changeSupplier(e.target.value)} className={inputClass}>
            <option value="">All approved</option>
            {suppliers.map(([code, name]) => (
              <option key={code} value={code}>
                {code} · {name}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor={`qty-${sku}`} className="mb-1 block text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">
            Order qty
          </label>
          <input
            id={`qty-${sku}`}
            type="number"
            inputMode="numeric"
            min={0}
            max={1_000_000}
            step={1}
            placeholder="Auto"
            value={qtyText}
            onChange={(e) => setQtyText(e.target.value)}
            aria-invalid={qtyInvalid || undefined}
            aria-describedby={qtyInvalid ? `qty-err-${sku}` : undefined}
            className={cx(inputClass, "tabular-nums w-24 text-right", qtyInvalid && "border-critical")}
          />
          {qtyInvalid ? <p id={`qty-err-${sku}`} className="mt-0.5 text-[11px] text-critical">Whole units 0–1,000,000</p> : null}
        </div>

        {offersConditionalReplacement ? (
          <label className="inline-flex h-8 items-center gap-1.5 text-[12px] text-ink-2">
            <input type="checkbox" checked={includeReplacement} onChange={(e) => setIncludeReplacement(e.target.checked)} className="h-3.5 w-3.5 accent-brand" />
            Add replacement order
          </label>
        ) : null}

        <button type="button" onClick={reset} disabled={isBaseline && !error && delayScope === "both"} className={buttonClass.ghost}>
          <RotateCcw size={14} aria-hidden /> Reset
        </button>
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-2 text-[12.5px]" aria-live="polite">
        {error ? (
          <ErrorBanner message={error} onRetry={() => { setError(null); setAttempt((a) => a + 1); }} />
        ) : isBaseline ? (
          <span className="text-ink-3">Baseline. Change any input to compare.</span>
        ) : pending && !result ? (
          <span role="status" className="inline-flex items-center gap-1.5 text-ink-3"><Loader2 size={13} aria-hidden className="animate-spin" /> Simulating…</span>
        ) : result ? (
          <span className={cx("tabular-nums text-ink transition-opacity", pending && "opacity-60")} data-testid="simulation-delta">
            {pending ? <Loader2 size={13} aria-label="Updating simulation" className="mr-1 inline animate-spin align-[-2px]" /> : null}
            Deficit <strong>{result.baselineFirstDeficitDay ? `Day ${result.baselineFirstDeficitDay}` : "none"}</strong>
            <span className="text-ink-3"> → </span>
<strong className={cx(result.simulatedFirstDeficitDay !== result.baselineFirstDeficitDay && "text-warning")}>{result.simulatedFirstDeficitDay ? `Day ${result.simulatedFirstDeficitDay}` : "none"}</strong>
            <span className="mx-2 text-hairline">|</span>
            Exposure {formatCurrencyCents(result.baselineExposure30dCents)} → {formatCurrencyCents(result.simulatedExposure30dCents)}{" "}
            <span className={cx("font-semibold", exposureDelta > 0 ? "text-critical" : exposureDelta < 0 ? "text-healthy" : "text-ink-3")}>({formatCurrencyCents(exposureDelta, { signed: true })})</span>
            <span className="mx-2 text-hairline">|</span>
            {result.selectedOption ? (
              result.selectedOption.orderQtyUnits === 0 ? (
                <span data-testid="simulation-selected-option">
                  <span className="text-ink-3">Hold (0 u · </span>
                  <strong className="font-mono text-[12px]">{result.selectedOption.supplierCode}</strong>
                  <span className="text-ink-3">)</span>
                </span>
              ) : (
                <span data-testid="simulation-selected-option">
                  <span className="text-ink-3">Order </span>
                  <strong className="font-mono text-[12px]">{result.selectedOption.supplierCode}</strong> · {result.selectedOption.mode} · Day {result.selectedOption.arrivalDay}
                </span>
              )
            ) : (
              <span data-testid="simulation-selected-option" className="text-ink-3">No replacement order included</span>
            )}
          </span>
        ) : null}
        <span className="text-[11px] text-ink-3" title="Simulations never modify the database">Read-only</span>
      </div>
      {scenarioWarning && !error ? (
        <p role="status" data-testid="simulation-warning" className="mt-2 flex items-start gap-1.5 rounded-lg border border-warning/40 bg-warning-soft px-2.5 py-1.5 text-[12px] text-ink-2">
          <AlertTriangle size={13} aria-hidden className="mt-[2px] shrink-0 text-warning" />
          <span>{scenarioWarning}</span>
        </p>
      ) : null}
    </div>
  );
}

// ─────────────────────────────── Supplier matrix ───────────────────────────────

function SupplierMatrix({ options, selectedId, comparisonHorizonDays }: { options: readonly SupplierOptionDto[]; selectedId: string | null; comparisonHorizonDays: number }) {
  if (options.length === 0) return <p className="text-[13px] text-ink-3">No approved supplier options.</p>;
  const [showAll, setShowAll] = useState(false);
  const rows: { label: string; render: (o: SupplierOptionDto) => ReactNode; hint?: string; key?: true }[] = [
    { label: "Mode · variant", render: (o) => <span className="capitalize">{o.mode} · {o.variant.replace("_", " ")}</span> },
    { label: "MOQ / pack", render: (o) => `${formatUnits(o.moqUnits)} / ${formatUnits(o.packSizeUnits)}` },
    { label: "Order qty", render: (o) => <span><span className="text-ink-3">{formatUnits(o.rawNeedUnits)} →</span> <strong>{formatUnits(o.orderQtyUnits)}</strong> u</span>, key: true },
    { label: "Unit tier cost", render: (o) => formatCurrencyCents(o.tierUnitCostCents, { showCents: true }) },
    { label: "Freight", render: (o) => formatCurrencyCents(o.freightCents) },
    { label: "Order cash", render: (o) => <strong>{formatCurrencyCents(o.orderCashCents)}</strong>, hint: "tier cost × qty + freight", key: true },
    { label: "Carrying cost (18%/yr)", render: (o) => formatCurrencyCents(o.carryingCostCents) },
    { label: "Acq. variance vs std", render: (o) => <span className={o.acquisitionVarianceCents > 0 ? "text-warning" : undefined}>{formatCurrencyCents(o.acquisitionVarianceCents, { signed: true })}</span> },
    { label: "Arrival", render: (o) => `${formatMonthDay(o.arrivalDate)} · Day ${o.arrivalDay}`, key: true },
    { label: "Lead time (mean ± sd)", render: (o) => <span>{formatDecimal(o.leadTimeMeanDays)} ± {formatDecimal(o.leadTimeStdDays)} d <span className="text-ink-3">· {LEAD_SOURCE_LABELS[o.leadTimeSource]}</span></span> },
    { label: "OTD (n/d)", render: (o) => formatOtd(o.otdRate, o.otdNumerator, o.otdDenominator) },
    { label: "Pre-arrival unmet", render: (o) => <span className={o.preArrivalUnmetRetailUnits + o.preArrivalUnmetDtcUnits > 0 ? "text-critical" : undefined}>{formatUnits(o.preArrivalUnmetRetailUnits + o.preArrivalUnmetDtcUnits)} u <span className="text-ink-3">(R {formatUnits(o.preArrivalUnmetRetailUnits)} · D {formatUnits(o.preArrivalUnmetDtcUnits)})</span></span> },
    { label: "Pre-arrival exposure", render: (o) => formatCurrencyCents(o.preArrivalExposureCents), hint: "through arrival day − 1 (may exceed K on long delays)", key: true },
    { label: "Residual unmet", render: (o) => `${formatUnits(o.residualUnmetUnits)} u · ${formatCurrencyCents(o.residualExposureCents)}` },
    { label: "Post-order cover", render: (o) => (o.postOrderCoverDays === null ? "No forecast demand" : `${formatDecimal(o.postOrderCoverDays)} days`) },
    { label: "Late-arrival sensitivity", render: (o) => (o.lateSensitivityDelayDays > 0 ? `+${o.lateSensitivityDelayDays}d → +${formatUnits(o.lateSensitivityExtraUnmetUnits)} unmet (${formatCurrencyCents(o.lateSensitivityExtraExposureCents, { compact: true })})` : "—") },
    { label: "Total decision cost", render: (o) => formatCurrencyCents(o.totalDecisionCostCents), hint: `scored within common ${comparisonHorizonDays}d horizon K`, key: true },
  ];

  const visibleRows = showAll ? rows : rows.filter((r) => r.key);

  return (
    <div>
    <div className="overflow-x-auto rounded-lg border border-hairline" role="region" aria-label="Supplier trade-off matrix" tabIndex={0}>
      <table className="tabular-nums w-full min-w-[560px] border-collapse text-[12px]">
        <caption className="sr-only">Side-by-side comparison of approved supplier options</caption>
        <thead>
          <tr className="bg-subtle/70">
            <th scope="col" className="sticky left-0 z-10 w-44 bg-subtle px-3 py-2 text-left text-[10.5px] font-semibold uppercase tracking-[0.05em] text-ink-3">Option</th>
            {options.map((o) => (
              <th key={o.optionId} scope="col" className={cx("min-w-[170px] border-l border-hairline px-3 py-2 text-left align-top", o.isRecommended && "bg-brand-soft", selectedId === o.optionId && "outline outline-2 -outline-offset-2 outline-warning")}>
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-mono text-[11.5px] font-semibold text-ink">{o.supplierCode}</span>
                  {o.isRecommended ? <Tag tone="brand">Recommended</Tag> : null}
                </div>
                <div className="mt-0.5 text-[12px] font-medium text-ink-2">{o.supplierName}{o.isPrimary ? <span className="font-normal text-ink-3"> · primary</span> : null}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {visibleRows.map((row) => (
            <tr key={row.label} className="border-t border-hairline">
              <th scope="row" className="sticky left-0 z-10 bg-card px-3 py-2 text-left text-[12px] font-medium text-ink-2" title={row.hint}>
                {row.label}
              </th>
              {options.map((o) => (
                <td key={o.optionId} className={cx("border-l border-hairline px-3 py-2 text-right text-ink", o.isRecommended && "bg-brand-soft/40")}>
                  {row.render(o)}
                </td>
              ))}
            </tr>
          ))}
          <tr className="border-t border-hairline align-top">
            <th scope="row" className="sticky left-0 z-10 bg-card px-3 py-2 text-left text-[11.5px] font-medium text-ink-2">Trade-off</th>
            {options.map((o) => (
              <td key={o.optionId} className={cx("border-l border-hairline px-3 py-2 text-left text-[12px] leading-snug text-ink-2", o.isRecommended && "bg-brand-soft/40")}>
                {o.tradeOffSummary}
                {o.tieBreakNote ? <p className="mt-1 text-[11px] italic text-ink-3">{o.tieBreakNote}</p> : null}
              </td>
            ))}
          </tr>
        </tbody>
      </table>
    </div>
      <button type="button" onClick={() => setShowAll((v) => !v)} aria-expanded={showAll} className="mt-2 inline-flex items-center gap-1 text-[12.5px] font-medium text-brand hover:underline hover:underline-offset-2">
        {showAll ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
        {showAll ? "Key metrics only" : `All ${rows.length} metrics`}
      </button>
    </div>
  );
}

// ─────────────────────────────── Channel breakdown ───────────────────────────────

const VELOCITY_LABEL = {
  dtc_50_30_20: "DTC 50/30/20 weighted",
  retail_15_45_40: "Retail 15/45/40 weighted",
  retail_flat_56d: "Retail flat 56-day (lumpy guard)",
} as const;

function ChannelBreakdown({ detail }: { detail: SkuDetailDto }) {
  const [retail, dtc] = [detail.channelForecasts.find((c) => c.channel === "retail"), detail.channelForecasts.find((c) => c.channel === "dtc")];
  const cols = [retail, dtc].filter((c): c is NonNullable<typeof c> => c !== undefined);
  const rows: { label: string; render: (c: (typeof cols)[number]) => ReactNode }[] = [
    { label: "Velocity method", render: (c) => <code className="text-[11px]">{c.velocityMethod}</code> },
    { label: "Trailing 28d raw", render: (c) => `${formatDecimal(c.trailing28dRawDailyUnits)} u/day` },
    { label: "Weighted base velocity", render: (c) => `${formatDecimal(c.weightedBaseVelocity)} u/day` },
    { label: "Weekday seasonality", render: (c) => (c.seasonalityApplied ? "Yes" : c.channel === "retail" ? "No — lumpy PO guard" : "No — insufficient support") },
    { label: "Daily trend", render: (c) => (c.trendApplied ? `${c.dailyTrendRate >= 0 ? "+" : "−"}${formatDecimal(Math.abs(c.dailyTrendRate * 100), 2)}%/day` : <span className="text-ink-3">{c.trendSkipReason ?? "Not applied"}</span>) },
    { label: "30d forecast", render: (c) => <strong>{formatUnits(c.forecast30dUnits)} u</strong> },
    { label: "Avg net price", render: (c) => formatCurrencyCents(c.avgNetPriceCents, { showCents: true }) },
    { label: "Variable cost / unit", render: (c) => formatCurrencyCents(c.avgVariableCostCents, { showCents: true }) },
    { label: "Unit contribution", render: (c) => <strong>{formatCurrencyCents(c.unitContributionCents, { showCents: true })}</strong> },
  ];
  return (
    <div className="overflow-x-auto">
      <table className="tabular-nums w-full min-w-[420px] text-[12.5px]">
        <caption className="sr-only">Retail versus DTC forecast breakdown</caption>
        <thead>
          <tr className="border-b border-ink/80 text-[10.5px] uppercase tracking-[0.05em] text-ink-3">
            <th scope="col" className="py-1.5 text-left font-semibold">Metric</th>
            {cols.map((c) => (
              <th key={c.channel} scope="col" className="py-1.5 pl-3 text-right font-semibold">
                {c.channel === "retail" ? "Retail" : "DTC"}
                <span className="block font-normal normal-case tracking-normal text-ink-3">{VELOCITY_LABEL[c.velocityMethod]}</span>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label} className="border-b border-hairline">
              <th scope="row" className="py-1.5 text-left font-medium text-ink-2">{r.label}</th>
              {cols.map((c) => (
                <td key={c.channel} className="py-1.5 pl-3 text-right text-ink">{r.render(c)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DemandBars({ history }: { history: readonly DailyDemandHistoryPointDto[] }) {
  if (history.length === 0) {
    return <p className="mt-3 text-[12px] text-ink-3">Recent daily demand history is served by the live API (not included in this fixture).</p>;
  }
  const max = Math.max(1, ...history.flatMap((h) => [h.retailRequested, h.dtcRequested]));
  const W = 560;
  const Hh = 92;
  const band = W / history.length;
  const bw = Math.max(2, band / 2 - 1.5);
  const y = (v: number) => (v / max) * (Hh - 14);
  const unmet = history.filter((h) => h.retailRequested > h.retailShipped || h.dtcRequested > h.dtcShipped).length;
  const first = history[0];
  const last = history[history.length - 1];
  return (
    <figure className="mt-4">
      <figcaption className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-3">
        <span>
          Last {history.length} days requested{unmet > 0 ? <> · <span className="text-critical">{unmet} with unmet demand</span></> : null}
        </span>
        <span className="flex gap-3">
          <span className="flex items-center gap-1"><span aria-hidden className="h-2 w-2 rounded-sm bg-ink-3" />Retail</span>
          <span className="flex items-center gap-1"><span aria-hidden className="h-2 w-2 rounded-sm bg-brand" />DTC</span>
        </span>
      </figcaption>
      <svg viewBox={`0 0 ${W} ${Hh}`} className="h-auto w-full" role="img" aria-label={`Daily requested units by channel from ${first?.date ?? ""} to ${last?.date ?? ""}`}>
        <line x1="0" x2={W} y1={Hh - 12} y2={Hh - 12} stroke="#17191c" strokeWidth="0.75" />
        {history.map((h, i) => {
          const x0 = i * band + 1;
          const retailUnmet = h.retailRequested - h.retailShipped;
          const dtcUnmet = h.dtcRequested - h.dtcShipped;
          return (
            <g key={h.date}>
              <title>{`${formatShortDate(h.date)} · Retail ${h.retailRequested} req / ${h.retailShipped} shipped · DTC ${h.dtcRequested} req / ${h.dtcShipped} shipped`}</title>
              <rect x={x0} y={Hh - 12 - y(h.retailRequested)} width={bw} height={y(h.retailRequested)} fill="#6c737f" />
              {retailUnmet > 0 ? <rect x={x0} y={Hh - 12 - y(h.retailRequested)} width={bw} height={y(retailUnmet)} fill="#9f2d20" fillOpacity="0.55" /> : null}
              <rect x={x0 + bw + 1} y={Hh - 12 - y(h.dtcRequested)} width={bw} height={y(h.dtcRequested)} fill="#17365d" />
              {dtcUnmet > 0 ? <rect x={x0 + bw + 1} y={Hh - 12 - y(h.dtcRequested)} width={bw} height={y(dtcUnmet)} fill="#9f2d20" fillOpacity="0.55" /> : null}
            </g>
          );
        })}
        {first ? <text x="0" y={Hh - 1} fontSize="9.5" fill="#6c737f">{formatMonthDay(first.date)}</text> : null}
        {last ? <text x={W} y={Hh - 1} fontSize="9.5" fill="#6c737f" textAnchor="end">{formatMonthDay(last.date)}</text> : null}
      </svg>
    </figure>
  );
}

// ─────────────────────────────── PO table ───────────────────────────────

export function PoTable({ lines, showSku = false }: { lines: readonly OpenPoLineDto[]; showSku?: boolean }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (lines.length === 0) return <p className="text-[13px] text-ink-3">No open purchase order lines.</p>;
  return (
    <div className="overflow-x-auto rounded-lg border border-hairline">
      <table className="tabular-nums w-full min-w-[820px] text-[12px]">
        <caption className="sr-only">Open purchase order lines with partial receipts</caption>
        <thead className="bg-subtle/70 text-[11px] uppercase tracking-[0.05em] text-ink-3">
          <tr>
            <th scope="col" className="px-2 py-1.5 text-left font-semibold">PO · line</th>
            {showSku ? <th scope="col" className="px-2 py-1.5 text-left font-semibold">SKU</th> : <th scope="col" className="px-2 py-1.5 text-left font-semibold">Supplier</th>}
            <th scope="col" className="px-2 py-1.5 text-left font-semibold">Ordered on</th>
            <th scope="col" className="px-2 py-1.5 text-left font-semibold">Original promise</th>
            <th scope="col" className="px-2 py-1.5 text-left font-semibold">Confirmed ETA</th>
            <th scope="col" className="px-2 py-1.5 text-right font-semibold">Ordered</th>
            <th scope="col" className="px-2 py-1.5 text-right font-semibold">Received</th>
            <th scope="col" className="px-2 py-1.5 text-right font-semibold">Remaining</th>
            <th scope="col" className="px-2 py-1.5 text-left font-semibold">Status</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((po) => {
            const key = `${po.poNumber}-${po.lineNumber}`;
            const expanded = open[key] ?? false;
            return (
              <PoRow key={key} po={po} showSku={showSku} expanded={expanded} onToggle={() => setOpen((s) => ({ ...s, [key]: !expanded }))} />
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function PoRow({ po, showSku, expanded, onToggle }: { po: OpenPoLineDto; showSku: boolean; expanded: boolean; onToggle: () => void }) {
  return (
    <>
      <tr className="border-t border-hairline align-top">
        <td className="whitespace-nowrap px-2 py-1.5">
          <button type="button" onClick={onToggle} aria-expanded={expanded} className="inline-flex items-center gap-1 font-mono text-[11.5px] font-semibold text-ink hover:text-brand" disabled={po.receipts.length === 0} title={po.receipts.length === 0 ? "No receipts yet" : "Show receipt history"}>
            {po.receipts.length > 0 ? expanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden /> : <span className="inline-block w-[13px]" />}
            {po.poNumber} · {po.lineNumber}
          </button>
        </td>
        {showSku ? (
          <td className="px-2 py-1.5">
            <Link href={`/skus/${po.sku}`} className="font-mono text-[11.5px] text-brand underline-offset-2 hover:underline">{po.sku}</Link>
          </td>
        ) : (
          <td className="px-2 py-1.5"><span className="font-mono text-[11px]">{po.supplierCode}</span> <span className="text-ink-2">{po.supplierName}</span></td>
        )}
        <td className="whitespace-nowrap px-2 py-1.5">{formatShortDate(po.orderDate)}</td>
        <td className={cx("whitespace-nowrap px-2 py-1.5", po.isLate && "text-warning")}>{formatShortDate(po.originalPromiseDate)}</td>
        <td className="whitespace-nowrap px-2 py-1.5">
          {po.confirmedEtaDate ? formatShortDate(po.confirmedEtaDate) : po.isUncertainOverdue ? (
            <span className="inline-flex items-center gap-1 font-medium text-critical" title="No confirmed ETA — excluded from the projected balance">
              <AlertTriangle size={11} aria-hidden /> Unconfirmed
            </span>
          ) : <span className="text-ink-3">—</span>}
        </td>
        <td className="px-2 py-1.5 text-right">{formatUnits(po.orderedUnits)}</td>
        <td className="px-2 py-1.5 text-right">{formatUnits(po.receivedUnits)}</td>
        <td className="px-2 py-1.5 text-right font-semibold">{formatUnits(po.remainingUnits)}</td>
        <td className="px-2 py-1.5">
          <span className="whitespace-nowrap">
            {po.isLate ? <span className="font-medium text-warning">{po.daysLate}d late</span> : <span className="text-ink-3">On time</span>}
            {po.isCancellable ? <span className="text-excess"> · cancellable</span> : null}
          </span>
        </td>
      </tr>
      {expanded ? (
        <tr className="bg-subtle/60">
          <td colSpan={9} className="px-8 py-2">
            <ul className="space-y-0.5 text-[12px]">
              {po.receipts.map((r) => (
                <li key={r.receiptId} className="flex gap-4">
                  <span className="w-28">{formatShortDate(r.receiptDate)}</span>
                  <span className="text-healthy">+{formatUnits(r.receivedUnits)} units</span>
                  <span className="font-mono text-[11px] text-ink-3">{r.receiptId}</span>
                </li>
              ))}
              <li className="flex gap-4 border-t border-hairline pt-0.5 text-ink-2">
                <span className="w-28">Remaining</span>
                <span>{formatUnits(po.orderedUnits)} − {formatUnits(po.receivedUnits)} = <strong>{formatUnits(po.remainingUnits)}</strong> u</span>
              </li>
            </ul>
          </td>
        </tr>
      ) : null}
    </>
  );
}

function PolicyFooter({ detail }: { detail: SkuDetailDto }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="border-t border-hairline pt-3">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex items-center gap-1.5 text-[12.5px] font-medium text-ink-2 hover:text-ink">
        {open ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        Policy assumptions <span className="font-mono text-[11.5px] text-ink-3">{detail.policyVersion}</span>
      </button>
      {open ? (
        <ul className="mt-2 space-y-1 pl-5 text-[12.5px] text-ink-2">
          {detail.policyAssumptions.map((a) => (
            <li key={a} className="list-disc">{a}</li>
          ))}
          <li className="tabular-nums list-disc">Excess horizon H = {detail.excessHorizonDays} days · comparison horizon K = {detail.comparisonHorizonDays} days · pooled residual σ_d = {formatDecimal(detail.pooledResidualStdUnits)} units/day.</li>
        </ul>
      ) : null}
    </section>
  );
}
