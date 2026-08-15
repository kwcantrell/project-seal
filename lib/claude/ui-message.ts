import type { UIMessage } from "ai";

import type { ChatAgent } from "@/lib/claude/agents";
import type { ErrorScope, TurnStatus } from "@/lib/claude/events";

/**
 * The typed `UIMessage` this app streams, stores and renders.
 *
 * Like `events.ts`, this is a module **both sides run**: no `server-only`, no
 * `node:` imports. It is the contract between the mapper that writes chunks
 * (`ui-stream.ts`), the store that persists them (`lib/chat/store.ts`) and the
 * components that render them (`turn-view.tsx`). One definition means those
 * three cannot drift into disagreeing about what a part means.
 *
 * `ChatEvent` is not replaced by this. It remains the internal protocol from the
 * bridge through `normalize.ts`, which is where the CLI's three ordering traps
 * are handled; this type describes only what survives the mapping out to the
 * client.
 *
 * The three things the AI SDK has no native slot for, and where each one went:
 *
 *   - **Subagent attribution** rides on `providerMetadata.seal.nested` for text
 *     and reasoning, and on `toolMetadata.nested` for tools. Both are set on the
 *     block's *start* chunk and are carried onto the accumulated part, so no
 *     extra parts are needed and ordering cannot separate a marker from the
 *     thing it marks. (`TextUIPart` has no `id`, so an id-keyed side-channel was
 *     not available for text.)
 *   - **The thinking token estimate** is a `data-thinking` part whose `id` is the
 *     reasoning part's id. Data parts reconcile by id, so the running count
 *     updates in place rather than appending one part per delta.
 *   - **Cost and duration** are message metadata, set on the terminal chunk.
 */

/** Namespace for this app's `providerMetadata`, kept off any provider's key. */
export const SEAL_METADATA_KEY = "seal";

export type SealMessageMetadata = {
  /**
   * Which agent answered. Recorded per message rather than read from the
   * composer, because the Debug toggle is sticky: scrolling back through a
   * conversation, "who said this" is not answerable from the current toggle.
   */
  agent?: ChatAgent;
  /** Derived server-side; useful for correlating a message with a transcript. */
  sessionId?: string;
  /** Null when the CLI reported no result frame. */
  costUsd?: number | null;
  durationMs?: number | null;
  /**
   * How the turn ended. `streaming` is never persisted — a stored message with
   * that status means the server died mid-turn, which is worth being able to
   * see rather than papering over.
   */
  status?: TurnStatus;
};

export type SealDataParts = {
  /**
   * Running token estimate for the reasoning part with the same `id`.
   *
   * The CLI forwards no reasoning text for any model it currently exposes — the
   * deltas are empty and the aggregated block carries only a signature — so this
   * count is the only honest progress signal the UI has while a model thinks.
   */
  thinking: { tokens: number };
  /**
   * A turn error, with the scope the protocol assigned it. Distinct from the
   * SDK's own `error` chunk, which is a bare string and would lose the scope
   * that tells a spawn failure from a timeout from a CLI crash.
   */
  failure: { scope: ErrorScope; message: string };
  /**
   * Keep-alive. Written `transient: true`, so it reaches `onData` and never
   * enters message history; it exists to keep bytes moving past intermediaries
   * that reap an idle connection mid-tool-call.
   */
  ping: { at: number };
};

export type SealUIMessage = UIMessage<SealMessageMetadata, SealDataParts>;

/**
 * True when a part was produced by a **subagent** rather than the agent the user
 * is talking to.
 *
 * Measured, not assumed: a delegated turn emits the subagent's blocks as
 * aggregated frames carrying `parent_tool_use_id`, and never as stream events.
 * Without this the hand-off renders as the top-level agent running twenty tools
 * and then repeating itself.
 */
export function isNestedPart(part: SealUIMessage["parts"][number]): boolean {
  if (part.type === "dynamic-tool") {
    return part.toolMetadata?.nested === true;
  }

  if (part.type === "text" || part.type === "reasoning") {
    const seal = part.providerMetadata?.[SEAL_METADATA_KEY];
    return seal?.nested === true;
  }

  return false;
}

/** The `providerMetadata` to stamp on a nested text or reasoning block. */
export function nestedProviderMetadata(nested: boolean) {
  return nested ? { [SEAL_METADATA_KEY]: { nested: true } } : undefined;
}
