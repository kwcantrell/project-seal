import "server-only";

import { createClient as createSupabaseClient } from "@supabase/supabase-js";

import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from "@/lib/env";

/**
 * A Supabase client for work that outlives the request that authorized it.
 *
 * The cookie-backed client in `./server.ts` is correct for anything that
 * finishes before the response does, and wrong for anything that does not. Chat
 * turns are the second kind: `startLiveTurn` detaches the turn from its request
 * on purpose, so its `onEnd` persistence can run half an hour after the response
 * was sent (`TOTAL_TIMEOUT_MS` in `lib/claude/turn.ts`). Reaching for the
 * request's client there has a failure mode that is worse than the write it is
 * trying to do:
 *
 *   1. the access token captured at request time expires mid-turn;
 *   2. supabase-js notices on the next call and spends the refresh token,
 *      which the server rotates and invalidates;
 *   3. the new pair goes to `setAll`, which throws because the response is long
 *      gone, and `server.ts` swallows that throw by design;
 *   4. the browser is still holding the refresh token from step 2, which no
 *      longer works — so the user is signed out on their next navigation, by a
 *      background write they never asked for.
 *
 * This client cannot reach step 2. It holds no cookie adapter and no session:
 * the caller's access token is a bearer header and nothing else, so RLS still
 * sees the right user, and `autoRefreshToken`/`persistSession` are off so there
 * is no code path that could rotate anything.
 *
 * **The trade, stated plainly.** A turn that outlives its access token loses its
 * write, because there is nothing here that can renew one — and renewing one is
 * exactly the thing that breaks the session. There is no service-role key in
 * this project (see `supabase/migrations/0001_chats.sql`), so a privileged
 * writer is not on the table either. Losing a transcript is recoverable; being
 * silently logged out by it is not, and the failure is logged where the first
 * one was invisible.
 */
export function createDetachedClient(accessToken: string) {
  return createSupabaseClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      // What makes RLS see the signed-in user rather than `anon`. The
      // publishable key alone authenticates the *project*, not the person.
      headers: { Authorization: `Bearer ${accessToken}` },
    },
  });
}
