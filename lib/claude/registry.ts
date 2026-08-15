import "server-only";

import type { LiveTurn } from "@/lib/claude/live-turn";

/**
 * Tracks the one turn that may be running, and guarantees it dies with the
 * server.
 *
 * **Concurrency is 1, globally**, and that is a correctness requirement rather
 * than a resource policy. Two overlapping `--resume` runs against the same
 * conversation append to one JSONL transcript; a 419 KB record is not a single
 * atomic `write(2)`, so their writes interleave, the `parentUuid` chain forks,
 * and one branch of the conversation is silently lost. It also removes the
 * concurrent OAuth-refresh race on `~/.claude/.credentials.json`, which has no
 * lock — a torn write there breaks every future run, not just the two racing.
 *
 * The state lives on `globalThis` under a Symbol because dev-mode HMR replaces
 * modules. A plain module-level variable is re-initialized when the route is
 * edited mid-turn, at which point the running child is unreachable, unkillable,
 * and still holding the mutex it no longer appears in.
 *
 * Per-worker, and gone on restart. That is a real limitation: after a restart a
 * client's `--resume` refers to a transcript the server no longer knows about.
 * The database-backed upgrade replaces this.
 *
 * Since turns stopped dying with their request, this file also answers *where
 * is the running turn* — see `attachLive` and `currentLiveTurn`. That belongs
 * here rather than in a second global: the mutex and the reaper already exist,
 * both already survive HMR under this Symbol, and a turn discoverable from a
 * place the reaper cannot see is a turn that outlives the server.
 */

/**
 * The mutex holder. Named for what it is now that `LiveTurn` means the running
 * turn itself (`live-turn.ts`) — this is bookkeeping about a claim, and the two
 * have different lifetimes: the claim ends at `release()`, the turn object stays
 * reachable afterwards.
 */
type SlotRecord = {
  turnId: string;
  userId: string;
  startedAt: number;
  /** Synchronous. Called by the reaper during process shutdown. */
  kill: (() => void) | null;
};

type RegistryState = {
  current: SlotRecord | null;
  /**
   * The newest detached turn, running or just finished.
   *
   * Not a second mutex, and deliberately not cleared by `release()`. A reload
   * that lands in the moment between `turn_end` and the store write would
   * otherwise find neither a live turn nor a saved message and show an empty
   * conversation; keeping the object until the next turn supersedes it makes
   * that window unobservable. The cost is one turn's replay buffer held until
   * then, which `MAX_BUFFERED_CHUNKS` bounds.
   *
   * **Reachable is not resumable.** This field stays set long after the window
   * above has closed, and a turn that answered a reconnect on that basis would
   * replay a finished answer on every page load — `useChat({ resume: true })`
   * reconnects on mount, unconditionally. `LiveTurn.settled()` is where the
   * window actually ends, and `getLiveTurn` is what consults it.
   */
  live: LiveTurn | null;
  reaperInstalled: boolean;
};

/**
 * Past this, a held slot is treated as stranded rather than live.
 *
 * Deliberately a little longer than `TOTAL_TIMEOUT_MS` in `turn.ts`: a turn that
 * hits its own ceiling ends and releases, so anything still here afterwards is
 * by definition a slot whose owner is gone.
 */
const STALE_TURN_MS = 31 * 60_000;

const REGISTRY_KEY = Symbol.for("project-seal.chat.registry");

const globalRegistry = globalThis as typeof globalThis & {
  [REGISTRY_KEY]?: RegistryState;
};

function state(): RegistryState {
  const existing = globalRegistry[REGISTRY_KEY];
  if (existing) return existing;

  const created: RegistryState = { current: null, live: null, reaperInstalled: false };
  globalRegistry[REGISTRY_KEY] = created;
  return created;
}

export type Slot = {
  turnId: string;
  /** Hands the registry a way to kill this turn's process group. */
  attach(kill: () => void): void;
  /**
   * Publishes the detached turn this slot is driving, so a reconnecting request
   * can find it by chat and user. See `startLiveTurn`.
   */
  attachLive(turn: LiveTurn): void;
  /** Idempotent — the caller's `finally` may run more than once in dev. */
  release(): void;
};

