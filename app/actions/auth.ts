"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";

import { verifySession } from "@/lib/dal";
import { safeRedirectPath } from "@/lib/redirect";
import {
  EmailOnlySchema,
  LoginSchema,
  NewPasswordSchema,
  SignupSchema,
  fieldErrorsFrom,
  type AuthState,
} from "@/lib/validation";
import { createClient } from "@/utils/supabase/server";

/**
 * Server Actions are reachable POST endpoints — anyone who can send the request
 * can invoke these regardless of what UI is rendered, and a proxy matcher change
 * can silently stop covering them. Every action below validates its own input,
 * and updatePassword enforces its own session check.
 */

/**
 * Absolute origin for the links Supabase emails out.
 *
 * Built from request headers rather than a hardcoded env var so the same code
 * works on localhost and in deployment. `origin` is set by Next on Server Action
 * POSTs; the host fallback covers Route Handler callers.
 */
async function requestOrigin(): Promise<string> {
  const headerStore = await headers();

  const origin = headerStore.get("origin");
  if (origin) return origin;

  const host = headerStore.get("x-forwarded-host") ?? headerStore.get("host");
  const proto = headerStore.get("x-forwarded-proto") ?? "http";
  return `${proto}://${host}`;
}

export async function signup(
  _state: AuthState,
  formData: FormData,
): Promise<AuthState> {
  const parsed = SignupSchema.safeParse({
    name: formData.get("name"),
    email: formData.get("email"),
    password: formData.get("password"),
  });

  if (!parsed.success) {
    return { errors: fieldErrorsFrom(parsed.error) };
  }

  const { name, email, password } = parsed.data;
  const next = safeRedirectPath(formData.get("next")?.toString());
  const supabase = await createClient();
  const origin = await requestOrigin();

  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      // Lands in user_metadata, which lib/dal.ts reads back as SessionUser.name.
      data: { name },
      // Only used if the instance turns off auto-confirm; harmless otherwise.
      emailRedirectTo: `${origin}/auth/callback?next=${encodeURIComponent(next)}`,
    },
  });

  // A duplicate address surfaces in one of two shapes depending on a server-side
  // setting, so both are handled:
  //
  //   - Auto-confirm ON (this instance today): a hard 422 with error code
  //     `user_already_exists`. Verified directly against the instance.
  //   - Auto-confirm OFF: no error at all. GoTrue instead returns an obfuscated
  //     user with an EMPTY identities array, so that signup cannot be used to
  //     enumerate accounts. Handled below.
  //
  // Treating either as a generic failure would tell a returning user only that
  // "an error occurred", which is the one message that gives them nothing to act on.
  if (error?.code === "user_already_exists") {
    return { errors: { email: ["An account with this email already exists."] } };
  }

  // Matched on `code`, not on status 422 — `weak_password` shares that status,
  // so a status-only check would report a rejected password as a taken address.
  if (error?.code === "weak_password") {
    return { errors: { password: [error.message] } };
  }

  if (error) {
    console.error("Signup failed:", error.message);
    return { message: "An error occurred while creating your account." };
  }

  if (data.user && data.user.identities?.length === 0) {
    return { errors: { email: ["An account with this email already exists."] } };
  }

  // With mailer_autoconfirm enabled on this instance signUp returns a session
  // immediately. If confirmation is ever turned on, there is no session yet and
  // the user must click the emailed link instead.
  if (!data.session) {
    return {
      success: "Check your email for a confirmation link to finish signing up.",
    };
  }

  redirect(next); // outside try/catch — redirect() throws NEXT_REDIRECT
}

export async function login(
  _state: AuthState,
  formData: FormData,
): Promise<AuthState> {
  const parsed = LoginSchema.safeParse({
    email: formData.get("email"),
    password: formData.get("password"),
  });

  if (!parsed.success) {
    return { errors: fieldErrorsFrom(parsed.error) };
  }

  const { email, password } = parsed.data;
  const next = safeRedirectPath(formData.get("next")?.toString());
  const supabase = await createClient();

  const { error } = await supabase.auth.signInWithPassword({ email, password });

  if (error) {
    // One message for every failure mode, so an unknown address and a wrong
    // password are indistinguishable and this cannot enumerate users. The real
    // reason goes to the server log only.
    console.error("Login failed:", error.message);
    return { message: "Invalid email or password." };
  }

  redirect(next); // outside try/catch
}

export async function logout(): Promise<void> {
  const supabase = await createClient();
  await supabase.auth.signOut();
  redirect("/login");
}

export async function requestMagicLink(
  _state: AuthState,
  formData: FormData,
): Promise<AuthState> {
  const parsed = EmailOnlySchema.safeParse({ email: formData.get("email") });

  if (!parsed.success) {
    return { errors: fieldErrorsFrom(parsed.error) };
  }

  const { email } = parsed.data;
  const next = safeRedirectPath(formData.get("next")?.toString());
  const supabase = await createClient();
  const origin = await requestOrigin();

  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: {
      // Sign-in only, not a second signup path. Left at the default (true) an
      // unrecognized address would create a passwordless account, which then
      // cannot be used at the password form and looks like a broken login.
      shouldCreateUser: false,
      emailRedirectTo: `${origin}/auth/callback?next=${encodeURIComponent(next)}`,
    },
  });

  if (error) {
    // Logged, not shown. Reporting "no such user" here would turn this form
    // into an account-enumeration oracle.
    console.error("Magic link request failed:", error.message);
  }

  // Identical response either way, deliberately.
  return {
    success: `If an account exists for ${email}, a sign-in link is on its way.`,
  };
}

export async function requestPasswordReset(
  _state: AuthState,
  formData: FormData,
): Promise<AuthState> {
  const parsed = EmailOnlySchema.safeParse({ email: formData.get("email") });

  if (!parsed.success) {
    return { errors: fieldErrorsFrom(parsed.error) };
  }

  const { email } = parsed.data;
  const supabase = await createClient();
  const origin = await requestOrigin();

  const { error } = await supabase.auth.resetPasswordForEmail(email, {
    // The link authenticates the user, then drops them on the form that sets a
    // new password.
    redirectTo: `${origin}/auth/callback?next=%2Freset-password`,
  });

  if (error) {
    console.error("Password reset request failed:", error.message);
  }

  // Same generic response as the magic-link action, for the same reason.
  return {
    success: `If an account exists for ${email}, a reset link is on its way.`,
  };
}

export async function updatePassword(
  _state: AuthState,
  formData: FormData,
): Promise<AuthState> {
  // Enforced here, not just by the page. This action is a POST endpoint in its
  // own right, so it cannot lean on the page having redirected an anonymous
  // visitor away.
  await verifySession();

  const parsed = NewPasswordSchema.safeParse({
    password: formData.get("password"),
    confirmPassword: formData.get("confirmPassword"),
  });

  if (!parsed.success) {
    return { errors: fieldErrorsFrom(parsed.error) };
  }

  const supabase = await createClient();
  const { error } = await supabase.auth.updateUser({
    password: parsed.data.password,
  });

  if (error) {
    console.error("Password update failed:", error.message);
    // Surfaced rather than genericized: the user is already authenticated, so
    // there is nothing left to leak, and "same as your old password" or a
    // server policy rejection is only actionable if it is shown.
    return { message: error.message };
  }

  redirect("/dashboard"); // outside try/catch
}
