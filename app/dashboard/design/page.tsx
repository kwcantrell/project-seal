import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";

import { ChatPanel } from "@/app/components/chat/chat-panel";
import { PreviewPane } from "@/app/components/design/preview-pane";
import { DesignShell } from "@/app/components/design/shell";
import { isAgentAllowed, warnAgentDenied } from "@/lib/allowlist";
import { resolveOrCreateChat } from "@/lib/chat/store";
import { getCurrentUser } from "@/lib/dal";

export const metadata: Metadata = { title: "Design" };

/**
 * The design surface: chat with the agent on the left, the Next.js app it is
 * working on rendered live on the right.
 *
 * Requires the sandbox in design mode (`npm run design:up`) — the right pane
 * says so itself when it is not. The first split layout in the app, which is
 * why the page is full-width instead of the usual centered column.
 */
export default async function DesignPage() {
  const user = await getCurrentUser();

  // Decides whether the page is drawn, nothing more. /api/chat and
  // /api/design/* re-verify both the session and the allowlist on every
  // request — that is the check that protects execution, because those
  // endpoints are reachable without ever loading this page. This one only stops
  // a bookmarked url from opening a surface whose every action would be
  // refused.
  //
  // redirect() throws NEXT_REDIRECT; it must not be wrapped in try/catch.
  if (!isAgentAllowed(user.id)) {
    warnAgentDenied("dashboard/design", user.id);
    redirect("/dashboard");
  }

  // After the allowlist check, never before: a refused account should not leave
  // a chat behind it. Both surfaces resolve the same user's chat, so a
  // conversation started here is the one /dashboard/chat reattaches to.
  const chat = await resolveOrCreateChat(user.id);

  return (
    <DesignShell
      chat={
        <>
          <div className="flex shrink-0 items-baseline justify-between gap-4">
            <h1 className="text-sm font-medium tracking-tight">Design</h1>
            <Link
              href="/dashboard"
              className="text-xs text-muted underline decoration-line-strong underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
            >
              Dashboard
            </Link>
          </div>
          <p className="mt-1 mb-5 shrink-0 truncate text-xs text-faint">
            Signed in as {user.email}
          </p>

          {/* `debugAgent` only here, not on /dashboard/chat: the specialist
              profiles a running dev server, and that surface has none.

              `note` is the other half of what used to be one paragraph up here
              — what the agent can reach is a fact about the message you are
              about to send, so it sits with the box you send it from rather
              than three inches above the transcript. */}
          <ChatPanel
            chat={chat}
            debugAgent
            note="The agent works in the Next.js app in the working copy, with full tool permissions."
          />
        </>
      }
      preview={<PreviewPane />}
    />
  );
}
