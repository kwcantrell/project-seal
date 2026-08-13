import "server-only";

import type { ChatEvent } from "@/lib/claude/events";
import type { Slot } from "@/lib/claude/registry";

/**
 * Bridges the pull-model turn generator to a `ReadableStream`.
 *
 * Adapted from the bundled `iteratorToStream` example with two additions the
 * example omits, both of which matter enormously here — see `cancel`.
 *
 * This lives in `lib/` rather than in the route because a Next route module may
 * only export the handlers and the segment config; an extra export there fails
 * the build. It needs to be reachable from a test, because the disconnect path
 * is the one path no amount of manual clicking reliably exercises.
 */
export function toStream(
  source: AsyncIterable<ChatEvent>,
  slot: Slot,
): ReadableStream<Uint8Array> {
  const iterator = source[Symbol.asyncIterator]();
  const encoder = new TextEncoder();

  // Once the controller is closed or errored, enqueue() throws. That throw
  // would surface inside a stream callback and can take the process down, so
  // every write is guarded on this instead.
  let done = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      // Safari withholds a streamed response from the page until roughly the
      // first kilobyte has arrived, which for a turn that spends its first
      // second thinking looks exactly like a hang. Padding with whitespace
      // needs no protocol surface: the shared line splitter drops blank lines
      // on both sides.
      controller.enqueue(encoder.encode(" ".repeat(2048) + "\n"));
    },

    // pull(), not an eager 'data' pump. The generator only advances when the
    // consumer asks for more, so a browser that stops reading propagates all
    // the way back to pausing the child's stdout. An eager loop would have
    // buffered the whole turn in the stream queue long before backpressure
    // could mean anything.
    async pull(controller) {
      if (done) return;

      try {
        const next = await iterator.next();

        if (next.done) {
          done = true;
          controller.close();
          return;
        }

        controller.enqueue(encoder.encode(JSON.stringify(next.value) + "\n"));
      } catch (cause) {
        // Post-headers, so this cannot become a 500 — the status shipped with
        // the first byte. runTurn already reports its own failures in-band;
        // reaching here means something outside it threw, and the honest move
        // is a terminal event the client can render rather than a truncated
        // chunked body that surfaces as a bare TypeError.
        console.error("[chat] stream failed:", cause);
        done = true;
        try {
          controller.enqueue(
            encoder.encode(
              JSON.stringify({
                type: "error",
                seq: Number.MAX_SAFE_INTEGER - 1,
                scope: "protocol",
                message: "The stream failed.",
              } satisfies ChatEvent) + "\n",
            ),
          );
          controller.enqueue(
            encoder.encode(
              JSON.stringify({
                type: "turn_end",
                seq: Number.MAX_SAFE_INTEGER,
                ok: false,
                subtype: "stream_error",
                costUsd: null,
                durationMs: 0,
              } satisfies ChatEvent) + "\n",
            ),
          );
        } catch {
          // Controller already gone; nothing left to tell anyone.
        }
        controller.close();
      }
    },

    /**
     * The single most important function in this file.
     *
     * `cancel` fires when the client disconnects — Next wires `request.signal`
     * from the underlying socket, and an aborted response cancels the stream.
     * Returning the iterator is what runs the generator's `finally`, which is
     * what kills the process group.
     *
     * The documented `iteratorToStream` example does not do this. Without it,
     * closing the tab leaves the generator parked forever on its next `await`,
     * the `finally` never runs, and the agent keeps running tools — with full
     * permissions — against a workspace nobody is watching.
     *
     * **And `iterator.return()` alone is not enough.** `start()` enqueues the
     * priming line, which fills the default one-chunk queue, so `pull()` is not
     * called until the response is actually read. A cancel that lands in that
     * window returns a generator still suspended at its start — and per spec
     * that runs neither the body nor the `finally`, so `runTurn` never releases
     * the concurrency slot. The registry then reports a turn that does not
     * exist, forever, and every later request gets 409 until the server
     * restarts. Releasing here as well is what closes that window; `release()`
     * is idempotent and identity-checked, so the generator's own `finally`
     * doing it again on the normal path is harmless.
     */
    async cancel(reason) {
      done = true;
      try {
        await iterator.return?.(reason);
      } catch (cause) {
        console.error("[chat] cancel failed:", cause);
      } finally {
        slot.release();
      }
    },
  });
}
