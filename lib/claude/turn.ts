import "server-only";

import type { ChildProcessWithoutNullStreams } from "node:child_process";

import { assertRuntimeReady } from "@/lib/claude/config";
import { killGroup, spawnClaude, writePrompt } from "@/lib/claude/cli";
import type { ChatEvent, ErrorScope } from "@/lib/claude/events";
import { splitLines } from "@/lib/claude/events";
import { createNormalizer, type RawChatEvent } from "@/lib/claude/normalize";
import type { Slot } from "@/lib/claude/registry";

/**
 * Runs one chat turn and yields protocol events as they happen.
 *
 * A **pull-model** `AsyncIterable`, and that choice does more work than it
 * looks like. The HTTP response drives iteration, so socket backpressure
 * reaches the child's stdout for free, and a client disconnect runs this
 * generator's `finally` — which kills the process group. Push it into a
 * detached driver instead and both of those become code you have to write and
 * remember to test.
 *
 * The contract callers depend on:
 *
 *   - **Exactly one `turn_end`, on every path.** Success, spawn failure, idle
 *     timeout, malformed output — all of them end here. A stream that stops
 *     without one is how the client detects a dropped connection, so an early
 *     return that skips it would leave the UI spinning forever.
 *   - **`seq` is monotonic with no gaps**, stamped from the single counter
 *     below. The normalizer never assigns it, because it never sees the events
 *     this file synthesizes.
 *   - **Failures are events, not exceptions.** By the time a turn is running,
 *     the response status is already committed; the only way to report anything
 *     is in-band.
 *
 * The honest limit: a turn does not survive the client going away. Making it
 * survive means persisting from a driver that outlives the request, which
 * inverts pull to push. That change is confined to this file and the route.
 */

/** Reset on every stdout chunk. A Bash tool running a test suite is legitimately
 *  silent for minutes, so `lib/scripts.ts`'s 30s cap would kill real work. */
const IDLE_TIMEOUT_MS = 5 * 60_000;

/** Absolute ceiling. Distinct from idle: a turn stuck in a tool loop stays
 *  chatty forever and would never trip the idle watchdog. */
const TOTAL_TIMEOUT_MS = 30 * 60_000;

/** stdout budget for a whole turn. */
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

/** A single NDJSON line. Real transcripts here contain a 419,638-byte line, so
 *  this is deliberately generous — it is a runaway guard, not a size policy. */
const MAX_LINE_BYTES = 8 * 1024 * 1024;

/** Keeps intermediaries from reaping an idle connection mid-tool-call. */
const PING_INTERVAL_MS = 15_000;

/** Tail of the child's stderr kept for diagnostics. */
const STDERR_TAIL_BYTES = 64 * 1024;

/** Queue depth at which stdout is paused; drained below it, it resumes. */
const HIGH_WATER = 512;
const LOW_WATER = 64;

