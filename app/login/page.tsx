import type { Metadata } from "next";
import { redirect } from "next/navigation";

import { login } from "@/app/actions/auth";
import { AuthForm } from "@/app/components/auth-form";
import { getOptionalUser } from "@/lib/dal";
import { safeRedirectPath } from "@/lib/redirect";

export const metadata: Metadata = { title: "Sign in" };

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  // searchParams is a Promise in Next 16.
  const params = await searchParams;
  const next = safeRedirectPath(
    typeof params.next === "string" ? params.next : undefined,
  );

  // Validated here rather than in proxy: proxy bouncing on session presence
  // alone would loop whenever the cookie outlives the session it points at.
  if (await getOptionalUser()) redirect(next);

  const linkInvalid = params.error === "link_invalid";

  return (
    <main className="flex flex-1 flex-col items-center justify-center px-6 py-16">
      {linkInvalid && (
        <p className="mb-6 w-full max-w-sm rounded-md border border-red-600/30 bg-red-600/5 px-4 py-3 text-sm text-red-600 dark:text-red-400">
          That link is invalid or has expired. Request a new one below.
        </p>
      )}
      <AuthForm mode="login" action={login} next={next} />
    </main>
  );
}
