import "server-only";

import { cache } from "react";
import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { PATHNAME_HEADER, safeRedirectPath } from "@/lib/redirect";
import { createClient } from "@/utils/supabase/server";

export type SessionUser = {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
};

/**
 * Reads and validates the session.
 *
 * Wrapped in React `cache()` so a page plus any number of components in the
 * same render pass share a single call. That matters more here than it did
 * against a local database: this is a network round-trip to the auth server.
 *
 * Returns null rather than redirecting, so it can back both variants below.
 */
const readUser = cache(async (): Promise<SessionUser | null> => {
  const supabase = await createClient();

  // getUser(), never getSession(). getSession() only decodes the cookie and
  // trusts its contents, so a forged or tampered cookie passes; getUser()
  // revalidates the token against the auth server. In server code that
  // difference is the whole security boundary.
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) return null;

  // An account with no email should not reach here (email is the only enabled
  // provider), but the field is optional in Supabase's type, and treating it as
  // unauthenticated is safer than rendering `undefined` as an identity.
  if (!user.email) return null;

  const metadata = user.user_metadata ?? {};

  return {
    id: user.id,
    email: user.email,
    name: typeof metadata.name === "string" ? metadata.name : null,
    image: typeof metadata.avatar_url === "string" ? metadata.avatar_url : null,
  };
});

/**
 * Enforces authentication. Redirects to /login when there is no valid session.
 * This is the real security boundary — proxy.ts is only an optimistic check.
 */
export async function verifySession(): Promise<SessionUser> {
  const user = await readUser();
  if (user) return user;

  // Preserve the destination so the user returns here after signing in. This
  // path runs when proxy let the request through on a session that turned out
  // to be invalid, so proxy's own ?next= is absent.
  //
  // The header is sanitized rather than trusted: a client can set x-pathname on
  // a direct request, and an unfiltered value would be an open redirect.
  const pathname = (await headers()).get(PATHNAME_HEADER);
  const next = pathname ? safeRedirectPath(pathname, "") : "";
  const target = next ? `/login?next=${encodeURIComponent(next)}` : "/login";

  // redirect() throws NEXT_REDIRECT; it must not be wrapped in try/catch.
  redirect(target);
}

export async function getCurrentUser(): Promise<SessionUser> {
  return verifySession();
}

/**
 * Non-redirecting variant for UI that must also render for anonymous visitors
 * (landing page, /login, /signup). Using verifySession() there would
 * redirect-loop.
 */
export async function getOptionalUser(): Promise<SessionUser | null> {
  return readUser();
}
