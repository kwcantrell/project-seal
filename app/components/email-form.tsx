"use client";

import Link from "next/link";
import { useActionState } from "react";

import { FieldError } from "@/app/components/field-error";
import { SubmitButton } from "@/app/components/submit-button";
import type { AuthState } from "@/lib/validation";

type AuthAction = (state: AuthState, formData: FormData) => Promise<AuthState>;

/**
 * Shared by /magic-link and /forgot-password. Both are one email field and a
 * generic confirmation — neither may reveal whether the address is registered,
 * so neither has a per-outcome UI to diverge over.
 */
export function EmailForm({
  title,
  description,
  submitLabel,
  pendingLabel,
  action,
  next,
}: {
  title: string;
  description: string;
  submitLabel: string;
  pendingLabel: string;
  action: AuthAction;
  next?: string;
}) {
  const [state, formAction] = useActionState(action, undefined);

  return (
    <div className="w-full max-w-sm">
      <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
      <p className="mt-2 text-sm text-foreground/60">{description}</p>

      {state?.success ? (
        <div className="mt-6 space-y-4">
          <p className="rounded-md border border-green-600/30 bg-green-600/5 px-4 py-3 text-sm text-green-700 dark:text-green-400">
            {state.success}
          </p>
          <Link
            href="/login"
            className="block text-sm text-foreground/60 underline underline-offset-4 hover:no-underline"
          >
            Back to sign in
          </Link>
        </div>
      ) : (
        <form action={formAction} className="mt-6 space-y-4" noValidate>
          {next !== undefined && (
            <input type="hidden" name="next" value={next} />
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
              className="w-full rounded-md border border-black/15 bg-transparent px-3 py-2 text-sm outline-none transition-colors placeholder:text-foreground/40 focus:border-foreground/40 dark:border-white/20"
              placeholder="you@example.com"
            />
            <FieldError messages={state?.errors?.email} />
          </div>

          {state?.message && (
            <p className="text-sm text-red-600 dark:text-red-400">
              {state.message}
            </p>
          )}

          <SubmitButton pendingLabel={pendingLabel}>{submitLabel}</SubmitButton>

          <Link
            href="/login"
            className="block pt-1 text-sm text-foreground/60 underline underline-offset-4 hover:no-underline"
          >
            Back to sign in
          </Link>
        </form>
      )}
    </div>
  );
}
