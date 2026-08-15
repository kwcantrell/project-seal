import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatEvent } from "@/lib/claude/events";
import { getLiveTurn, startLiveTurn, type LiveTurn } from "@/lib/claude/live-turn";
import { acquireSlot, currentLiveTurn, currentTurn, type Slot } from "@/lib/claude/registry";
import type { SealUIMessageChunk } from "@/lib/claude/ui-stream";

/**
 * The concurrency slot must survive every way a turn can end — and now that a
 * turn outlives its request, there are more of them and the one that used to be
 * an ending is not one any more.
 *
 * What this file is really defending is a pair of opposites that are one line
 * apart in the implementation: a **disconnect** must leave the turn running,
 * and a **stop** must not. Before the detached pump both went through the same
 * `cancel()`, so getting one right meant getting the other wrong; the tests
 * below pin each independently, because neither is reachable by clicking.
 *
 * Registry state lives on `globalThis`, so it is shared by every test in this
 * process. Each test releases what it takes.
 */

const REGISTRY_KEY = Symbol.for("project-seal.chat.registry");

/**
 * The turn driver, swapped out wholesale.
 *
 * A real `runTurn` needs a bridge, and the behaviour under test is entirely
 * about lifetime — who ends the turn, when, and how many times the slot comes
 * back. The stub keeps the parts of `runTurn`'s contract this file depends on
 * and nothing else: it attaches a kill handle, it answers an abort with exactly
 * one `turn_end`, and it releases the slot in a `finally`.
 */
const control = vi.hoisted(() => ({
  run: null as null | ((options: { slot: Slot }) => AsyncGenerator<ChatEvent>),
}));

vi.mock("@/lib/claude/turn", () => ({
  runTurn: (options: { slot: Slot }) => control.run!(options),
}));

/**
 * The mapper, stubbed rather than imported.
 *
 * Only one property of it matters here — that `turn_end` produces a `finish`,
 * which is the chunk `live-turn.ts` keys its terminal invariant on. Stubbing
 * keeps a test about slot lifetime from failing because the real mapper's
 * output for some unrelated event changed. `tests/replay.spec.ts` owns the
 * mapping itself.
 */
vi.mock("@/lib/claude/ui-stream", () => ({
  createUIMapper: (options: { agent: string; sessionId: string }) => ({
    push(event: ChatEvent): SealUIMessageChunk[] {
      switch (event.type) {
        case "turn_start":
          return [
            {
              type: "start",
              messageMetadata: { agent: options.agent, sessionId: options.sessionId },
            } as SealUIMessageChunk,
          ];
        case "text_delta":
          return [{ type: "text-delta", id: "text-0", delta: event.text }];
        case "turn_end":
          return [
            { type: "message-metadata", messageMetadata: { status: event.ok ? "done" : "error" } },
            { type: "finish", finishReason: event.ok ? "stop" : "error" },
          ];
        default:
          return [];
      }
    },
  }),
}));

/** Everything still running, so a failing test cannot leave a pump parked. */
const openScripts = new Set<{ abort(): void }>();

/**
 * The shutdown handlers, intercepted as they are registered.
 *
 * `process.emit("SIGTERM")` would run every other listener in this worker too,
 * vitest's included. Taking the handler instead tests the same function with
 * none of that — and stops each test's fresh registry from stacking three more
 * real listeners onto the process until Node warns about a leak.
 */
const reaperHandlers: Array<() => void> = [];

beforeEach(() => {
  reaperHandlers.length = 0;
  vi.spyOn(process, "once").mockImplementation(((event: string, handler: () => void) => {
    if (event === "exit" || event === "SIGTERM" || event === "SIGINT") {
      reaperHandlers.push(handler);
    }
    return process;
  }) as never);
});

function reap() {
  if (reaperHandlers.length === 0) throw new Error("the reaper was never installed");
  reaperHandlers[0]();
}

afterEach(() => {
  for (const script of openScripts) script.abort();
  openScripts.clear();

  vi.useRealTimers();
  vi.restoreAllMocks();
  control.run = null;

  // Reset the shared global outright. A slot left behind by a failing test
  // otherwise wedges every test after it — which is the production symptom in
  // miniature, and makes for thoroughly misleading output.
  delete (globalThis as Record<symbol, unknown>)[REGISTRY_KEY];
});

/* ------------------------------------------------------------------ */
/* fakes                                                              */
/* ------------------------------------------------------------------ */

