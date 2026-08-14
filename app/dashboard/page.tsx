import type { Metadata } from "next";
import Link from "next/link";

import { logout } from "@/app/actions/auth";
import { RunScriptButton } from "@/app/components/run-script-button";
import { isAgentAllowed } from "@/lib/allowlist";
import { getCurrentUser } from "@/lib/dal";
import { SCRIPTS } from "@/lib/scripts";

export const metadata: Metadata = { title: "Dashboard" };

export default async function DashboardPage() {
  // The real access check. verifySession() redirects to /login when there is no
  // valid session; proxy.ts only does an optimistic pass.
  const user = await getCurrentUser();

  // Presentation only — /api/chat, /api/design/* and the script action each
  // check this themselves. Hiding the section spares a user who is not on the
  // allowlist from discovering that by being refused mid-sentence.
  const agentAllowed = isAgentAllowed(user.id);

  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col px-6 py-16">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Dashboard</h1>
          <p className="mt-2 text-sm text-foreground/60">
            You are signed in as {user.email}.
          </p>
        </div>

        <form action={logout}>
          <button
            type="submit"
            className="rounded-md border border-black/15 px-3 py-1.5 text-sm font-medium transition-colors hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
          >
            Sign out
          </button>
        </form>
      </div>

      <dl className="mt-10 grid gap-px overflow-hidden rounded-lg border border-black/10 bg-black/10 text-sm dark:border-white/15 dark:bg-white/15">
        <Row label="Name" value={user.name ?? "—"} />
        <Row label="Email" value={user.email} />
        <Row label="User ID" value={user.id} mono />
      </dl>

      <section className="mt-10 border-t border-black/10 pt-8 dark:border-white/15">
        <h2 className="text-sm font-medium">Scripts</h2>

        <div className="mt-4 space-y-6">
          {/* Iterating the registry keeps this page in step with lib/scripts.ts:
              adding an entry there is all it takes to get a working button. */}
          {Object.entries(SCRIPTS).map(([id, script]) => (
            <RunScriptButton
              key={id}
              id={id}
              label={script.label}
              description={script.description}
            />
          ))}
        </div>
      </section>

      {agentAllowed && (
        <section className="mt-10 border-t border-black/10 pt-8 dark:border-white/15">
          <h2 className="text-sm font-medium">Agent</h2>
          <p className="mt-2 text-sm text-foreground/60">
            Chat with the Claude CLI running on this server. Restricted to
            allowlisted accounts.
          </p>
          <div className="mt-4 flex gap-3">
            <Link
              href="/dashboard/chat"
              className="inline-block rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-90"
            >
              Open agent chat
            </Link>
            <Link
              href="/dashboard/design"
              className="inline-block rounded-md border border-black/15 px-4 py-2 text-sm font-medium transition-colors hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
            >
              Open design surface
            </Link>
          </div>
        </section>
      )}

      <Link
        href="/forgot-password"
        className="mt-10 self-start text-sm text-foreground/60 underline underline-offset-4 hover:no-underline"
      >
        Change password
      </Link>
    </main>
  );
}

function Row({
  label,
  value,
  mono,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="grid grid-cols-[8rem_1fr] gap-4 bg-background px-4 py-3">
      <dt className="text-foreground/60">{label}</dt>
      <dd className={mono ? "font-mono text-xs break-all" : "break-all"}>
        {value}
      </dd>
    </div>
  );
}
