import "server-only";

import { randomUUID } from "node:crypto";

import type { ChatAgent } from "@/lib/claude/agents";
import { currentLiveTurn, type Slot } from "@/lib/claude/registry";
import { runTurn } from "@/lib/claude/turn";
import { createUIMapper, type SealUIMessageChunk } from "@/lib/claude/ui-stream";

/**
 * Owns a turn's lifetime, detached from the request that started it.
 *
 * This replaces `stream.ts`, and it inverts the single most load-bearing
 * property that file had. There, the browser drove everything: the response
 * pulled the generator, the generator pulled the bridge, the bridge pulled the
 * CLI's stdout, and a disconnect ran the whole chain in reverse and killed the
 * process group. That equivalence — *socket closed means turn over* — is
 * exactly what makes a page reload lose a running turn, so it has to go.
 *
 * Here the turn runs in a floating task that no request is attached to, and a
 * subscriber is a *view* of it. Disconnecting unsubscribes and nothing more. A
 * turn may now end in only four ways, and the list is exhaustive on purpose:
 *
 *   1. `runTurn` yields its `turn_end` — the normal path, including all of its
 *      own in-band failures;
 *   2. `kill()`, from the stop endpoint or the stale-slot reclaim;
 *   3. `turn.ts`'s idle (5 min) and total (30 min) timers, which are unchanged
 *      and are now the only thing bounding a turn nobody is watching;
 *   4. the registry's shutdown reaper.
 *
 * **What this costs, stated plainly.** `turn.ts` still has its HIGH_WATER /
 * LOW_WATER park, but nothing downstream can engage it any more: a turn that
 * must survive an absent reader cannot also be flow-controlled by one. The
 * queue there now drains as fast as the mapper runs, so the pause that used to
 * reach `child.stdout` never happens. What replaces it is entirely
 * byte-counting: `turn.ts`'s 32 MB per turn and 8 MB per line still abort the
 * bridge fetch, and `MAX_BUFFERED_CHUNKS` below bounds what this file retains.
 * A turn is therefore bounded by size and by time, never by consumer speed.
 *
 * **No Redis, and not for want of reading the docs.** The SDK's resumable-stream
 * recipe (`docs/04-ai-sdk-ui/03-chatbot-resume-streams.mdx`) is a pub/sub
 * design because the POST and the reconnecting GET can land on different
 * instances. This app runs one worker at global concurrency 1 — see
 * `registry.ts` for why the 1 is a correctness requirement and not a resource
 * policy — so both requests are guaranteed to reach the same process, and the
 * live turn is a single in-process object. The docs' other conclusion does
 * carry over verbatim and is implemented here: a client-side abort is a
 * disconnect, and stopping needs its own endpoint.
 *
 * One thing that is *not* a safety net: cancelling the stream the route builds
 * would not have reached us anyway. `createUIMessageStream` (verified in
 * `node_modules/ai/src/ui-message-stream/create-ui-message-stream.ts` at 7.0.65)
 * constructs its `ReadableStream` with a `start` handler and no `cancel`, and
 * `merge` drains what it is given in a detached promise. So even a route that
 * wanted request-coupled cancellation could not have it through that path.
 */

/**
 * How many chunks are kept for replay.
 *
 * Sized against measured shape rather than taste: `events.ts` records that a
 * streamed turn is roughly 3,600 events, and the mapper emits on the order of
 * one chunk per event, so this is ~14x a normal turn. The payload is bounded
 * independently — `turn.ts` aborts the bridge fetch past 32 MB of output — so
 * what this number actually caps is per-chunk object overhead, a few hundred
 * bytes apiece, or roughly 10 MB on top of the 32 MB ceiling.
 *
 * **On overflow the buffer freezes; it does not evict.** Dropping the oldest
 * chunks is the usual ring-buffer answer and it is wrong here: a transcript
 * with its head removed is not a shorter transcript, it is a different
 * conversation, and `processUIMessageStream` would reject the remains outright
 * the first time a delta arrived for a part whose `text-start` had been
 * evicted. Silently dropping the newest is worse still — the client would never
 * see the terminal chunk and would spin forever. So: everything up to the cap
 * is kept, one `data-failure` marker records that replay is incomplete, live
 * subscribers keep receiving everything, and the chunks from `turn_end` are
 * appended regardless of the freeze so a reconnecting client always reaches an
 * end. `onEnd` is handed the same truncated buffer, so what is persisted and
 * what a reload replays cannot disagree.
 */
