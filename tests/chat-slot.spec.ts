import { afterEach, describe, expect, it, vi } from "vitest";

import type { ChatEvent } from "@/lib/claude/events";
import { acquireSlot, currentTurn } from "@/lib/claude/registry";
import { toStream } from "@/lib/claude/stream";

/**
 * The concurrency slot must survive every way a turn can end — and the way that
 * actually broke it was the one nobody clicks through by hand.
 *
 * Registry state lives on `globalThis`, so it is shared by every test in this
 * process. Each test releases what it takes.
 */

const REGISTRY_KEY = Symbol.for("project-seal.chat.registry");

afterEach(() => {
  vi.useRealTimers();
  // Reset the shared global outright. A slot left behind by a failing test
  // otherwise wedges every test after it — which is the production symptom in
  // miniature, and makes for thoroughly misleading output.
  delete (globalThis as Record<symbol, unknown>)[REGISTRY_KEY];
});

/** A turn that would run forever if anything ever started it. */
async function* neverStarts(): AsyncGenerator<ChatEvent> {
  started = true;
  try {
    await new Promise(() => {});
    yield {} as ChatEvent;
  } finally {
    ranFinally = true;
  }
}

let started = false;
let ranFinally = false;

describe("cancelling before the first read", () => {
  it("releases the slot when the client disconnects before pull()", async () => {
    started = false;
    ranFinally = false;

    const slot = acquireSlot("turn-1", "user-1");
    expect(slot).not.toBeNull();
    expect(currentTurn()?.turnId).toBe("turn-1");

    const stream = toStream(neverStarts(), slot!);

    // No read at all. `start()` enqueued the priming line, which fills the
    // default one-chunk queue, so `pull()` has not run and the generator is
    // still suspended at its start.
    await stream.cancel("client went away");

    // The mechanism being defended against: returning a generator that never
    // started runs neither its body nor its `finally`.
    expect(started).toBe(false);
    expect(ranFinally).toBe(false);

    // ...which is exactly why the slot has to be released by the canceller.
    expect(currentTurn()).toBeNull();
  });

  it("still lets a later turn start", async () => {
    const first = acquireSlot("turn-a", "user-1");
    await toStream(neverStarts(), first!).cancel("gone");

    const second = acquireSlot("turn-b", "user-1");
    expect(second).not.toBeNull();
    second!.release();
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
});
