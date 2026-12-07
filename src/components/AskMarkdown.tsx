"use client";

import type { ReactNode } from "react";
import Link from "next/link";

const ENTITY_PATTERN = /\b(SKU-[A-Z0-9]+(?:-[A-Z0-9]+)*|SUP-\d{2})\b/g;
const INLINE_PATTERN = /(\*\*[^*]+\*\*|`[^`]+`)/g;
const EXACT_SKU = /^SKU-[A-Z0-9]+(?:-[A-Z0-9]+)*$/;
const EXACT_SUPPLIER = /^SUP-\d{2}$/;

function renderEntityTokens(text: string, onOpenSku: (sku: string) => void, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let lastIndex = 0;
  ENTITY_PATTERN.lastIndex = 0;
  let match = ENTITY_PATTERN.exec(text);
  let idx = 0;
  while (match) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index));
    }
    const token = match[1] ?? match[0];
    if (token.startsWith("SKU-")) {
      out.push(
        <button
          key={`${keyPrefix}-sku-${idx++}`}
          type="button"
          onClick={() => onOpenSku(token)}
          aria-label={`Open SKU detail for ${token}`}
          className="inline font-mono text-[12px] font-semibold text-brand underline decoration-brand/35 underline-offset-2 hover:decoration-brand"
        >
          {token}
        </button>,
      );
    } else {
      out.push(
        <Link
          key={`${keyPrefix}-sup-${idx++}`}
          href={`/suppliers?supplier=${encodeURIComponent(token)}`}
          className="inline font-mono text-[12px] font-semibold text-brand underline decoration-brand/35 underline-offset-2 hover:decoration-brand"
        >
          {token}
        </Link>,
      );
    }
    lastIndex = match.index + match[0].length;
    match = ENTITY_PATTERN.exec(text);
  }
  if (lastIndex < text.length) out.push(text.slice(lastIndex));
  return out;
}

function renderInline(text: string, onOpenSku: (sku: string) => void, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  let lastIndex = 0;
  INLINE_PATTERN.lastIndex = 0;
  let match = INLINE_PATTERN.exec(text);
  let idx = 0;
  while (match) {
    if (match.index > lastIndex) {
      out.push(...renderEntityTokens(text.slice(lastIndex, match.index), onOpenSku, `${keyPrefix}-t-${idx++}`));
    }
    const token = match[0];
    if (token.startsWith("**") && token.endsWith("**") && token.length > 4) {
      const inner = token.slice(2, -2);
      out.push(
        <strong key={`${keyPrefix}-b-${idx++}`} className="font-semibold text-ink">
          {renderEntityTokens(inner, onOpenSku, `${keyPrefix}-bi-${idx}`)}
        </strong>,
      );
    } else if (token.startsWith("`") && token.endsWith("`") && token.length > 2) {
      const inner = token.slice(1, -1).trim();
      if (EXACT_SKU.test(inner)) {
        out.push(
          <button
            key={`${keyPrefix}-cs-${idx++}`}
            type="button"
            onClick={() => onOpenSku(inner)}
            aria-label={`Open SKU detail for ${inner}`}
            className="inline rounded-[2px] bg-brand-soft px-1 py-0.5 font-mono text-[11.5px] font-semibold text-brand underline decoration-brand/35 underline-offset-2 hover:decoration-brand"
          >
            {inner}
          </button>,
        );
      } else if (EXACT_SUPPLIER.test(inner)) {
        out.push(
          <Link
            key={`${keyPrefix}-cp-${idx++}`}
            href={`/suppliers?supplier=${encodeURIComponent(inner)}`}
            className="inline rounded-[2px] bg-brand-soft px-1 py-0.5 font-mono text-[11.5px] font-semibold text-brand underline decoration-brand/35 underline-offset-2 hover:decoration-brand"
          >
            {inner}
          </Link>,
        );
      } else {
        out.push(
          <code key={`${keyPrefix}-c-${idx++}`} className="rounded-[2px] border border-hairline/70 bg-subtle px-1 py-0.5 font-mono text-[11.5px] text-ink">
            {token.slice(1, -1)}
          </code>,
        );
      }
    } else {
      out.push(token);
    }
    lastIndex = match.index + token.length;
    match = INLINE_PATTERN.exec(text);
  }
  if (lastIndex < text.length) {
    out.push(...renderEntityTokens(text.slice(lastIndex), onOpenSku, `${keyPrefix}-e-${idx}`));
  }
  return out;
}

type Block =
  | { kind: "paragraph"; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] };

const BULLET_LINE = /^\s*[-*•]\s+(.+)$/;
const ORDERED_LINE = /^\s*\d+[.)]\s+(.+)$/;
const HEADING_PREFIX = /^\s*#{1,6}\s+/;

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    blocks.push({ kind: "paragraph", text: paragraph.join(" ").trim() });
    paragraph = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.length === 0) {
      flushParagraph();
      continue;
    }
    const bullet = BULLET_LINE.exec(rawLine);
    if (bullet?.[1]) {
      flushParagraph();
      const prev = blocks.at(-1);
      if (prev?.kind === "ul") prev.items.push(bullet[1].trim());
      else blocks.push({ kind: "ul", items: [bullet[1].trim()] });
      continue;
    }
    const ordered = ORDERED_LINE.exec(rawLine);
    if (ordered?.[1]) {
      flushParagraph();
      const prev = blocks.at(-1);
      if (prev?.kind === "ol") prev.items.push(ordered[1].trim());
      else blocks.push({ kind: "ol", items: [ordered[1].trim()] });
      continue;
    }
    paragraph.push(line.replace(HEADING_PREFIX, ""));
  }
  flushParagraph();
  return blocks;
}

/**
 * Pure-React safe Markdown renderer (never uses raw HTML injection).
 * Supports paragraphs, bold, inline code, bullet/numbered lists, and turns exact
 * `SKU-*` and `SUP-XX` tokens into clickable citations.
 */
export function AskMarkdown({
  content,
  onOpenSku,
  streaming = false,
}: {
  content: string;
  onOpenSku: (sku: string) => void;
  streaming?: boolean;
}) {
  const blocks = parseBlocks(content);
  if (blocks.length === 0) return null;

  return (
    <div className="max-w-4xl space-y-2 text-[13.5px] leading-relaxed text-ink">
      {blocks.map((block, bIdx) => {
        const isLast = bIdx === blocks.length - 1;
        if (block.kind === "paragraph") {
          return (
            <p key={`p-${bIdx}`} className={bIdx === 0 ? "text-[14px] leading-snug text-ink" : "text-ink-2"}>
              {renderInline(block.text, onOpenSku, `p-${bIdx}`)}
              {streaming && isLast ? (
                <span aria-hidden className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse align-middle bg-brand/70" />
              ) : null}
            </p>
          );
        }
        if (block.kind === "ul") {
          return (
            <ul key={`ul-${bIdx}`} className="list-disc space-y-1 pl-5 text-ink-2 marker:text-ink-3">
              {block.items.map((item, iIdx) => (
                <li key={`ul-${bIdx}-${iIdx}`}>
                  {renderInline(item, onOpenSku, `ul-${bIdx}-${iIdx}`)}
                  {streaming && isLast && iIdx === block.items.length - 1 ? (
                    <span aria-hidden className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse align-middle bg-brand/70" />
                  ) : null}
                </li>
              ))}
            </ul>
          );
        }
        return (
          <ol key={`ol-${bIdx}`} className="list-decimal space-y-1 pl-5 text-ink-2 marker:text-ink-3">
            {block.items.map((item, iIdx) => (
              <li key={`ol-${bIdx}-${iIdx}`}>
                {renderInline(item, onOpenSku, `ol-${bIdx}-${iIdx}`)}
                {streaming && isLast && iIdx === block.items.length - 1 ? (
                  <span aria-hidden className="ml-0.5 inline-block h-3.5 w-1.5 animate-pulse align-middle bg-brand/70" />
                ) : null}
              </li>
            ))}
          </ol>
        );
      })}
    </div>
  );
}