const MAX_BUFFERED_CHUNKS = 50_000;

export type LiveTurn = {
  turnId: string;
  chatId: string;
  userId: string;
  startedAt: number;
  /**
   * The assistant message this turn produces. Minted here so the live stream,
   * the stored row and the client all name it the same thing — see the
   * `messageId` option on `createUIMapper`.
   */
  messageId: string;
  /** Replays everything buffered so far, then follows live. */
  subscribe(): ReadableStream<SealUIMessageChunk>;
  /**
   * True once the turn has ended *and* `onEnd` has had its chance to store the
   * message, which is the moment this object stops being worth reattaching to.
   *
   * The distinction matters because the registry deliberately keeps a finished
   * turn reachable (see `RegistryState.live`), and "reachable" was being read as
   * "resumable": `useChat({ resume: true })` reconnects on every mount, so a
   * turn that answers a reconnect forever replays a finished answer on every
   * page load, on top of the copy the page already loaded from the store. The
   * window that keeps is only the one between `turn_end` and the write, and this
   * is where that window closes.
   */
  settled(): boolean;
  /** Explicit stop: kills the process group. Idempotent. */
  kill(): void;
};

/** One attached reader. Both methods are safe to call after it has gone away. */
type Subscriber = {
  send(chunk: SealUIMessageChunk): void;
  finish(): void;
};

