-- =============================================================================
-- 0001_chats.sql — conversations and the messages they contain
-- =============================================================================
--
-- The first application tables in this project. Everything before this used
-- Supabase for authentication only, so there is no migration tooling and no
-- ledger of what has been applied. This file is plain SQL, applied by hand, and
-- it establishes the convention: one numbered file per change, never edited
-- once it has been run anywhere.
--
-- It is written to be safely re-runnable — `if not exists` on every object,
-- `drop … if exists` before every policy and trigger — because with no ledger,
-- "has this already been applied?" has no answer other than applying it again.
-- That guards a double-apply; it does NOT reconcile drift. An existing table
-- whose shape differs is left alone rather than altered, so a change to
-- anything below belongs in 0002, not here.
--
-- ---------------------------------------------------------------------------
-- Why Row Level Security is the whole boundary, not a second opinion
-- ---------------------------------------------------------------------------
--
-- This app has no service-role key, anywhere. Every read and write below goes
-- through the signed-in user's own client (`utils/supabase/server.ts`, built on
-- the publishable key), which is the same credential the browser holds. There
-- is therefore no privileged path that could enforce ownership in application
-- code on the way past: PostgREST will happily serve any row these policies
-- permit, to anyone holding a session, whether or not the request came from
-- `lib/chat/store.ts`.
--
-- So the policies here are not defence in depth over an application check.
-- They are the only check. A table in this file with RLS left off is readable
-- by every registered user of the project.

begin;

-- ---------------------------------------------------------------------------
-- chats
-- ---------------------------------------------------------------------------

create table if not exists public.chats (
  -- This is also the *conversation id* passed to
  -- `deriveSessionId(userId, conversationId)` in `lib/claude/session.ts`, which
  -- turns it into the CLI session a turn resumes. That makes two things
  -- load-bearing about this column.
  --
  -- First, `uuid` rather than `text`: the derivation is an HMAC over the exact
  -- string, so a value that came back from storage in different case or
  -- formatting would address a different session and silently lose the
  -- conversation's history. Postgres normalises `uuid` to canonical lowercase
  -- on the way in and out; `text` would preserve whatever was written and make
  -- the round trip depend on the writer.
  --
  -- Second, a row must never change hands. The session id is bound to the
  -- owner's user id, so reassigning `user_id` would not transfer a
  -- conversation — it would point the new owner's turns at a session derived
  -- from the *old* owner's id, i.e. at someone else's transcript. The update
  -- policy below is what actually prevents that.
  id uuid primary key,

  -- `on delete cascade` so deleting an account takes its conversations with it.
  -- Transcripts of an agent running with full tool permissions are about the
  -- most sensitive thing this project stores; leaving them orphaned behind a
  -- deleted auth row would leave data with no owner to ask about it.
  user_id uuid not null references auth.users (id) on delete cascade,

  -- Nullable and unwritten for now: nothing generates titles yet, and the UI
  -- falls back to the first message. Present so adding titles later is a
  -- backfill rather than a migration on a table with rows in it.
  title text,

  created_at timestamptz not null default now(),

  -- Maintained by a trigger, never by the application. See
  -- `public.set_updated_at` below for why that distinction matters here.
  updated_at timestamptz not null default now()
);

-- The read path is exactly one query: "the most recent chat belonging to this
-- user", which this index answers as a single-row index scan with no sort.
--
-- The leading `user_id` also gives the cascade from `auth.users` an index to
-- delete through. Postgres does not index referencing columns automatically,
-- and without one, deleting an account seq-scans this table.
create index if not exists chats_user_id_updated_at_idx
  on public.chats (user_id, updated_at desc);

-- ---------------------------------------------------------------------------
-- messages
-- ---------------------------------------------------------------------------

create table if not exists public.messages (
  -- `text`, not `uuid`: this is the `UIMessage.id` the AI SDK generated, and
  -- its format is the SDK's business, not ours. Constraining it to uuid here
  -- would make an SDK id-generator change a data-loss bug in this table.
  --
  -- It is the primary key because the upsert in `saveMessage` conflicts on it:
  -- the same assistant message is written mid-turn as a snapshot and again when
  -- the turn ends, and both writes must land on one row.
  id text primary key,

  chat_id uuid not null references public.chats (id) on delete cascade,

  -- No 'system'. The system prompt is server-side and per-agent
  -- (`docker/agents.mjs`); it is not part of any conversation's history, and a
  -- system row appearing here would mean something upstream is persisting a
  -- prompt it should not be. Better a check violation than a silent record.
  role text not null check (role in ('user', 'assistant')),

  -- The serialised `SealUIMessage.parts`. Nothing in the database validates the
  -- shape — the contract lives in `lib/claude/ui-message.ts` and is re-checked
  -- on read in `lib/chat/store.ts`, which is the honest place for it, since
  -- the shape is a union that changes with the SDK version.
  --
  -- `jsonb` rather than `json` for the storage and index support. It does not
  -- preserve key order or duplicate keys; neither carries meaning in a
  -- `UIMessage`.
  parts jsonb not null,

  -- `SealMessageMetadata` — agent, session id, cost, duration, status. Null for
  -- user messages, which carry none.
  metadata jsonb,

  -- Set once, on insert, and deliberately never rewritten by the upsert: this
  -- is the ordering key for the transcript, so touching it on the end-of-turn
  -- write would make a long assistant message jump to the bottom of its own
  -- conversation. `saveMessage` omits the column from the upsert payload so the
  -- ON CONFLICT path cannot touch it.
  created_at timestamptz not null default now()
);

