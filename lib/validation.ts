import * as z from "zod";

// Trim BEFORE validating. z.email() runs its check on the raw input, so a
// chained .trim() would fire too late and a pasted " bob@x.com " would be
// rejected as malformed rather than cleaned up.
export const emailSchema = z
  .string()
  .trim()
  .pipe(
    z
      .email({ error: "Please enter a valid email." })
      .max(254, { error: "Email is too long." }),
  )
  // Normalize on the way out. Supabase stores the address as supplied, so
  // without this Bob@x.com and bob@x.com become two accounts for one person.
  .transform((value) => value.toLowerCase());

export const passwordSchema = z
  .string()
  .min(8, { error: "Be at least 8 characters long." })
  // Caps what gets read into memory and keeps the value well inside the Server
  // Action body limit. Supabase enforces its own minimum (6 by default); this
  // is the stricter of the two and runs first.
  .max(128, { error: "Be at most 128 characters long." })
  .regex(/[a-zA-Z]/, { error: "Contain at least one letter." })
  .regex(/[0-9]/, { error: "Contain at least one number." });

export const SignupSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, { error: "Name must be at least 2 characters long." })
    .max(100, { error: "Name is too long." }),
  email: emailSchema,
  password: passwordSchema,
});

/**
 * Login deliberately does NOT reuse passwordSchema. Applying signup's
 * complexity rules here would tell an attacker which submitted passwords could
 * never be valid, and would lock out users whose password predates a rule change.
 */
export const LoginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, { error: "Password is required." }),
});

/** Magic link and password-reset requests both take an address and nothing else. */
export const EmailOnlySchema = z.object({ email: emailSchema });

export const NewPasswordSchema = z
  .object({
    password: passwordSchema,
    confirmPassword: z.string().min(1, { error: "Please confirm your password." }),
  })
  .refine((data) => data.password === data.confirmPassword, {
    error: "Passwords do not match.",
    // Attach to the confirm field so the error renders under the input the user
    // needs to fix, rather than as a form-level message.
    path: ["confirmPassword"],
  });

export type AuthState =
  | {
      errors?: {
        name?: string[];
        email?: string[];
        password?: string[];
        confirmPassword?: string[];
      };
      message?: string;
      /** Set on flows that finish without navigating, e.g. "check your email". */
      success?: string;
    }
  | undefined;

/** Groups zod issues by top-level field into the shape useActionState renders. */
export function fieldErrorsFrom(
  error: z.ZodError,
): NonNullable<AuthState>["errors"] {
  const errors: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? "");
    if (!key) continue;
    (errors[key] ??= []).push(issue.message);
  }
  return errors;
}
