"use client";

import { useState } from "react";

import { isMutatingTool } from "@/lib/claude/events";
import {
  isNestedPart,
  type SealMessageMetadata,
  type SealUIMessage,
} from "@/lib/claude/ui-message";

/**
 * Renders one assistant message: text, thinking, tool calls and failures, in the
 * order the model produced them.
 *
 * Parts are keyed on their array index, and that is checked rather than assumed:
 * `processUIMessageStream` only ever *pushes* onto `message.parts` and mutates
 * the pushed objects in place — nothing is inserted, reordered or removed — so
 * an index names the same part for the life of the message. An id-based key is
 * not on offer either: the accumulated `text` part carries no id at all (only
 * the chunk that produced it does), and only reasoning, tool and data parts have
 * one.
 *
 * Text is plain `whitespace-pre-wrap`. Nothing in package.json renders markdown
 * and adding a renderer to a stream of half-finished tokens is its own problem
 * (a partial ``` fence flips the whole rest of the response into a code block).
 * Noted as a follow-up rather than half-done.
 */

const RESULT_PREVIEW_CHARS = 2_000;

type SealPart = SealUIMessage["parts"][number];
type ToolPart = Extract<SealPart, { type: "dynamic-tool" }>;

export function TurnView({
  message,
  isStreaming,
}: {
  message: SealUIMessage;
  /**
   * Whether this message is the one currently being written. A part keeps
   * `state: "streaming"` forever if the turn ends without closing it — a stop,
   * or a server that died mid-block — so the part's own state cannot be the
   * only thing a blinking caret depends on.
   */
  isStreaming: boolean;
}) {
  // The token estimate for a reasoning part travels as a separate `data-thinking`
  // part sharing its id (data parts reconcile by id, so the running count
  // updates in place instead of appending one part per delta). Collected up
  // front: the pairing is by id, not by position, and nothing guarantees the
  // count arrives before the reasoning part it belongs to.
  const thinkingTokens = new Map<string, number>();
  for (const part of message.parts) {
    if (part.type === "data-thinking" && part.id) {
      thinkingTokens.set(part.id, part.data.tokens);
    }
  }

  return (
    <div className="space-y-3">
      {message.parts.map((part, index) => {
        const view = (
          <PartView
            part={part}
            tokens={
              part.type === "reasoning" && part.id
                ? (thinkingTokens.get(part.id) ?? 0)
                : 0
            }
            isStreaming={isStreaming}
          />
        );

        // Work a subagent did, under the Agent call that started it. A rail per
        // part rather than a grouped wrapper: consecutive nested parts draw a
        // continuous line with no grouping logic, and an interleaved one would
        // still be attributed correctly. Without this the hand-off reads as the
        // main agent running twenty tools and then repeating itself.
        return isNestedPart(part) ? (
          <div
            key={index}
            title="Run by a subagent"
            className="border-l-2 border-line pl-3 opacity-70"
          >
            {view}
          </div>
        ) : (
          <div key={index}>{view}</div>
        );
      })}

      <Footer metadata={message.metadata} />
    </div>
  );
}

function PartView({
  part,
  tokens,
  isStreaming,
}: {
  part: SealPart;
  tokens: number;
  isStreaming: boolean;
}) {
  switch (part.type) {
    case "text":
      return (
        <p className="text-sm leading-relaxed whitespace-pre-wrap">
          {part.text}
          {isStreaming && part.state === "streaming" && <Caret />}
        </p>
      );

    case "reasoning":
      return (
        <ThinkingView
          thinking={part.text}
          tokens={tokens}
          isActive={isStreaming && part.state === "streaming"}
        />
      );

    case "dynamic-tool":
      return <ToolView part={part} />;

    case "data-failure":
      return (
        <p className="rounded-md border border-bad-line bg-bad-soft px-3 py-2 text-sm text-bad">
          <span className="font-medium">{part.data.scope}:</span>{" "}
          {part.data.message}
        </p>
      );

    // `data-thinking` is drawn by the reasoning part that owns its id, and
    // `step-start` carries nothing to show. Anything else is a part kind this
    // app does not produce.
    default:
      return null;
  }
}

