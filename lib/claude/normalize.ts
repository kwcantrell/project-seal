import "server-only";

import type { BlockKind, ChatEvent } from "@/lib/claude/events";

/**
 * Translates raw Claude CLI frames into the closed `ChatEvent` protocol.
 *
 * This is the seam that keeps a CLI upgrade from breaking the UI. The CLI's
 * NDJSON schema is open — it grows frame types (`rate_limit_event`,
 * `system/thinking_tokens`) without notice — so nothing here may assume a shape
 * it has not checked, and anything unrecognized collapses to a `system` event
 * rather than throwing.
 *
 * Stateful, one instance per turn, because three properties of the CLI's output
 * cannot be handled by a stateless mapping. Each is a real trap:
 *
 *   1. `index` on a streaming event is per *message*, not per turn. One turn
 *      contains several assistant messages, so index 0 in the second message is
 *      a different block from index 0 in the first. Keying UI state on the raw
 *      index makes the second message's text append to the first message's
 *      block — the subtlest available rendering bug. The fix is a monotonic
 *      ordinal plus a map cleared on every `message_start`.
 *
 *   2. The aggregated `assistant` frame arrives *before* `content_block_stop`,
 *      repeats a `message.id` across frames, and contains the whole block.
 *      Confirmed against a live run. Treating it as authoritative for text
 *      would render every response twice, so the `stream_event` deltas are the
 *      sole source of text and thinking; the aggregated frame is used only for
 *      a tool call's fully-parsed input, which partial JSON cannot provide.
 *
 *   3. A `tool_result` can be observed before the `tool_use` it belongs to has
 *      been folded. That one is handled downstream — `foldEvents` parks
 *      unmatched results — but it is the reason the event carries the tool-use
 *      id rather than a block ordinal.
 *
 * `seq` is not assigned here. `turn.ts` stamps every event from one counter,
 * including the ones this normalizer never sees (`turn_start`, `ping`,
 * `error`), which is the only way "monotonic with no gaps" stays true.
 */

/** A `ChatEvent` before `turn.ts` stamps it. Distributes over the union. */
export type Unsequenced<T> = T extends unknown ? Omit<T, "seq"> : never;
export type RawChatEvent = Unsequenced<ChatEvent>;

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asString = (value: unknown): string | null =>
  typeof value === "string" ? value : null;

export type Normalizer = {
  /** Maps one parsed CLI frame to zero or more protocol events. */
  push(frame: unknown): RawChatEvent[];
  /** Authoritative session id, taken from the `system/init` frame. */
  sessionId(): string | null;
  /** From `result`; null until the turn ends. */
  cost(): number | null;
  duration(): number | null;
  /** `apiKeySource` from init — "none" is what proves subscription billing. */
  apiKeySource(): string | null;
  /** True once a `result` frame has been seen. */
  finished(): boolean;
  resultOk(): boolean;
  resultSubtype(): string;
};