-- The only read: every message in one chat, oldest first. Also the index the
-- cascade from `chats` deletes through — same reasoning as on `chats.user_id`.
--
-- Ties are possible (`now()` is transaction start time, so rows written in one
-- transaction share it), which is why the reader adds `id` as a tiebreaker. It
-- is not a meaningful order, only a stable one — enough that two renders of an
-- unchanged conversation agree with each other.
create index if not exists messages_chat_id_created_at_idx
  on public.messages (chat_id, created_at);

-- ---------------------------------------------------------------------------
-- updated_at maintenance
-- ---------------------------------------------------------------------------

-- Why a trigger rather than setting the column from `lib/chat/store.ts`.
--
-- `chats.updated_at` is what orders the chat list and what
-- `resolveOrCreateChat` means by "most recent". Left to the application it
-- fails in two directions and neither is visible. A writer that forgets it
-- drops a live conversation to the bottom of the list. Worse, the column is
-- writable through PostgREST like any other: RLS restricts which *rows* a user
-- may write, never which *values* they may put in them, so a client could pin
-- its own chat to the top of the list — or to the year 3000 — by sending an
-- `updated_at` of its choosing. The trigger makes the value unforgeable
-- without needing a column-level grant to say so.
--
-- `set search_path = ''` (with everything below fully qualified) so the body
-- cannot be resolved against a schema the caller controls. These functions are
-- SECURITY INVOKER, which limits the damage, but a mutable search_path in a
-- trigger is a standing invitation and Supabase's own linter flags it.
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists chats_set_updated_at on public.chats;
create trigger chats_set_updated_at
  before update on public.chats
  for each row execute function public.set_updated_at();

-- "Most recent chat" has to mean the one most recently *talked in*, not the one
-- most recently created, or `resolveOrCreateChat` would reopen whichever chat
-- happened to be made last and a user's active conversation would drift down
-- the list as they used it.
--
-- Done here rather than as a second statement from the store so it is atomic
-- with the message write and cannot be forgotten by a future writer — the
-- realtime path and any backfill get it for free.
--
-- SECURITY INVOKER (the default) is deliberate: this UPDATE is subject to the
-- `chats` policies as the calling user, so the trigger cannot be steered into
-- touching a chat the caller does not own. It never needs to be — inserting
-- the message already required owning it.
create or replace function public.touch_chat_on_message()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  -- `set_updated_at` stamps this again with the same value on the way through.
  -- Redundant, and left explicit so the statement still reads correctly on its
  -- own if that trigger is ever removed.
  update public.chats set updated_at = now() where id = new.chat_id;
  return null;  -- AFTER trigger: the return value is ignored
end;
$$;

drop trigger if exists messages_touch_chat on public.messages;
create trigger messages_touch_chat
  after insert or update on public.messages
  for each row execute function public.touch_chat_on_message();

-- ---------------------------------------------------------------------------
-- Snapshot ordering
-- ---------------------------------------------------------------------------

-- `saveMessage` is an upsert, and the same assistant message is written twice:
-- once mid-turn as a snapshot of a message still streaming, and once when the
-- turn ends. `lib/claude/ui-message.ts` states the invariant those two writes
-- have to produce — a stored message with `status: 'streaming'` means the
-- server died mid-turn, and nothing else. This trigger is what makes that
-- true regardless of the order the two writes reach the database in: a write
-- that still says "streaming" can never replace one that already said done,
-- error or aborted.
--
-- `lib/chat/store.ts` also serialises writes per message id in process, so
-- under normal operation the two never race. That queue is per-worker and dies
-- with the process; this is the half of the guarantee that survives a restart,
-- a second instance, or a retry.
--
-- Scoped narrowly, on purpose:
--
--   * It refuses only streaming-over-terminal. It is not a general
--     last-writer-wins guard — there is no monotonic version column to build
--     one from, and inventing one would put ordering metadata in a table whose
--     other columns are all content.
--   * It fails open when the stored row has no status at all. User messages
--     carry none, and silently dropping their updates would be data loss with
--     nothing bought for it.
--   * If a message id is ever re-streamed after finishing, its snapshots are
--     dropped and the terminal write at the end still lands. The row ends
--     correct; only the intermediate states are stale.
--
-- Returning null skips the row's update, which also suppresses the AFTER
-- trigger above — so a refused snapshot does not bump `chats.updated_at`.
-- Correct: nothing changed.
create or replace function public.reject_stale_message_snapshot()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if old.metadata ->> 'status' is not null
     and old.metadata ->> 'status' <> 'streaming'
     and new.metadata ->> 'status' = 'streaming'
  then
    return null;
  end if;

  return new;
end;
$$;

