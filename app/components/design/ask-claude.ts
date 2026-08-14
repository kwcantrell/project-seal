"use client";

import { NEXTJS_DOCTOR, type ChatAgent } from "@/lib/claude/agents";

/**
 * Put text in the chat composer on the other side of the design page, and say
 * which agent should receive it.
 *
 * The two panes are siblings under a server component (app/dashboard/design/
 * page.tsx), so there is no shared client state between them and no provider
 * worth adding for one string. A DOM event is the smallest thing that works: the
 * drawer fires, the composer listens, and neither imports the other.
 *
 * Deliberately NOT auto-sending. A profiling finding is a starting point, and
 * the useful version is usually the one the user edits first — "…and check the
 * other routes too". Filling the box and focusing it leaves that possible; a
 * turn that has already started does not.
 *
 * The `agent` half arms the composer's Debug toggle rather than sending with a
 * hidden flag, for the same reason: the user can still see it, and turn it off.
 */

const EVENT = "seal:compose";

export type ComposeRequest = {
  prompt: string;
  /** Omit for the ordinary agent. */
  agent?: ChatAgent;
};

export function askClaude(prompt: string, agent?: ChatAgent): void {
  window.dispatchEvent(
    new CustomEvent<ComposeRequest>(EVENT, { detail: { prompt, agent } }),
  );
}

/** Everything the Inspect drawer hands over is a job for the specialist. */
export function askDoctor(prompt: string): void {
  askClaude(prompt, NEXTJS_DOCTOR);
}

/** Subscribe to composer requests. Returns the unsubscribe. */
export function onAskClaude(handler: (request: ComposeRequest) => void): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<ComposeRequest>).detail;
    if (detail && typeof detail.prompt === "string" && detail.prompt) handler(detail);
  };
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