/** Lets every queued microtask run, including the pump's next iteration. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

type Script = {
  /** Emits one event and waits for the pump to have published its chunks. */
  emit(event: Omit<ChatEvent, "seq">): Promise<void>;
  /** The same, in one wake — a flush per event is unusable at buffer scale. */
  emitAll(events: Array<Omit<ChatEvent, "seq">>): Promise<void>;
  /** Ends the turn the way a completed CLI run does. */
  finish(): Promise<void>;
  abort(): void;
  readonly started: boolean;
  readonly aborted: boolean;
};

/**
 * A stand-in for `runTurn` that ends only when told to.
 *
 * Mirrors the real generator's ordering, including the detail that matters: the
 * first `turn_start` is yielded *before* `slot.attach`, so there is a real
 * window in which nothing has a kill handle yet.
 */
function scriptTurn(options: { terminal?: boolean } = {}): Script {
  const queue: ChatEvent[] = [];
  // An index, not `shift()`. The buffer-overflow test queues 50,000 events in
  // one wake, and shifting them off the front is quadratic — 4.5 seconds of a
  // suite whose whole point is that it runs in milliseconds.
  let cursor = 0;
  let wake: (() => void) | null = null;
  let closed = false;
  let seq = 0;
  const state = { started: false, aborted: false };

  const nudge = () => {
    const resume = wake;
    wake = null;
    resume?.();
  };

  control.run = async function* (turnOptions: { slot: Slot }): AsyncGenerator<ChatEvent> {
    state.started = true;
    yield { type: "turn_start", seq: seq++, turnId: turnOptions.slot.turnId, sessionId: "s", at: 0 };

    turnOptions.slot.attach(() => {
      state.aborted = true;
      closed = true;
      nudge();
    });

    try {
      for (;;) {
        while (cursor < queue.length) yield queue[cursor++];
        if (closed) break;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }

      // Exactly one `turn_end` on every path, including the aborted one — the
      // contract `live-turn.ts` is allowed to rely on. `terminal: false` breaks
      // it deliberately, for the one test that checks what happens then.
      if (options.terminal !== false) {
        yield {
          type: "turn_end",
          seq: seq++,
          ok: !state.aborted,
          subtype: state.aborted ? "aborted" : "success",
          costUsd: null,
          durationMs: 1,
        };
      }
    } finally {
      turnOptions.slot.release();
    }
  };

  const script: Script = {
    async emit(event) {
      queue.push({ ...event, seq: seq++ } as ChatEvent);
      nudge();
      await flush();
    },
    async emitAll(events) {
      for (const event of events) queue.push({ ...event, seq: seq++ } as ChatEvent);
      nudge();
      await flush();
    },
    async finish() {
      closed = true;
      nudge();
      await flush();
    },
    abort() {
      closed = true;
      nudge();
    },
    get started() {
      return state.started;
    },
    get aborted() {
      return state.aborted;
    },
  };

  openScripts.add(script);
  return script;
}

/**
 * A slot that counts **effective** releases.
 *
 * Counting calls would measure the wrong thing: `runTurn`'s `finally` and the
 * pump's both call `release()`, deliberately and harmlessly, because it is
 * idempotent and identity-checked. What "exactly once" has to mean is that the
 * registry went from holding this turn to holding nothing exactly one time —
 * which is also what catches the opposite failure, a late release that frees
 * some newer turn's slot.
 */
function trackedSlot(turnId: string, userId: string) {
  const real = acquireSlot(turnId, userId);
  if (!real) throw new Error("expected the slot to be free");

  const stats = { releases: 0 };

  const slot: Slot = {
    turnId: real.turnId,
    attach: (kill) => real.attach(kill),
    attachLive: (turn) => real.attachLive(turn),
    release: () => {
      const heldBefore = currentTurn()?.turnId;
      real.release();
      if (heldBefore === turnId && currentTurn() === null) stats.releases++;
    },
  };

  return { slot, stats };
}

function start(overrides: Partial<Parameters<typeof startLiveTurn>[0]> = {}) {
  const script = scriptTurn();
  const { slot, stats } = trackedSlot("turn-1", "user-1");
  const ends: SealUIMessageChunk[][] = [];

  const turn = startLiveTurn({
    chatId: "chat-1",
    userId: "user-1",
    agent: "default",
    sessionId: "session-1",
    prompt: "hello",
    resume: false,
    slot,
    onEnd: (chunks) => {
      ends.push(chunks);
    },
    ...overrides,
  });

  return { turn, script, stats, ends };
}

async function readAll(stream: ReadableStream<SealUIMessageChunk>) {
  const chunks: SealUIMessageChunk[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return chunks;
    chunks.push(value);
  }
}

const deltas = (chunks: SealUIMessageChunk[]) =>
  chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.delta);