/**
 * Claims the single turn slot, or returns null when one is already running.
 *
 * Not a queue. A caller that waited would hold an HTTP connection open for the
 * length of someone else's turn, which can be half an hour; a 409 the client
 * can explain is a better answer than a request that appears to hang.
 */
export function acquireSlot(turnId: string, userId: string): Slot | null {
  const registry = state();

  const held = registry.current;
  if (held !== null) {
    // A slot older than the ceiling `runTurn` enforces on itself cannot belong
    // to a turn that is still legitimately running: that generator would have
    // failed and released long ago. Anything still sitting here is a slot whose
    // owner died without its `finally` — and because nothing else ever clears
    // it, refusing forever would mean one lost turn disables chat until the
    // server restarts. Reclaiming is strictly safer than wedging.
    if (Date.now() - held.startedAt < STALE_TURN_MS) return null;

    console.warn(
      `[chat] reclaiming a slot stranded for ${Math.round(
        (Date.now() - held.startedAt) / 60_000,
      )} minutes (turn ${held.turnId}, user ${held.userId})`,
    );
    // It may still have a live process behind it in the sandbox. Both handles,
    // because they cover different moments: the record's is the abort `runTurn`
    // attached once it had a socket, the turn's also refuses to open one if the
    // stranded turn somehow never got that far. Separately guarded, because the
    // one that throws must not be able to skip the other.
    try {
      held.kill?.();
    } catch (cause) {
      console.error("[chat] failed to kill a stranded turn:", cause);
    }
    try {
      registry.live?.kill();
    } catch (cause) {
      console.error("[chat] failed to stop a stranded turn:", cause);
    }
    registry.current = null;
  }

  const record: SlotRecord = { turnId, userId, startedAt: Date.now(), kill: null };
  registry.current = record;

  installReaper();

  let released = false;

  return {
    turnId,
    attach(kill) {
      record.kill = kill;
    },
    attachLive(turn) {
      // Same identity check as `release`, for the same reason from the other
      // direction: a turn that lost its slot to the stale reclaim must not
      // advertise itself as the live one over the turn that took it.
      if (state().current === record) state().live = turn;
    },
    release() {
      if (released) return;
      released = true;
      // Compare identity before clearing: a stale `finally` from a previous
      // turn must not release the slot a newer turn now holds.
      if (state().current === record) state().current = null;
    },
  };
}

export function currentTurn(): { turnId: string; userId: string; startedAt: number } | null {
  const record = state().current;
  return record && {
    turnId: record.turnId,
    userId: record.userId,
    startedAt: record.startedAt,
  };
}

/**
 * The newest detached turn, or null before the first one.
 *
 * Returns it whether or not it is still running, and whether or not it has been
 * stored; ownership and liveness are the caller's to judge, and `getLiveTurn` is
 * where that judgement lives.
 */
export function currentLiveTurn(): LiveTurn | null {
  return state().live;
}

/**
 * Kills the live turn when the server goes down.
 *
 * **Must be synchronous.** Next's own signal handling (`start-server.js`) ends
 * in `process.exit()`, and anything this defers to a microtask or a timer is
 * simply not run — the child survives the server that spawned it, with full
 * tool access and no one reading its output.
 */
function installReaper(): void {
  const registry = state();
  if (registry.reaperInstalled) return;
  registry.reaperInstalled = true;

  const reap = () => {
    const held = state().current;
    const live = state().live;
    if (!held && !live) return;
    state().current = null;
    state().live = null;
    try {
      held?.kill?.();
    } catch (cause) {
      console.error("[chat] reaper failed:", cause);
    }
    try {
      // `LiveTurn.kill` is synchronous for exactly this caller: it aborts the
      // controller and returns, leaving the turn to end through its own
      // `finally`. Whether that `finally` ever gets a tick is irrelevant here —
      // the socket to the bridge is already closed by then, and closing it is
      // what kills the process group.
      live?.kill();
    } catch (cause) {
      console.error("[chat] reaper failed to stop the live turn:", cause);
    }
  };

  process.once("exit", reap);

  // 'exit' does not fire for a signal that has any listener, and Next installs
  // its own for both — so these are not redundant with the line above.
  process.once("SIGTERM", reap);
  process.once("SIGINT", reap);
}
