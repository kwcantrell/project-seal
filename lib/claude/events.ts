/**
 * The wire protocol between the chat Route Handler and the chat UI.
 *
 * Deliberately has no `server-only` guard and no `node:` imports: this is the
 * one module in `lib/claude/` that both sides run. Adding either would break the
 * client bundle, and the point of the file is that there is exactly one
 * definition of what an event means.
 *
 * Two rules keep it useful:
 *
 *   1. `ChatEvent` is closed; the CLI's own schema is not. Raw CLI frames never
 *      reach this type — `normalize.ts` maps them in, and anything unrecognized
 *      collapses to `system` or is dropped. That seam is what lets a CLI upgrade
 *      add frame types without breaking the UI.
 *   2. `seq` is monotonic per turn with no gaps, so ordering is a property of
 *      the protocol rather than of the transport. Today the transport is a
 *      single ordered NDJSON body and that costs nothing; when turns are
 *      persisted and checkpoints go out over Realtime — which guarantees no
 *      ordering at all — the client reorders on `seq` with no protocol change.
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
      /** Set when a subagent produced this block. See `Block.nested`. */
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
 * A turn always ends with exactly one of these, and the client treats a stream
 * that ends without one as a failure. Without that rule a dropped connection
 * mid-turn is indistinguishable from a completed one, and the UI hangs on a
 * spinner forever.
 */
export function isTerminal(event: ChatEvent): boolean {
  return event.type === "turn_end";
}

/**
 * The subset worth durably recording — the future Realtime checkpoint feed,
 * decided here rather than retrofitted once there are two opinions about it.
 *
 * Deltas are excluded by design. They are the reason a streamed turn is ~3,600
 * messages, which is what made Realtime the wrong transport for the live path;
 * replaying them buys nothing a persisted `TurnState` does not already give.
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
/* Turn state                                                                 */
/* -------------------------------------------------------------------------- */

export type ToolResult = { isError: boolean; content: string };

type BlockBase = {
  ordinal: number;
  done: boolean;
  /**
   * True for work a **subagent** did, not the agent the user is talking to.
   *
   * Measured, not assumed: a delegated turn emits the subagent's blocks as
   * aggregated `assistant`/`user` frames carrying `parent_tool_use_id`, and
   * never as stream events. Without this flag those blocks fold into the
   * transcript indistinguishable from the main agent's own, so a hand-off looks
   * like the top-level agent ran nineteen tools and then repeated itself.
   */
  nested: boolean;
};

export type Block =
  | (BlockBase & { kind: "text"; text: string })
  | (BlockBase & {
      kind: "thinking";
      /** Empty in practice — see the note on the `thinking_delta` event. */
      thinking: string;
      /** Running estimate the CLI reports while the block is open. */
      tokens: number;
    })
  | (BlockBase & { kind: "redacted_thinking" })
  | (BlockBase & {
      kind: "tool_use";
      /** Null until the aggregated `assistant` frame identifies the block. */
      id: string | null;
      name: string | null;
      /** Accumulated `input_json_delta` — valid JSON only once complete. */
      partialJson: string;
      /** Parsed input from the aggregated frame; null while still streaming. */
      input: unknown;
      result: ToolResult | null;
    });

export type TurnStatus = "streaming" | "done" | "error" | "aborted";

export type TurnState = {
  turnId: string;
  sessionId: string | null;
  startedAt: number;
  blocks: Block[];
  status: TurnStatus;
  errors: { scope: ErrorScope; message: string }[];
  costUsd: number | null;
  durationMs: number | null;
  /** Highest `seq` folded in. Events at or below it are ignored as duplicates. */
  lastSeq: number;
  /**
   * Results whose `tool_use` has not been seen yet. The CLI emits the tool
   * result in a `user` frame, and nothing guarantees the aggregated `assistant`
   * frame that names the tool was processed first; parking them here means the
   * reducer is correct for either order.
   */
  pendingResults: Record<string, ToolResult>;
};

export function emptyTurn(turnId: string, startedAt: number): TurnState {
  return {
    turnId,
    sessionId: null,
    startedAt,
    blocks: [],
    status: "streaming",
    errors: [],
    costUsd: null,
    durationMs: null,
    lastSeq: -1,
    pendingResults: {},
  };
}

/**
 * The single interpretation of a turn, as a pure reducer over events.
 *
 * Today it has one call site (the client hook, batched once per frame). It is
 * written pure and transport-agnostic because the persistence upgrade gives it
 * a second one: the server folding the same events at `turn_end` to materialize
 * a row. Sharing the function is what makes it impossible for a replayed
 * transcript and a live one to render differently.
 *
 * Takes an array rather than one event so the client can fold a whole batch per
 * animation frame — see the hook's header for why per-delta setState is not an
 * option.
 */
export function foldEvents(state: TurnState, events: ChatEvent[]): TurnState {
  let next = state;
  for (const event of events) {
    // Duplicate or out-of-order replay. Cheap here, load-bearing later: an
    // at-least-once checkpoint transport will redeliver.
    if (event.seq <= next.lastSeq) continue;
    next = foldOne(next, event);
  }
  return next;
}

