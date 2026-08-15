/**
 * The internal protocol between the sandbox bridge and the chat pipeline.
 *
 * **No longer the wire protocol.** The browser speaks the AI SDK's UI message
 * stream now; `ui-stream.ts` maps these events into it. What survives here is
 * the closed vocabulary everything server-side agrees on, which is why the file
 * is worth keeping rather than collapsing into the mapper.
 *
 * Deliberately has no `server-only` guard and no `node:` imports. That mattered
 * more when the client folded these directly; it still holds because
 * `ui-message.ts` imports `TurnStatus` and `ErrorScope` from here and is itself
 * a module both sides run.
 *
 * Two rules keep it useful:
 *
 *   1. `ChatEvent` is closed; the CLI's own schema is not. Raw CLI frames never
 *      reach this type — `normalize.ts` maps them in, and anything unrecognized
 *      collapses to `system` or is dropped. That seam is what lets a CLI upgrade
 *      add frame types without breaking the UI.
 *   2. `seq` is monotonic per turn with no gaps, so ordering is a property of
 *      the protocol rather than of the transport. `ui-stream.ts` relies on it
 *      for its duplicate guard, and it is what would let these events be
 *      replayed out of order by some future transport without the mapper
 *      needing to change.
 */

export type BlockKind = "text" | "thinking" | "redacted_thinking" | "tool_use";

export type ErrorScope =
  | "spawn"
  | "protocol"
  | "timeout"
  | "idle"
  | "limit"
  | "aborted"
  | "cli"
  | "auth";

export type ChatEvent =
  | {
      type: "turn_start";
      seq: number;
      turnId: string;
      sessionId: string;
      at: number;
    }
  | {
      type: "block_start";
      seq: number;
      block: number;
      kind: BlockKind;
      /**
       * Set when a **subagent** produced this block, rather than the agent the
       * user is talking to.
       *
       * Measured, not assumed: a delegated turn emits the subagent's blocks as
       * aggregated frames carrying `parent_tool_use_id`, never as stream events.
       * Without this the hand-off renders as the top-level agent running twenty
       * tools and then repeating itself. `ui-stream.ts` carries it out as
       * `providerMetadata.seal.nested` / `toolMetadata.nested`; see
       * `isNestedPart` in `ui-message.ts`.
       */
      nested?: boolean;
    }
  | { type: "text_delta"; seq: number; block: number; text: string }
  /**
   * `thinking` is empty for every model this CLI currently exposes — verified
   * against a live run: the delta carries `thinking: ""` and the aggregated
   * block carries only a signature, so the reasoning text is genuinely not
   * available to any client. What the CLI does emit is a running token
   * estimate, which is why `tokens` exists: it is the only honest thing the UI
   * can show while the model is thinking. The `thinking` field stays in the
   * protocol because it costs nothing and a future model may populate it.
   */
  | {
      type: "thinking_delta";
      seq: number;
      block: number;
      thinking: string;
      tokens: number | null;
    }
  | { type: "tool_input_delta"; seq: number; block: number; partialJson: string }
  | {
      type: "tool_use";
      seq: number;
      block: number;
      id: string;
      name: string;
      input: unknown;
    }
  | {
      type: "tool_result";
      seq: number;
      toolUseId: string;
      isError: boolean;
      content: string;
    }
  | { type: "block_stop"; seq: number; block: number }
  | { type: "system"; seq: number; subtype: string; data: unknown }
  | { type: "ping"; seq: number }
  | { type: "error"; seq: number; scope: ErrorScope; message: string }
  | {
      type: "turn_end";
      seq: number;
      ok: boolean;
      subtype: string;
      costUsd: number | null;
      durationMs: number;
    };

/**
 * The subset worth durably recording — the future Realtime checkpoint feed,
 * decided here rather than retrofitted once there are two opinions about it.
 *
 * Deltas are excluded by design. They are the reason a streamed turn is ~3,600
 * messages, which is what made Realtime the wrong transport for the live path;
 * replaying them buys nothing a persisted message does not already give.
 *
 * **Currently unused.** Durable storage landed at message granularity instead —
 * `lib/chat/store.ts` writes the assembled `SealUIMessage`, which is what a
 * reload reads back. This stays as the already-argued answer for the day a
 * per-event feed is wanted, and is the only thing in this file with no caller;
 * delete it rather than inventing a second opinion if that day does not come.
 */
export function isCheckpoint(event: ChatEvent): boolean {
  switch (event.type) {
    case "turn_start":
    case "tool_use":
    case "tool_result":
    case "turn_end":
    case "error":
      return true;
    default:
      return false;
  }
}

/* -------------------------------------------------------------------------- */
/* Line splitting                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Splits a stream chunk into complete NDJSON lines, carrying the partial tail.
 *
 * The invariant worth internalizing: *one chunk is never one line, and one line
 * is never one chunk.* A pipe read is capped at 64 KB while real transcripts on
 * this machine contain a single 419,638-byte line — that one line arrives as
 * roughly seven chunks. In the other direction a fast turn packs many small
 * frames into one read.
 *
 * Pure, and shared verbatim by the server (splitting the child's stdout) and
 * the client (splitting the HTTP body). One implementation means the two cannot
 * drift into disagreeing about where a record ends.
 *
 * Callers must pass `carry` back in on the next call, and should treat a `carry`
 * that keeps growing without producing lines as a runaway-line condition — this
 * function deliberately enforces no size limit of its own, because the useful
 * place to decide what "too big" means is the caller that knows the budget.
 */
export function splitLines(
  carry: string,
  chunk: string,
): { lines: string[]; carry: string } {
  const buffer = carry + chunk;
  const parts = buffer.split("\n");

  // The last element is either a partial line or "" when the chunk ended on a
  // newline; either way it is not yet a complete record.
  const nextCarry = parts.pop() ?? "";

  const lines: string[] = [];
  for (const part of parts) {
    // Tolerate CRLF, and skip blank lines — the route's Safari-priming padding
    // line arrives here and must not reach JSON.parse.
    const line = part.endsWith("\r") ? part.slice(0, -1) : part;
    if (line.trim().length > 0) lines.push(line);
  }

  return { lines, carry: nextCarry };
}

/* -------------------------------------------------------------------------- */
/* Turn status                                                                */
/* -------------------------------------------------------------------------- */

/**
 * How a turn ended, carried out to the client as message metadata.
 *
 * This is all that remains of what was once a `TurnState` and a `foldEvents`
 * reducer living here. The client no longer folds events into a transcript —
 * `ui-stream.ts` maps them to AI SDK chunks and the SDK accumulates the message
 * — so keeping a second, hand-written interpretation of the same events would
 * mean two implementations that could disagree about what a turn looked like.
 * The one thing the SDK has no opinion about is *how* a turn finished, so that
 * stays.
 */
export type TurnStatus = "streaming" | "done" | "error" | "aborted";

/** Tools that change the filesystem or run commands, for the UI's amber rule. */
const MUTATING_TOOLS = new Set(["Write", "Edit", "NotebookEdit", "Bash", "Task"]);

export function isMutatingTool(name: string | null): boolean {
  return name !== null && MUTATING_TOOLS.has(name);
}
