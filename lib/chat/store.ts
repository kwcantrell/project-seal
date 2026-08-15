import "server-only";

import { randomUUID } from "node:crypto";

import { safeValidateUIMessages } from "ai";
import { cache } from "react";

import type { SealUIMessage } from "@/lib/claude/ui-message";
import { createDetachedClient } from "@/utils/supabase/detached";
import { createClient } from "@/utils/supabase/server";

/**
 * Persistence for chat conversations and the messages in them.
 *
 * Every function here goes through the *signed-in user's own* Supabase client.
 * There is no service-role key in this project, so there is no privileged path
 * to fall back on and no application-level ownership check that could substitute
 * for one: `supabase/migrations/0001_chats.sql` is where ownership is actually
 * enforced, by Row Level Security, and the same rules apply to a request made
 * from the browser with the publishable key.
 *
 * Which raises the obvious question about the `userId` parameter on every
 * function below, since RLS already knows who is asking. It is there because the
 * failure this module can plausibly suffer is not a forged request — it is a
 * server-side mix-up, one render pass handing another user's `chatId` to a
 * loader. RLS turns that into an empty result set, which is indistinguishable
 * from an empty conversation and would be read as "the history is gone". Taking
 * the id explicitly and checking it turns the same bug into a named error at the
 * call site that caused it. It is not a second security boundary and should not
 * be described as one; it is the diagnostic that makes the first one legible.
 */

/**
 * What the database gives back. Deliberately loose: the Supabase client is
 * built without generated `Database` types, so `data` arrives as `any` and
 * anything stricter here would be a claim, not a check. The real narrowing
 * happens in `toSealMessages`.
 */
type ChatRow = { id: string };
type MessageRow = {
  id: string;
  role: string;
  parts: unknown;
  metadata: unknown;
};

type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

/**
 * The user's current conversation and its history, creating one if they have
 * none.
 *
 * Wrapped in React `cache()` for the same reason `readUser` in `lib/dal.ts` is:
 * two server components mount the chat panel, and without it a single render
 * would issue two of everything below — including, for a brand-new user, two
 * inserts, leaving an orphan empty chat behind on every first visit.
 *
 * **This function does not throw.** It backs a page render, and the alternative
 * to degrading is a dashboard that 500s because a table is missing or the
 * database is briefly unreachable. On failure it returns a fresh uuid and no
 * history: the panel renders, and a turn started against that id still works,
 * because `deriveSessionId` only needs a uuid and the CLI session lives outside
 * this database entirely. What is lost is persistence — `saveMessage` will
 * reject against an id with no row behind it, and a reload starts over. That is
 * the trade, made explicitly: a usable degraded chat over a broken page, with
 * the cause on the server log rather than in the user's face.
 */
export const resolveOrCreateChat = cache(
  async (userId: string): Promise<{ id: string; messages: SealUIMessage[] }> => {
    try {
      const supabase = await createClient();

      const { data, error } = await supabase
        .from("chats")
        .select("id")
        .eq("user_id", userId)
        // Most recently *talked in*, not most recently created — see the
        // `touch_chat_on_message` trigger in the migration.
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        throw new Error(`Could not read chats for ${userId}.`, { cause: error });
      }

      if (data) {
        // No `assertChatOwned` on this path: the `eq("user_id", userId)` above
        // is that check, expressed as a filter rather than a second round trip.
        const { id } = data as ChatRow;
        return { id, messages: await readMessages(supabase, id) };
      }

      return { id: await createChat(userId), messages: [] };
    } catch (cause) {
      console.error(
        "[chat/store] could not resolve a chat; continuing without persistence:",
        cause,
      );
      return { id: randomUUID(), messages: [] };
    }
  },
);

/**
 * Starts an empty conversation and returns its id.
 *
 * The id is generated here rather than by the database so it can be returned
 * without a second round trip, and because this value is the *conversation id*
 * that `deriveSessionId(userId, conversationId)` hashes — generating it in one
 * named place makes that contract findable. `randomUUID()` produces the
 * canonical lowercase form the `uuid` column stores, so the value survives the
 * round trip byte for byte, which is what keeps the derived session stable.
 *
 * Unlike `resolveOrCreateChat` this throws. A caller asking for a new chat is
 * asking for a row to exist; handing back an id that is not in the table would
 * be a lie that only surfaces later, as a foreign key error on the first save.
 */
export async function createChat(userId: string): Promise<string> {
  const id = randomUUID();
  const supabase = await createClient();

  const { error } = await supabase
    .from("chats")
    .insert({ id, user_id: userId });

  if (error) {
    throw new Error(`Could not create a chat for ${userId}.`, { cause: error });
  }

  return id;
}

/**
 * The full history of one conversation, oldest first.
 *
 * Two round trips, not one: ownership is asserted against `chats` before the
 * messages are read. An embedded join would do it in a single request, but it
 * would put the ownership rule inside a PostgREST resource embed — resolved
 * from a schema cache, silently degrading to a 400 if that cache is stale after
 * a migration. This shape is boring and stays correct.
 */
