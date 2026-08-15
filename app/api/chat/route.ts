import { createUIMessageStreamResponse } from "ai";
import * as z from "zod";

import { CHAT_AGENTS, DEFAULT_AGENT } from "@/lib/claude/agents";
import { startLiveTurn } from "@/lib/claude/live-turn";
import { acquireSlot } from "@/lib/claude/registry";
import { guardAgentUser } from "@/lib/claude/route-guard";
import { deriveSessionId } from "@/lib/claude/session";
import type { SealUIMessage } from "@/lib/claude/ui-message";
import { assembleMessage } from "@/lib/chat/assemble";
import { detachedWriter, saveMessage } from "@/lib/chat/store";

/**
 * Streams one Claude CLI turn as an AI SDK UI message stream.
 *
 * A Route Handler rather than a Server Action, because a Server Action cannot
 * stream: its return value is serialized once and sent whole, actions dispatch
 * one-at-a-time per client so a long turn would queue the tab's entire action
 * queue behind it, and a pending action is discarded on navigation.
 *
 * A note on what this endpoint is. The prompt it accepts reaches an agent
 * running with `--permission-mode bypassPermissions` — a deliberate choice, but
 * it means this is a remote code execution endpoint wearing a chat box. The
 * checks below run in a fixed order and none of them is optional.
 *
 * **The turn no longer belongs to this request.** It is started on the registry
 * and this response merely subscribes to it, so closing the tab unsubscribes
 * rather than cancelling. That inversion is what makes `GET [id]/stream` able to
 * reattach after a reload, and it is why stopping is now an explicit POST to
 * `[id]/stop` instead of a socket close. See `lib/claude/live-turn.ts`.
 */

// The child process, the filesystem, and the process-group kill are all Node
// APIs; there is no edge variant of this handler.
export const runtime = "nodejs";

// Reads cookies and streams. Nothing here is ever cacheable.
export const dynamic = "force-dynamic";

/**
 * Generous, but not unbounded: the prompt is written to a pipe and echoed into a
 * transcript, and an unbounded body is a trivial memory attack.
 */
const MAX_PROMPT_CHARS = 100_000;

/**
 * The incoming message is validated for the few fields this route actually uses
 * rather than against the full `UIMessage` shape.
 *
 * Deliberate: the SDK owns that type and it gains parts between releases, so a
 * mirrored schema here would reject a message the client legitimately sent the
 * first time the SDK added a part kind. What must be checked is checked — the
 * role, and that there is text to send — and the rest is stored as-is.
 */
const RequestSchema = z.object({
  /**
   * The chat id, opaque and generated client-side — and deliberately **not** the
   * session id. The session id is derived from this and the caller's own user
   * id, so naming someone else's chat still reaches your own session. See
   * `lib/claude/session.ts`.
   */
  id: z.uuid(),
  message: z.object({
    id: z.string().min(1).max(200),
    role: z.literal("user"),
    parts: z
      .array(z.object({ type: z.string(), text: z.string().optional() }).passthrough())
      .min(1),
  }),
  /**
   * Set by the client only after a turn has actually succeeded. Resuming a
   * session whose transcript was never written fails, so "did the first turn
   * work" is state only the client has.
   */
  resume: z.boolean().default(false),
  /**
   * Which agent to run this turn as. An enum, not a string: two hops from here
   * the value becomes `--agent` on a command line, and the bridge — which owns
   * that command line — checks it again against the definitions it built.
   */
  agent: z.enum(CHAT_AGENTS).default(DEFAULT_AGENT),
});

