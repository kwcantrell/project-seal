import "server-only";

import type { ChatAgent } from "@/lib/claude/agents";
import { BRIDGE_TOKEN, BRIDGE_URL, assertRuntimeReady } from "@/lib/claude/config";
import type { ChatEvent, ErrorScope } from "@/lib/claude/events";
import { splitLines } from "@/lib/claude/events";
import { createNormalizer, type RawChatEvent } from "@/lib/claude/normalize";
import type { Slot } from "@/lib/claude/registry";

/**
 * Runs one chat turn and yields protocol events as they happen.
 *
 * The CLI does not run here. It runs in a container, and this talks to the
 * bridge in front of it over HTTP (`docker/bridge.mjs`). The Next server holds
 * no Docker socket — `docker exec` would have required one, and mounting it is
 * root-equivalent on the host, which would have undone the isolation the
 * container exists to provide.
 *
 * What did NOT change in that move, deliberately: this is still a **pull-model**
 * `AsyncIterable`. The HTTP response to the browser drives iteration, which
 * drives reads from the bridge, which drives reads from the CLI's stdout. A
 * browser that stops reading stops the whole chain, and a disconnect runs this
 * generator's `finally` → aborts the fetch → closes the socket → the bridge's
 * `req.on("close")` fires → it kills the CLI's process group. Every link in
 * that chain is load-bearing; the middle one is the reason a bridge was chosen
 * over `docker exec`, which cannot signal a process inside a container at all.
 *
 * The contract callers depend on:
 *
 *   - **Exactly one `turn_end`, on every path.** Success, an unreachable
 *     sandbox, idle timeout, malformed output — all of them end here. A stream
 *     that stops without one is how the client detects a dropped connection, so
 *     an early return that skips it would leave the UI spinning forever.
 *   - **`seq` is monotonic with no gaps**, stamped from the single counter
 *     below. The normalizer never assigns it, because it never sees the events
 *     this file synthesizes.
 *   - **Failures are events, not exceptions.** By the time a turn is running,
 *     the response status is already committed; the only way to report anything
 *     is in-band.
 *
 * The honest limit: a turn does not survive the client going away. Making it
 * survive means a driver that outlives the request, which inverts pull to push.
 * That change is confined to this file and the route.
 */

/** Reset on every chunk. A Bash tool running a test suite is legitimately silent
 *  for minutes, so a cap in the tens of seconds would kill real work. */
const IDLE_TIMEOUT_MS = 5 * 60_000;

/** Absolute ceiling. Distinct from idle: a turn stuck in a tool loop stays
 *  chatty forever and would never trip the idle watchdog. The bridge holds a
 *  slightly longer cap of its own, for the case where this side vanishes
 *  without closing the socket. */
const TOTAL_TIMEOUT_MS = 30 * 60_000;

/** Output budget for a whole turn. */
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

/** A single NDJSON line. Real transcripts here contain a 419,638-byte line, so
 *  this is deliberately generous — it is a runaway guard, not a size policy. */
const MAX_LINE_BYTES = 8 * 1024 * 1024;

/** Keeps intermediaries from reaping an idle connection mid-tool-call. */
const PING_INTERVAL_MS = 15_000;

/** Queue depth at which reading pauses; drained below it, it resumes. */
const HIGH_WATER = 512;
const LOW_WATER = 64;

export type TurnOptions = {
  prompt: string;
  sessionId: string;
  /** True once a turn has actually succeeded against this session id. */
  resume: boolean;
  /**
   * Which agent to run as. The bridge validates this again and 400s on anything
   * it did not define — see the header of `lib/claude/agents.ts` for why a
   * wrong value here would otherwise pass unnoticed.
   */
  agent: ChatAgent;
  /** For log correlation only; never sent to the client. */
  userId: string;
  /**
   * The concurrency slot, already claimed by the route so a busy server can
   * answer 409 before any headers are committed. Released on every exit path
   * here, including the disconnect path — the route cannot see that one.
   */
  slot: Slot;
};

