import type { EmailOtpType } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";

import { safeRedirectPath } from "@/lib/redirect";
import { createClient } from "@/utils/supabase/server";

/**
 * Token-hash confirmation — the alternative to /auth/callback.
 *
 * This fires only if the instance's email templates have been customized to
 * emit `{{ .TokenHash }}` links instead of the default `{{ .ConfirmationURL }}`.
 * Both routes exist because which one is used is decided by server-side
 * template config, not by anything in this repo, and a mismatch shows up as a
 * dead link in an email rather than as a build error.
 */
export async function GET(request: NextRequest) {
  const { searchParams, origin } = request.nextUrl;

  const tokenHash = searchParams.get("token_hash");
  const type = searchParams.get("type") as EmailOtpType | null;
  // Attacker-influenced, same as in /auth/callback — the URL arrives by email.
  const next = safeRedirectPath(searchParams.get("next"));

  if (!tokenHash || !type) {
    return NextResponse.redirect(new URL("/login?error=link_invalid", origin));
  }

  const supabase = await createClient();
  const { error } = await supabase.auth.verifyOtp({
    type,
    token_hash: tokenHash,
  });

  if (error) {
    console.error("OTP verification failed:", error.message);
    return NextResponse.redirect(new URL("/login?error=link_invalid", origin));
  }

  return NextResponse.redirect(new URL(next, origin));
}
