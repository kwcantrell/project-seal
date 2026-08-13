import type { Metadata } from "next";
import Link from "next/link";

import { ChatPanel } from "@/app/components/chat/chat-panel";
import { PreviewPane } from "@/app/components/design/preview-pane";
import { getCurrentUser } from "@/lib/dal";

export const metadata: Metadata = { title: "Design" };

/**
 * The design surface: chat with the agent on the left, the repo it is working
 * on rendered live on the right.
 *
 * Requires the sandbox in design mode (`npm run design:up`) — the right pane
 * says so itself when it is not. The first split layout in the app, which is
 * why the page is full-width instead of the usual centered column.
 */
export default async function DesignPage() {
  // The real access check for rendering the page. It is not the check that
  // matters for doing anything — /api/chat and /api/design/* re-verify the
  // session and the allowlist on every request, because those endpoints are
  // reachable without ever loading this page.
  const user = await getCurrentUser();

  return (
    <main className="flex h-dvh w-full">
      <div className="flex w-[28rem] shrink-0 flex-col border-r border-black/10 px-4 py-6 dark:border-white/15">
        <div className="flex items-baseline justify-between gap-4">
          <h1 className="text-xl font-semibold tracking-tight">Design</h1>
          <Link
            href="/dashboard"
            className="text-sm text-foreground/60 underline underline-offset-4 hover:no-underline"
          >
            Dashboard
          </Link>
        </div>

        <p className="mt-1 mb-4 text-xs text-foreground/60">
          Signed in as {user.email}. The agent works in the cloned repo with
          full tool permissions.
        </p>

        <ChatPanel />
      </div>

      <PreviewPane />
    </main>
  );
}
