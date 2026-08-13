import type { Metadata } from "next";
import Link from "next/link";

import { ChatPanel } from "@/app/components/chat/chat-panel";
import { getCurrentUser } from "@/lib/dal";

export const metadata: Metadata = { title: "Agent" };

export default async function ChatPage() {
  // The real access check for rendering the page. It is not the check that
  // matters for running an agent — /api/chat re-verifies the session and the
  // allowlist on every request, because that endpoint is reachable without ever
  // loading this page.
  const user = await getCurrentUser();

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