export async function POST(request: Request): Promise<Response> {
  /* ---- 1-3. authentication, authorization, CSRF ---- */

  // Authentication is not the boundary here: anyone who can sign up passes it.
  // The allowlist is, and it fails closed when unset. The origin and
  // content-type checks are the third gate — Route Handlers get none of the
  // origin checking Server Actions have built in, and this request body is code
  // execution against a session cookie the browser attaches automatically.
  const { user, error: denied } = await guardAgentUser("chat", request);
  if (denied) return denied;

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

  const prompt = promptFrom(parsed.data.message.parts);
  if (!prompt) {
    return Response.json({ error: "Prompt is required." }, { status: 400 });
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    return Response.json({ error: "Prompt is too long." }, { status: 400 });
  }

  /* ---- 5. concurrency ---- */

  const slot = acquireSlot(crypto.randomUUID(), user.id);
  if (!slot) {
    return Response.json(
      { error: "A turn is already running. Wait for it to finish or stop it." },
      { status: 409 },
    );
  }

  /* ---- 6. persist the prompt, then run ---- */

  const chatId = parsed.data.id;

  // Before the turn, not after: a turn that dies badly should still leave the
  // question in the transcript. A failure here must not cost the user their
  // turn, so it is logged rather than thrown.
  try {
    // Cast rather than reconstruct: the schema is deliberately loose (see its
    // comment) and `passthrough` has preserved whatever part fields the SDK sent
    // that this route does not model. Rebuilding the message from the validated
    // subset would silently drop them.
    await saveMessage({
      chatId,
      userId: user.id,
      message: parsed.data.message as unknown as SealUIMessage,
    });
  } catch (cause) {
    console.error("[chat] could not persist the user message:", cause);
  }

  const sessionId = deriveSessionId(user.id, chatId);

  // Built now, used much later. `onEnd` runs from a floating pump that can
  // outlive this response by half an hour, and a client that reads cookies at
  // that point can spend the user's refresh token with no way to hand the new
  // one back — see `utils/supabase/detached.ts`. Null means the turn will not be
  // stored, which is worth a log and not worth refusing the turn over.
  const writer = await detachedWriter();

  const live = startLiveTurn({
    chatId,
    userId: user.id,
    agent: parsed.data.agent,
    sessionId,
    prompt,
    resume: parsed.data.resume,
    slot,
    // Never allowed to reject. `saveMessage` rejects on failure, and a rejection
    // that escapes a fire-and-forget callback is an unhandled rejection, which
    // takes the Node process down — losing every other turn on the server along
    // with this one. Persistence is bookkeeping; the turn is the product.
    onEnd: async (chunks) => {
      if (!writer) {
        console.error(`[chat] no writer; the turn for chat ${chatId} was not stored`);
        return;
      }
      try {
        const message = await assembleMessage(chunks);
        if (!message) return;
        await saveMessage({ chatId, userId: user.id, message, client: writer });
      } catch (cause) {
        console.error(`[chat] could not persist the turn for chat ${chatId}:`, cause);
      }
    },
  });

  // Everything that touches cookies is now done — including, and this is the
  // one that is easy to lose, the client `onEnd` will write through half an hour
  // from now. That ordering matters: reading the user, writing the prompt and
  // reading the session may each rotate the Supabase token, and the cookie
  // writes for that have to land on the response before it is built.
  return createUIMessageStreamResponse({
    stream: live.subscribe(),
    headers: {
      // `no-transform` is the opt-out honoured by compressing proxies, which is
      // what this is defending against — nginx, Cloudflare, and anything else
      // between here and the browser will happily buffer a stream into zlib and
      // deliver the whole turn at once. The SDK's own defaults set `no-cache`
      // but not this, and `prepareHeaders` only fills gaps, so setting it here
      // wins. If a turn ever arrives in one lump at the end, check this first.
      "Cache-Control": "no-cache, no-store, no-transform",

      // Also absent from the SDK's defaults. This response carries
      // attacker-influenced text.
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * The prompt the user actually typed, recovered from the message parts.
 *
 * Only text parts contribute. A file or data part carries no instruction the CLI
 * could act on, and silently stringifying one into the prompt would put
 * attacker-influenced JSON where the user believes their own words are.
 */
function promptFrom(parts: { type: string; text?: string }[]): string {
  return parts
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n\n")
    .trim();
}
