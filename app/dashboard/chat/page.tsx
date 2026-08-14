import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { ChatPanel } from "@/app/components/chat/chat-panel";
import { isAgentAllowed, warnAgentDenied } from "@/lib/allowlist";
import { getCurrentUser } from "@/lib/dal";

export const metadata: Metadata = { title: "Agent" };

export default async function ChatPage() {
  const user = await getCurrentUser();

  // Decides whether the page is drawn, nothing more. /api/chat re-verifies both
  // the session and the allowlist on every request — that is the check that
  // protects execution, because the endpoint is reachable without ever loading
  // this page. This one only stops a bookmarked url from opening a surface
  // whose every action would be refused.
  //
  // redirect() throws NEXT_REDIRECT; it must not be wrapped in try/catch.
  if (!isAgentAllowed(user.id)) {
    warnAgentDenied("dashboard/chat", user.id);
    redirect("/dashboard");
  }

  return (
    <main className="mx-auto flex h-dvh w-full max-w-3xl flex-col px-6 py-10">
      <div className="flex items-baseline justify-between gap-4">
        <h1 className="text-2xl font-semibold tracking-tight">Agent</h1>
        <Link
          href="/dashboard"
          className="text-sm text-foreground/60 underline underline-offset-4 hover:no-underline"
        >
          Dashboard
        </Link>
      </div>

      <p className="mt-2 mb-6 text-sm text-foreground/60">
        Signed in as {user.email}. Runs with full tool permissions — treat it as
        a shell.
      </p>

      <ChatPanel />
    </main>
  );
}
