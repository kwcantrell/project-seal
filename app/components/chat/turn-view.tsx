"use client";

import { useState } from "react";

import type { Block, TurnState } from "@/lib/claude/events";
import { activeBlock, isMutatingTool } from "@/lib/claude/events";

/**
 * Renders one assistant turn: text, thinking, and tool calls, in the order the
 * model produced them.
 *
 * Blocks are keyed on `ordinal`, never on the raw SSE `index`. The CLI's index
 * restarts at zero for each assistant message within a turn, so an index key
 * would make the second message's first block overwrite the first message's —
 * `normalize.ts` exists to hand this component a number that is unique for the
 * whole turn, and using anything else here throws that away.
 *
 * Text is plain `whitespace-pre-wrap`. Nothing in package.json renders markdown
 * and adding a renderer to a stream of half-finished tokens is its own problem
 * (a partial ``` fence flips the whole rest of the response into a code block).
 * Noted as a follow-up rather than half-done.
 */

const RESULT_PREVIEW_CHARS = 2_000;

export function TurnView({ turn }: { turn: TurnState }) {
  const active = activeBlock(turn);

  return (
    <div className="space-y-3">
      {turn.blocks.map((block) => (
        <BlockView
          key={block.ordinal}
          block={block}
          isActive={active?.ordinal === block.ordinal}
        />
      ))}

      {turn.status === "streaming" && turn.blocks.length === 0 && (
        // The CLI takes about a second to boot before the first token. Without
        // something here the UI looks like the click did nothing.
        <p className="text-sm text-foreground/50">Starting…</p>
      )}

      {turn.errors.map((error, index) => (
        <p
          key={index}
          className="rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-sm text-red-600 dark:text-red-400"
        >
          <span className="font-medium">{error.scope}:</span> {error.message}
        </p>
      ))}

      <Footer turn={turn} />
    </div>
  );
}

function BlockView({ block, isActive }: { block: Block; isActive: boolean }) {
  switch (block.kind) {
    case "text":
      return (
        <p className="text-sm leading-relaxed whitespace-pre-wrap">
          {block.text}
          {isActive && <Caret />}
        </p>
      );

    case "thinking":
      return (
        <ThinkingView
          thinking={block.thinking}
          tokens={block.tokens}
          isActive={isActive}
        />
      );

    case "redacted_thinking":
      return (
        <p className="text-sm text-foreground/40 italic">
          [redacted thinking]
        </p>
      );

    case "tool_use":
      return <ToolView block={block} isActive={isActive} />;
  }
}

/**
 * Thinking is a progress indicator, not a transcript, and the UI says so.
 *
 * The CLI does not forward reasoning text for any model it currently exposes —
 * the deltas are empty and the aggregated block carries only a signature. What
 * it does send is a running token estimate, so that is what is shown. Rendering
 * an expandable panel that is always empty would imply the content exists and
 * that something here failed to display it.
 */
function ThinkingView({
  thinking,
  tokens,
  isActive,
}: {
  thinking: string;
  tokens: number;
  isActive: boolean;
}) {
  const label = isActive ? "Thinking" : "Thought";
  const count = tokens > 0 ? ` · ~${tokens.toLocaleString()} tokens` : "";

  if (!thinking) {
    return (
      <p className="flex items-center gap-2 text-xs tracking-wide text-foreground/40 uppercase">
        <span
          className={`size-1.5 rounded-full bg-foreground/30 ${isActive ? "animate-pulse" : ""}`}
          aria-hidden
        />
        {label}
        {count}
      </p>
    );
  }

  return (
    <details
      // `open` is uncontrolled after the first render for a given key, so this
      // expands while the block streams and collapses once it finishes —
      // without fighting the user if they toggle it themselves.
      open={isActive}
      className="rounded-md border border-black/10 bg-black/[0.02] px-3 py-2 dark:border-white/10 dark:bg-white/[0.03]"
    >
      <summary className="cursor-pointer text-xs font-medium tracking-wide text-foreground/50 uppercase select-none">
        {label}
        {count}
      </summary>
      <p className="mt-2 text-sm leading-relaxed whitespace-pre-wrap text-foreground/60 italic">
        {thinking}
        {isActive && <Caret />}
      </p>
    </details>
  );
}