export async function loadMessages(
  chatId: string,
  userId: string,
): Promise<SealUIMessage[]> {
  const supabase = await createClient();
  await assertChatOwned(supabase, chatId, userId);
  return readMessages(supabase, chatId);
}

/**
 * Writes one message, creating it or replacing the stored copy.
 *
 * An upsert because the same assistant message is written twice: a snapshot
 * while the turn is still streaming, and the finished message when it ends.
 * Ordering between those two writes is handled in two places, and both are
 * needed.
 *
 * In process, calls are serialised per message id (see `serialize`), so the
 * order `saveMessage` is *called* is the order the writes *commit*. That matters
 * because the caller is a sink on the event stream (`teeEvents` in
 * `lib/claude/turn.ts`) which invokes it synchronously and does not await it —
 * so without a queue two writes for one message would be in flight at once and
 * the database would keep whichever finished last.
 *
 * In the database, a `before update` trigger refuses a write that says
 * `status: 'streaming'` on a row that already reached a terminal status. The
 * queue is per-worker and dies with the process; the trigger is what still holds
 * across a restart, a second instance, or a retry.
 *
 * **The returned promise rejects on failure and the caller must handle it.**
 * `teeEvents` catches what a sink *throws*, not what its promise rejects with,
 * and an unhandled rejection terminates the Node process. Persistence failures
 * are reported rather than swallowed because a silently unsaved transcript is
 * only discovered on the next page load, by which point the turn is gone — but
 * that only helps if the fire-and-forget call site attaches a `catch`.
 */
export async function saveMessage(args: {
  chatId: string;
  userId: string;
  message: SealUIMessage;
  /**
   * The client to write through, for a caller whose request is already over.
   * See `detachedWriter` below; omitted, this builds the request's own.
   */
  client?: SupabaseClient;
}): Promise<void> {
  const { chatId, userId, message } = args;

  // The table's check constraint would reject this anyway; catching it here
  // names the actual problem, which is that a system prompt reached the
  // persistence layer at all. System prompts are per-agent and server-side —
  // they are not part of a conversation's history.
  if (message.role === "system") {
    throw new Error(`Refusing to persist a system message (${message.id}).`);
  }

  // Built before entering the queue: `createClient` awaits `cookies()`, and
  // doing that in the caller's own turn of the event loop keeps it plainly
  // inside the request it belongs to rather than in a continuation scheduled
  // behind someone else's write. A caller that has no request left to be inside
  // brings its own client instead — that is what `detachedWriter` is for, and
  // reading `cookies()` on that path is precisely the bug it avoids.
  const supabase = args.client ?? (await createClient());

  return serialize(message.id, async () => {
    await assertChatOwned(supabase, chatId, userId);

    const { error } = await supabase.from("messages").upsert(
      {
        id: message.id,
        chat_id: chatId,
        role: message.role,
        parts: message.parts,
        // `?? null` rather than omitting the key: on the update path PostgREST
        // only touches the columns it was sent, so an omitted `metadata` would
        // leave a stale one behind instead of clearing it.
        metadata: message.metadata ?? null,
      },
      // `created_at` is absent from the payload on purpose. It is the
      // transcript's ordering key, and including it would move a long
      // assistant message to the bottom of its own conversation the moment the
      // end-of-turn write landed.
      { onConflict: "id" },
    );

    if (error) {
      throw new Error(`Could not save message ${message.id}.`, { cause: error });
    }
  });
}

/**
 * A writer for a caller that will still be writing after its response is sent.
 *
 * **Call this during the request; use the result whenever.** That split is the
 * whole point — everything that touches cookies happens here, and what comes
 * back holds only a bearer token. `utils/supabase/detached.ts` has the long
 * version of why using the request's own client from a detached turn can sign
 * the user out.
 *
 * `getSession()` rather than `getUser()`, and that is not the mistake `lib/dal.ts`
 * warns about. There the question is *who is this*, and only `getUser()` answers
 * it, because `getSession()` decodes a cookie it does not verify. Here the caller
 * has already been through `guardAgentUser`, so identity is settled and the
 * question is the different one `getSession()` is actually for: hand me the token
 * that identity arrived on, so a later write can present it. A forged token gets
 * a forger nothing — Postgres validates the JWT, and RLS answers to what it says.
 *
 * Returns null when there is no session to forward, which the caller should treat
 * as "this turn will not be stored" rather than falling back to the request's
 * client.
 */
export async function detachedWriter(): Promise<SupabaseClient | null> {
  const supabase = await createClient();

  const { data, error } = await supabase.auth.getSession();
  if (error || !data.session) {
    console.error("[chat/store] no session to detach a writer from:", error);
    return null;
  }

  return createDetachedClient(data.session.access_token);
}

