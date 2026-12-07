"use client";

import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { ArrowRight, ChevronDown, ChevronRight, CornerDownLeft, Sparkles, X } from "lucide-react";
import { RECOMMENDED_ACTIONS, SAMPLE_ASK_QUESTIONS, type AskColumn, type AskResponseDto, type AskRow } from "@/contracts";
import { askData, describeError, isApiError } from "@/lib/data-source";
import { ACTION_LABELS, formatCurrencyCents, formatPercent, formatShortDate, formatUnits } from "@/lib/format";
import { buttonClass, cx, ErrorBanner, inputClass, Skeleton, Tag } from "./ui";

const MAX_LEN = 300;

const SOURCE_LABEL = {
  local_rule: { label: "deterministic", tone: "healthy" },
  openai: { label: "openai · gpt-6-luna", tone: "brand" },
  local_fallback: { label: "fallback", tone: "warning" },
} as const;

type AskState = { status: "idle" } | { status: "loading"; question: string } | { status: "done"; question: string; response: AskResponseDto } | { status: "error"; question: string; message: string };

export function AskPanel({ onOpenSku }: { onOpenSku: (sku: string) => void }) {
  const [question, setQuestion] = useState("");
  const [state, setState] = useState<AskState>({ status: "idle" });
  const [showSteps, setShowSteps] = useState(true);
  const inputRef = useRef<HTMLInputElement>(null);
  // Monotonic token: only the latest submit may write state; Dismiss also invalidates in-flight requests.
  const requestSeqRef = useRef(0);

  async function ask(q: string) {
    const text = q.trim();
    const seq = ++requestSeqRef.current;
    if (text.length < 3) {
      setState({ status: "error", question: text, message: "Ask a question in plain English (at least 3 characters)." });
      return;
    }
    setQuestion(text);
    setState({ status: "loading", question: text });
    try {
      const response = await askData(text.slice(0, MAX_LEN));
      if (seq !== requestSeqRef.current) return;
      setState({ status: "done", question: text, response });
    } catch (err: unknown) {
      if (seq !== requestSeqRef.current) return;
      const message =
        isApiError(err) && err.status === 429
          ? `Ask the Data allows 10 questions per minute. Please wait ${err.retryAfterSeconds ?? 60} second${err.retryAfterSeconds === 1 ? "" : "s"} and try again.`
          : describeError(err, "Ask the Data is temporarily unavailable. Try again, or use a sample question.");
      setState({ status: "error", question: text, message });
    }
  }

  function handleDismiss() {
    requestSeqRef.current += 1;
    setState({ status: "idle" });
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void ask(question);
  }

  return (
    <section aria-labelledby="ask-heading" className="rounded-[3px] border border-hairline bg-card">
      <div className="flex flex-col gap-3 px-4 py-3.5 lg:flex-row lg:items-start lg:gap-6 lg:px-5">
        <div className="shrink-0 lg:w-[210px]">
          <p className="eyebrow flex items-center gap-1.5"><Sparkles size={12} aria-hidden /> Grounded Q&amp;A</p>
          <h2 id="ask-heading" className="font-display text-[19px] font-semibold leading-tight">Ask the Data</h2>
          <p className="mt-0.5 text-[11.5px] leading-snug text-ink-3">Every number comes from the snapshot database &amp; planning engine — never generated text.</p>
        </div>
        <div className="min-w-0 flex-1">
          <form onSubmit={onSubmit} className="flex gap-2" role="search" aria-label="Ask the Data">
            <label htmlFor="ask-input" className="sr-only">Ask a question about inventory</label>
            <div className="relative flex-1">
              <input
                ref={inputRef}
                id="ask-input"
                type="text"
                value={question}
                maxLength={MAX_LEN}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="e.g. Which products will run out in the next 30 days?"
                className={cx(inputClass, "h-9 w-full pr-16 text-[13.5px]")}
                autoComplete="off"
              />
              <span className="tabular-nums pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10.5px] text-ink-3">{question.length}/{MAX_LEN}</span>
            </div>
            <button type="submit" className={cx(buttonClass.primary, "h-9")} disabled={state.status === "loading"}>
              Ask <CornerDownLeft size={13} aria-hidden />
            </button>
          </form>
          <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Sample questions">
            {SAMPLE_ASK_QUESTIONS.map((q) => (
              <button key={q} type="button" onClick={() => void ask(q)} className="rounded-full border border-hairline bg-subtle/70 px-2.5 py-0.5 text-left text-[11.5px] text-ink-2 hover:border-brand/40 hover:bg-brand-soft hover:text-brand">
                {q}
              </button>
            ))}
          </div>
        </div>
      </div>

      {state.status !== "idle" ? (
        <div className="border-t border-hairline bg-canvas/60 px-4 py-4 lg:px-5" aria-live="polite">
          <div className="mb-2 flex items-start justify-between gap-3">
            <p className="text-[12px] text-ink-3">
              <span className="font-medium text-ink-2">Q:</span> {state.question}
            </p>
            <button type="button" onClick={handleDismiss} className="inline-flex shrink-0 items-center gap-1 text-[11.5px] text-ink-3 hover:text-ink" aria-label="Dismiss answer">
              <X size={13} aria-hidden /> Dismiss
            </button>
          </div>
          {state.status === "loading" ? <AskSkeleton /> : null}
          {state.status === "error" ? <ErrorBanner message={state.message} onRetry={state.question.length >= 3 ? () => void ask(state.question) : undefined} /> : null}
          {state.status === "done" ? <AskResult response={state.response} onAsk={(q) => void ask(q)} onOpenSku={onOpenSku} showSteps={showSteps} onToggleSteps={() => setShowSteps((v) => !v)} /> : null}
        </div>
      ) : null}
    </section>
  );
}

