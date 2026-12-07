import type { ReactNode } from "react";
import { clsx } from "clsx";
import type { PriorityReason, RecommendedAction } from "@/contracts";
import { ACTION_LABELS } from "@/lib/format";

export function cx(...parts: Parameters<typeof clsx>): string {
  return clsx(...parts);
}

export const REASON_TONE: Record<PriorityReason, { text: string; bg: string; dot: string; border: string }> = {
  stockout_risk: { text: "text-critical", bg: "bg-critical-soft", dot: "bg-critical", border: "border-critical/25" },
  late_supplier: { text: "text-warning", bg: "bg-warning-soft", dot: "bg-warning", border: "border-warning/25" },
  excess_stock: { text: "text-excess", bg: "bg-excess-soft", dot: "bg-excess", border: "border-excess/25" },
  rop_trigger: { text: "text-rop", bg: "bg-rop-soft", dot: "bg-rop", border: "border-rop/25" },
  healthy: { text: "text-healthy", bg: "bg-healthy-soft", dot: "bg-healthy", border: "border-healthy/25" },
};

const ACTION_TONE: Record<RecommendedAction, string> = {
  reorder: "bg-brand text-white border-brand",
  confirm_or_expedite_po: "bg-warning-soft text-warning border-warning/30",
  stop_buying: "bg-excess-soft text-excess border-excess/30",
  hold: "bg-subtle text-ink-2 border-hairline",
};

export function ActionPill({ action, className }: { action: RecommendedAction; className?: string }) {
  return (
    <span className={cx("inline-flex items-center whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-semibold tracking-wide", ACTION_TONE[action], className)}>
      {ACTION_LABELS[action]}
    </span>
  );
}

export function Tag({ children, tone = "neutral", mono = false, title }: { children: ReactNode; tone?: "neutral" | "brand" | "critical" | "warning" | "healthy" | "excess"; mono?: boolean; title?: string }) {
  const tones = {
    neutral: "border-hairline bg-subtle text-ink-2",
    brand: "border-brand/20 bg-brand-soft text-brand",
    critical: "border-critical/25 bg-critical-soft text-critical",
    warning: "border-warning/25 bg-warning-soft text-warning",
    healthy: "border-healthy/25 bg-healthy-soft text-healthy",
    excess: "border-excess/25 bg-excess-soft text-excess",
  } as const;
  return (
    <span title={title} className={cx("inline-flex items-center whitespace-nowrap rounded-md border px-1.5 py-px text-[10.5px] font-medium", tones[tone], mono && "font-mono")}>
      {children}
    </span>
  );
}

export function Skeleton({ className }: { className?: string }) {
  return <span aria-hidden className={cx("skeleton block", className)} />;
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div role="alert" className="flex items-start justify-between gap-3 rounded-lg border border-critical/30 bg-critical-soft px-3 py-2 text-[13px] text-critical">
      <span>{message}</span>
      {onRetry ? (
        <button type="button" onClick={onRetry} className="shrink-0 font-semibold underline underline-offset-2">
          Retry
        </button>
      ) : null}
    </div>
  );
}

export const inputClass =
  "h-8 rounded-lg border border-hairline bg-card px-2.5 text-[13px] text-ink placeholder:text-ink-3 hover:border-ink-3/50 focus:border-brand focus:outline-none focus-visible:outline-2 focus-visible:outline-brand";

export const buttonClass = {
  primary: "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-brand px-3 text-[13px] font-medium text-white hover:bg-[#122b4a] disabled:cursor-not-allowed disabled:opacity-60",
  secondary: "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg border border-hairline bg-card px-3 text-[13px] font-medium text-ink hover:border-ink-3/60 hover:bg-subtle disabled:cursor-not-allowed disabled:opacity-50",
  ghost: "inline-flex h-8 items-center justify-center gap-1.5 rounded-lg px-2 text-[13px] font-medium text-ink-2 hover:bg-subtle hover:text-ink disabled:opacity-50",
} as const;

export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: "critical" | "warning" | "healthy" | "excess" }) {
  const toneClass = tone ? { critical: "text-critical", warning: "text-warning", healthy: "text-healthy", excess: "text-excess" }[tone] : "text-ink";
  return (
    <div className="min-w-0">
      <dt className="text-[11px] font-semibold uppercase tracking-[0.07em] text-ink-3">{label}</dt>
      <dd className={cx("tabular-nums mt-1 text-[17px] font-semibold", toneClass)}>{value}</dd>
      {sub ? <dd className="tabular-nums mt-0.5 text-[11.5px] text-ink-3">{sub}</dd> : null}
    </div>
  );
}
