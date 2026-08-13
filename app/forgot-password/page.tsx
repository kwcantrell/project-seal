import type { Metadata } from "next";

import { requestPasswordReset } from "@/app/actions/auth";
import { EmailForm } from "@/app/components/email-form";

export const metadata: Metadata = { title: "Reset password" };

export default function ForgotPasswordPage() {
  // No signed-in redirect here, unlike /login and /magic-link: an authenticated
  // user asking to reset their password is a legitimate request, not a mistake.
  return (
    <main className="flex flex-1 items-center justify-center px-6 py-16">
      <EmailForm
        title="Reset your password"
        description="We'll email you a link to choose a new password."
        submitLabel="Send reset link"
        pendingLabel="Sending…"
        action={requestPasswordReset}
      />
    </main>
  );
}
