import type { UIMessageChunk } from "ai";

import type { ChatAgent } from "@/lib/claude/agents";
import type { ChatEvent, TurnStatus } from "@/lib/claude/events";
import type { SealDataParts, SealMessageMetadata } from "@/lib/claude/ui-message";
import { nestedProviderMetadata } from "@/lib/claude/ui-message";

/**
 * Maps the `ChatEvent` protocol onto AI SDK UI message chunks.
 *
 * This is the second half of the seam `normalize.ts` opens. That module absorbs
 * the CLI's schema; this one absorbs the SDK's. Between them `ChatEvent` stays
 * the only vocabulary the bridge and the route share, so an SDK upgrade that
 * renames a chunk is a change to this file and nothing else.
 *
 * A pure factory rather than a writer wrapper, for two reasons that both cost
 * something to relearn: a `UIMessageStreamWriter` cannot be driven from a test
 * without standing up a stream, and the persistence path needs the same chunks
 * in an array (`lib/chat/assemble.ts` folds them back). Taking events in and
 * handing chunks back means the live route and the recorder are fed by identical
 * code, which is the same argument that kept `foldEvents` pure.
 *
 * No `server-only` guard: the body is pure, imports nothing from `node:`, and
 * `SealUIMessageChunk` is a type other modules import. A guard would buy no
 * safety and would break a client-side type import that the bundler declines to
 * erase.
 *
 * **The one rule that governs everything below.** `processUIMessageStream` —
 * which runs in the browser under `useChat` *and* server-side under
 * `readUIMessageStream` — throws `UIMessageStreamError` on a delta or an output
 * whose part was never opened: `text-delta` without `text-start`,
 * `reasoning-delta` without `reasoning-start`, `tool-input-delta` or
 * `tool-output-available` for an unannounced `toolCallId`. `foldEvents` merely
 * tolerates those; here they kill the turn. So every branch that emits a delta
 * first ensures the start chunk went out, and a result the stream is not yet in
 * a position to carry is parked rather than emitted.
 */

export type SealUIMessageChunk = UIMessageChunk<SealMessageMetadata, SealDataParts>;

export type UIMapper = {
  /** Chunks to emit for this event, in order. May be empty. */
  push(event: ChatEvent): SealUIMessageChunk[];
};

/**
 * What we assigned an ordinal when its block opened.
 *
 * Keyed by `ChatEvent.block`, the turn-unique ordinal `normalize.ts` hands out,
 * because `block_stop` carries nothing else — not the kind, which is what picks
 * `text-end` over `reasoning-end`.
 */
type MappedBlock =
  | { kind: "text"; id: string; open: boolean }
  | { kind: "reasoning"; id: string; open: boolean; tokens: number }
  | {
      kind: "tool";
      toolCallId: string;
      nested: boolean;
      announced: boolean;
      /**
       * True once `tool-input-available` has gone out. Load-bearing for results:
       * `processUIMessageStream` rebuilds the whole `dynamic-tool` part on that
       * chunk and writes `output = undefined` while doing it, so an output
       * emitted before the input lands is silently erased by it.
       */
      inputAvailable: boolean;
    };

type ParkedResult = { isError: boolean; content: string };