/**
 * Thinking is a progress indicator, not a transcript, and the UI says so.
 *
 * The CLI does not forward reasoning text for any model it currently exposes —
 * the deltas are empty and the aggregated block carries only a signature. What
 * it does send is a running token estimate, so that is what is shown. Rendering
 * an expandable panel that is always empty would imply the content exists and
 * that something here failed to display it. The text branch below stays for the
 * model that finally populates it.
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
      <p className="flex items-center gap-2 text-xs tracking-wide text-faint uppercase">
        <span
          className={`size-1.5 rounded-full bg-faint ${isActive ? "animate-pulse" : ""}`}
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
      // expands while the part streams and collapses once it finishes —
      // without fighting the user if they toggle it themselves.
      open={isActive}
      className="rounded-md border border-line bg-surface px-3 py-2"
    >
      <summary className="cursor-pointer text-xs font-medium tracking-wide text-muted uppercase select-none">
        {label}
        {count}
      </summary>
      <p className="mt-2 text-sm leading-relaxed whitespace-pre-wrap text-muted italic">
        {thinking}
        {isActive && <Caret />}
      </p>
    </details>
  );
}

/**
 * One tool call, collapsed to its title bar.
 *
 * A turn can run dozens of tools, and expanded input plus a 2k-character result
 * for each buries the model's actual answer under machinery. The title bar keeps
 * what a scroll-back is read for — what ran, whether it wrote, whether it worked
 * — and the body is one click away.
 *
 * Failures open themselves. An error is the thing the reader came for, and
 * hiding it behind a click makes a broken turn look like a quiet one. A user
 * toggle overrides that from then on, in either direction.
 */