export type TurnOptions = {
  prompt: string;
  sessionId: string;
  /** True once a turn has actually succeeded against this session id. */
  resume: boolean;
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

  const notReady = assertRuntimeReady();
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

  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawnClaude({ sessionId: options.sessionId, resume: options.resume });
  } catch (cause) {
    options.slot.release();
    // The full error goes to the log; the client gets a summary. Its message
    // can contain the binary path and, for the billing-hijack guard, the names
    // of environment variables — neither belongs in a browser.
    console.error(`[chat] spawn failed for turn ${turnId}:`, cause);
    yield stamp({
      type: "error",
      scope: "spawn",
      message: "Could not start the Claude CLI.",
    });
    yield stamp({
      type: "turn_end",
      ok: false,
      subtype: "spawn_failed",
      costUsd: null,
      durationMs: elapsed(),
    });
    return;
  }

  // The registry's shutdown reaper needs a synchronous handle on this child;
  // without it a SIGTERM to the server leaves an agent with full tool access
  // running against a workspace nobody is watching.
  options.slot.attach(() => killGroup(child));

  const normalizer = createNormalizer();

  /* ---- the queue between the child's callbacks and this generator ---- */

  const queue: ChatEvent[] = [];
  let notify: (() => void) | null = null;
  let closed = false;
  let paused = false;

  const wake = () => {
    const resume = notify;
    notify = null;
    resume?.();
  };

  const emit = (event: RawChatEvent) => {
    queue.push(stamp(event));
    if (queue.length >= HIGH_WATER && !paused) {
      // The consumer is slower than the child. Pausing here is what turns the
      // browser's socket backpressure into pipe backpressure; without it the
      // whole turn accumulates in this array regardless of how fast anyone is
      // reading.
      paused = true;
      child.stdout.pause();
    }
    wake();
  };

  /** First fatal condition. Later ones are noise once the group is dying. */
  let failure: { scope: ErrorScope; message: string } | null = null;

  const fail = (scope: ErrorScope, message: string) => {
    if (failure) return;
    failure = { scope, message };
    emit({ type: "error", scope, message });
    killGroup(child);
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

  /* ---- stdout: the NDJSON protocol ---- */

  let carry = "";
  let totalBytes = 0;

  // setEncoding, never chunk.toString(). The stream's internal StringDecoder
  // holds back the bytes of a multi-byte codepoint split across two reads;
  // toString() would emit a replacement character and corrupt the JSON.
  child.stdout.setEncoding("utf8");

  child.stdout.on("data", (chunk: string) => {
    resetIdle();

    totalBytes += chunk.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      fail("limit", "Response exceeded the output limit.");
      return;
    }

    const split = splitLines(carry, chunk);
    carry = split.carry;

    // A carry that keeps growing without yielding a line is a runaway line.
    // readline would have no hook here at all, which is why the splitter is
    // hand-rolled.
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
  });

  /* ---- stderr: diagnostics only, never the parser ---- */

  // This pipe must always have a consumer. An unread stderr fills at 64 KB and
  // the child then blocks forever in write(2), which presents as a hang with no
  // output and no error. Feeding it to the parser instead would be worse: a
  // single CLI warning line would corrupt the NDJSON stream.
  let stderrTail = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_BYTES);
  });

  /* ---- lifecycle ---- */

  child.on("error", (cause) => {
    console.error(`[chat] child error on turn ${turnId}:`, cause);
    fail("spawn", "The Claude CLI process failed to start.");
    closed = true;
    wake();
  });

  // 'close', not 'exit'. exit fires when the process ends, which can be before
  // its stdout has been fully read; close waits for the stdio streams, so
  // nothing is dropped.
  child.on("close", () => {
    closed = true;
    wake();
  });

  writePrompt(child, options.prompt);

  /* ---- drain ---- */

  try {
    for (;;) {
      while (queue.length > 0) {
        yield queue.shift() as ChatEvent;

        if (paused && queue.length <= LOW_WATER) {
          paused = false;
          child.stdout.resume();
        }
      }

      if (closed) break;

      // Parked until a callback wakes us. This is the point where a consumer
      // that has stopped reading stops the whole pipeline.
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }

    /* ---- terminal event ---- */

    const apiKeySource = normalizer.apiKeySource();
    if (apiKeySource !== null && apiKeySource !== "none") {
      // The most expensive silent failure available: the turn works perfectly
      // and is billed per token against the API instead of the subscription.
      console.warn(
        `[chat] turn ${turnId} ran with apiKeySource="${apiKeySource}" — not subscription auth.`,
      );
    }

    if (!failure && !normalizer.finished()) {
      // The child closed without a result frame. Its stderr is usually the only
      // explanation, and this is the one place it is worth showing.
      const tail = stderrTail.trim().split("\n").slice(-3).join("\n");
      console.error(
        `[chat] turn ${turnId} ended with no result frame. stderr tail:\n${stderrTail}`,
      );
      failure = {
        scope: "cli",
        message: tail
          ? `The CLI exited without finishing:\n${tail}`
          : "The CLI exited without finishing.",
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
        `ok=${ok} cost=${normalizer.cost()} apiKeySource=${apiKeySource} ms=${elapsed()}`,
    );
  } finally {
    // Runs on the normal path, on a throw, and — critically — when the consumer
    // calls .return() because the browser disconnected. That last case is the
    // only thing standing between a closed tab and an orphaned agent still
    // running tools, and it only happens if the route explicitly returns the
    // iterator. See the comment on cancel() there.
    clearTimers();
    killGroup(child);
    options.slot.release();
  }
}

/**
 * The session id the CLI actually used, needed by the route to tell the client
 * what to `--resume`. Read from the events rather than the normalizer so the
 * route does not need a second handle on turn internals.
 */
export function sessionIdFrom(event: ChatEvent): string | null {
  if (event.type === "system" && event.subtype === "init") {
    const data = event.data as { session_id?: unknown } | null;
    return typeof data?.session_id === "string" ? data.session_id : null;
  }
  return null;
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
