import Link from "next/link";

import { getOptionalUser } from "@/lib/dal";

export default async function Home() {
  // Optional variant: this page renders for anonymous visitors too, so it must
  // not redirect the way verifySession() would.
  const user = await getOptionalUser();

  return (
    <main className="flex flex-1 flex-col items-center justify-center gap-8 px-6 py-16 text-center">
      <div className="space-y-3">
        <h1 className="text-3xl font-semibold tracking-tight">project-seal</h1>
        <p className="text-sm text-foreground/60">
          {user
            ? `Signed in as ${user.email}.`
            : "Sign in to access your dashboard."}
        </p>
      </div>

      <div className="flex flex-wrap items-center justify-center gap-3">
        {user ? (
          <Link
            href="/dashboard"
            className="rounded-md bg-foreground px-5 py-2.5 text-sm font-medium text-background transition-opacity hover:opacity-90"
          >
            Go to dashboard
          </Link>
        ) : (
          <>
            <Link
              href="/signup"
              className="rounded-md bg-foreground px-5 py-2.5 text-sm font-medium text-background transition-opacity hover:opacity-90"
            >
              Create account
            </Link>
            <Link
              href="/login"
              className="rounded-md border border-black/15 px-5 py-2.5 text-sm font-medium transition-colors hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
            >
              Sign in
            </Link>
          </>
        )}
      </div>
    </main>
  );
}