function ToolView({ part }: { part: ToolPart }) {
  const [open, setOpen] = useState<boolean | null>(null);
  const [expanded, setExpanded] = useState(false);

  // `input-streaming` is the model still writing the call, which is the phase
  // the old protocol called an active block; `input-available` is the tool
  // executing with no result yet, which it called pending. Same two dots as
  // before, now named by the SDK rather than derived from which block was last.
  const status =
    part.state === "output-available"
      ? "ok"
      : part.state === "output-error"
        ? "error"
        : part.state === "input-streaming"
          ? "running"
          : "pending";
  const isOpen = open ?? status === "error";

  const result =
    part.state === "output-available"
      ? { isError: false, content: asText(part.output) }
      : part.state === "output-error"
        ? { isError: true, content: part.errorText }
        : null;

  // Full tool access was a deliberate choice; making it invisible would not be.
  // Anything that writes to disk or runs a command is marked so a scroll-back
  // shows at a glance what the agent actually did.
  const mutating = isMutatingTool(part.toolName);

  // Ten collapsed rows reading "Bash" are ten rows of nothing. The primary
  // argument — the command, the path — is what makes the row identifiable, so
  // the title bar carries it as a single truncated line.
  //
  // While the input streams, the SDK re-parses the accumulated JSON on every
  // delta, so `input` is a partial object rather than the raw text the CLI sent
  // (that text lives in the stream's own state and never reaches the part).
  // Falling back to it keeps the ticker's job: the only evidence a long tool
  // call is still arriving. An unknown *finished* tool still falls through to no
  // summary rather than to a dump of whichever key happened to sort first.
  const streamingInput = part.state === "input-streaming";
  const summary =
    toolSummary(part.input) ||
    (streamingInput && part.input !== undefined ? compact(part.input) : "");

  return (
    <div
      className={`rounded-md border border-line bg-surface ${
        mutating ? "border-l-2 border-l-warn" : ""
      }`}
    >
      <button
        type="button"
        onClick={() => setOpen(!isOpen)}
        aria-expanded={isOpen}
        className="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-foreground"
      >
        <StatusDot status={status} />
        <span className="font-mono text-xs font-medium">{part.toolName}</span>
        {mutating && (
          <span className="text-xs font-medium tracking-wide text-warn uppercase">
            writes
          </span>
        )}
        {summary && (
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-faint">
            {summary}
          </span>
        )}
        <Chevron open={isOpen} />
      </button>

      <div className={`px-3 pb-2 ${isOpen ? "" : "hidden"}`}>
        {part.input !== undefined &&
          (streamingInput ? (
            // Muted while it is still growing, so a half-written call does not
            // read as a finished one.
            <pre className="overflow-x-auto rounded bg-sunken p-2 font-mono text-xs break-all whitespace-pre-wrap text-muted">
              {compact(part.input)}
            </pre>
          ) : (
            <pre className="overflow-x-auto rounded bg-sunken p-2 font-mono text-xs whitespace-pre-wrap">
              {JSON.stringify(part.input, null, 2)}
            </pre>
          ))}

        {result && (
          <div className="mt-2">
            <p className="mb-1 text-xs font-medium tracking-wide text-faint uppercase">
              {result.isError ? "error" : "result"}
            </p>
            <pre
              className={`overflow-x-auto rounded bg-sunken p-2 font-mono text-xs whitespace-pre-wrap ${
                result.isError ? "text-bad" : "text-muted"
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
                className="mt-1 text-xs text-muted underline decoration-line-strong underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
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

/**
 * The one field worth showing in a collapsed row, in the order the tools that
 * matter here name it. Unknown tools fall through to no summary rather than to
 * a dump of whichever key happened to sort first.
 */
const SUMMARY_KEYS = [
  "command",
  "file_path",
  // Before `path`: a Grep/Glob call carries both, and the pattern is what
  // distinguishes one search from the next — the path is usually just `app`.
  "pattern",
  "path",
  "url",
  "query",
  "description",
  "prompt",
];

function toolSummary(input: unknown): string {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return "";
  const record = input as Record<string, unknown>;

  for (const key of SUMMARY_KEYS) {
    const value = record[key];
    // Collapsed to one line: the row is a single truncated line of text, and a
    // multi-line heredoc would otherwise stretch it to the height of the script.
    if (typeof value === "string" && value.trim()) {
      return value.trim().replace(/\s+/g, " ");
    }
  }
  return "";
}

/** One line of JSON, for the row that is only ever one truncated line tall. */
function compact(value: unknown): string {
  return JSON.stringify(value) ?? "";
}

/**
 * A tool result as the panel can print it. Results arrive as text today, but
 * `output` is `unknown` by contract, and printing `[object Object]` at a reader
 * who is debugging a tool call would be the wrong kind of honest.
 */
function asText(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");
}

function Chevron({ open }: { open: boolean }) {
  return (
    <span
      aria-hidden
      className={`ml-auto shrink-0 text-xs text-faint transition-transform ${
        open ? "rotate-90" : ""
      }`}
    >
      ▶
    </span>
  );
}

function StatusDot({ status }: { status: "running" | "pending" | "ok" | "error" }) {
  const color = {
    // Monochrome for "in flight": the triad means good/warn/bad, and a tool
    // that is merely still running is none of those.
    running: "bg-muted animate-pulse",
    pending: "bg-faint",
    ok: "bg-good",
    error: "bg-bad",
  }[status];

  return <span className={`size-1.5 shrink-0 rounded-full ${color}`} aria-hidden />;
}

function Caret() {
  return (
    <span className="ml-0.5 inline-block h-[1em] w-[2px] animate-pulse bg-muted align-text-bottom" />
  );
}

/**
 * Cost and duration, which the server sets as message metadata on the turn's
 * terminal chunk. Nothing to draw before that lands, which is also what keeps
 * the footer off a turn that is still streaming.
 */
function Footer({ metadata }: { metadata?: SealMessageMetadata }) {
  if (!metadata || metadata.status === "streaming") return null;

  const parts: string[] = [];
  if (metadata.durationMs != null) parts.push(`${(metadata.durationMs / 1000).toFixed(1)}s`);
  if (metadata.costUsd != null) parts.push(`$${metadata.costUsd.toFixed(4)}`);
  if (metadata.status === "aborted") parts.push("stopped");

  if (parts.length === 0) return null;

  return <p className="text-xs text-faint">{parts.join(" · ")}</p>;
}