const text = (value: string) => ({ type: "text_delta", block: 0, text: value }) as const;

/* ------------------------------------------------------------------ */
/* tests                                                              */
/* ------------------------------------------------------------------ */

describe("a subscriber going away", () => {
  it("does not end the turn, and a later subscriber still gets the whole turn", async () => {
    const { turn, script, stats } = start();
    await flush();

    const reader = turn.subscribe().getReader();
    await script.emit(text("one"));
    await reader.read();

    // The disconnect. Under the old request-coupled stream this ran
    // `iterator.return()` and killed the process group.
    await reader.cancel();
    await flush();

    expect(script.aborted).toBe(false);
    expect(currentTurn()?.turnId).toBe("turn-1");
    expect(stats.releases).toBe(0);

    // The turn kept going with nobody attached at all.
    await script.emit(text("two"));

    const late = readAll(turn.subscribe());
    await script.emit(text("three"));
    await script.finish();

    // Replay covers what happened before the first subscriber, while it was
    // attached, while nobody was, and after the second one arrived.
    expect(deltas(await late)).toEqual(["one", "two", "three"]);
    expect(stats.releases).toBe(1);
  });

  it("does not stall the pump or the other subscribers", async () => {
    const { turn, script } = start();
    await flush();

    // Subscribed and never read from — the case that would deadlock a
    // pull-driven stream, and the reason `subscribe()` has no `pull`.
    const idle = turn.subscribe();
    const attentive = readAll(turn.subscribe());

    await script.emit(text("one"));
    await script.emit(text("two"));
    await script.finish();

    expect(deltas(await attentive)).toEqual(["one", "two"]);
    // Nothing was lost by the reader that never showed up either.
    expect(deltas(await readAll(idle))).toEqual(["one", "two"]);
  });
});

describe("two subscribers", () => {
  it("both receive the whole stream", async () => {
    const { turn, script } = start();
    await flush();

    const first = readAll(turn.subscribe());
    await script.emit(text("one"));

    // Joined mid-turn: replay, then live, and indistinguishable from the one
    // that was there from the start.
    const second = readAll(turn.subscribe());
    await script.emit(text("two"));
    await script.finish();

    const a = await first;
    const b = await second;

    expect(a).toEqual(b);
    expect(a[0]?.type).toBe("start");
    expect(a.at(-1)).toEqual({ type: "finish", finishReason: "stop" });
    expect(deltas(a)).toEqual(["one", "two"]);
  });

  it("replays a finished turn and closes immediately", async () => {
    const { turn, script } = start();
    await flush();
    await script.emit(text("one"));
    await script.finish();

    // The reload that lands just after the turn ended. It gets the transcript
    // from memory rather than racing whatever `onEnd` is writing.
    expect(deltas(await readAll(turn.subscribe()))).toEqual(["one"]);
  });
});

describe("the slot", () => {
  it("comes back exactly once on a natural end", async () => {
    const { script, stats } = start();
    await flush();
    await script.emit(text("one"));

    expect(stats.releases).toBe(0);
    await script.finish();

    expect(stats.releases).toBe(1);
    expect(currentTurn()).toBeNull();
    // And the next turn can actually start.
    expect(acquireSlot("turn-2", "user-1")).not.toBeNull();
  });

  it("comes back exactly once on an explicit kill", async () => {
    const { turn, script, stats } = start();
    await flush();
    await script.emit(text("one"));

    const chunks = readAll(turn.subscribe());
    turn.kill();
    turn.kill(); // idempotent
    await flush();

    expect(script.aborted).toBe(true);
    expect(stats.releases).toBe(1);
    expect(currentTurn()).toBeNull();

    // A stop is still an ending, not a truncation: the client gets its terminal
    // chunk, so the UI can stop spinning.
    expect((await chunks).at(-1)).toEqual({ type: "finish", finishReason: "error" });
  });

  it("comes back exactly once when the reaper runs", async () => {
    const { turn, script, stats } = start();
    await flush();

    const chunks = readAll(turn.subscribe());
    expect(currentTurn()?.turnId).toBe("turn-1");

    // On this path the reaper is the releaser: it clears the slot itself,
    // synchronously, because Next's signal handling ends in `process.exit()`
    // and anything deferred simply does not run.
    reap();
    expect(currentTurn()).toBeNull();
    expect(currentLiveTurn()).toBeNull();

    await flush();

    // Which makes the generator's own `finally` a no-op rather than a second
    // release — the identity check is the whole reason it cannot free whatever
    // the next turn claims in the meantime.
    expect(script.aborted).toBe(true);
    expect(stats.releases).toBe(0);
    expect(acquireSlot("turn-2", "user-1")).not.toBeNull();
    expect((await chunks).at(-1)?.type).toBe("finish");
  });

  it("is killed before the turn has a handle to kill", async () => {
    const { turn, script, stats } = start();

    // No flush: the pump has not run a single tick, so `runTurn` has not
    // reached `slot.attach` and there is nothing to abort yet. A stop endpoint
    // hit here used to find nothing and answer as though it had worked.
    turn.kill();
    await flush();

    expect(script.started).toBe(true);
    expect(script.aborted).toBe(true);
    expect(stats.releases).toBe(1);
  });
});

