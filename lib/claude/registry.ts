import "server-only";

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
 */

type LiveTurn = {
  turnId: string;
  userId: string;
  startedAt: number;
  /** Synchronous. Called by the reaper during process shutdown. */
  kill: (() => void) | null;
};

type RegistryState = {
  current: LiveTurn | null;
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

  const created: RegistryState = { current: null, reaperInstalled: false };
  globalRegistry[REGISTRY_KEY] = created;
  return created;
}

export type Slot = {
  turnId: string;
  /** Hands the registry a way to kill this turn's process group. */
  attach(kill: () => void): void;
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
    // It may still have a live process behind it in the sandbox.
    try {
      held.kill?.();
    } catch (cause) {
      console.error("[chat] failed to kill a stranded turn:", cause);
    }
    registry.current = null;
  }

  const live: LiveTurn = { turnId, userId, startedAt: Date.now(), kill: null };
  registry.current = live;

  installReaper();

  let released = false;

  return {
    turnId,
    attach(kill) {
      live.kill = kill;
    },
    release() {
      if (released) return;
      released = true;
      // Compare identity before clearing: a stale `finally` from a previous
      // turn must not release the slot a newer turn now holds.
      if (state().current === live) state().current = null;
    },
  };
}

export function currentTurn(): { turnId: string; userId: string; startedAt: number } | null {
  const live = state().current;
  return live && { turnId: live.turnId, userId: live.userId, startedAt: live.startedAt };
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
    const live = state().current;
    if (!live) return;
    state().current = null;
    try {
      live.kill?.();
    } catch (cause) {
      console.error("[chat] reaper failed:", cause);
    }
  };

  process.once("exit", reap);

  // 'exit' does not fire for a signal that has any listener, and Next installs
  // its own for both — so these are not redundant with the line above.
  process.once("SIGTERM", reap);
  process.once("SIGINT", reap);
}
