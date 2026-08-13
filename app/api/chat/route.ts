import { randomUUID } from "node:crypto";
import * as z from "zod";

import { isChatAllowed } from "@/lib/claude/config";
import type { ChatEvent } from "@/lib/claude/events";
import { acquireSlot } from "@/lib/claude/registry";
import { runTurn, teeEvents, type EventSink } from "@/lib/claude/turn";
import { getOptionalUser } from "@/lib/dal";

/**
 * Streams one Claude CLI turn as NDJSON.
 *
 * A Route Handler rather than a Server Action, because a Server Action cannot
 * stream: its return value is serialized once and sent whole, actions dispatch
 * one-at-a-time per client so a long turn would queue the tab's entire action
 * queue behind it, and a pending action is discarded on navigation. The
 * bundled docs name LLM output as the use case for exactly this shape.
 *
 * Two things about this file are easy to "clean up" and expensive to get wrong:
 * the `no-transform` cache header and the `iterator.return()` in `cancel()`.
 * Both are commented at the line.
 *
 * A note on what this endpoint is. The prompt it accepts reaches an agent
 * running with `--permission-mode bypassPermissions` — a deliberate choice, but
 * it means this is a remote code execution endpoint wearing a chat box. The
 * checks below run in a fixed order and none of them is optional.
 */

// The child process, the filesystem, and the process-group kill are all Node
// APIs; there is no edge variant of this handler.
export const runtime = "nodejs";

// Reads cookies and streams. Nothing here is ever cacheable.
export const dynamic = "force-dynamic";

const RequestSchema = z.object({
  // Generous, but not unbounded: the prompt is written to a pipe and echoed
  // into a transcript, and an unbounded body is a trivial memory attack.
  prompt: z.string().min(1, "Prompt is required").max(100_000),
  /**
   * Absent on the first message of a conversation. Validated as a uuid because
   * it becomes an argv value and, downstream, a path segment under
   * `~/.claude/projects/`.
   */
  sessionId: z.uuid().optional(),
  /**
   * Set by the client only after a turn has actually succeeded. Resuming a
   * session whose transcript was never written fails, so "did the first turn
   * work" is state only the client has.
   */
  resume: z.boolean().default(false),
});

/**
 * Persistence and Realtime checkpoints attach here. Empty on purpose — see
 * `teeEvents` for the rule a sink has to obey.
 */
const SINKS: readonly EventSink[] = [];

export async function POST(request: Request): Promise<Response> {
  /* ---- 1. authentication ---- */

  // getOptionalUser, never verifySession. verifySession calls redirect(), which
  // here becomes a 307 to an HTML login page — and fetch follows redirects by
  // default, so the client would feed `<!DOCTYPE html>` to the NDJSON parser
  // and report a parse error instead of "you are signed out".
  const user = await getOptionalUser();
  if (!user) {
    return Response.json({ error: "Not signed in." }, { status: 401 });
  }

  /* ---- 2. authorization ---- */

  // Authentication is not the boundary: anyone who can sign up passes it. This
  // is. Fails closed when the allowlist is unset.
  if (!isChatAllowed(user.id)) {
    console.warn(`[chat] denied user ${user.id} (not in CHAT_ALLOWED_USER_IDS)`);
    return Response.json(
      { error: "This account is not allowed to use the agent." },
      { status: 403 },
    );
  }

  /* ---- 3. CSRF ---- */

  // Route Handlers get none of the origin checking Server Actions have built
  // in, and the request body here is code execution against a session cookie
  // the browser attaches automatically.
  const originError = checkOrigin(request);
  if (originError) {
    return Response.json({ error: originError }, { status: 403 });
  }

  /* ---- 4. body ---- */

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Malformed request body." }, { status: 400 });
  }

  const parsed = RequestSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid request." },
      { status: 400 },
    );
  }

  /* ---- 5. concurrency ---- */

  const turnId = randomUUID();
  const slot = acquireSlot(turnId, user.id);
  if (!slot) {
    return Response.json(
      { error: "A turn is already running. Wait for it to finish or stop it." },
      { status: 409 },
    );
  }

  // Everything that touches cookies is now done. That ordering matters: reading
  // the user may rotate the Supabase token, and the cookie writes for that have
  // to land on the response before it is constructed.
  const source = teeEvents(
    runTurn({
      prompt: parsed.data.prompt,
      // No session id means a new conversation. Generating it here rather than
      // letting the CLI choose means the client can resume even if the first
      // turn's init frame never arrives.
      sessionId: parsed.data.sessionId ?? randomUUID(),
      resume: parsed.data.resume && parsed.data.sessionId !== undefined,
      userId: user.id,
      slot,
    }),
    SINKS,
  );

  return new Response(toStream(source), {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",

      // `no-transform` is the opt-out honoured by compressing proxies, which
      // is what this is defending against — nginx, Cloudflare, and anything
      // else between here and the browser will happily buffer a stream into
      // zlib and deliver the whole turn at once.
      //
      // It is *not* needed for Next itself, despite how often that is claimed.
      // Measured on 16.3.0 `next start`: a streamed Route Handler response is
      // never compressed, with or without this header, for x-ndjson,
      // text/plain, application/json, or text/event-stream — while a static
      // HTML page over the same server is gzipped, so the middleware is
      // certainly active. If a future version regresses that, the symptom is
      // tokens arriving in one lump at the end, and this line is the first
      // thing to check rather than the first thing to suspect.
      "Cache-Control": "no-cache, no-store, no-transform",

      // The nginx-specific form of the same request.
      "X-Accel-Buffering": "no",

      // NDJSON is not a type any browser sniffs usefully, and this response
      // contains attacker-influenced text.
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * Same-origin only, and same-origin proved by a header the page cannot forge.
 *
 * Requiring `application/json` is the second half: it is not a content type a
 * cross-site `<form>` can produce, so it forces a preflight that a simple
 * request cannot satisfy. Returns an error message, or null when allowed.
 */
function checkOrigin(request: Request): string | null {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return "Expected application/json.";
  }

  const origin = request.headers.get("origin");

  // Absent Origin is not a same-origin proof, but browsers omit it on some
  // same-origin requests. The content-type requirement above already excludes
  // the cross-site forms that could reach here without one.
  if (origin === null) return null;

  const host = request.headers.get("host");
  if (!host) return "Missing Host header.";

  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return "Invalid Origin header.";
  }

  return originHost === host ? null : "Cross-origin request rejected.";
}

/**
 * Bridges the pull-model turn generator to a `ReadableStream`.
 *
 * Adapted from the bundled `iteratorToStream` example with one addition that
 * the example omits and that matters enormously here — see `cancel`.
 */
function toStream(source: AsyncIterable<ChatEvent>): ReadableStream<Uint8Array> {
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
     */
    async cancel(reason) {
      done = true;
      try {
        await iterator.return?.(reason);
      } catch (cause) {
        console.error("[chat] cancel failed:", cause);
      }
    },
  });
}
