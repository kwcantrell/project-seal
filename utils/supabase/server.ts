import "server-only";

import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";

import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from "@/lib/env";

/**
 * Per-request Supabase client for Server Components, Server Actions and Route
 * Handlers.
 *
 * A new client per request is required, not an optimization: the client closes
 * over this request's cookie store, so a module-level singleton would serve one
 * user's session to everyone.
 *
 * `cookies()` is awaited inside rather than passed in — it is async in Next 16
 * (sync access was removed entirely), and taking it as a parameter would make
 * every call site repeat the await.
 */
export async function createClient() {
  const cookieStore = await cookies();

  return createServerClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          cookiesToSet.forEach(({ name, value, options }) =>
            cookieStore.set(name, value, options),
          );
        } catch {
          // Setting cookies is not supported during Server Component render —
          // HTTP does not allow it once streaming has begun, so Next throws.
          //
          // This catch is load-bearing, not defensive padding. Supabase calls
          // setAll whenever it rotates an access token, which happens on any
          // read from a Server Component, so without it every expired-token
          // page render would crash. Swallowing it is safe because proxy.ts
          // performs the same refresh on each navigation in a context that CAN
          // write cookies, and that is what actually persists the new token.
        }
      },
    },
  });
}
