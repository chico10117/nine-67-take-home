"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import {
  ArrowRight,
  ChevronDown,
  ChevronRight,
  CornerDownLeft,
  Database,
  History,
  Loader2,
  MessageSquare,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  ASK_HISTORY_MAX_MESSAGES,
  ASK_HISTORY_MESSAGE_MAX_CHARS,
  ASK_QUESTION_MAX_CHARS,
  RECOMMENDED_ACTIONS,
  SAMPLE_ASK_QUESTIONS,
  type AskColumn,
  type AskHistoryMessage,
  type AskMode,
  type AskResponseDto,
  type AskRow,
  type AskToolTrace,
} from "@/contracts";
import {
  clearAskHistory,
  createConversationId,
  loadAskHistory,
  makeConversationTitle,
  saveAskHistory,
  type StoredAskConversation,
} from "@/lib/ask-storage";
import { askData, askDataStream, describeError, isApiError } from "@/lib/data-source";
import { ACTION_LABELS, formatCurrencyCents, formatPercent, formatShortDate, formatUnits } from "@/lib/format";
import { AskMarkdown } from "./AskMarkdown";
import { buttonClass, cx, ErrorBanner, inputClass, Skeleton, Tag } from "./ui";

const DEFAULT_MODEL_LABEL = "gpt-6.2-sol";

type Turn =
  | {
      id: number;
      status: "streaming";
      question: string;
      statusLabel: string;
      traces: AskToolTrace[];
      partialText: string;
    }
  | {
      id: number;
      status: "done";
      question: string;
      response: AskResponseDto;
    }
  | {
      id: number;
      status: "error";
      question: string;
      message: string;
    };

function sourceTagFor(response: Extract<AskResponseDto, { status: "answered" }>): {
  label: string;
  tone: "healthy" | "brand" | "warning";
} {
  if (response.parserSource === "local_rule") {
    return { label: "deterministic", tone: "healthy" };
  }
  if (response.parserSource === "openai") {
    const model = response.parserModel?.trim() || DEFAULT_MODEL_LABEL;
    return { label: `openai · ${model}`, tone: "brand" };
  }
  return { label: "fallback", tone: "warning" };
}

function summarizeResponseForHistory(response: AskResponseDto): string {
  if (response.status === "answered") {
    const text = (response.narrative?.trim() || response.headline).trim();
    return text.slice(0, ASK_HISTORY_MESSAGE_MAX_CHARS);
  }
  return response.message.trim().slice(0, ASK_HISTORY_MESSAGE_MAX_CHARS);
}

function buildThreadHistory(turns: readonly Turn[]): AskHistoryMessage[] {
  const messages: AskHistoryMessage[] = [];
  for (const turn of turns) {
    if (turn.status !== "done") continue;
    const q = turn.question.trim().slice(0, ASK_HISTORY_MESSAGE_MAX_CHARS);
    const a = summarizeResponseForHistory(turn.response);
    if (q.length > 0 && a.length > 0) {
      messages.push({ role: "user", content: q }, { role: "assistant", content: a });
    }
  }
  return messages.slice(-ASK_HISTORY_MAX_MESSAGES);
}

function isAbortError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "name" in error && error.name === "AbortError";
}

function formatRelativeTime(epochMs: number): string {
  const diff = Math.max(0, Date.now() - epochMs);
  if (diff < 60_000) return "just now";
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" }).format(new Date(epochMs));
}