/**
 * Confirms the chat exists *and* belongs to this user, as one filter.
 *
 * Splitting it — fetch by id, then compare `user_id` in JavaScript — would read
 * the same but is a different query: RLS already hides other users' chats, so
 * the fetch returns nothing and the comparison never runs, and the code would
 * appear to check something it does not. Written this way the filter and the
 * policy say the same thing, and the error below is reached for either reason.
 */
async function assertChatOwned(
  supabase: SupabaseClient,
  chatId: string,
  userId: string,
): Promise<void> {
  const { data, error } = await supabase
    .from("chats")
    .select("id")
    .eq("id", chatId)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    throw new Error(`Could not verify chat ${chatId}.`, { cause: error });
  }

  if (!data) {
    throw new Error(`Chat ${chatId} does not exist or is not owned by ${userId}.`);
  }
}

/** Reads a chat's messages. Ownership is the caller's job — see `loadMessages`. */
async function readMessages(
  supabase: SupabaseClient,
  chatId: string,
): Promise<SealUIMessage[]> {
  const { data, error } = await supabase
    .from("messages")
    .select("id, role, parts, metadata")
    .eq("chat_id", chatId)
    .order("created_at", { ascending: true })
    // Tiebreaker, not an order. `created_at` defaults to `now()`, which is
    // transaction start time, so rows written together share a timestamp; `id`
    // is arbitrary but stable, which is enough that two renders of an unchanged
    // conversation do not disagree about the sequence.
    .order("id", { ascending: true });

  if (error) {
    throw new Error(`Could not read messages for chat ${chatId}.`, {
      cause: error,
    });
  }

  return toSealMessages((data ?? []) as MessageRow[]);
}

/**
 * Turns stored rows back into typed messages.
 *
 * What is actually checked, and what is not.
 *
 * `parts` is validated properly. `safeValidateUIMessages` is the SDK's own
 * schema for the part union, so a row written by an older version of
 * `ui-stream.ts` — or hand-edited in the dashboard — cannot reach the renderer
 * as a shape it will crash on. Worth doing because `jsonb` guarantees only that
 * the column is JSON; the part contract lives entirely in TypeScript, where the
 * database cannot see it.
 *
 * `metadata` is **not** validated. Without a `metadataSchema` the SDK types it
 * as `unknown` and passes it straight through, so what lands in
 * `SealMessageMetadata` is a cast: a stored `agent` naming a chat agent that no
 * longer exists, or a `status` this build has never heard of, arrives as if it
 * were valid and reaches the UI. That is deliberate. A strict schema would drop
 * whole messages the day an enum is renamed, and losing a transcript is a worse
 * outcome than rendering an unfamiliar agent chip — the fields are labels, not
 * control flow.
 *
 * The batch call is the fast path. When it fails, messages are re-validated one
 * at a time so a single unreadable row costs that row rather than the whole
 * conversation, and each casualty is logged with its id so it can be found.
 */
async function toSealMessages(rows: MessageRow[]): Promise<SealUIMessage[]> {
  const candidates = rows.map((row) => ({
    id: row.id,
    role: row.role,
    parts: row.parts,
    // The column is nullable and comes back as `null`, but `metadata` is an
    // optional property — `undefined` is the shape the type describes.
    metadata: row.metadata ?? undefined,
  }));

  const batch = await safeValidateUIMessages<SealUIMessage>({
    messages: candidates,
  });
  if (batch.success) return batch.data;

  const kept: SealUIMessage[] = [];
  for (const candidate of candidates) {
    const one = await safeValidateUIMessages<SealUIMessage>({
      messages: [candidate],
    });

    if (one.success) {
      kept.push(...one.data);
      continue;
    }

    console.error(
      `[chat/store] dropping unreadable message ${candidate.id}:`,
      one.error.message,
    );
  }

  return kept;
}

/**
 * The tail of the pending write chain for each message id, so writes to one
 * message commit in the order they were issued.
 *
 * Keyed by message id rather than chat id on purpose: two different messages in
 * one conversation have no ordering relationship worth enforcing, and
 * serialising the whole chat would put the end-of-turn write behind every
 * snapshot in it for no benefit.
 */
const writeChains = new Map<string, Promise<unknown>>();

function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = writeChains.get(key) ?? Promise.resolve();

  // `then(work, work)` — the successor runs whether or not the predecessor
  // succeeded. A failed write must not strand every later write for the same
  // message, which is exactly the case where the final, complete version is
  // still to come.
  const run = previous.then(work, work);

  // The chain the *next* caller waits on swallows rejections, so a caller who
  // ignores their own failure cannot turn it into an unhandled rejection in an
  // unrelated request. `run` keeps the rejection for this caller.
  const tail = run.catch(() => {});
  writeChains.set(key, tail);

  // Drop the entry once nothing is queued behind it, or this map grows by one
  // entry per message for the lifetime of the process. Guarded on identity so a
  // write scheduled in the meantime is not evicted along with it.
  void tail.then(() => {
    if (writeChains.get(key) === tail) writeChains.delete(key);
  });

  return run;
}
