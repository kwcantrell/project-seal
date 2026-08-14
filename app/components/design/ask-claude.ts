"use client";

/**
 * Put text in the chat composer on the other side of the design page.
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
 */

const EVENT = "seal:compose";

export function askClaude(prompt: string): void {
  window.dispatchEvent(new CustomEvent<string>(EVENT, { detail: prompt }));
}

/** Subscribe to composer requests. Returns the unsubscribe. */
export function onAskClaude(handler: (prompt: string) => void): () => void {
  const listener = (event: Event) => {
    const detail = (event as CustomEvent<string>).detail;
    if (typeof detail === "string" && detail) handler(detail);
  };
  window.addEventListener(EVENT, listener);
  return () => window.removeEventListener(EVENT, listener);
}
