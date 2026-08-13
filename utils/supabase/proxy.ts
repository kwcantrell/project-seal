import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

import { SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from "@/lib/env";

/**
 * Session refresh for proxy.ts.
 *
 * Deliberately NOT named `middleware.ts`, unlike the upstream Supabase guide.
 * Next 16 renamed the root file convention `middleware` -> `proxy`, and having
 * both a `middleware.*` and a `proxy.*` at the root is a hard build error. This
 * module is a plain import rather than a file convention so the name is only
 * cosmetic, but calling it `middleware.ts` invites someone to promote it to the
 * project root and break the build.
 */
export async function updateSession(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(
    SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          // Written to the request first so anything reading cookies later in
          // this same pass sees the refreshed values, then to the response so
          // the browser actually receives them. Both halves are required.
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value),
          );
          supabaseResponse = NextResponse.next({ request });
          cookiesToSet.forEach(({ name, value, options }) =>
            supabaseResponse.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  // This call is the entire point of the module. getUser() validates the token
  // against the auth server and, when it has expired, exchanges the refresh
  // token for a new one — which fires setAll above and puts the rotated cookies
  // on the response. Omitting it (as the published quickstart snippet does)
  // leaves a client that is constructed and never used, so sessions expire and
  // users are silently signed out.
  //
  // getUser(), never getSession(): getSession() decodes the cookie without
  // verifying it, so a forged one passes.
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Callers must return THIS response object, or copy its cookies onto their
  // own. Building a fresh NextResponse discards the rotated tokens and logs the
  // user out on the next request.
  return { supabase, supabaseResponse, user };
}
