import { NextResponse, type NextRequest } from "next/server";

import { safeRedirectPath } from "@/lib/redirect";
import { createClient } from "@/utils/supabase/server";

/**
 * PKCE callback — the landing point for every emailed link.
 *
 * Supabase's default email templates send the user to GoTrue's own
 * /auth/v1/verify endpoint, which validates the token and then bounces them
 * here with `?code=`. Exchanging that code is what actually creates the session.
 *
 * This belongs in a Route Handler rather than a page: the exchange writes
 * session cookies, and Server Components cannot set cookies.
 */
export async function GET(request: NextRequest) {
  const { searchParams, origin } = request.nextUrl;

  const code = searchParams.get("code");
  // Sanitized because it is attacker-influenced: this whole URL arrives inside
  // an email, so an unchecked ?next= would be an open redirect wearing the
  // application's own domain.
  const next = safeRedirectPath(searchParams.get("next"));

  // GoTrue reports failures (expired or already-used links) as query params
  // rather than a non-2xx, so they have to be read explicitly.
  const error = searchParams.get("error");
  const errorDescription = searchParams.get("error_description");

  if (error) {
    console.error("Auth callback error:", error, errorDescription);
    return NextResponse.redirect(
      new URL("/login?error=link_invalid", origin),
    );
  }

  if (!code) {
    return NextResponse.redirect(new URL("/login?error=link_invalid", origin));
  }

  const supabase = await createClient();
  const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(
    code,
  );

  if (exchangeError) {
    console.error("Code exchange failed:", exchangeError.message);
    return NextResponse.redirect(new URL("/login?error=link_invalid", origin));
  }

  return NextResponse.redirect(new URL(next, origin));
}