export function createNormalizer(): Normalizer {
  /** Monotonic across the whole turn. This is what the UI keys blocks on. */
  let blockOrdinal = 0;

  /** Per-message. Cleared on `message_start` — see trap 1. */
  let indexToOrdinal = new Map<number, number>();

  /** Set by `content_block_start`, read when the aggregated frame arrives. */
  const ordinalByToolId = new Map<string, number>();

  /** Tool ids whose fully-parsed input has already been emitted. */
  const inputEmitted = new Set<string>();

  /**
   * The thinking block currently open, if any.
   *
   * The CLI reports thinking progress out-of-band, as `system/thinking_tokens`
   * frames that carry no index and no block reference — so the only way to
   * attach them to the block they describe is to remember which one is open.
   */
  let openThinking: number | null = null;

  let sessionId: string | null = null;
  let apiKeySource: string | null = null;
  let cost: number | null = null;
  let duration: number | null = null;
  let finished = false;
  let resultOk = false;
  let resultSubtype = "";

  function ordinalFor(index: number): number {
    const existing = indexToOrdinal.get(index);
    if (existing !== undefined) return existing;
    const ordinal = blockOrdinal++;
    indexToOrdinal.set(index, ordinal);
    return ordinal;
  }

  function push(frame: unknown): RawChatEvent[] {
    if (!isObject(frame)) return [];

    // `type` is not reliably the first key in the CLI's output, so nothing here
    // may depend on key order — read the field.
    const type = asString(frame.type);
    if (!type) return [];

    switch (type) {
      case "stream_event":
        return streamEvent(frame.event);

      // `parent_tool_use_id` is set on every frame a SUBAGENT produced, and
      // null on the agent the user is talking to. Measured on a real delegated
      // turn: the subagent's work arrives only as aggregated assistant/user
      // frames — it never streams — so this is the only signal that nineteen
      // tool calls belong to a hand-off rather than to the main thread.
      //
      // Compared against null, not "": `asString` returns null for a missing or
      // non-string field, so `!== ""` was true for both a real id and no id at
      // all, and marked every frame nested.
      case "assistant":
        return assistantFrame(frame.message, asString(frame.parent_tool_use_id) !== null);

      case "user":
        return userFrame(frame.message);

      case "system":
        return systemFrame(frame);

      case "result":
        return resultFrame(frame);

      default:
        // rate_limit_event today, something else after the next CLI release.
        // Forwarded rather than dropped so it is visible in the client console
        // without a server redeploy.
        return [{ type: "system", subtype: type, data: frame }];
    }
  }

  function streamEvent(event: unknown): RawChatEvent[] {
    if (!isObject(event)) return [];
    const kind = asString(event.type);

    switch (kind) {
      case "message_start":
        // The line that makes trap 1 harmless. A fresh map, not a cleared one:
        // any block ordinal already handed out stays valid for events still in
        // flight, while new indices get new ordinals.
        indexToOrdinal = new Map();
        return [];

      case "content_block_start":
        return blockStart(event);

      case "content_block_delta":
        return blockDelta(event);

      case "content_block_stop": {
        const index = event.index;
        if (typeof index !== "number") return [];
        const ordinal = indexToOrdinal.get(index);
        if (ordinal === openThinking) openThinking = null;
        // No mapping means no block was ever opened for this index; emitting a
        // stop for a block the client does not have would create a phantom.
        return ordinal === undefined ? [] : [{ type: "block_stop", block: ordinal }];
      }

      // message_delta carries stop_reason and token usage; message_stop carries
      // nothing. Neither changes what a transcript means, and the per-turn
      // totals in the `result` frame are the numbers actually shown.
      default:
        return [];
    }
  }

  function blockStart(event: Json): RawChatEvent[] {
    const index = event.index;
    if (typeof index !== "number") return [];

    const block = event.content_block;
    if (!isObject(block)) return [];

    const kind = blockKind(asString(block.type));
    if (!kind) return [];

    const ordinal = ordinalFor(index);
    const events: RawChatEvent[] = [{ type: "block_start", block: ordinal, kind }];

    if (kind === "thinking") openThinking = ordinal;

    if (kind === "tool_use") {
      const id = asString(block.id);
      const name = asString(block.name);
      if (id && name) {
        ordinalByToolId.set(id, ordinal);
        // The id and name are known here, before a single byte of input has
        // streamed. Emitting now is what lets the UI say "Write" immediately
        // instead of showing an anonymous card for the length of the call.
        // `input` is deliberately null: the real value arrives with the
        // aggregated frame, and `{}` would be a lie the UI would render.
        events.push({ type: "tool_use", block: ordinal, id, name, input: null });
      }
    }

    return events;
  }

  function blockDelta(event: Json): RawChatEvent[] {
    const index = event.index;
    if (typeof index !== "number") return [];

    const delta = event.delta;
    if (!isObject(delta)) return [];

    const ordinal = ordinalFor(index);

    switch (asString(delta.type)) {
      case "text_delta": {
        const text = asString(delta.text);
        return text === null ? [] : [{ type: "text_delta", block: ordinal, text }];
      }

      case "thinking_delta": {
        // Observed empty on every model this CLI exposes — the reasoning text
        // is not forwarded, only signed. Kept anyway so that a model which does
        // stream it renders without a code change.
        const thinking = asString(delta.thinking);
        return thinking === null
          ? []
          : [{ type: "thinking_delta", block: ordinal, thinking, tokens: null }];
      }

      case "input_json_delta": {
        const partialJson = asString(delta.partial_json);
        return partialJson === null
          ? []
          : [{ type: "tool_input_delta", block: ordinal, partialJson }];
      }

      // signature_delta is the cryptographic signature over a thinking block.
      // It is not text, must never be concatenated into one, and has nothing to
      // show a user.
      default:
        return [];
    }
  }

  /**
   * The aggregated frame. Used for exactly one thing: a tool call's parsed
   * input. See trap 2 for why text and thinking are ignored here.
   */
  function assistantFrame(message: unknown, nested = false): RawChatEvent[] {
    if (!isObject(message)) return [];
    const content = message.content;
    if (!Array.isArray(content)) return [];

    const events: RawChatEvent[] = [];

    for (const block of content) {
      if (!isObject(block)) continue;
      if (asString(block.type) !== "tool_use") continue;

      const id = asString(block.id);
      const name = asString(block.name);
      if (!id || !name) continue;

      // Dedupe on the tool-use id, not on message.id — the CLI repeats a
      // message id across frames, so message id is not an identity.
      if (inputEmitted.has(id)) continue;
      inputEmitted.add(id);

      let ordinal = ordinalByToolId.get(id);
      if (ordinal === undefined) {
        // No streaming block opened for this call. Happens for tool use inside
        // a sub-agent, whose frames arrive aggregated only. Synthesize a
        // complete block so the call is still visible rather than silently
        // missing from the transcript — carrying `nested` so the UI can say
        // whose call it was instead of crediting it to the main agent.
        ordinal = blockOrdinal++;
        ordinalByToolId.set(id, ordinal);
        events.push({ type: "block_start", block: ordinal, kind: "tool_use", nested });
        events.push({ type: "tool_use", block: ordinal, id, name, input: block.input ?? null });
        events.push({ type: "block_stop", block: ordinal });
        continue;
      }

      events.push({
        type: "tool_use",
        block: ordinal,
        id,
        name,
        input: block.input ?? null,
      });
    }

    return events;
  }

  /** Tool results come back as a synthetic `user` turn. */
  function userFrame(message: unknown): RawChatEvent[] {
    if (!isObject(message)) return [];
    const content = message.content;
    if (!Array.isArray(content)) return [];

    const events: RawChatEvent[] = [];

    for (const block of content) {
      if (!isObject(block)) continue;
      if (asString(block.type) !== "tool_result") continue;

      const toolUseId = asString(block.tool_use_id);
      if (!toolUseId) continue;

      events.push({
        type: "tool_result",
        toolUseId,
        // Observed as null on success rather than false, so this coerces
        // instead of reading the field directly.
        isError: block.is_error === true,
        content: flattenResult(block.content),
      });
    }

    return events;
  }

  function systemFrame(frame: Json): RawChatEvent[] {
    const subtype = asString(frame.subtype) ?? "unknown";

    if (subtype === "init") {
      // Authoritative even on the first turn: the CLI may not honour the
      // requested --session-id, and resuming the wrong id starts a new
      // conversation with no error.
      sessionId = asString(frame.session_id) ?? sessionId;
      apiKeySource = asString(frame.apiKeySource);
    }

    if (subtype === "thinking_tokens" && openThinking !== null) {
      const tokens = frame.estimated_tokens;
      if (typeof tokens === "number") {
        // The only visible signal that the model is thinking. Without it the UI
        // shows an empty panel for however long the reasoning takes, which
        // reads as a hang.
        return [
          { type: "thinking_delta", block: openThinking, thinking: "", tokens },
          { type: "system", subtype, data: frame },
        ];
      }
    }

    return [{ type: "system", subtype, data: frame }];
  }

  function resultFrame(frame: Json): RawChatEvent[] {
    finished = true;
    resultSubtype = asString(frame.subtype) ?? "unknown";
    resultOk = frame.is_error !== true && resultSubtype === "success";

    cost = typeof frame.total_cost_usd === "number" ? frame.total_cost_usd : null;
    duration = typeof frame.duration_ms === "number" ? frame.duration_ms : null;
    sessionId = asString(frame.session_id) ?? sessionId;

    // No turn_end here. turn.ts owns the terminal event so that there is
    // exactly one on every path — including the paths where no result frame
    // ever arrives, which is every failure worth reporting.
    return [];
  }

  return {
    push,
    sessionId: () => sessionId,
    cost: () => cost,
    duration: () => duration,
    apiKeySource: () => apiKeySource,
    finished: () => finished,
    resultOk: () => resultOk,
    resultSubtype: () => resultSubtype,
  };
}

function blockKind(type: string | null): BlockKind | null {
  switch (type) {
    case "text":
      return "text";
    case "thinking":
      return "thinking";
    case "redacted_thinking":
      return "redacted_thinking";
    case "tool_use":
      return "tool_use";
    default:
      return null;
  }
}

/**
 * A tool result's `content` is a string for most tools and an array of content
 * blocks for the ones that return images or structured output. Both are
 * flattened to text here so the client has one shape to render.
 */
function flattenResult(content: unknown): string {
  if (typeof content === "string") return content;

  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!isObject(part)) return "";
        const text = asString(part.text);
        if (text !== null) return text;
        const type = asString(part.type);
        return type ? `[${type}]` : "";
      })
      .filter(Boolean)
      .join("\n");
  }

  if (content === null || content === undefined) return "";
  return JSON.stringify(content);
}