describe("getLiveTurn", () => {
  it("finds the turn for its own chat and user", async () => {
    const { turn } = start();
    await flush();
    expect(getLiveTurn("chat-1", "user-1")).toBe(turn);
  });

  it("refuses a chat belonging to a different user", async () => {
    start();
    await flush();

    // The whole point of the check: the chat id comes from the client, and the
    // turn behind it streams whatever the agent read.
    expect(getLiveTurn("chat-1", "user-2")).toBeNull();
    expect(getLiveTurn("chat-2", "user-1")).toBeNull();
  });

  it("is null before any turn has started", () => {
    expect(getLiveTurn("chat-1", "user-1")).toBeNull();
  });

  it("still answers between the turn ending and the message being stored", async () => {
    // The window the registry keeps a finished turn reachable for. A reload that
    // lands here finds no stored message yet, so the replay is the only copy of
    // the answer there is.
    let release!: () => void;
    const stored = new Promise<void>((resolve) => {
      release = resolve;
    });

    const { turn, script } = start({ onEnd: () => stored });
    await script.finish();

    expect(turn.settled()).toBe(false);
    expect(getLiveTurn("chat-1", "user-1")).toBe(turn);

    release();
    await flush();

    expect(turn.settled()).toBe(true);
  });

  it("stops answering once the message has been stored", async () => {
    // And this is where that window closes. `useChat({ resume: true })`
    // reconnects on every mount, so a turn that kept answering would replay a
    // finished answer on top of the copy the page loaded from the store — on
    // every page load, until the next turn superseded it.
    const { turn, script } = start();
    await script.finish();
    await flush();

    expect(turn.settled()).toBe(true);
    expect(getLiveTurn("chat-1", "user-1")).toBeNull();

    // Still the registry's newest turn — reachable and resumable are different
    // questions, and only this file's caller asks the second one.
    expect(currentLiveTurn()).toBe(turn);
  });

  it("stops answering even when storing the message failed", async () => {
    // Deliberate: replaying it once more on the next load does not store it
    // either, and staying resumable would replay it on every load forever.
    const { turn, script } = start({
      onEnd: () => Promise.reject(new Error("the store is down")),
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    await script.finish();
    await flush();

    expect(turn.settled()).toBe(true);
    expect(getLiveTurn("chat-1", "user-1")).toBeNull();
  });
});

describe("onEnd", () => {
  it("runs once, after the terminal chunk, with everything that was streamed", async () => {
    const { turn, script, ends } = start();
    await flush();

    const streamed = readAll(turn.subscribe());
    await script.emit(text("one"));
    await script.finish();
    await flush();

    expect(ends).toHaveLength(1);
    expect(ends[0]).toEqual(await streamed);
    expect(ends[0]?.at(-1)?.type).toBe("finish");

    // No second call from a late subscriber, or from anything else.
    await readAll(turn.subscribe());
    await flush();
    expect(ends).toHaveLength(1);
  });

  it("does not break the stream when it throws", async () => {
    const onEnd = vi.fn(() => {
      throw new Error("the store is down");
    });
    const { turn, script } = start({ onEnd });
    await flush();

    const streamed = readAll(turn.subscribe());
    await script.emit(text("one"));
    await script.finish();
    await flush();

    expect(onEnd).toHaveBeenCalledTimes(1);
    // Subscribers are released before `onEnd` runs, so a failing store reaches
    // streams it cannot corrupt.
    const chunks = await streamed;
    expect(deltas(chunks)).toEqual(["one"]);
    expect(chunks.at(-1)?.type).toBe("finish");
    // And a replay after the failure is still complete.
    expect(deltas(await readAll(turn.subscribe()))).toEqual(["one"]);
  });
});

describe("a turn longer than the replay buffer", () => {
  it("keeps the head, marks the gap, and still ends", async () => {
    const cap = 50_000;
    const { turn, script } = start();
    await flush();

    // Attached before the overflow: live delivery is never truncated, only
    // what a reconnecting client can be handed.
    const live = readAll(turn.subscribe());

    // One `start` chunk is already in the buffer, so this crosses the cap.
    await script.emitAll(Array.from({ length: cap }, (_, i) => text(`d${i}`)));

    const late = readAll(turn.subscribe());
    await script.finish();

    const replayed = await late;
    const marker = replayed.filter((chunk) => chunk.type === "data-failure");

    // The head is intact — the oldest chunks are exactly the ones a ring
    // buffer would have dropped, and dropping them is what would make the
    // transcript unreadable rather than merely short.
    expect(deltas(replayed)[0]).toBe("d0");
    expect(marker).toHaveLength(1);
    expect((marker[0] as { data: { scope: string } }).data.scope).toBe("limit");
    // Truncated in the middle, never at the end: the terminal chunks are
    // appended regardless of the freeze.
    expect(replayed.at(-1)?.type).toBe("finish");
    expect(replayed.length).toBeLessThan(cap + 4);

    expect(deltas(await live)).toHaveLength(cap);
  });
});

describe("a turn that ends without a terminal event", () => {
  it("still closes every subscriber on a `finish`", async () => {
    control.run = null;
    const script = scriptTurn({ terminal: false });
    const { slot, stats } = trackedSlot("turn-1", "user-1");
    const ends: SealUIMessageChunk[][] = [];

    const turn = startLiveTurn({
      chatId: "chat-1",
      userId: "user-1",
      agent: "default",
      sessionId: "session-1",
      prompt: "hello",
      resume: false,
      slot,
      onEnd: (chunks) => void ends.push(chunks),
    });
    await flush();

    const streamed = readAll(turn.subscribe());
    await script.finish();
    await flush();

    // A stream that stops without a `finish` is how the client detects a
    // dropped connection, so it would spin forever on this one.
    const chunks = await streamed;
    expect(chunks.at(-1)?.type).toBe("finish");
    expect(chunks.some((chunk) => chunk.type === "data-failure")).toBe(true);
    expect(stats.releases).toBe(1);
    expect(ends).toHaveLength(1);
  });
});

describe("the slot under normal use", () => {
  it("refuses a second turn while one is live", () => {
    const first = acquireSlot("turn-1", "user-1");
    expect(acquireSlot("turn-2", "user-2")).toBeNull();
    first!.release();
  });

  it("does not let a stale release free a newer turn's slot", () => {
    const first = acquireSlot("turn-1", "user-1");
    first!.release();

    const second = acquireSlot("turn-2", "user-2");
    // The late `finally` of the turn that already ended.
    first!.release();

    expect(currentTurn()?.turnId).toBe("turn-2");
    second!.release();
  });

  it("does not let a superseded turn advertise itself as the live one", () => {
    const first = acquireSlot("turn-1", "user-1");
    first!.release();

    const second = acquireSlot("turn-2", "user-1");
    const live = { chatId: "chat-2", userId: "user-1" } as LiveTurn;
    second!.attachLive(live);

    // `attachLive` from the turn that already lost the slot, arriving late.
    first!.attachLive({ chatId: "chat-1", userId: "user-1" } as LiveTurn);

    expect(currentLiveTurn()).toBe(live);
    second!.release();
  });
});

describe("stale slot takeover", () => {
  it("reclaims a slot held past the turn's own ceiling", () => {
    vi.useFakeTimers();

    const kill = vi.fn();
    const stranded = acquireSlot("turn-stranded", "user-1");
    stranded!.attach(kill);

    // Still live well inside the 30-minute cap that `runTurn` enforces.
    vi.advanceTimersByTime(29 * 60_000);
    expect(acquireSlot("turn-next", "user-2")).toBeNull();

    // Past it, no turn can still legitimately be running.
    vi.advanceTimersByTime(2 * 60_000);
    const reclaimed = acquireSlot("turn-next", "user-2");

    expect(reclaimed).not.toBeNull();
    expect(currentTurn()?.turnId).toBe("turn-next");
    // A stranded slot may still have a live process behind it.
    expect(kill).toHaveBeenCalledTimes(1);

    reclaimed!.release();
  });

  it("also kills the stranded turn itself", () => {
    vi.useFakeTimers();

    const stranded = acquireSlot("turn-stranded", "user-1");
    const kill = vi.fn();
    stranded!.attach(vi.fn());
    stranded!.attachLive({ chatId: "chat-1", userId: "user-1", kill } as unknown as LiveTurn);

    vi.advanceTimersByTime(31 * 60_000 + 1);
    acquireSlot("turn-next", "user-2")!.release();

    expect(kill).toHaveBeenCalledTimes(1);
  });
});
