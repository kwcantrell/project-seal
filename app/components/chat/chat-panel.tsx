"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { SandboxAuth } from "@/app/components/chat/sandbox-auth";
import { TurnView } from "@/app/components/chat/turn-view";
import { useChatStream } from "@/app/components/chat/use-chat-stream";
import { onAskClaude } from "@/app/components/design/ask-claude";
import { Button, Dot, fieldClass } from "@/app/components/design/ui";
import { DEFAULT_AGENT, NEXTJS_DOCTOR } from "@/lib/claude/agents";

/**
 * The chat surface. Composition and input only — everything about the stream
 * lives in `useChatStream`, and everything about rendering a turn lives in
 * `TurnView`.
 *
 * `handleSubmit` calls `send` directly. It is not wrapped in `startTransition`
 * and must not be: see the hook's header for why a transition would defer every
 * token to the end of the turn.
 */
export function ChatPanel({
  debugAgent = false,
  note,
}: {
  debugAgent?: boolean;
  /** What this agent can reach, shown with the composer rather than above the
   *  transcript — it describes the message you are about to send. */
  note?: string;
}) {
  const { exchanges, isStreaming, error, send, stop, reset } = useChatStream();
  const [draft, setDraft] = useState("");

  /**
   * Run the turn as the Next.js specialist.
   *
   * Only offered where there is a running app to profile — this panel is also
   * mounted on /dashboard/chat, which has no dev server and no instrument dock.
   *
   * **Sticky, not one-shot.** A debugging conversation is a sequence: "why is
   * this slow", then "fix the second one too". Resetting after every send would
   * silently drop the follower back to the general agent mid-investigation. The
   * cost of stickiness is that a turn can run as the specialist without the user
   * re-choosing it, which is why each exchange is labelled below.
   */
  const [debug, setDebug] = useState(false);
  const agent = debugAgent && debug ? NEXTJS_DOCTOR : DEFAULT_AGENT;

  // Null until the first status lands, so the composer is not disabled during
  // the check — a brief flash of "sandbox unavailable" on every page load would
  // be worse than a send that fails with a clear message.
  const [sandboxReady, setSandboxReady] = useState<boolean | null>(null);
  const handleReady = useCallback((ready: boolean) => setSandboxReady(ready), []);

  const blocked = sandboxReady === false;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedRef = useRef(true);
  const draftRef = useRef<HTMLTextAreaElement | null>(null);

  // The design surface's instrument dock hands findings over here — an
  // accessibility violation, a console error, a render profile — as a prompt to
  // edit and send. The two panes are siblings under a server component with no
  // shared client state, so a DOM event is the whole mechanism; see
  // design/ask-claude.ts for why it fills the box rather than sending.
  //
  // Appends rather than replaces: silently discarding something half-typed
  // would be the worse failure of the two.
  //
  // A request that names an agent arms the toggle rather than sending with it.
  // The user sees which agent is about to answer and can still turn it off,
  // which a hidden per-message flag would not allow.
  useEffect(
    () =>
      onAskClaude(({ prompt, agent: requested }) => {
        setDraft((existing) =>
          existing.trim() ? `${existing.trimEnd()}\n\n${prompt}` : prompt,
        );
        if (requested === NEXTJS_DOCTOR) setDebug(true);
        draftRef.current?.focus();
      }),
    [],
  );

  // Autoscroll, but only while the user is already at the bottom. Yanking the
  // viewport back down while someone is reading earlier output is worse than
  // not following at all.
  useEffect(() => {
    const element = scrollRef.current;
    if (element && pinnedRef.current) element.scrollTop = element.scrollHeight;
  }, [exchanges]);

  function handleScroll() {
    const element = scrollRef.current;
    if (!element) return;
    const distance =
      element.scrollHeight - element.scrollTop - element.clientHeight;
    pinnedRef.current = distance < 80;
  }

  function handleSubmit() {
    if (!draft.trim() || isStreaming || blocked) return;
    pinnedRef.current = true;
    void send(draft, { agent });
    setDraft("");
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 space-y-8 overflow-y-auto pb-6"
      >
        {exchanges.length === 0 && (
          <p className="max-w-prose text-sm text-muted">
            Messages run the Claude CLI in an isolated container with full tool
            access. It can read this repo read-only — nothing else on this
            machine.
          </p>
        )}

        {exchanges.map((exchange) => (
          <div key={exchange.id} className="space-y-3">
            <p className="rounded-md bg-surface px-3 py-2 text-sm whitespace-pre-wrap">
              {exchange.prompt}
            </p>
            {/* The toggle is sticky, so which agent answered is not something
                the current toggle state can be trusted to say later. */}
            {exchange.agent === NEXTJS_DOCTOR && (
              <p className="text-xs text-faint">
                Answered by the Next.js debugger
              </p>
            )}
            <TurnView turn={exchange.turn} />
          </div>
        ))}
      </div>

      {/* Renders nothing once the sandbox is up and signed in. */}
      <SandboxAuth onReady={handleReady} />

      {error && (
        <p className="mb-3 shrink-0 rounded-md border border-bad-line bg-bad-soft px-3 py-2 text-sm text-bad">
          {error}
        </p>
      )}

      <div className="shrink-0 border-t border-line pt-4">
        {note && <p className="mb-3 max-w-prose text-xs text-faint">{note}</p>}

        <textarea
          ref={draftRef}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            // Enter sends, Shift+Enter breaks the line. Prompts here are often
            // pasted multi-line text, so the shift path matters.
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              handleSubmit();
            }
          }}
          rows={3}
          placeholder={
            blocked
              ? "Sign the sandbox in first…"
              : "Ask the agent to do something…"
          }
          className={fieldClass("content", "min-h-[4.5rem] w-full resize-y")}
        />

        {/* Under the box, not beside it: the composer resizes vertically, and a
            row of buttons pinned to its bottom edge moved with every drag. */}
        <div className="mt-2 flex items-center justify-end gap-2">
          {debugAgent && (
            <button
              type="button"
              onClick={() => setDebug((on) => !on)}
              aria-pressed={debug}
              title={
                debug
                  ? "This turn runs as the Next.js debugger: it profiles the running app before answering."
                  : "Run turns as the Next.js debugger — measures the live app (vitals, renders, errors) before answering."
              }
              className={`mr-auto inline-flex h-9 items-center gap-2 rounded-md border px-4 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground ${
                debug
                  ? "border-warn-line bg-warn-soft text-warn"
                  : "border-line-strong text-muted hover:bg-surface hover:text-foreground"
              }`}
            >
              <Dot tone={debug ? "needs-improvement" : null} />
              Debug
            </button>
          )}

          {isStreaming ? (
            // Replaces Send from the moment the request goes out, not from the
            // first token — the CLI takes about a second to boot, and a turn that
            // cannot be cancelled during that second is a turn that feels stuck.
            <Button size="content" onClick={stop}>
              Stop
            </Button>
          ) : (
            <Button
              size="content"
              variant="primary"
              disabled={!draft.trim() || blocked}
              onClick={handleSubmit}
            >
              Send
            </Button>
          )}
        </div>
      </div>

      <div className="mt-3 flex shrink-0 items-center justify-between gap-4 text-xs text-faint">
        <span className="min-w-0 truncate">
          {debugAgent && debug
            ? "Next.js debugger · measures the running app before answering"
            : "Enter to send · Shift+Enter for a new line"}
        </span>
        {exchanges.length > 0 && !isStreaming && (
          <button
            type="button"
            onClick={reset}
            className="shrink-0 underline decoration-line-strong underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
          >
            New conversation
          </button>
        )}
      </div>
    </div>
  );
}
