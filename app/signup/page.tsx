import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { signup } from "@/app/actions/auth";
import { AuthForm } from "@/app/components/auth-form";
import { getOptionalUser } from "@/lib/dal";
import { safeRedirectPath } from "@/lib/redirect";

export const metadata: Metadata = { title: "Create account" };

export default async function SignupPage({
  searchParams,
}: PageProps<"/signup">) {
  const params = await searchParams;
  const next = safeRedirectPath(
    typeof params.next === "string" ? params.next : undefined,
  );

  // See app/login/page.tsx — validated here, not in proxy.
  if (await getOptionalUser()) redirect(next);

  return (
    <main className="flex flex-1 items-center justify-center px-6 py-16">
      <AuthForm mode="signup" action={signup} next={next} />
    </main>
  );
}
