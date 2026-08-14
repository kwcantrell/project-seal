"use client";

import { askDoctor } from "@/app/components/design/ask-claude";

/**
 * The loop this whole dock exists to close: a finding, and one click to put it
 * in front of the agent that can fix it.
 *
 * `askDoctor`, not `askClaude`: everything reachable from here is a measurement
 * of the running app, which is exactly the specialist's job. It arms the
 * composer's Debug toggle rather than sending — the user still edits, still
 * sees which agent will answer, and can still turn it off.
 */
export function AskClaude({
  prompt,
  className = "",
}: {
  prompt: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={() => askDoctor(prompt)}
      className={`text-xs font-medium text-muted underline decoration-line-strong underline-offset-2 transition-colors hover:text-foreground hover:decoration-current focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground ${className}`}
    >
      Ask Claude to fix this
    </button>
  );
}
