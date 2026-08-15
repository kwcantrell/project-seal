import { createChat } from "@/lib/chat/store";
import { guardAgentUser } from "@/lib/claude/route-guard";

/**
 * Mints an empty chat and returns its id.
 *
 * "New conversation" needs this because the chat id became the server's when
 * transcripts started being stored. Clearing the client's message list alone
 * does start a fresh CLI session — `resume` is derived from the messages — but
 * it leaves the old transcript attached to the same id, so a reload brings the
 * previous conversation back underneath the new turn.
 *
 * Deliberately not a Server Action. One would have to be invoked from an event
 * handler, which requires wrapping the call in a transition, and this panel is
 * one where reaching for `startTransition` at all is a trap worth not
 * re-introducing next to a streaming hook.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  const { user, error } = await guardAgentUser("chat-new", request);
  if (error) return error;

  try {
    const id = await createChat(user.id);
    return Response.json({ id });
  } catch (cause) {
    // Unlike the persistence on the turn path, this failure is worth reporting:
    // the user asked for a new conversation and silently continuing in the old
    // one would be the wrong answer to give them.
    console.error("[chat] could not create a chat:", cause);
    return Response.json({ error: "Could not start a new conversation." }, { status: 500 });
  }
}
