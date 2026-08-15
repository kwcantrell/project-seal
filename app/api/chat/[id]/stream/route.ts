import { createUIMessageStreamResponse } from "ai";

import { getLiveTurn } from "@/lib/claude/live-turn";
import { guardAgentUser } from "@/lib/claude/route-guard";

/**
 * Reattaches a reloaded tab to the turn that is still running.
 *
 * `useChat({ resume: true })` calls this on mount, so it runs on *every* page
 * load of a chat surface — almost always with no turn in flight. That is why the
 * empty answer is a `204` and not an empty stream: the hook treats no-content as
 * "nothing to resume" and stops, while an open stream that never produces a
 * chunk would leave it waiting.
 *
 * The turn survives a disconnect because `startLiveTurn` owns its lifetime
 * rather than the request that started it. Everything this route does is
 * subscribe; it cannot start, extend or end a turn.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  // The same gates as POST /api/chat. Resuming a stream replays the whole turn
  // so far, including every tool call and its output — it is a read of the same
  // material and gets the same boundary. No request is passed because this is a
  // GET: it changes nothing, so the CSRF half does not apply.
  const { user, error } = await guardAgentUser("chat-resume");
  if (error) return error;

  const { id } = await params;

  // Scoped by user, not just by chat id. `getLiveTurn` returns null for a turn
  // belonging to someone else rather than reporting that one exists, so a
  // guessed chat id is indistinguishable from an idle one — and null for a turn
  // that has already been stored, which is the difference between reattaching to
  // work in flight and replaying a finished answer on top of the copy the page
  // just loaded.
  const live = getLiveTurn(id, user.id);
  if (!live) return new Response(null, { status: 204 });

  return createUIMessageStreamResponse({
    stream: live.subscribe(),
    headers: {
      // Same reasoning as the POST route: the SDK's defaults omit both of these
      // and `prepareHeaders` only fills gaps.
      "Cache-Control": "no-cache, no-store, no-transform",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