/** Starts the turn detached from any request. Returns once it is running. */
export function startLiveTurn(options: {
  chatId: string;
  userId: string;
  agent: ChatAgent;
  sessionId: string;
  prompt: string;
  resume: boolean;
  slot: Slot;
  onEnd: (messageChunks: SealUIMessageChunk[]) => Promise<void> | void;
}): LiveTurn {
  const { slot } = options;
  const turnId = slot.turnId;
  const startedAt = Date.now();

  // Separate from `turnId`, which identifies the *run* — the slot, the kill
  // handle, the log lines. This identifies the answer, and it is the value that
  // ends up as a primary key in `messages`.
  const messageId = randomUUID();

  const buffer: SealUIMessageChunk[] = [];
  const subscribers = new Set<Subscriber>();

  let buffering = true;
  let ended = false;
  let settled = false;
  let sawTerminal = false;

  /** Set by `kill()` before the fetch exists; see `detachedSlot.attach`. */
  let stopped = false;
  let abortTurn: (() => void) | null = null;

  /**
   * `fromTurnEnd` is the freeze exemption, not a description of the chunk. The
   * mapper answers `turn_end` with several chunks — closing every block the CLI
   * left open, then `message-metadata`, then `finish` — and all of them have to
   * survive truncation together, because a client that gets `finish` without the
   * `text-end` before it renders a part stuck in `state: "streaming"`.
   */
  const record = (chunk: SealUIMessageChunk, fromTurnEnd: boolean) => {
    if (fromTurnEnd) {
      buffer.push(chunk);
      return;
    }
    if (!buffering) return;
    if (buffer.length < MAX_BUFFERED_CHUNKS) {
      buffer.push(chunk);
      return;
    }

    buffering = false;
    console.warn(
      `[chat] turn ${turnId} passed ${MAX_BUFFERED_CHUNKS} chunks; replay truncated`,
    );
    buffer.push({
      type: "data-failure",
      data: {
        scope: "limit",
        message: "This turn is too long to replay in full. Live output continues below.",
      },
    });
  };

  const publish = (chunk: SealUIMessageChunk, fromTurnEnd: boolean) => {
    record(chunk, fromTurnEnd);
    if (chunk.type === "finish") sawTerminal = true;
    // A copy: `send` drops a broken subscriber, which mutates the set.
    for (const subscriber of [...subscribers]) subscriber.send(chunk);
  };

  const turn: LiveTurn = {
    turnId,
    chatId: options.chatId,
    userId: options.userId,
    startedAt,
    messageId,

    settled: () => settled,

    subscribe() {
      let subscriber: Subscriber | null = null;

      return new ReadableStream<SealUIMessageChunk>({
        /**
         * Replay and registration have to be one indivisible step, or a chunk
         * published between them is lost from a transcript that looks complete.
         * They are: `start` is called synchronously from the constructor, and
         * nothing below awaits, so no `publish` can interleave.
         *
         * There is deliberately no `pull`. A pull-driven subscriber would
         * reintroduce exactly the coupling this file exists to remove — a
         * browser that stopped reading would stop the pump for everyone. Chunks
         * are pushed instead, and a reader that falls behind grows its own
         * stream queue, which is bounded by `MAX_BUFFERED_CHUNKS` for the same
         * reason the replay buffer is.
         */
        start(controller) {
          let open = true;

          const self: Subscriber = {
            send(chunk) {
              if (!open) return;
              try {
                controller.enqueue(chunk);
              } catch (cause) {
                // Enqueueing onto a closed or errored controller throws, and
                // that throw would surface inside a stream callback. One
                // subscriber's failure is not the turn's.
                open = false;
                subscribers.delete(self);
                console.error(`[chat] dropped a subscriber to turn ${turnId}:`, cause);
              }
            },
            finish() {
              if (!open) return;
              open = false;
              subscribers.delete(self);
              try {
                controller.close();
              } catch {
                // Already closed by a cancel that raced us; nothing to do.
              }
            },
          };

          subscriber = self;

          for (const chunk of buffer) self.send(chunk);

          // A turn that already ended is still worth subscribing to: the reload
          // that arrives a moment after `turn_end` gets the whole transcript
          // from memory rather than racing `onEnd`'s write to the store.
          if (ended) self.finish();
          else subscribers.add(self);
        },

        /**
         * Fires when the client disconnects — and unsubscribes, nothing else.
         *
         * This is the inversion. `stream.ts`'s `cancel` returned the iterator,
         * which ran `runTurn`'s `finally`, which killed the process group; that
         * was correct while the socket *was* the turn's lifetime and is the bug
         * now. Closing a tab, navigating away, or `useChat`'s `stop()` all land
         * here, and none of them may end an agent's work. Stopping is a request
         * to the stop endpoint, which calls `kill()`.
         *
         * The other half of `stream.ts`'s comment does not carry over: it also
         * released the slot here, because a cancel before the first `pull()`
         * left a generator that had never started and would never run its
         * `finally`, stranding the slot until restart. The pump below starts the
         * generator immediately and independently of any reader, so that window
         * cannot exist — and releasing here would now be actively wrong, since
         * the turn it belongs to is still running.
         */
        cancel() {
          subscriber?.finish();
        },
      });
    },

    kill() {
      if (stopped) return;
      stopped = true;
      // Aborting `runTurn`'s controller closes the socket to the bridge, which
      // is what kills the CLI's process group inside the container. The turn
      // still ends through its own `finally` and still yields exactly one
      // `turn_end`, so nothing here synthesizes a terminal chunk.
      if (!abortTurn) return; // `attach` will fire it the moment it exists
      try {
        abortTurn();
      } catch (cause) {
        console.error(`[chat] failed to kill turn ${turnId}:`, cause);
      }
    },
  };

  /**
   * What `runTurn` gets instead of the registry's slot.
   *
   * Only `attach` does anything extra, and it closes a window `stream.ts` never
   * had to think about: the registry's kill handle does not exist until
   * `runTurn` reaches its `fetch`, and a stop endpoint hit in that gap used to
   * find nothing to kill and return as if it had worked. Remembering the
   * request and firing it on arrival makes `kill()` safe from the first tick.
   * The handle is still forwarded to the real slot unchanged, because the
   * shutdown reaper needs a *synchronous* one and takes it from there.
   */
  const detachedSlot: Slot = {
    turnId,
    attach(kill) {
      abortTurn = kill;
      slot.attach(kill);
      if (stopped) kill();
    },
    attachLive(live) {
      slot.attachLive(live);
    },
    release() {
      slot.release();
    },
  };

  slot.attachLive(turn);

  /**
   * The pump. Floating on purpose: no request awaits it, and it must run to
   * completion whether or not anyone is subscribed.
   */
  const pump = (async () => {
    try {
      const mapper = createUIMapper({
        agent: options.agent,
        sessionId: options.sessionId,
        messageId,
      });

      for await (const event of runTurn({
        prompt: options.prompt,
        sessionId: options.sessionId,
        resume: options.resume,
        agent: options.agent,
        userId: options.userId,
        slot: detachedSlot,
      })) {
        const fromTurnEnd = event.type === "turn_end";

        let chunks: SealUIMessageChunk[];
        try {
          chunks = mapper.push(event);
        } catch (cause) {
          // The mapper is not a sink and cannot be shrugged off the way
          // `teeEvents` shrugs one off — nothing else can produce chunks for
          // this event. Skipping it keeps the rest of the turn flowing, and the
          // `finally` guarantees an end regardless of what was lost.
          console.error(`[chat] ui mapper threw on turn ${turnId}:`, cause);
          continue;
        }

        for (const chunk of chunks) publish(chunk, fromTurnEnd);
      }
    } catch (cause) {
      // `runTurn` contracts not to throw — its failures are events. Reaching
      // here means something outside that contract broke, and the honest answer
      // is a terminal chunk rather than a stream that simply stops.
      console.error(`[chat] live turn ${turnId} failed:`, cause);
    } finally {
      // The invariant every subscriber depends on: the buffer ends with a
      // `finish`. A stream that closes without one is how the client detects a
      // dropped connection, so an ending that skipped it — a mapper that threw
      // on `turn_end`, a generator that returned early — would leave both the
      // live UI and every later replay spinning on it forever.
      if (!sawTerminal) {
        publish(
          {
            type: "data-failure",
            data: { scope: "protocol", message: "The turn ended without a result." },
          },
          true,
        );
        publish({ type: "message-metadata", messageMetadata: { status: "error" } }, true);
        publish({ type: "finish", finishReason: "error" }, true);
      }

      ended = true;

      // `runTurn`'s own `finally` has already done this on every path it owns.
      // Repeating it costs nothing — `release()` is idempotent and compares
      // identity before clearing, so a late call cannot free a newer turn's slot
      // — and it covers the one path `runTurn` does not own: a throw before the
      // generator was ever iterated, which would otherwise strand the slot the
      // route claimed and 409 every request until restart.
      slot.release();

      // Readers are released before `onEnd` runs, deliberately. Persistence can
      // take as long as it takes without holding a browser's connection open,
      // and a throwing `onEnd` reaches closed streams that it cannot corrupt —
      // the same rule `teeEvents` states for sinks, arranged so it cannot be
      // broken rather than merely documented.
      for (const subscriber of [...subscribers]) subscriber.finish();

      try {
        await options.onEnd(buffer.slice());
      } catch (cause) {
        console.error(`[chat] onEnd threw for turn ${turnId}:`, cause);
      } finally {
        // Set even when `onEnd` failed, and that is the deliberate half. A
        // reconnect answered by this turn is only useful while the store does
        // not yet have the message; if the write threw, replaying it once more
        // on the next page load does not put it in the store either, and the
        // alternative — staying resumable — is a finished turn that replays on
        // every load until the server restarts.
        settled = true;
      }
    }
  })();

  // Nothing awaits the pump, so an escaped rejection would be an unhandled one
  // — fatal to the worker under Node's default policy, which would take every
  // other turn's server down with it.
  pump.catch((cause) => {
    console.error(`[chat] live turn ${turnId} pump escaped:`, cause);
  });

  return turn;
}

/**
 * The live turn for this chat, if one belongs to this user and is still worth
 * attaching to.
 *
 * Three checks, and the first is not authorization: the registry keeps the last
 * turn reachable past its end on purpose, so "there is a turn for this chat" is
 * not the same question as "there is something to resume". `settled()` is the
 * second one, and answering it here rather than in the route is what keeps the
 * stop endpoint and the resume endpoint agreeing about when a turn is over.
 *
 * The other two are authorization, not lookup hygiene. A reconnecting GET carries
 * a chat id the client chose, and the turn behind it streams whatever the agent
 * read — the same exposure `session.ts` exists to prevent on the resume path.
 * Matching the chat id alone would let any allowlisted user attach to anyone
 * else's running turn by guessing one id.
 *
 * At most one turn is ever live, so this is a match rather than a search.
 */
export function getLiveTurn(chatId: string, userId: string): LiveTurn | null {
  const live = currentLiveTurn();
  if (!live) return null;
  if (live.settled()) return null;
  if (live.chatId !== chatId || live.userId !== userId) return null;
  return live;
}
