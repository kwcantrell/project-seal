import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { requestMagicLink } from "@/app/actions/auth";
import { EmailForm } from "@/app/components/email-form";
import { getOptionalUser } from "@/lib/dal";
import { safeRedirectPath } from "@/lib/redirect";

export const metadata: Metadata = { title: "Email sign-in link" };

export default async function MagicLinkPage({
  searchParams,
}: PageProps<"/magic-link">) {
  const params = await searchParams;
  const next = safeRedirectPath(
    typeof params.next === "string" ? params.next : undefined,
  );

  if (await getOptionalUser()) redirect(next);

  return (
    <main className="flex flex-1 items-center justify-center px-6 py-16">
      <EmailForm
        title="Sign in with a link"
        description="We'll email you a link that signs you in — no password needed."
        submitLabel="Send sign-in link"
        pendingLabel="Sending…"
        action={requestMagicLink}
        next={next}
      />
    </main>
  );
}