export function AskPanel({ userId, onOpenSku }: { userId: string; onOpenSku: (sku: string) => void }) {
  const [question, setQuestion] = useState("");
  const [conversations, setConversations] = useState<StoredAskConversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [expandedStepsByTurn, setExpandedStepsByTurn] = useState<Record<number, boolean>>({});
  const inputRef = useRef<HTMLInputElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  const historyMenuRef = useRef<HTMLDivElement>(null);
  const threadScrollRef = useRef<HTMLDivElement>(null);
  const threadContentRef = useRef<HTMLDivElement>(null);
  const composerBarRef = useRef<HTMLDivElement>(null);
  // Keep scroll glued to the bottom while streaming & once the turn finishes unless the user scrolls up.
  const pinnedToBottomRef = useRef(true);
  const followViewportRef = useRef(false);
  const settlingTurnRef = useRef(false);
  const lastScrollTopRef = useRef(0);
  const scrollRafRef = useRef<number | null>(null);
  // Monotonic token: only the active request may mutate its turn; reset/cancel invalidates in-flight runs.
  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const scrollThreadToBottom = useCallback((revealComposer: boolean) => {
    const container = threadScrollRef.current;
    if (!container || !pinnedToBottomRef.current) return;
    container.scrollTop = container.scrollHeight;
    lastScrollTopRef.current = container.scrollTop;

    if (!revealComposer || !followViewportRef.current) return;
    const bar = composerBarRef.current;
    const section = sectionRef.current;
    if (!bar || !section) return;
    const barRect = bar.getBoundingClientRect();
    const sectionRect = section.getBoundingClientRect();
    if (barRect.bottom > window.innerHeight && sectionRect.top > 12) {
      const needed = barRect.bottom - window.innerHeight + 16;
      const maxShift = Math.max(0, sectionRect.top - 12);
      const delta = Math.min(needed, maxShift);
      if (delta > 0) {
        window.scrollBy({ top: delta, behavior: "auto" });
      }
    }
  }, []);

  const scheduleScrollToBottom = useCallback(
    (revealComposer: boolean, afterScroll?: () => void) => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
      }
      scrollRafRef.current = requestAnimationFrame(() => {
        scrollRafRef.current = null;
        scrollThreadToBottom(revealComposer);
        afterScroll?.();
      });
    },
    [scrollThreadToBottom],
  );

  function handleThreadScroll() {
    const el = threadScrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom <= 32) {
      pinnedToBottomRef.current = true;
    } else if (el.scrollTop < lastScrollTopRef.current - 1) {
      pinnedToBottomRef.current = false;
      followViewportRef.current = false;
    }
    lastScrollTopRef.current = el.scrollTop;
  }

  // Restore browser-local conversation history scoped to userId (cleared on sign-out, zero server storage).
  useEffect(() => {
    const saved = loadAskHistory(userId);
    const maxTurnId = saved.conversations.reduce(
      (max, conv) => conv.turns.reduce((m, t) => (t.id > m ? t.id : m), max),
      0,
    );
    if (maxTurnId > requestSeqRef.current) requestSeqRef.current = maxTurnId;
    setConversations([...saved.conversations]);
    setActiveConversationId(saved.activeId);
    if (saved.activeId) {
      const active = saved.conversations.find((c) => c.id === saved.activeId);
      if (active) {
        pinnedToBottomRef.current = true;
        followViewportRef.current = false;
        settlingTurnRef.current = true;
        setTurns(active.turns.map((t) => ({ id: t.id, status: "done", question: t.question, response: t.response })));
      }
    }
    setHydrated(true);
  }, [userId]);

  useEffect(() => {
    if (!hydrated) return;
    saveAskHistory(userId, { activeId: activeConversationId, conversations });
  }, [hydrated, userId, activeConversationId, conversations]);

  useEffect(() => {
    if (!historyOpen) return;
    function onPointerDown(e: MouseEvent) {
      if (historyMenuRef.current && !historyMenuRef.current.contains(e.target as Node)) {
        setHistoryOpen(false);
      }
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") setHistoryOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [historyOpen]);

  const isBusy = turns.some((turn) => turn.status === "streaming");
  const hasThread = turns.length > 0;
  const lastTurn = turns.at(-1);
  const lastTurnStreamTick =
    lastTurn?.status === "streaming"
      ? `${lastTurn.id}:${lastTurn.statusLabel}:${lastTurn.traces.length}:${lastTurn.partialText.length}`
      : "";

  // Follow live status updates, tool chips, and streamed tokens at the bottom of the thread.
  useEffect(() => {
    if (!hasThread || lastTurn?.status !== "streaming") return;
    scheduleScrollToBottom(true);
  }, [hasThread, lastTurn?.status, lastTurnStreamTick, scheduleScrollToBottom]);

  // When a turn finishes (including newly rendered Markdown or evidence tables), keep the scroll at the bottom.
  useEffect(() => {
    if (!hasThread || lastTurn?.status === "streaming") return;
    settlingTurnRef.current = true;
    let secondRaf: number | null = null;
    scheduleScrollToBottom(true, () => {
      secondRaf = requestAnimationFrame(() => {
        scrollThreadToBottom(true);
        settlingTurnRef.current = false;
        followViewportRef.current = false;
      });
    });
    return () => {
      if (secondRaf !== null) cancelAnimationFrame(secondRaf);
    };
  }, [hasThread, lastTurn?.id, lastTurn?.status, scheduleScrollToBottom, scrollThreadToBottom]);

  // Catch async layout growth (streaming lines or finished tables) without jumping when expanding Reasoning later.
  useEffect(() => {
    if (!hasThread || typeof ResizeObserver === "undefined") return;
    const content = threadContentRef.current;
    if (!content) return;
    const observer = new ResizeObserver(() => {
      if (!pinnedToBottomRef.current) return;
      if (!isBusy && !settlingTurnRef.current) return;
      scrollThreadToBottom(followViewportRef.current);
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [hasThread, isBusy, scrollThreadToBottom]);

  // If the user wheels up while streaming, stop nudging the outer page viewport.
  useEffect(() => {
    if (!isBusy) return;
    function onWheel(e: WheelEvent) {
      if (e.deltaY < 0) followViewportRef.current = false;
    }
    window.addEventListener("wheel", onWheel, { passive: true });
    return () => window.removeEventListener("wheel", onWheel);
  }, [isBusy]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  async function submitQuestion(rawQuestion: string, source: "typed" | "pill") {
    const text = rawQuestion.trim();
    if (text.length < 2) {
      const seq = ++requestSeqRef.current;
      pinnedToBottomRef.current = true;
      followViewportRef.current = true;
      setTurns((prev) => [
        ...prev,
        {
          id: seq,
          status: "error",
          question: text,
          message: "Ask a question in plain English (at least 2 characters).",
        },
      ]);
      return;
    }

    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    const seq = ++requestSeqRef.current;
    const convId = activeConversationId ?? createConversationId();
    if (activeConversationId === null) setActiveConversationId(convId);
    const bounded = text.slice(0, ASK_QUESTION_MAX_CHARS);
    const history = buildThreadHistory(turns);
    const usePillFastPath = source === "pill" && history.length === 0;
    const mode: AskMode = usePillFastPath ? "sample_pill" : "auto";

    setHistoryOpen(false);
    pinnedToBottomRef.current = true;
    followViewportRef.current = true;
    setQuestion("");
    setTurns((prev) => [
      ...prev.filter((turn) => turn.status !== "streaming"),
      {
        id: seq,
        status: "streaming",
        question: bounded,
        statusLabel: usePillFastPath ? "Querying snapshot…" : "Thinking…",
        traces: [],
        partialText: "",
      },
    ]);

    try {
      const response = usePillFastPath
        ? await askData(bounded, { mode: "sample_pill", signal: controller.signal })
        : await askDataStream(bounded, {
            history,
            mode,
            signal: controller.signal,
            onEvent(event) {
              if (seq !== requestSeqRef.current) return;
              if (event.type === "status") {
                setTurns((prev) =>
                  prev.map((turn) =>
                    turn.id === seq && turn.status === "streaming"
                      ? { ...turn, statusLabel: event.label }
                      : turn,
                  ),
                );
              } else if (event.type === "tool") {
                setTurns((prev) =>
                  prev.map((turn) =>
                    turn.id === seq && turn.status === "streaming"
                      ? { ...turn, traces: [...turn.traces, event.trace] }
                      : turn,
                  ),
                );
              } else if (event.type === "delta") {
                setTurns((prev) =>
                  prev.map((turn) =>
                    turn.id === seq && turn.status === "streaming"
                      ? { ...turn, partialText: turn.partialText + event.text }
                      : turn,
                  ),
                );
              }
            },
          });

      if (seq !== requestSeqRef.current) return;
      setTurns((prev) =>
        prev.map((turn) => (turn.id === seq ? { id: seq, status: "done", question: bounded, response } : turn)),
      );
      const now = Date.now();
      setConversations((prev) => {
        const existing = prev.find((c) => c.id === convId);
        const priorTurns = existing ? existing.turns.filter((t) => t.id !== seq) : [];
        const updated: StoredAskConversation = {
          id: convId,
          title: existing?.title ?? makeConversationTitle(bounded),
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          turns: [...priorTurns, { id: seq, question: bounded, response }].slice(-12),
        };
        return [updated, ...prev.filter((c) => c.id !== convId)].slice(0, 20);
      });
    } catch (err: unknown) {
      if (seq !== requestSeqRef.current || isAbortError(err)) return;
      const message =
        isApiError(err) && err.status === 429
          ? `Ask the Data allows 15 questions per minute. Please wait ${err.retryAfterSeconds ?? 60} second${err.retryAfterSeconds === 1 ? "" : "s"} and try again.`
          : describeError(err, "Ask the Data is temporarily unavailable. Try again, or use a sample question.");
      setTurns((prev) =>
        prev.map((turn) => (turn.id === seq ? { id: seq, status: "error", question: bounded, message } : turn)),
      );
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }

  function handleStop() {
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    followViewportRef.current = false;
    settlingTurnRef.current = false;
    setTurns((prev) => prev.filter((turn) => turn.status !== "streaming"));
  }

  function handleResetThread(focusInput = true) {
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    pinnedToBottomRef.current = true;
    followViewportRef.current = false;
    settlingTurnRef.current = false;
    lastScrollTopRef.current = 0;
    setActiveConversationId(null);
    setTurns([]);
    setExpandedStepsByTurn({});
    setHistoryOpen(false);
    setQuestion("");
    if (focusInput) setTimeout(() => inputRef.current?.focus(), 0);
  }

  function handleSelectConversation(conv: StoredAskConversation) {
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    pinnedToBottomRef.current = true;
    followViewportRef.current = false;
    settlingTurnRef.current = true;
    lastScrollTopRef.current = 0;
    setActiveConversationId(conv.id);
    setTurns(conv.turns.map((t) => ({ id: t.id, status: "done", question: t.question, response: t.response })));
    setExpandedStepsByTurn({});
    setHistoryOpen(false);
  }

  function handleDeleteConversation(convId: string) {
    setConversations((prev) => {
      const next = prev.filter((c) => c.id !== convId);
      if (next.length === 0) setHistoryOpen(false);
      return next;
    });
    if (convId === activeConversationId) {
      requestSeqRef.current += 1;
      abortRef.current?.abort();
      abortRef.current = null;
      setActiveConversationId(null);
      setTurns([]);
      setExpandedStepsByTurn({});
    }
  }

  function handleClearHistory() {
    requestSeqRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    pinnedToBottomRef.current = true;
    followViewportRef.current = false;
    settlingTurnRef.current = false;
    lastScrollTopRef.current = 0;
    clearAskHistory(userId);
    setConversations([]);
    setActiveConversationId(null);
    setTurns([]);
    setExpandedStepsByTurn({});
    setHistoryOpen(false);
  }

  function onSubmit(e: FormEvent) {
    e.preventDefault();
    void submitQuestion(question, "typed");
  }

  const composer = (
    <div className="min-w-0 flex-1">
      <form onSubmit={onSubmit} className="flex gap-2" role="search" aria-label="Ask the Data">
        <label htmlFor="ask-input" className="sr-only">
          Ask a question about inventory
        </label>
        <div className="relative flex-1">
          <input
            ref={inputRef}
            id="ask-input"
            type="text"
            value={question}
            maxLength={ASK_QUESTION_MAX_CHARS}
            onChange={(e) => setQuestion(e.target.value)}
            placeholder={
              hasThread
                ? "Ask a follow-up…"
                : 'Ask about stockouts, excess cash, or supplier delays…'
            }
            className={cx(inputClass, "h-9 w-full pr-16 text-[13.5px]")}
            autoComplete="off"
          />
          {question.length > 0 ? (
            <span className="tabular-nums pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 text-[10.5px] text-ink-3">
              {question.length}/{ASK_QUESTION_MAX_CHARS}
            </span>
          ) : null}
        </div>
        {isBusy ? (
          <button
            type="button"
            onClick={handleStop}
            className={cx(buttonClass.ghost, "h-9 border border-hairline")}
            aria-label="Stop generating"
          >
            <Square size={11} aria-hidden /> Stop
          </button>
        ) : (
          <button type="submit" className={cx(buttonClass.primary, "h-9")}>
            Ask <CornerDownLeft size={13} aria-hidden />
          </button>
        )}
      </form>
      <div className="mt-2 flex flex-wrap gap-1.5" aria-label="Sample questions">
        {SAMPLE_ASK_QUESTIONS.map((q) => (
          <button
            key={q}
            type="button"
            disabled={isBusy}
            onClick={() => void submitQuestion(q, "pill")}
            className="rounded-full border border-hairline bg-subtle/70 px-2.5 py-0.5 text-left text-[11.5px] text-ink-2 transition-colors hover:border-brand/40 hover:bg-brand-soft hover:text-brand disabled:opacity-50"
          >
            {q}
          </button>
        ))}
      </div>
    </div>
  );

  const historyPopover = (align: "left" | "right") =>
    conversations.length > 0 ? (
      <div ref={historyMenuRef} className="relative">
        <button
          type="button"
          onClick={() => setHistoryOpen((prev) => !prev)}
          aria-expanded={historyOpen}
          aria-haspopup="dialog"
          aria-label="Conversation history"
          className={cx(
            "inline-flex items-center gap-1.5 rounded-lg border px-2 py-1 text-[11.5px] font-medium transition-colors",
            historyOpen
              ? "border-brand/40 bg-brand-soft text-brand"
              : "border-hairline bg-card text-ink-2 hover:border-ink-3/40 hover:text-ink",
          )}
        >
          <History size={12} aria-hidden />
          <span>History</span>
          <span className="tabular-nums rounded-full bg-subtle px-1.5 py-px text-[10px] text-ink-3">
            {conversations.length}
          </span>
        </button>

        {historyOpen ? (
          <div
            role="dialog"
            aria-label="Saved conversations"
            className={cx(
              "absolute top-full z-30 mt-1.5 w-[340px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-hairline bg-card shadow-[0_12px_32px_-8px_rgba(16,24,40,0.16)]",
              align === "left" ? "right-0 lg:left-0 lg:right-auto" : "right-0",
            )}
          >
            <div className="flex items-center justify-between border-b border-hairline bg-subtle/60 px-3 py-2">
              <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-ink-3">
                Recent chats
              </span>
              <button
                type="button"
                onClick={handleClearHistory}
                className="text-[11px] font-medium text-ink-3 transition-colors hover:text-critical"
              >
                Clear all
              </button>
            </div>
            <ul className="max-h-[300px] divide-y divide-hairline overflow-y-auto">
              {conversations.map((conv) => {
                const isActive = conv.id === activeConversationId && hasThread;
                return (
                  <li
                    key={conv.id}
                    className={cx(
                      "group flex items-center gap-1 px-2 py-1.5 transition-colors",
                      isActive ? "bg-brand-soft/60" : "hover:bg-subtle/60",
                    )}
                  >
                    <button
                      type="button"
                      onClick={() => handleSelectConversation(conv)}
                      className="flex min-w-0 flex-1 items-start gap-2 rounded-lg px-1.5 py-1 text-left"
                    >
                      <MessageSquare
                        size={12}
                        aria-hidden
                        className={cx("mt-0.5 shrink-0", isActive ? "text-brand" : "text-ink-3")}
                      />
                      <span className="min-w-0 flex-1">
                        <span
                          className={cx(
                            "block truncate text-[12.5px] font-medium",
                            isActive ? "text-brand" : "text-ink",
                          )}
                        >
                          {conv.title}
                        </span>
                        <span className="tabular-nums mt-0.5 block text-[10.5px] text-ink-3">
                          {conv.turns.length} {conv.turns.length === 1 ? "turn" : "turns"} ·{" "}
                          {formatRelativeTime(conv.updatedAt)}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDeleteConversation(conv.id)}
                      aria-label={`Delete conversation: ${conv.title}`}
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-ink-3 opacity-70 transition-colors hover:bg-critical-soft hover:text-critical sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100"
                    >
                      <Trash2 size={12} aria-hidden />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </div>
    ) : null;

  // Idle state: compact horizontal bar with composer on top.
  if (!hasThread) {
    return (
      <section aria-labelledby="ask-heading" className="rounded-xl border border-hairline bg-card">
        <div className="flex flex-col gap-3 px-4 py-3.5 lg:flex-row lg:items-start lg:gap-6 lg:px-5">
          <div className="flex shrink-0 items-center justify-between gap-2 pt-1 lg:w-[180px] lg:flex-col lg:items-start">
            <h2 id="ask-heading" className="font-display flex items-center gap-1.5 text-[19px] font-semibold leading-tight text-ink">
              <Sparkles size={14} aria-hidden className="text-brand" /> Ask the Data
            </h2>
            {historyPopover("left")}
          </div>
          {composer}
        </div>
      </section>
    );
  }

  // Active thread state: answers flow above; composer moves naturally to the bottom.
  return (
    <section ref={sectionRef} aria-labelledby="ask-heading" className="rounded-xl border border-hairline bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-t-xl border-b border-hairline bg-subtle/50 px-4 py-2.5 lg:px-5">
        <h2 id="ask-heading" className="font-display flex items-center gap-1.5 text-[16px] font-semibold leading-tight text-ink">
          <Sparkles size={13} aria-hidden className="text-brand" /> Ask the Data
        </h2>
        <div className="flex items-center gap-3">
          {historyPopover("right")}
          <button
            type="button"
            onClick={() => handleResetThread(true)}
            className="inline-flex items-center gap-1 text-[11.5px] font-medium text-brand hover:underline hover:underline-offset-2"
          >
            <RotateCcw size={12} aria-hidden /> New thread
          </button>
          <button
            type="button"
            onClick={() => handleResetThread(false)}
            className="inline-flex items-center gap-1 text-[11.5px] text-ink-3 hover:text-ink"
            aria-label="Dismiss answer"
          >
            <X size={13} aria-hidden /> Dismiss
          </button>
        </div>
      </div>

      <div
        ref={threadScrollRef}
        onScroll={handleThreadScroll}
        data-testid="ask-thread"
        className="relative max-h-[460px] overflow-y-auto bg-canvas/60 px-4 [overflow-anchor:none] lg:px-5"
        aria-live="polite"
      >
        <div ref={threadContentRef} className="divide-y divide-hairline">
          {turns.map((turn, index) => {
            const showSteps = expandedStepsByTurn[turn.id] ?? false;
            return (
              <article key={turn.id} className="py-4" data-testid="ask-turn">
                <div className="mb-2.5 flex items-baseline gap-2">
                  <span className="tabular-nums shrink-0 font-mono text-[10.5px] text-ink-3">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                  <p className="text-[13px] text-ink-2">
                    <span className="font-semibold text-ink">Q:</span> {turn.question}
                  </p>
                </div>

                {turn.status === "streaming" ? (
                  <StreamingTurnBody
                    statusLabel={turn.statusLabel}
                    traces={turn.traces}
                    partialText={turn.partialText}
                    onOpenSku={onOpenSku}
                  />
                ) : null}

                {turn.status === "error" ? (
                  <ErrorBanner
                    message={turn.message}
                    onRetry={
                      turn.question.length >= 2
                        ? () => void submitQuestion(turn.question, "typed")
                        : undefined
                    }
                  />
                ) : null}

                {turn.status === "done" ? (
                  <AskResult
                    response={turn.response}
                    onAsk={(q) => void submitQuestion(q, "typed")}
                    onOpenSku={onOpenSku}
                    showSteps={showSteps}
                    onToggleSteps={() =>
                      setExpandedStepsByTurn((prev) => ({ ...prev, [turn.id]: !showSteps }))
                    }
                  />
                ) : null}
              </article>
            );
          })}
        </div>
      </div>

      <div ref={composerBarRef} className="rounded-b-xl border-t border-hairline bg-card px-4 py-3 lg:px-5">
        {composer}
      </div>
    </section>
  );
}

function StreamingTurnBody({
  statusLabel,
  traces,
  partialText,
  onOpenSku,
}: {
  statusLabel: string;
  traces: readonly AskToolTrace[];
  partialText: string;
  onOpenSku: (sku: string) => void;
}) {
  return (
    <div className="space-y-2.5" aria-busy="true" aria-label="Computing answer">
      <div className="inline-flex items-center gap-2 rounded-full border border-hairline bg-card px-2.5 py-1 text-[11.5px] text-ink-2">
        <Loader2 size={12} aria-hidden className="animate-spin text-brand" />
        <span>{statusLabel}</span>
      </div>

      {traces.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" aria-label="Completed tool checks">
          {traces.map((trace, i) => (
            <li
              key={`${trace.tool}-${i}`}
              className="inline-flex items-center gap-1.5 rounded-md border border-hairline bg-card px-2 py-0.5 text-[11px] text-ink-2"
            >
              <Database size={10} aria-hidden className="text-brand" />
              <span className="font-medium text-ink">{trace.label}</span>
              {trace.rowCount !== null && trace.rowCount !== undefined ? (
                <span className="tabular-nums text-ink-3">· {trace.rowCount}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {partialText.trim().length > 0 ? (
        <AskMarkdown content={partialText} onOpenSku={onOpenSku} streaming />
      ) : (
        <div className="space-y-2 pt-0.5">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      )}
    </div>
  );
}

function AskResult({
  response,
  onAsk,
  onOpenSku,
  showSteps,
  onToggleSteps,
}: {
  response: AskResponseDto;
  onAsk: (q: string) => void;
  onOpenSku: (sku: string) => void;
  showSteps: boolean;
  onToggleSteps: () => void;
}) {
  if (response.status === "clarification_needed") {
    return (
      <div>
        <p className="text-[14px] text-ink">{response.message}</p>
        <div className="mt-2 flex flex-wrap gap-2">
          {response.candidates.map((c) => (
            <button
              key={c.code}
              type="button"
              onClick={() => onAsk(c.suggestedQuestion)}
              className="inline-flex items-center gap-2 rounded-lg border border-hairline bg-card px-2.5 py-1.5 text-left text-[12.5px] hover:border-brand/50 hover:bg-brand-soft"
            >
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
              <button
                type="button"
                onClick={() => onAsk(q)}
                className="inline-flex items-center gap-1.5 text-[13px] text-brand hover:underline hover:underline-offset-2"
              >
                <ArrowRight size={12} aria-hidden /> {q}
              </button>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const source = sourceTagFor(response);
  const traces = response.toolTrace ?? [];
  const hasSql = traces.some((trace) => Boolean(trace.sql));
  const hasNarrative = Boolean(response.narrative && response.narrative.trim().length > 0);
  const traceHeading =
    traces.length > 0
      ? hasSql
        ? `Reasoning & SQL (${traces.length})`
        : `Reasoning (${traces.length} ${traces.length === 1 ? "tool" : "tools"})`
      : `Reasoning (${response.reasoningSteps.length})`;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        {hasNarrative ? (
          <div className="min-w-0 flex-1">
            <AskMarkdown content={response.narrative ?? ""} onOpenSku={onOpenSku} />
          </div>
        ) : (
          <p className="font-display max-w-4xl text-[17px] font-semibold leading-snug text-ink">
            {response.headline}
          </p>
        )}
        <div className="flex shrink-0 items-center gap-1.5">
          <Tag tone={source.tone} title="Answer source">
            {source.label}
          </Tag>
          {response.intent !== "grounded_assistant" && response.intent !== "assistant_intro" ? (
            <Tag mono>{response.intent}</Tag>
          ) : null}
        </div>
      </div>

      {response.providerNote ? (
        <p className="text-[11.5px] italic text-warning">{response.providerNote}</p>
      ) : null}

      {response.summaryMetrics.length > 0 ? (
        <dl
          className={cx(
            "grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-hairline bg-hairline",
            response.summaryMetrics.length === 1
              ? "sm:grid-cols-1"
              : response.summaryMetrics.length === 2
                ? "sm:grid-cols-2"
                : response.summaryMetrics.length === 3
                  ? "sm:grid-cols-3"
                  : "sm:grid-cols-3 lg:grid-cols-4",
          )}
        >
          {response.summaryMetrics.map((m) => (
            <div key={m.label} className="bg-card px-3 py-2">
              <dt className="text-[10.5px] font-semibold uppercase tracking-[0.06em] text-ink-3">
                {m.label}
              </dt>
              <dd className="tabular-nums text-[16px] font-semibold text-ink">{m.value}</dd>
              {m.note ? <dd className="text-[10.5px] text-ink-3">{m.note}</dd> : null}
            </div>
          ))}
        </dl>
      ) : null}

      <AskTable response={response} onOpenSku={onOpenSku} />

      <div>
        <button
          type="button"
          onClick={onToggleSteps}
          aria-expanded={showSteps}
          className="flex items-center gap-1 text-[11.5px] font-medium text-ink-3 hover:text-ink"
        >
          {showSteps ? (
            <ChevronDown size={12} aria-hidden />
          ) : (
            <ChevronRight size={12} aria-hidden />
          )}{" "}
          {traceHeading}
        </button>

        {showSteps ? (
          <div className="mt-2 space-y-2 border-l border-hairline pl-3">
            {response.appliedFilters.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {response.appliedFilters.map((f) => (
                  <Tag key={f}>{f}</Tag>
                ))}
              </div>
            ) : null}

            {traces.length > 0 ? (
              <ul className="space-y-1.5" data-testid="ask-tool-trace">
                {traces.map((trace, i) => (
                  <li
                    key={`${trace.tool}-${i}`}
                    className="rounded-lg border border-hairline bg-card px-2.5 py-2 text-[12px]"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-ink">{trace.label}</span>
                        <span className="font-mono text-[10.5px] text-ink-3">{trace.tool}</span>
                        {trace.sql ? (
                          <Tag tone="healthy" title="Executed as meridian_ai_reader inside a READ ONLY transaction with tenant RLS">
                            read-only · RLS
                          </Tag>
                        ) : null}
                      </div>
                      <div className="tabular-nums flex items-center gap-2 font-mono text-[10.5px] text-ink-3">
                        {trace.rowCount !== null && trace.rowCount !== undefined ? (
                          <span>
                            {trace.rowCount} {trace.rowCount === 1 ? "row" : "rows"}
                          </span>
                        ) : null}
                        {trace.durationMs !== undefined ? <span>{trace.durationMs}ms</span> : null}
                      </div>
                    </div>
                    <p className="mt-0.5 text-ink-2">{trace.summary}</p>
                    {trace.sql ? (
                      <pre className="mt-1.5 overflow-x-auto rounded-md border border-hairline bg-subtle/80 p-2 font-mono text-[11px] leading-snug text-ink">
                        <code>{trace.sql}</code>
                      </pre>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}

            <ol className="space-y-1 text-[12px] text-ink-2">
              {response.reasoningSteps.map((step, i) => (
                <li key={`${i}-${step}`} className="tabular-nums flex gap-2">
                  <span className="w-4 shrink-0 text-right text-ink-3">{i + 1}.</span>
                  <span>{step}</span>
                </li>
              ))}
            </ol>

            {response.assumptions.length > 0 ? (
              <ul className="space-y-0.5 text-[11px] text-ink-3">
                {response.assumptions.map((a) => (
                  <li key={a}>· {a}</li>
                ))}
              </ul>
            ) : null}
            <p className="tabular-nums font-mono text-[10px] text-ink-3">
              {response.requestId} · as of {formatShortDate(response.asOfDate)}
            </p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function isActionKey(value: string): value is (typeof RECOMMENDED_ACTIONS)[number] {
  return (RECOMMENDED_ACTIONS as readonly string[]).includes(value);
}

/**
 * Cells arrive exactly as emitted by `src/questions/present.ts` or `src/questions/tools.ts`:
 * numbers are raw (cents for `currency`, percent units for `percent`); strings are already
 * display-ready and rendered verbatim so nothing is ever formatted twice.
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

function AskTable({
  response,
  onOpenSku,
}: {
  response: Extract<AskResponseDto, { status: "answered" }>;
  onOpenSku: (sku: string) => void;
}) {
  if (response.columns.length === 0) return null;

  if (response.rows.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-hairline px-3 py-4 text-center text-[13px] text-ink-3">
        No matching rows in the current snapshot.
      </p>
    );
  }
  const truncated = response.totalMatchCount > response.returnedCount;
  const citeKey = response.columns.some((c) => c.key === "sku")
    ? "sku"
    : response.columns.some((c) => c.key === "supplier_code")
      ? "supplier_code"
      : response.columns[0]?.key;
  return (
    <div>
      <p className="tabular-nums mb-1 text-[11.5px] text-ink-3" data-testid="ask-total">
        {response.totalIsTruncated ? (
          <>
            Showing first <span data-testid="ask-total-count">{response.returnedCount}</span> rows (more match)
          </>
        ) : (
          <>
            <span data-testid="ask-total-count">{response.totalMatchCount}</span> match
            {response.totalMatchCount === 1 ? "" : "es"}
            {truncated ? ` · showing ${response.returnedCount}` : ""}
          </>
        )}
      </p>
      <div className="overflow-x-auto rounded-lg border border-hairline bg-card">
        <table className="tabular-nums w-full min-w-[560px] text-[12.5px]">
          <caption className="sr-only">Underlying data rows for this answer</caption>
          <thead className="bg-subtle text-[10.5px] uppercase tracking-[0.05em] text-ink-3">
            <tr>
              {response.columns.map((c) => (
                <th
                  key={c.key}
                  scope="col"
                  className={cx(
                    "px-2.5 py-1.5 font-semibold",
                    c.align === "right" ? "text-right" : "text-left",
                  )}
                >
                  {c.label}
                </th>
              ))}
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
                    const isSafeInternalHref =
                      typeof row.href === "string" && row.href.startsWith("/") && !row.href.startsWith("//");
                    return (
                      <td
                        key={c.key}
                        className={cx(
                          "px-2.5 py-1.5",
                          c.align === "right" ? "text-right" : "text-left",
                          (c.key === "sku" || c.key === "supplier_code") && "font-mono text-[11.5px]",
                        )}
                      >
                        {isCite && sku ? (
                          <button
                            type="button"
                            onClick={() => onOpenSku(sku)}
                            aria-label={`Open SKU detail for ${sku}`}
                            data-testid="ask-sku-citation"
                            className="font-mono text-[11.5px] font-semibold text-brand underline decoration-brand/30 underline-offset-2 hover:decoration-brand"
                          >
                            {text}
                          </button>
                        ) : isCite && isSafeInternalHref && row.href ? (
                          <Link
                            href={row.href}
                            className="font-medium text-brand underline decoration-brand/30 underline-offset-2 hover:decoration-brand"
                          >
                            {text}
                          </Link>
                        ) : (
                          text
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