export async function* runTurn(options: TurnOptions): AsyncGenerator<ChatEvent> {
  const turnId = options.slot.turnId;
  const startedAt = Date.now();

  let seq = 0;
  const stamp = (event: RawChatEvent): ChatEvent =>
    ({ ...event, seq: seq++ }) as ChatEvent;

  const elapsed = () => Date.now() - startedAt;

  // Yielded before anything can fail, so the client always has a turn to attach
  // subsequent events (including an immediate error) to.
  yield stamp({
    type: "turn_start",
    turnId,
    sessionId: options.sessionId,
    at: startedAt,
  });

  const notReady = await assertRuntimeReady();
  if (notReady) {
    options.slot.release();
    yield stamp({ type: "error", scope: "spawn", message: notReady });
    yield stamp({
      type: "turn_end",
      ok: false,
      subtype: "not_ready",
      costUsd: null,
      durationMs: elapsed(),
    });
    return;
  }

  /**
   * One controller for every way this turn can end. Aborting it closes the
   * socket to the bridge, which is the signal that kills the CLI's process
   * group inside the container.
   */
  const controller = new AbortController();

  // The registry's shutdown reaper needs a synchronous handle; without it a
  // SIGTERM to this server leaves an agent with full tool access running in a
  // container nobody is reading.
  options.slot.attach(() => controller.abort());

  let response: Response;
  try {
    response = await fetch(`${BRIDGE_URL}/turn`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Token": BRIDGE_TOKEN,
      },
      // The bridge owns the CLI's argv entirely. Keeping this payload to the
      // few things only this side knows means a bug here cannot turn into "the
      // agent ran with different flags than anyone thinks" — which is also why
      // `agent` is a name from a fixed set rather than anything argv-shaped, and
      // why the bridge re-checks it instead of trusting this caller.
      body: JSON.stringify({
        prompt: options.prompt,
        sessionId: options.sessionId,
        resume: options.resume,
        agent: options.agent,
      }),
      signal: controller.signal,
      cache: "no-store",
    });
  } catch (cause) {
    options.slot.release();
    console.error(`[chat] bridge request failed for turn ${turnId}:`, cause);
    yield stamp({
      type: "error",
      scope: "spawn",
      message: "Could not reach the agent sandbox.",
    });
    yield stamp({
      type: "turn_end",
      ok: false,
      subtype: "bridge_unreachable",
      costUsd: null,
      durationMs: elapsed(),
    });
    return;
  }

  if (!response.ok || !response.body) {
    options.slot.release();
    const { scope, message, subtype } = await describeBridgeFailure(response);
    console.error(`[chat] bridge rejected turn ${turnId}: ${response.status} ${message}`);
    yield stamp({ type: "error", scope, message });
    yield stamp({
      type: "turn_end",
      ok: false,
      subtype,
      costUsd: null,
      durationMs: elapsed(),
    });
    return;
  }

  const normalizer = createNormalizer();

  /* ---- the queue between the read pump and this generator ---- */

  const queue: ChatEvent[] = [];
  let notify: (() => void) | null = null;
  let closed = false;

  /**
   * Set by the pump when it parks on a full queue, called by the drain loop
   * once the queue empties enough.
   *
   * A holder object rather than a plain `let`, and not for style: the only
   * assignment happens inside the pump's nested closure while the read happens
   * out here, so TypeScript narrows a bare variable to its `null` initializer
   * and the call becomes unreachable-typed. An object property keeps its
   * declared type.
   */
  const backpressure: { release: (() => void) | null } = { release: null };

  const wake = () => {
    const resume = notify;
    notify = null;
    resume?.();
  };

  const emit = (event: RawChatEvent) => {
    queue.push(stamp(event));
    wake();
  };

  /** First fatal condition. Later ones are noise once the turn is dying. */
  let failure: { scope: ErrorScope; message: string } | null = null;

  const fail = (scope: ErrorScope, message: string) => {
    if (failure) return;
    failure = { scope, message };
    emit({ type: "error", scope, message });
    // Closes the socket, which the bridge turns into a process-group kill.
    controller.abort();
  };

  /* ---- timers ---- */

  let idleTimer: NodeJS.Timeout | null = null;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      fail("idle", `No output for ${humanMs(IDLE_TIMEOUT_MS)}.`);
    }, IDLE_TIMEOUT_MS);
    idleTimer.unref();
  };

  const totalTimer = setTimeout(() => {
    fail("timeout", `Turn exceeded ${humanMs(TOTAL_TIMEOUT_MS)}.`);
  }, TOTAL_TIMEOUT_MS);
  totalTimer.unref();

  const pingTimer = setInterval(() => {
    // Only when nothing else is flowing; a ping behind 500 queued deltas is
    // pure noise.
    if (queue.length === 0) emit({ type: "ping" });
  }, PING_INTERVAL_MS);
  pingTimer.unref();

  const clearTimers = () => {
    if (idleTimer) clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    clearInterval(pingTimer);
  };

  resetIdle();

  /* ---- the read pump ---- */

  // TextDecoderStream, never chunk.toString(). Its internal decoder holds back
  // the bytes of a multi-byte codepoint split across two chunks; decoding each
  // chunk independently would emit a replacement character and corrupt the JSON.
  // A frame here routinely spans several reads — real transcripts contain a
  // 419,638-byte line — so this is not a theoretical concern.
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();

  let carry = "";
  let totalBytes = 0;

  const pump = (async () => {
    try {
      for (;;) {
        if (queue.length >= HIGH_WATER) {
          // The consumer is slower than the sandbox. Not reading is what turns
          // the browser's socket backpressure into backpressure on the bridge,
          // and from there onto the CLI's stdout pipe. Without it the whole
          // turn accumulates in this array regardless of who is reading.
          await new Promise<void>((resolve) => {
            backpressure.release = resolve;
          });
          continue;
        }

        const { value, done } = await reader.read();
        if (done) break;

        resetIdle();

        totalBytes += value.length;
        if (totalBytes > MAX_TOTAL_BYTES) {
          fail("limit", "Response exceeded the output limit.");
          return;
        }

        const split = splitLines(carry, value);
        carry = split.carry;

        // A carry that keeps growing without yielding a line is a runaway line.
        if (carry.length > MAX_LINE_BYTES) {
          fail("limit", "A single output record exceeded the line limit.");
          return;
        }

        for (const line of split.lines) {
          let frame: unknown;
          try {
            frame = JSON.parse(line);
          } catch {
            // One bad line is not a dead turn. Surfaced rather than swallowed,
            // truncated because the reason it failed to parse may be that it is
            // enormous.
            emit({
              type: "system",
              subtype: "unparsable_line",
              data: { preview: line.slice(0, 200), length: line.length },
            });
            continue;
          }

          try {
            for (const event of normalizer.push(frame)) emit(event);
          } catch (cause) {
            console.error(`[chat] normalizer threw on turn ${turnId}:`, cause);
            fail("protocol", "Could not interpret the CLI output.");
            return;
          }
        }
      }
    } catch (cause) {
      // An abort is how every deliberate stop travels, so it is not an error.
      if (!controller.signal.aborted) {
        console.error(`[chat] stream from bridge broke on turn ${turnId}:`, cause);
        fail("cli", "The connection to the agent sandbox dropped.");
      }
    } finally {
      closed = true;
      wake();
    }
  })();

  /* ---- drain ---- */

  try {
    for (;;) {
      while (queue.length > 0) {
        yield queue.shift() as ChatEvent;

        if (backpressure.release && queue.length <= LOW_WATER) {
          const resume = backpressure.release;
          backpressure.release = null;
          resume();
        }
      }

      if (closed) break;

      // Parked until the pump wakes us. This is the point where a consumer that
      // has stopped reading stops the whole pipeline.
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }

    /* ---- terminal event ---- */

    const apiKeySource = normalizer.apiKeySource();
    if (apiKeySource !== null && apiKeySource !== "none") {
      // The most expensive silent failure available: the turn works perfectly
      // and is billed per token against the API instead of the container's own
      // subscription login.
      console.warn(
        `[chat] turn ${turnId} ran with apiKeySource="${apiKeySource}" — not subscription auth.`,
      );
    }

    // The client used to adopt whatever id the init frame reported, because the
    // CLI is not contractually bound to honour `--session-id`. Now that ids are
    // derived server-side that adoption is gone, so the assumption becomes a
    // checked invariant: if these ever diverge, every later `--resume` silently
    // starts a fresh conversation instead of continuing this one.
    const reported = normalizer.sessionId();
    if (reported !== null && reported !== options.sessionId) {
      console.error(
        `[chat] turn ${turnId} asked for session ${options.sessionId} but the CLI ` +
          `used ${reported}; resume will not work. Check --session-id handling in ` +
          `docker/bridge.mjs cliArgs().`,
      );
    }

    if (!failure && !normalizer.finished()) {
      // The stream ended without a result frame. The CLI's stderr is captured
      // by the bridge rather than by this process, so point at where it went
      // instead of pretending to quote it.
      console.error(
        `[chat] turn ${turnId} ended with no result frame; see \`docker logs seal-claude\``,
      );
      failure = {
        scope: "cli",
        message: "The agent stopped without finishing. Check the sandbox logs.",
      };
      yield stamp({ type: "error", ...failure });
    }

    const ok = !failure && normalizer.resultOk();

    yield stamp({
      type: "turn_end",
      ok,
      subtype: failure ? failure.scope : normalizer.resultSubtype() || "unknown",
      costUsd: normalizer.cost(),
      durationMs: normalizer.duration() ?? elapsed(),
    });

    console.log(
      `[chat] turn ${turnId} user=${options.userId} session=${normalizer.sessionId()} ` +
        `agent=${options.agent} ok=${ok} cost=${normalizer.cost()} ` +
        `apiKeySource=${apiKeySource} ms=${elapsed()}`,
    );
  } finally {
    // Runs on the normal path, on a throw, and — critically — when the consumer
    // calls .return() because the browser disconnected. That last case is the
    // only thing standing between a closed tab and an agent still running tools
    // in the container, and it only happens if the route explicitly returns the
    // iterator. See the comment on cancel() there.
    clearTimers();
    controller.abort();
    // Let the pump observe the abort and settle, so its rejection cannot
    // surface as an unhandled rejection after this generator is gone.
    await pump.catch(() => {});
    options.slot.release();
  }
}