function ToolView({
  block,
  isActive,
}: {
  block: Extract<Block, { kind: "tool_use" }>;
  isActive: boolean;
}) {
  const [expanded, setExpanded] = useState(false);

  const result = block.result;
  const status = result ? (result.isError ? "error" : "ok") : isActive ? "running" : "pending";

  // Full tool access was a deliberate choice; making it invisible would not be.
  // Anything that writes to disk or runs a command is marked so a scroll-back
  // shows at a glance what the agent actually did.
  const mutating = isMutatingTool(block.name);

  return (
    <div
      className={`rounded-md border border-black/10 bg-black/[0.02] dark:border-white/10 dark:bg-white/[0.03] ${
        mutating ? "border-l-2 border-l-amber-500" : ""
      }`}
    >
      <div className="flex items-center gap-2 px-3 py-2">
        <StatusDot status={status} />
        <span className="font-mono text-xs font-medium">
          {block.name ?? "tool"}
        </span>
        {mutating && (
          <span className="text-[10px] font-medium tracking-wide text-amber-600 uppercase dark:text-amber-500">
            writes
          </span>
        )}
      </div>

      <div className="px-3 pb-2">
        {block.input !== null ? (
          <pre className="overflow-x-auto rounded bg-black/[0.03] p-2 font-mono text-[11px] whitespace-pre-wrap dark:bg-white/[0.04]">
            {JSON.stringify(block.input, null, 2)}
          </pre>
        ) : (
          // Partial JSON is not parseable, so it is shown raw as it arrives —
          // a ticker rather than a spinner. It is replaced by the pretty-printed
          // form the moment the aggregated frame lands.
          block.partialJson && (
            <pre className="overflow-x-auto rounded bg-black/[0.03] p-2 font-mono text-[11px] break-all whitespace-pre-wrap text-foreground/50 dark:bg-white/[0.04]">
              {block.partialJson}
            </pre>
          )
        )}

        {result && (
          <div className="mt-2">
            <p className="mb-1 text-[10px] font-medium tracking-wide text-foreground/40 uppercase">
              {result.isError ? "error" : "result"}
            </p>
            <pre
              className={`overflow-x-auto rounded bg-black/[0.03] p-2 font-mono text-[11px] whitespace-pre-wrap dark:bg-white/[0.04] ${
                result.isError ? "text-red-600 dark:text-red-400" : "text-foreground/60"
              }`}
            >
              {expanded || result.content.length <= RESULT_PREVIEW_CHARS
                ? result.content
                : `${result.content.slice(0, RESULT_PREVIEW_CHARS)}\n…`}
            </pre>
            {result.content.length > RESULT_PREVIEW_CHARS && (
              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                className="mt-1 text-xs text-foreground/50 underline underline-offset-4 hover:no-underline"
              >
                {expanded
                  ? "Show less"
                  : `Show all ${result.content.length.toLocaleString()} characters`}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function StatusDot({ status }: { status: "running" | "pending" | "ok" | "error" }) {
  const color = {
    running: "bg-blue-500 animate-pulse",
    pending: "bg-foreground/30",
    ok: "bg-green-600 dark:bg-green-500",
    error: "bg-red-600 dark:bg-red-500",
  }[status];

  return <span className={`size-1.5 shrink-0 rounded-full ${color}`} aria-hidden />;
}

function Caret() {
  return (
    <span className="ml-0.5 inline-block h-[1em] w-[2px] animate-pulse bg-foreground/60 align-text-bottom" />
  );
}

function Footer({ turn }: { turn: TurnState }) {
  if (turn.status === "streaming") return null;

  const parts: string[] = [];
  if (turn.durationMs !== null) parts.push(`${(turn.durationMs / 1000).toFixed(1)}s`);
  if (turn.costUsd !== null) parts.push(`$${turn.costUsd.toFixed(4)}`);
  if (turn.status === "aborted") parts.push("stopped");

  if (parts.length === 0) return null;

  return <p className="text-xs text-foreground/40">{parts.join(" · ")}</p>;
}
