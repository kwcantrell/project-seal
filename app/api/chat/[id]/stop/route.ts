import * as z from "zod";

import { getLiveTurn } from "@/lib/claude/live-turn";
import { guardAgentUser } from "@/lib/claude/route-guard";
import type { SealUIMessage } from "@/lib/claude/ui-message";
import { saveMessage } from "@/lib/chat/store";

/**
 * Stops a running turn, on purpose.
 *
 * Stopping used to need no endpoint at all: the browser closed the socket and
 * the disconnect *was* the cancel signal, all the way down to a process-group
 * kill in the container. Resume makes that impossible — a turn has to outlive a
 * closed socket for a reload to reattach to it — so the two meanings that used
 * to share one mechanism are now separate. A disconnect unsubscribes; this
 * endpoint cancels.
 *
 * The practical consequence worth remembering: **route cleanup must never call
 * this.** Navigating away is a disconnect, and turning it back into a stop would
 * undo the feature this split exists for.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The partial assistant message the client has accumulated, so a stopped turn
 * keeps the work it did. Validated as loosely as the POST route validates an
 * incoming user message, and for the same reason: the SDK owns this shape.
 */
const StopSchema = z.object({
  assistantMessage: z
    .object({
      id: z.string().min(1).max(200),
      role: z.literal("assistant"),
      parts: z.array(z.object({ type: z.string() }).passthrough()),
    })
    .passthrough()
    .optional(),
});

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  // State-changing and cookie-authenticated, so it gets the request too: the
  // same CSRF standing the POST /api/chat body has.
  const { user, error } = await guardAgentUser("chat-stop", request);
  if (error) return error;

  const { id } = await params;

  let body: unknown = {};
  try {
    body = await request.json();
  } catch {
    // A stop with no body is still a valid stop — it just saves nothing.
  }

  const parsed = StopSchema.safeParse(body ?? {});

  // Persist before killing. The kill races the turn's own `onEnd`, and losing
  // the partial transcript is the one outcome that cannot be recovered by
  // retrying; a duplicate write can, because `saveMessage` upserts.
  //
  // "Upserts" is load-bearing and was not always true of these two writes. The
  // id below is the client's copy of the message id the server minted and
  // stamped on `start` (see `createUIMapper`'s `messageId`), so this write and
  // `onEnd`'s land on one row instead of leaving a partial answer and a complete
  // one side by side in the transcript. It also puts both in the same per-id
  // queue in `saveMessage`, so they cannot be in flight at once.
  //
  // Which leaves the order they arrive in, and the answer is that this snapshot
  // is *supposed* to still say `status: 'streaming'`. It is what makes the
  // `reject_stale_message_snapshot` trigger drop it when the turn has already
  // finished and stored its own version — a stop that arrived a moment too late
  // must not overwrite a completed answer with the partial the client had.
  // Stamping it `aborted` here to look tidier is exactly how that would happen.
  if (parsed.success && parsed.data.assistantMessage) {
    try {
      await saveMessage({
        chatId: id,
        userId: user.id,
        message: parsed.data.assistantMessage as unknown as SealUIMessage,
      });
    } catch (cause) {
      console.error("[chat] could not persist a stopped turn:", cause);
    }
  }

  // Idempotent by design. A stop that arrives after the turn already ended — a
  // double click, a retry, a slow network — is a success, not a 404: the user
  // asked for it to be stopped and it is stopped.
  const live = getLiveTurn(id, user.id);
  live?.kill();

  return Response.json({ ok: true });
}