/**
 * Turns a bridge rejection into something the user can act on.
 *
 * These are distinct situations with distinct fixes, and collapsing them into
 * "the sandbox failed" would hide the two that are trivially fixable.
 */
async function describeBridgeFailure(
  response: Response,
): Promise<{ scope: ErrorScope; message: string; subtype: string }> {
  let detail = "";
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string") detail = body.error;
  } catch {
    // Non-JSON body; the status alone still distinguishes the cases below.
  }

  switch (response.status) {
    case 401:
      return {
        scope: "auth",
        // A mismatch between .env.local and the container's environment, which
        // is why the message names both rather than saying "unauthorized".
        message:
          "The sandbox rejected this server's token. CLAUDE_BRIDGE_TOKEN must match the container's BRIDGE_TOKEN.",
        subtype: "bridge_unauthorized",
      };
    case 409:
      return {
        scope: "limit",
        message: detail || "A turn is already running in the sandbox.",
        subtype: "bridge_busy",
      };
    default:
      return {
        scope: "spawn",
        message: detail || `The sandbox returned ${response.status}.`,
        subtype: "bridge_error",
      };
  }
}

/**
 * Formats a timeout for a user-facing message. Not decoration: these constants
 * get tuned, and a bare division by 60,000 turns a shortened watchdog into "No
 * output for 0.015 minutes."
 */
function humanMs(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const minutes = ms / 60_000;
  return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} minutes`;
}

export type EventSink = (event: ChatEvent) => void;

/**
 * Pass-through fan-out. Ships with no sinks on purpose: persistence and
 * Realtime checkpoints are the next step, and having the call site already
 * exist means adding them is a one-line change in the route rather than a
 * restructuring of the streaming path.
 *
 * The rule to keep while there is only one consumer: **a sink must never stall
 * or fail the stream.** It is called synchronously and its exceptions are
 * swallowed, because the live response is the product and a bookkeeping error
 * must not be able to truncate it.
 */
export async function* teeEvents(
  source: AsyncIterable<ChatEvent>,
  sinks: readonly EventSink[],
): AsyncGenerator<ChatEvent> {
  for await (const event of source) {
    for (const sink of sinks) {
      try {
        sink(event);
      } catch (cause) {
        console.error("[chat] event sink threw:", cause);
      }
    }
    yield event;
  }
}
