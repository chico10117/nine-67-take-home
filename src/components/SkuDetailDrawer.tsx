"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, X } from "lucide-react";
import type { SkuDetailDto } from "@/contracts";
import { describeError, getSkuDetail } from "@/lib/data-source";
import { SkuDetailContent } from "./SkuDetailContent";
import { ErrorBanner, Skeleton } from "./ui";

type LoadState = { status: "loading" } | { status: "ready"; detail: SkuDetailDto } | { status: "missing" } | { status: "error"; message: string };

export function SkuDetailDrawer({ sku, onClose }: { sku: string; onClose: () => void }) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<Element | null>(null);

  useEffect(() => {
    let active = true;
    setState({ status: "loading" });
    getSkuDetail(sku)
      .then((detail) => active && setState(detail ? { status: "ready", detail } : { status: "missing" }))
      .catch((err: unknown) => active && setState({ status: "error", message: describeError(err, "Could not load SKU detail.") }));
    return () => {
      active = false;
    };
  }, [sku, attempt]);

  // Focus management + Escape + body scroll lock (list scroll position is preserved underneath).
  useEffect(() => {
    returnFocusRef.current = document.activeElement;
    panelRef.current?.focus();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "Tab" && panelRef.current) {
        const panel = panelRef.current;
        const focusables = panel.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])');
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (!first || !last) {
          // Nothing focusable yet (e.g. still loading): keep focus pinned on the dialog itself.
          e.preventDefault();
          panel.focus();
          return;
        }
        if (!panel.contains(active)) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        } else if (e.shiftKey && (active === first || active === panel)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      const el = returnFocusRef.current;
      if (el instanceof HTMLElement) el.focus({ preventScroll: true });
    };
  }, [onClose]);

  const titleId = `drawer-title-${sku}`;

  return (
    <div className="fixed inset-0 z-50">
      <div className="absolute inset-0 bg-ink/30" onClick={onClose} aria-hidden />
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="drawer-panel absolute inset-y-0 right-0 flex w-full flex-col bg-canvas shadow-[-12px_0_32px_-12px_rgba(23,25,28,0.25)] focus:outline-none md:w-[min(1040px,88vw)] md:border-l md:border-hairline"
      >
        <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-hairline bg-card px-4 md:px-6">
          <p id={titleId} className="min-w-0 truncate text-[13px] text-ink-2">
            <span className="eyebrow mr-2">SKU detail</span>
            <span className="font-mono font-semibold text-ink">{sku}</span>
          </p>
          <div className="flex items-center gap-1">
            <Link href={`/skus/${sku}`} className="inline-flex h-8 items-center gap-1 rounded-[3px] px-2 text-[12.5px] font-medium text-brand hover:bg-brand-soft">
              Open permalink <ArrowUpRight size={14} aria-hidden />
            </Link>
            <button type="button" onClick={onClose} aria-label="Close detail" className="inline-flex h-8 w-8 items-center justify-center rounded-[3px] text-ink-2 hover:bg-subtle hover:text-ink">
              <X size={16} aria-hidden />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 md:px-6">
          {state.status === "loading" ? <SkuDetailSkeleton /> : null}
          {state.status === "missing" ? <p className="text-[14px] text-ink-2">No SKU matches <span className="font-mono">{sku}</span> in this snapshot.</p> : null}
          {state.status === "error" ? <ErrorBanner message={state.message} onRetry={() => setAttempt((a) => a + 1)} /> : null}
          {state.status === "ready" ? <SkuDetailContent detail={state.detail} /> : null}
        </div>
      </div>
    </div>
  );
}

export function SkuDetailSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true" aria-label="Loading SKU detail">
      <Skeleton className="h-4 w-48" />
      <Skeleton className="h-7 w-2/3" />
      <Skeleton className="h-24 w-full" />
      <div className="grid grid-cols-4 gap-4">
        {Array.from({ length: 8 }, (_, i) => (
          <Skeleton key={i} className="h-10" />
        ))}
      </div>
      <Skeleton className="h-64 w-full" />
    </div>
  );
}