function foldOne(state: TurnState, event: ChatEvent): TurnState {
  const base = { ...state, lastSeq: event.seq };

  switch (event.type) {
    case "turn_start":
      return { ...base, sessionId: event.sessionId, startedAt: event.at };

    case "block_start": {
      // A block_start for an ordinal already present is a no-op rather than a
      // reset: re-creating it would discard deltas that legitimately arrived
      // first in a reordered transport.
      if (state.blocks.some((b) => b.ordinal === event.block)) return base;
      return {
        ...base,
        blocks: [...state.blocks, newBlock(event.block, event.kind, event.nested === true)],
      };
    }

    case "text_delta":
      return updateBlock(base, event.block, "text", (block) =>
        block.kind === "text" ? { ...block, text: block.text + event.text } : block,
      );

    case "thinking_delta":
      return updateBlock(base, event.block, "thinking", (block) =>
        block.kind === "thinking"
          ? {
              ...block,
              thinking: block.thinking + event.thinking,
              // The CLI reports a cumulative estimate, so max rather than sum —
              // and max also makes a duplicate delivery a no-op.
              tokens:
                event.tokens === null ? block.tokens : Math.max(block.tokens, event.tokens),
            }
          : block,
      );

    case "tool_input_delta":
      return updateBlock(base, event.block, "tool_use", (block) =>
        block.kind === "tool_use"
          ? { ...block, partialJson: block.partialJson + event.partialJson }
          : block,
      );

    case "tool_use": {
      // Claim any result that arrived before the tool was identified.
      const parked = state.pendingResults[event.id] ?? null;
      const pendingResults = { ...state.pendingResults };
      if (parked) delete pendingResults[event.id];

      const withBlock = updateBlock(base, event.block, "tool_use", (block) =>
        block.kind === "tool_use"
          ? {
              ...block,
              id: event.id,
              name: event.name,
              input: event.input,
              result: block.result ?? parked,
            }
          : block,
      );
      return { ...withBlock, pendingResults };
    }

    case "tool_result": {
      const result: ToolResult = {
        isError: event.isError,
        content: event.content,
      };
      const target = state.blocks.findIndex(
        (b) => b.kind === "tool_use" && b.id === event.toolUseId,
      );

      if (target === -1) {
        // Result before its tool_use. Park it; the tool_use branch collects it.
        return {
          ...base,
          pendingResults: { ...state.pendingResults, [event.toolUseId]: result },
        };
      }

      const blocks = state.blocks.slice();
      const block = blocks[target];
      if (block.kind === "tool_use") blocks[target] = { ...block, result };
      return { ...base, blocks };
    }

    case "block_stop":
      return updateBlock(base, event.block, null, (block) => ({
        ...block,
        done: true,
      }));

    case "system":
    case "ping":
      // Kept in the union so the server can send them and the client can log
      // them, but neither changes what a transcript means.
      return base;

    case "error":
      return {
        ...base,
        errors: [...state.errors, { scope: event.scope, message: event.message }],
        // Not terminal on its own: turn_end always follows and decides status.
        // Setting it here would flip a recoverable warning into a failed turn.
        status: state.status,
      };

    case "turn_end": {
      const aborted = state.errors.some((e) => e.scope === "aborted");
      return {
        ...base,
        status: event.ok ? "done" : aborted ? "aborted" : "error",
        costUsd: event.costUsd,
        durationMs: event.durationMs,
        // Close out anything the CLI never explicitly stopped, so the UI does
        // not leave a block spinning after the turn is over.
        blocks: state.blocks.map((b) => (b.done ? b : { ...b, done: true })),
      };
    }
  }
}

function newBlock(ordinal: number, kind: BlockKind, nested = false): Block {
  switch (kind) {
    case "text":
      return { kind: "text", ordinal, done: false, nested, text: "" };
    case "thinking":
      return { kind: "thinking", ordinal, done: false, nested, thinking: "", tokens: 0 };
    case "redacted_thinking":
      return { kind: "redacted_thinking", ordinal, done: false, nested };
    case "tool_use":
      return {
        kind: "tool_use",
        ordinal,
        done: false,
        nested,
        id: null,
        name: null,
        partialJson: "",
        input: null,
        result: null,
      };
  }
}

/**
 * Applies `update` to the block with this ordinal, creating it if a delta
 * outran its `block_start` (possible on a reordering transport, and harmless to
 * tolerate on an ordered one).
 *
 * `expected` guards the create path only — an existing block of the wrong kind
 * is left alone rather than replaced, since replacing it would silently discard
 * already-rendered content.
 */
function updateBlock(
  state: TurnState,
  ordinal: number,
  expected: BlockKind | null,
  update: (block: Block) => Block,
): TurnState {
  const index = state.blocks.findIndex((b) => b.ordinal === ordinal);

  if (index === -1) {
    if (expected === null) return state;
    const created = update(newBlock(ordinal, expected));
    // Ordinals are assigned in emission order, so inserting by ordinal keeps
    // render order correct even when a block arrives late.
    const blocks = [...state.blocks, created].sort((a, b) => a.ordinal - b.ordinal);
    return { ...state, blocks };
  }

  const blocks = state.blocks.slice();
  blocks[index] = update(blocks[index]);
  return { ...state, blocks };
}

/**
 * Convenience for the UI: the block currently receiving deltas, if any. Used to
 * auto-expand a thinking block while it streams and collapse it once done.
 */
export function activeBlock(state: TurnState): Block | null {
  if (state.status !== "streaming") return null;
  for (let i = state.blocks.length - 1; i >= 0; i--) {
    if (!state.blocks[i].done) return state.blocks[i];
  }
  return null;
}

/** Tools that change the filesystem or run commands, for the UI's amber rule. */
const MUTATING_TOOLS = new Set(["Write", "Edit", "NotebookEdit", "Bash", "Task"]);

export function isMutatingTool(name: string | null): boolean {
  return name !== null && MUTATING_TOOLS.has(name);
}