export function createUIMapper(options: {
  agent: ChatAgent;
  sessionId: string;
  /**
   * The id of the assistant message this turn produces, stamped onto `start`.
   *
   * Required, not optional, because nothing downstream invents a usable one.
   * `processUIMessageStream` seeds its state with whatever its caller passed and
   * only ever overwrites it from this chunk — `readUIMessageStream` with no
   * `message` seeds `""` (verified in `ai@7.0.65`), and `useChat` seeds a fresh
   * client-side id that the server has never heard of. So an unstamped `start`
   * means the persistence path writes every assistant message in the project to
   * one primary key, and the live path names the message something the stored
   * copy does not answer to.
   *
   * One turn, one message, one id — shared by the live stream, the row in
   * `messages`, and the partial the stop endpoint saves. That last one is why
   * stopping no longer leaves two rows behind.
   */
  messageId: string;
  /**
   * Injected so the factory stays pure and a test can assert on exact chunks.
   * Only reached for the `ping` timestamp, which the protocol does not carry.
   */
  now?: () => number;
}): UIMapper {
  const now = options.now ?? Date.now;

  const blocks = new Map<number, MappedBlock>();

  /**
   * Real CLI tool-use id (`toolu_…`) to block ordinal.
   *
   * The indirection is the point. A `tool_use` block's real id is null until the
   * aggregated frame lands (`events.ts` says so on `Block.id`), but a
   * `toolCallId` is needed the moment anything about the call is streamed — so
   * the ordinal, which exists from `block_start`, is what the chunk stream is
   * keyed on, and the CLI's id is mapped onto it here. `tool_result` arrives
   * carrying only the CLI id, and this is what turns it back into our own.
   */
  const ordinalByToolId = new Map<string, number>();

  /**
   * Results the chunk stream cannot carry yet, keyed by CLI tool id.
   *
   * The same trap `foldEvents` parks for — the CLI's `user` frame carrying the
   * result is not ordered against the `assistant` frame that names the tool —
   * except that here emitting one early is fatal rather than merely early, per
   * the module header and `MappedBlock.inputAvailable`.
   */
  const pendingResults = new Map<string, ParkedResult>();

  /** Decides `aborted` vs `error` at `turn_end`, exactly as `foldEvents` does. */
  let sawAbort = false;

  /**
   * Mirrors `foldEvents`' duplicate guard. Nothing redelivers today — one
   * ordered NDJSON body feeds this — but the moment a checkpoint transport
   * replays an event, a second `text-start` for the same id opens a second part
   * and the turn renders twice.
   */
  let lastSeq = -1;

  const textId = (ordinal: number) => `text-${ordinal}`;
  const reasoningId = (ordinal: number) => `reasoning-${ordinal}`;
  /** Synthetic, and deliberately not the CLI's id — see `ordinalByToolId`. */
  const toolCallId = (ordinal: number) => `call-${ordinal}`;

  /**
   * Opens a text or reasoning block if a delta outran its `block_start`, which a
   * reordering transport makes possible and which `foldEvents` already tolerates
   * by creating the block. Returns the start chunk when it had to.
   */
  function ensureBlock(
    ordinal: number,
    kind: "text" | "reasoning",
    nested: boolean,
  ): SealUIMessageChunk[] {
    const existing = blocks.get(ordinal);
    if (existing) return [];

    if (kind === "text") {
      blocks.set(ordinal, { kind: "text", id: textId(ordinal), open: true });
      return [
        {
          type: "text-start",
          id: textId(ordinal),
          providerMetadata: nestedProviderMetadata(nested),
        },
      ];
    }

    blocks.set(ordinal, {
      kind: "reasoning",
      id: reasoningId(ordinal),
      open: true,
      tokens: 0,
    });
    return [
      {
        type: "reasoning-start",
        id: reasoningId(ordinal),
        providerMetadata: nestedProviderMetadata(nested),
      },
    ];
  }

  /**
   * Emits `tool-input-start` if it has not gone out for this ordinal yet.
   *
   * Announcement is deferred from `block_start` to the first event that actually
   * needs the call to exist, because `block_start` carries no tool name and
   * `tool-input-start` requires one. In the streaming path the very next event is
   * the `tool_use` that `normalize.ts` emits from `content_block_start` — the one
   * whose `input` is still null — so in practice the announcement carries the
   * real name from the first chunk, and the anonymous-card case survives only for
   * a call whose input streamed before anything named it.
   *
   * The alternative, announcing eagerly at `block_start` with a placeholder name,
   * also leaves a `dynamic-tool` part behind for a block that turns out never to
   * have been identified at all.
   */
  function announceTool(ordinal: number, name: string): SealUIMessageChunk[] {
    const existing = blocks.get(ordinal);
    // An ordinal that opened as text or reasoning is left alone rather than
    // replaced, matching `updateBlock`'s refusal to discard rendered content.
    if (existing && existing.kind !== "tool") return [];
    if (existing?.announced) return [];
    const nested = existing?.nested ?? false;

    blocks.set(ordinal, {
      kind: "tool",
      toolCallId: toolCallId(ordinal),
      nested,
      announced: true,
      inputAvailable: existing?.inputAvailable ?? false,
    });

    return [
      {
        type: "tool-input-start",
        toolCallId: toolCallId(ordinal),
        toolName: name,
        // Every tool here is the CLI's, never one this app declared, so there is
        // no schema to render against and `dynamic` is the honest flag. It also
        // decides which part shape the SDK builds: `dynamic-tool`, which is what
        // `isNestedPart` reads `toolMetadata` off.
        dynamic: true,
        toolMetadata: { nested },
      },
    ];
  }

  function push(event: ChatEvent): SealUIMessageChunk[] {
    if (event.seq <= lastSeq) return [];
    lastSeq = event.seq;

    switch (event.type) {
      case "turn_start":
        return [
          {
            type: "start",
            messageId: options.messageId,
            messageMetadata: {
              agent: options.agent,
              // The mapper's own session id, not the event's: `turn.ts` learns
              // the authoritative one from the init frame, and on a resumed turn
              // that is the id worth recording.
              sessionId: options.sessionId,
              status: "streaming",
            },
          },
        ];

      case "block_start": {
        const nested = event.nested === true;

        if (event.kind === "tool_use") {
          // Recorded, not announced. `nested` arrives here and nowhere else, so
          // it has to be parked until a name shows up.
          if (!blocks.has(event.block)) {
            blocks.set(event.block, {
              kind: "tool",
              toolCallId: toolCallId(event.block),
              nested,
              announced: false,
              inputAvailable: false,
            });
          }
          return [];
        }

        // `redacted_thinking` is mapped to a reasoning part rather than dropped.
        // It renders identically to an ordinary thinking block here, because the
        // CLI forwards no reasoning text for any model it exposes — both are an
        // empty part whose presence is the whole message: the model thought at
        // this point in the turn. Dropping it would silently shorten the
        // transcript instead.
        const kind = event.kind === "text" ? "text" : "reasoning";
        return ensureBlock(event.block, kind, nested);
      }

      case "text_delta": {
        const chunks = ensureBlock(event.block, "text", false);
        const block = blocks.get(event.block);
        if (block?.kind !== "text") return chunks;
        return [...chunks, { type: "text-delta", id: block.id, delta: event.text }];
      }

      case "thinking_delta": {
        const chunks = ensureBlock(event.block, "reasoning", false);
        const block = blocks.get(event.block);
        if (block?.kind !== "reasoning") return chunks;

        // Empty on every model this CLI exposes — see the note on the event in
        // `events.ts`. Guarded rather than emitted anyway so the reasoning part
        // is not walked once per delta for nothing.
        if (event.thinking.length > 0) {
          chunks.push({ type: "reasoning-delta", id: block.id, delta: event.thinking });
        }

        // Cumulative, so `>` and not `+=` — the same reason `foldEvents` takes a
        // max. Emitting only on an increase keeps a redelivered frame from
        // rewriting the part with a stale count, and keeps the common case (a
        // text delta carrying `tokens: null`) free.
        if (event.tokens !== null && event.tokens > block.tokens) {
          block.tokens = event.tokens;
          // Same `id` as the reasoning part: data parts reconcile by id, so the
          // count updates in place instead of appending one part per estimate.
          chunks.push({
            type: "data-thinking",
            id: block.id,
            data: { tokens: event.tokens },
          });
        }

        return chunks;
      }

      case "tool_input_delta": {
        // Reached before any name is known only when the CLI's
        // `content_block_start` lacked an id or a name. The empty name is
        // corrected by the `tool_use` that follows; the alternative is dropping
        // the delta, which loses the streamed input entirely.
        const chunks = announceTool(event.block, "");
        const block = blocks.get(event.block);
        if (block?.kind !== "tool") return chunks;
        return [
          ...chunks,
          {
            type: "tool-input-delta",
            toolCallId: block.toolCallId,
            inputTextDelta: event.partialJson,
          },
        ];
      }

      case "tool_use": {
        const chunks = announceTool(event.block, event.name);
        ordinalByToolId.set(event.id, event.block);

        const block = blocks.get(event.block);
        if (block?.kind !== "tool") return chunks;

        // `normalize.ts` emits this event twice for a streamed call: once from
        // `content_block_start`, where the input is deliberately null because
        // only the id and name are known, and once from the aggregated frame
        // that carries the parsed input. The first is an announcement and must
        // not become `tool-input-available` — that would move the part to
        // `input-available` with a null input, which is exactly the lie
        // `normalize.ts` refuses to tell by not sending `{}`.
        if (event.input !== null) {
          block.inputAvailable = true;
          chunks.push({
            type: "tool-input-available",
            toolCallId: block.toolCallId,
            toolName: event.name,
            input: event.input,
            dynamic: true,
            toolMetadata: { nested: block.nested },
          });

          // Only now, and in this order: a result that beat its call can go out
          // once nothing left in the stream will overwrite it.
          const parked = pendingResults.get(event.id);
          if (parked) {
            pendingResults.delete(event.id);
            chunks.push(resultChunk(block.toolCallId, parked));
          }
        }

        return chunks;
      }

      case "tool_result": {
        const result: ParkedResult = { isError: event.isError, content: event.content };
        const ordinal = ordinalByToolId.get(event.toolUseId);
        const block = ordinal === undefined ? undefined : blocks.get(ordinal);

        // Parked both when the call has not been announced (the trap `foldEvents`
        // handles) and when its input has not landed yet, since the
        // `tool-input-available` still to come would erase the output.
        if (block?.kind !== "tool" || !block.announced || !block.inputAvailable) {
          pendingResults.set(event.toolUseId, result);
          return [];
        }

        return [resultChunk(block.toolCallId, result)];
      }

      case "block_stop": {
        const block = blocks.get(event.block);
        // Tool parts have no end chunk — their terminal state is the output, and
        // a call that never returns one stays visibly pending, which is true.
        if (!block || block.kind === "tool" || !block.open) return [];
        block.open = false;
        return [
          block.kind === "text"
            ? { type: "text-end", id: block.id }
            : { type: "reasoning-end", id: block.id },
        ];
      }

      case "system":
        // Dropped, as before this refactor. The union keeps them so the server
        // can log an unrecognized CLI frame; none of them changes what a turn
        // means, and every one of them would be a part in the transcript.
        return [];

      case "ping":
        // Transient, so it reaches `onData` and never enters message history —
        // a keep-alive that accumulated parts would be a memory leak that also
        // renders.
        return [{ type: "data-ping", data: { at: now() }, transient: true }];

      case "error": {
        if (event.scope === "aborted") sawAbort = true;
        // A data part rather than the SDK's `error` chunk, which is a bare
        // string: the scope is what tells a spawn failure from a timeout from a
        // user abort, and the UI renders those three differently. No `id`, so
        // successive failures accumulate instead of overwriting each other.
        return [{ type: "data-failure", data: { scope: event.scope, message: event.message } }];
      }

      case "turn_end": {
        const status: TurnStatus = event.ok ? "done" : sawAbort ? "aborted" : "error";
        const chunks: SealUIMessageChunk[] = [];

        // Last chance for a result whose call was announced but whose input
        // never arrived — the aggregated frame is the only source of a parsed
        // input, and a turn that died before it still knows what the tool
        // returned. Safe here because no further chunk can overwrite the output.
        for (const [toolId, parked] of pendingResults) {
          const ordinal = ordinalByToolId.get(toolId);
          const block = ordinal === undefined ? undefined : blocks.get(ordinal);
          if (block?.kind !== "tool" || !block.announced) continue;
          chunks.push(resultChunk(block.toolCallId, parked));
        }

        // Whatever is left belongs to a call the client never saw. Emitting one
        // throws in `processUIMessageStream` and takes the whole turn down; the
        // cost of dropping it is one missing output on a transcript that is
        // already malformed.
        pendingResults.clear();

        // Close anything the CLI never stopped, for the same reason `foldEvents`
        // marks every block done here: a part left in `state: "streaming"` spins
        // forever, and the persisted message would record the turn as still
        // running.
        for (const block of blocks.values()) {
          if (block.kind === "tool" || !block.open) continue;
          block.open = false;
          chunks.push(
            block.kind === "text"
              ? { type: "text-end", id: block.id }
              : { type: "reasoning-end", id: block.id },
          );
        }

        // Metadata merges into what `start` set, so `agent` and `sessionId`
        // survive without being repeated.
        chunks.push({
          type: "message-metadata",
          messageMetadata: { costUsd: event.costUsd, durationMs: event.durationMs, status },
        });

        chunks.push({ type: "finish", finishReason: finishReasonFor(status) });

        return chunks;
      }
    }
  }

  return { push };
}

function resultChunk(toolCallId: string, result: ParkedResult): SealUIMessageChunk {
  return result.isError
    ? { type: "tool-output-error", toolCallId, errorText: result.content, dynamic: true }
    : { type: "tool-output-available", toolCallId, output: result.content, dynamic: true };
}

/**
 * The SDK's `FinishReason` has no member for "the user stopped it", so an abort
 * maps to `other` rather than `error`: it is not a failure, and reporting it as
 * one would put a turn the user cancelled on the same footing as a CLI crash.
 */
function finishReasonFor(status: TurnStatus): "stop" | "error" | "other" {
  switch (status) {
    case "done":
      return "stop";
    case "error":
      return "error";
    default:
      return "other";
  }
}
