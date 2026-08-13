"use client";

import { useActionState } from "react";

import { FieldError } from "@/app/components/field-error";
import { SubmitButton } from "@/app/components/submit-button";
import type { AuthState } from "@/lib/validation";

type AuthAction = (state: AuthState, formData: FormData) => Promise<AuthState>;

const inputClass =
  "w-full rounded-md border border-black/15 bg-transparent px-3 py-2 text-sm outline-none transition-colors placeholder:text-foreground/40 focus:border-foreground/40 dark:border-white/20";

export function NewPasswordForm({ action }: { action: AuthAction }) {
  const [state, formAction] = useActionState(action, undefined);

  return (
    <div className="w-full max-w-sm">
      <h1 className="text-2xl font-semibold tracking-tight">
        Choose a new password
      </h1>
      <p className="mt-2 text-sm text-foreground/60">
        At least 8 characters, including a letter and a number.
      </p>

      <form action={formAction} className="mt-6 space-y-4" noValidate>
        <div>
          <label htmlFor="password" className="mb-1.5 block text-sm font-medium">
            New password
          </label>
          <input
            id="password"
            name="password"
            type="password"
            autoComplete="new-password"
            className={inputClass}
          />
          <FieldError messages={state?.errors?.password} />
        </div>

        <div>
          <label
            htmlFor="confirmPassword"
            className="mb-1.5 block text-sm font-medium"
          >
            Confirm new password
          </label>
          <input
            id="confirmPassword"
            name="confirmPassword"
            type="password"
            autoComplete="new-password"
            className={inputClass}
          />
          <FieldError messages={state?.errors?.confirmPassword} />
        </div>

        {state?.message && (
          <p className="text-sm text-red-600 dark:text-red-400">
            {state.message}
          </p>
        )}

        <SubmitButton pendingLabel="Updating…">Update password</SubmitButton>
      </form>
    </div>
  );
}