drop trigger if exists messages_reject_stale_snapshot on public.messages;
create trigger messages_reject_stale_snapshot
  before update on public.messages
  for each row execute function public.reject_stale_message_snapshot();

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------

-- Not `force row level security`: that would apply the policies to the table
-- owner as well, which is the role this migration and any dashboard
-- maintenance run as, and locking those out of their own tables buys nothing
-- here — the owner role is not reachable from the app.
alter table public.chats enable row level security;
alter table public.messages enable row level security;

-- Supabase's default privileges on `public` grant `anon` table access, and
-- only the `to authenticated` on each policy would be standing between an
-- anonymous request and these rows. Revoking makes it two independent
-- refusals rather than one clause in a policy nobody re-reads.
revoke all on public.chats from anon;
revoke all on public.messages from anon;

grant select, insert, update, delete on public.chats to authenticated;
grant select, insert, update, delete on public.messages to authenticated;

-- Two notes that apply to every policy below.
--
-- `to authenticated` scopes the policy to signed-in requests. Without it a
-- policy also applies to `anon`, where `auth.uid()` is null and the comparison
-- is null rather than false — which denies today, but by accident of
-- three-valued logic rather than by intent.
--
-- `(select auth.uid())` rather than a bare `auth.uid()` so the planner hoists
-- it into an InitPlan and evaluates it once per statement instead of once per
-- row. On a message list that is the difference between one call and one per
-- message.

-- chats -----------------------------------------------------------------------

drop policy if exists "chats are readable by their owner" on public.chats;
create policy "chats are readable by their owner"
  on public.chats for select
  to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "chats are insertable by their owner" on public.chats;
create policy "chats are insertable by their owner"
  on public.chats for insert
  to authenticated
  with check ((select auth.uid()) = user_id);

-- Both clauses, and `with check` is the load-bearing one. `using` decides which
-- rows you may touch; `with check` decides what they may become. Without it a
-- user could update their own chat and set `user_id` to someone else's — which
-- is not "giving away a conversation" but the attack described on `chats.id`:
-- the recipient's turns would derive a session id from their own user id and
-- find nothing, while the row's history says otherwise.
drop policy if exists "chats are updatable by their owner" on public.chats;
create policy "chats are updatable by their owner"
  on public.chats for update
  to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- Nothing deletes chats yet. Granted anyway because RLS denies what it does not
-- grant, and a missing policy is not a safety feature — it is a silent
-- zero-rows-affected on the day a delete button is added, which reads as "the
-- delete didn't work" and gets debugged in the wrong file.
drop policy if exists "chats are deletable by their owner" on public.chats;
create policy "chats are deletable by their owner"
  on public.chats for delete
  to authenticated
  using ((select auth.uid()) = user_id);

-- messages --------------------------------------------------------------------

-- Ownership is transitive: `messages` has no `user_id`, so each policy asks
-- whether the parent chat belongs to the caller.
--
-- Two things about the shape of that check.
--
-- The `c.user_id = auth.uid()` term is written out even though the subquery is
-- executed as the calling user and is therefore already filtered by the `chats`
-- select policy. Leaning on that would couple the two silently: widening who
-- may read a chat would widen who may read its messages, with nothing in this
-- file to show for it.
--
-- And it is an inline `exists`, not a `security definer` helper function — the
-- usual Supabase pattern for this. A definer function would bypass `chats`'
-- own RLS, which is precisely the property we do not want to give up here.

drop policy if exists "messages are readable by the chat owner" on public.messages;
create policy "messages are readable by the chat owner"
  on public.messages for select
  to authenticated
  using (
    exists (
      select 1 from public.chats c
      where c.id = messages.chat_id
        and c.user_id = (select auth.uid())
    )
  );

drop policy if exists "messages are insertable by the chat owner" on public.messages;
create policy "messages are insertable by the chat owner"
  on public.messages for insert
  to authenticated
  with check (
    exists (
      select 1 from public.chats c
      where c.id = messages.chat_id
        and c.user_id = (select auth.uid())
    )
  );

-- Required for the upsert, not optional: PostgREST's merge-duplicates upsert is
-- `insert … on conflict do update`, and Postgres checks the INSERT policy *and*
-- the UPDATE policy for that statement. Without this, every end-of-turn write
-- to an existing message would fail.
--
-- `with check` again stops a message being re-parented into a chat the caller
-- does not own, which would otherwise be a way to write into someone else's
-- transcript one row at a time.
drop policy if exists "messages are updatable by the chat owner" on public.messages;
create policy "messages are updatable by the chat owner"
  on public.messages for update
  to authenticated
  using (
    exists (
      select 1 from public.chats c
      where c.id = messages.chat_id
        and c.user_id = (select auth.uid())
    )
  )
  with check (
    exists (
      select 1 from public.chats c
      where c.id = messages.chat_id
        and c.user_id = (select auth.uid())
    )
  );

drop policy if exists "messages are deletable by the chat owner" on public.messages;
create policy "messages are deletable by the chat owner"
  on public.messages for delete
  to authenticated
  using (
    exists (
      select 1 from public.chats c
      where c.id = messages.chat_id
        and c.user_id = (select auth.uid())
    )
  );

commit;
