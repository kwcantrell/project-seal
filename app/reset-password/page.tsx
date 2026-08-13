import type { Metadata } from "next";

import { updatePassword } from "@/app/actions/auth";
import { NewPasswordForm } from "@/app/components/new-password-form";
import { verifySession } from "@/lib/dal";

export const metadata: Metadata = { title: "Choose a new password" };

export default async function ResetPasswordPage() {
  // The recovery link authenticates the user via /auth/callback before landing
  // here, so this is an ordinary protected page. verifySession() bounces anyone
  // arriving without that session — including on an expired link.
  await verifySession();

  return (
    <main className="flex flex-1 items-center justify-center px-6 py-16">
      <NewPasswordForm action={updatePassword} />
    </main>
  );
}