function AskSkeleton() {
  return (
    <div className="space-y-2" aria-busy="true" aria-label="Computing answer">
      <Skeleton className="h-5 w-3/4" />
      <Skeleton className="h-3 w-1/2" />
      <div className="grid grid-cols-3 gap-3 pt-1">
        <Skeleton className="h-10" />
        <Skeleton className="h-10" />
        <Skeleton className="h-10" />
      </div>
      <Skeleton className="h-24 w-full" />
    </div>
  );
}

function AskResult({ response, onAsk, onOpenSku, showSteps, onToggleSteps }: { response: AskResponseDto; onAsk: (q: string) => void; onOpenSku: (sku: string) => void; showSteps: boolean; onToggleSteps: () => void }) {
  const source = SOURCE_LABEL[response.parserSource];

  if (response.status === "clarification_needed") {
    return (
      <div>
        <p className="text-[14px] text-ink">{response.message}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {response.candidates.map((c) => (
            <button key={c.code} type="button" onClick={() => onAsk(c.suggestedQuestion)} className="inline-flex items-center gap-2 rounded-[3px] border border-hairline bg-card px-2.5 py-1.5 text-left text-[12.5px] hover:border-brand/50 hover:bg-brand-soft">
              <span className="font-mono text-[11.5px] font-semibold text-brand">{c.code}</span>
              <span className="text-ink-2">{c.label}</span>
              <ArrowRight size={12} aria-hidden className="text-ink-3" />
            </button>
          ))}
        </div>
      </div>
    );
  }

  if (response.status === "unsupported") {
    return (
      <div>
        <p className="text-[13.5px] text-ink-2">{response.message}</p>
        <p className="eyebrow mt-3">Try one of these</p>
        <ul className="mt-1 space-y-1">
          {response.suggestedQuestions.map((q) => (
            <li key={q}>
              <button type="button" onClick={() => onAsk(q)} className="inline-flex items-center gap-1.5 text-[13px] text-brand hover:underline hover:underline-offset-2">
                <ArrowRight size={12} aria-hidden /> {q}
              </button>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="font-display max-w-4xl text-[17px] font-semibold leading-snug text-ink">{response.headline}</p>
        <div className="flex shrink-0 items-center gap-1.5">
          <Tag tone={source.tone} title="Intent parser source">{source.label}</Tag>
          <Tag mono>{response.intent}</Tag>
        </div>
      </div>
      {response.providerNote ? <p className="text-[11.5px] italic text-warning">{response.providerNote}</p> : null}
      {response.appliedFilters.length > 0 ? (
        <div className="flex flex-wrap gap-1">
          {response.appliedFilters.map((f) => (
            <Tag key={f}>{f}</Tag>
          ))}
        </div>
      ) : null}

      {response.summaryMetrics.length > 0 ? (
        <dl className={cx("grid grid-cols-2 gap-px overflow-hidden rounded-[3px] border border-hairline bg-hairline", response.summaryMetrics.length === 1 ? "sm:grid-cols-1" : response.summaryMetrics.length === 2 ? "sm:grid-cols-2" : response.summaryMetrics.length === 3 ? "sm:grid-cols-3" : "sm:grid-cols-3 lg:grid-cols-4")}>
          {response.summaryMetrics.map((m) => (
            <div key={m.label} className="bg-card px-3 py-2">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-ink-3">{m.label}</dt>
              <dd className="tabular-nums text-[16px] font-semibold text-ink">{m.value}</dd>
              {m.note ? <dd className="text-[10.5px] text-ink-3">{m.note}</dd> : null}
            </div>
          ))}
        </dl>
      ) : null}

      <div>
        <button type="button" onClick={onToggleSteps} aria-expanded={showSteps} className="flex items-center gap-1 text-[12px] font-medium text-ink-2 hover:text-ink">
          {showSteps ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />} Reasoning steps ({response.reasoningSteps.length})
        </button>
        {showSteps ? (
          <ol className="mt-1.5 space-y-1 border-l border-hairline pl-3 text-[12.5px] text-ink-2">
            {response.reasoningSteps.map((step, i) => (
              <li key={step} className="tabular-nums flex gap-2">
                <span className="w-4 shrink-0 text-right text-ink-3">{i + 1}.</span>
                <span>{step}</span>
              </li>
            ))}
          </ol>
        ) : null}
      </div>

      <AskTable response={response} onOpenSku={onOpenSku} />

      {response.assumptions.length > 0 ? (
        <ul className="space-y-0.5 text-[11.5px] text-ink-3">
          {response.assumptions.map((a) => (
            <li key={a}>· {a}</li>
          ))}
        </ul>
      ) : null}
      <p className="tabular-nums font-mono text-[10.5px] text-ink-3">request {response.requestId} · snapshot {response.snapshotId} · as of {formatShortDate(response.asOfDate)}</p>
    </div>
  );
}

function isActionKey(value: string): value is (typeof RECOMMENDED_ACTIONS)[number] {
  return (RECOMMENDED_ACTIONS as readonly string[]).includes(value);
}

/**
 * Cells arrive exactly as emitted by `src/questions/present.ts`: numbers are raw (cents for
 * `currency`, percent units for `percent`); strings are already display-ready and rendered verbatim
 * so nothing is ever formatted twice.
 */
function renderCell(col: AskColumn, value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "—";
    if (col.kind === "currency") return formatCurrencyCents(value);
    if (col.kind === "percent") return formatPercent(value);
    if (col.kind === "number") return formatUnits(value);
    return String(value);
  }
  if (col.kind === "date" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return formatShortDate(value);
  if (col.kind === "badge" && isActionKey(value)) return ACTION_LABELS[value];
  return value;
}

function citationSku(row: AskRow): string | null {
  const match = /^\/skus\/([A-Za-z0-9-]+)$/.exec(row.href ?? "");
  return match?.[1] ?? null;
}

function AskTable({ response, onOpenSku }: { response: Extract<AskResponseDto, { status: "answered" }>; onOpenSku: (sku: string) => void }) {
  if (response.rows.length === 0) {
    return <p className="rounded-[3px] border border-dashed border-hairline px-3 py-4 text-center text-[13px] text-ink-3">No matching rows for this question in the current snapshot.</p>;
  }
  const truncated = response.totalMatchCount > response.returnedCount;
  const citeKey = response.columns.some((c) => c.key === "sku") ? "sku" : response.columns[0]?.key;
  // A row renders a citation (drawer button or link) only when it carries an href; `citationSku` derives from it.
  const hasCitation = citeKey !== undefined && response.rows.some((row) => Boolean(row.href));
  return (
    <div>
      <p className="tabular-nums mb-1 text-[11.5px] text-ink-3" data-testid="ask-total">
        <span data-testid="ask-total-count">{response.totalMatchCount}</span> total match{response.totalMatchCount === 1 ? "" : "es"}
        {truncated ? ` · showing first ${response.returnedCount}` : ""}
        {hasCitation ? " · click a citation to drill in" : ""}
      </p>
      <div className="overflow-x-auto rounded-[3px] border border-hairline bg-card">
        <table className="tabular-nums w-full min-w-[560px] text-[12.5px]">
          <caption className="sr-only">Underlying data rows for this answer</caption>
          <thead className="bg-subtle text-[10.5px] uppercase tracking-[0.05em] text-ink-3">
            <tr>
              {response.columns.map((c) => (
                <th key={c.key} scope="col" className={cx("px-2.5 py-1.5 font-semibold", c.align === "right" ? "text-right" : "text-left")}>{c.label}</th>
              ))}
              <th scope="col" className="px-2.5 py-1.5 text-left font-semibold">Source</th>
            </tr>
          </thead>
          <tbody>
            {response.rows.map((row) => {
              const sku = citationSku(row);
              return (
                <tr key={row.rowId} className="border-t border-hairline">
                  {response.columns.map((c) => {
                    const text = renderCell(c, row.cells[c.key]);
                    const isCite = c.key === citeKey;
                    return (
                      <td key={c.key} className={cx("px-2.5 py-1.5", c.align === "right" ? "text-right" : "text-left", c.key === "sku" && "font-mono text-[11.5px]")}>
                        {isCite && sku ? (
                          <button type="button" onClick={() => onOpenSku(sku)} aria-label={`Open SKU detail for ${sku}`} data-testid="ask-sku-citation" className="font-mono text-[11.5px] font-semibold text-brand underline decoration-brand/30 underline-offset-2 hover:decoration-brand">
                            {text}
                          </button>
                        ) : isCite && row.href ? (
                          <Link href={row.href} className="font-medium text-brand underline decoration-brand/30 underline-offset-2 hover:decoration-brand">{text}</Link>
                        ) : (
                          text
                        )}
                      </td>
                    );
                  })}
                  <td className="px-2.5 py-1.5 font-mono text-[10.5px] text-ink-3">{row.sourceRef}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
