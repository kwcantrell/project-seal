"use client";

import Link from "next/link";
import { useActionState } from "react";

import { FieldError } from "@/app/components/field-error";
import { SubmitButton } from "@/app/components/submit-button";
import type { AuthState } from "@/lib/validation";

type AuthAction = (state: AuthState, formData: FormData) => Promise<AuthState>;

const inputClass =
  "w-full rounded-md border border-black/15 bg-transparent px-3 py-2 text-sm outline-none transition-colors placeholder:text-foreground/40 focus:border-foreground/40 dark:border-white/20";

export function AuthForm({
  mode,
  action,
  next,
}: {
  mode: "login" | "signup";
  action: AuthAction;
  next: string;
}) {
  const [state, formAction] = useActionState(action, undefined);
  const isSignup = mode === "signup";
  const nextParam = encodeURIComponent(next);

  return (
    <div className="w-full max-w-sm">
      <h1 className="text-2xl font-semibold tracking-tight">
        {isSignup ? "Create your account" : "Sign in"}
      </h1>
      <p className="mt-2 text-sm text-foreground/60">
        {isSignup ? "Already have an account? " : "Don't have an account? "}
        <Link
          // Carry ?next= across the toggle, or a user sent to /login for a
          // protected page who clicks through to /signup loses the destination
          // and lands on the default page after authenticating.
          href={`${isSignup ? "/login" : "/signup"}?next=${nextParam}`}
          className="underline underline-offset-4 hover:no-underline"
        >
          {isSignup ? "Sign in" : "Sign up"}
        </Link>
      </p>

      <form action={formAction} className="mt-6 space-y-4" noValidate>
        <input type="hidden" name="next" value={next} />

        {isSignup && (
          <div>
            <label htmlFor="name" className="mb-1.5 block text-sm font-medium">
              Name
            </label>
            <input
              id="name"
              name="name"
              autoComplete="name"
              className={inputClass}
              placeholder="Ada Lovelace"
            />
            <FieldError messages={state?.errors?.name} />
          </div>
        )}

        <div>
          <label htmlFor="email" className="mb-1.5 block text-sm font-medium">
            Email
          </label>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            className={inputClass}
            placeholder="you@example.com"
          />
          <FieldError messages={state?.errors?.email} />
        </div>

        <div>
          <div className="mb-1.5 flex items-baseline justify-between gap-3">
            <label htmlFor="password" className="block text-sm font-medium">
              Password
            </label>
            {!isSignup && (
              <Link
                href="/forgot-password"
                className="text-xs text-foreground/60 underline underline-offset-4 hover:no-underline"
              >
                Forgot password?
              </Link>
            )}
          </div>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete={isSignup ? "new-password" : "current-password"}
            className={inputClass}
          />
          <FieldError messages={state?.errors?.password} />
        </div>

        {state?.message && (
          <p className="text-sm text-red-600 dark:text-red-400">
            {state.message}
          </p>
        )}

        {state?.success && (
          <p className="text-sm text-green-700 dark:text-green-400">
            {state.success}
          </p>
        )}

        <SubmitButton pendingLabel={isSignup ? "Creating account…" : "Signing in…"}>
          {isSignup ? "Create account" : "Sign in"}
        </SubmitButton>
      </form>

      {!isSignup && (
        <>
          <div className="my-6 flex items-center gap-3">
            <span className="h-px flex-1 bg-black/10 dark:bg-white/15" />
            <span className="text-xs text-foreground/50">or</span>
            <span className="h-px flex-1 bg-black/10 dark:bg-white/15" />
          </div>

          <Link
            href={`/magic-link?next=${nextParam}`}
            className="block w-full rounded-md border border-black/15 px-4 py-2.5 text-center text-sm font-medium transition-colors hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
          >
            Email me a sign-in link
          </Link>
        </>
      )}
    </div>
  );
}
