"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { SandboxAuth } from "@/app/components/chat/sandbox-auth";
import { TurnView } from "@/app/components/chat/turn-view";
import { useChatStream } from "@/app/components/chat/use-chat-stream";
import { onAskClaude } from "@/app/components/design/ask-claude";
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
export function ChatPanel({ debugAgent = false }: { debugAgent?: boolean }) {
  const { exchanges, isStreaming, error, send, stop, reset } = useChatStream();
  const [draft, setDraft] = useState("");

  /**
   * Run the turn as the Next.js specialist.
   *
   * Only offered where there is a running app to profile — this panel is also
   * mounted on /dashboard/chat, which has no dev server and no Inspect drawer.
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

  // The design surface's Inspect drawer hands findings over here — an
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
        setDraft((existing) => (existing.trim() ? `${existing.trimEnd()}\n\n${prompt}` : prompt));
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
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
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
          <p className="text-sm text-foreground/50">
            Messages run the Claude CLI in an isolated container with full tool
            access. It works in{" "}
            <code className="font-mono text-xs">/work</code> and can read this
            repo read-only — nothing else on this machine.
          </p>
        )}

        {exchanges.map((exchange) => (
          <div key={exchange.id} className="space-y-3">
            <p className="rounded-md bg-black/[0.04] px-3 py-2 text-sm whitespace-pre-wrap dark:bg-white/[0.06]">
              {exchange.prompt}
            </p>
            {/* The toggle is sticky, so which agent answered is not something
                the current toggle state can be trusted to say later. */}
            {exchange.agent === NEXTJS_DOCTOR && (
              <p className="text-xs text-foreground/45">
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
        <p className="mb-3 rounded-md border border-red-500/30 bg-red-500/5 px-3 py-2 text-sm text-red-600 dark:text-red-400">
          {error}
        </p>
      )}

      <div className="border-t border-black/10 pt-4 dark:border-white/15">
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
            blocked ? "Sign the sandbox in first…" : "Ask the agent to do something…"
          }
          className="min-h-[4.5rem] w-full resize-y rounded-md border border-black/15 bg-transparent px-3 py-2 text-sm outline-none placeholder:text-foreground/40 focus:border-foreground/40 dark:border-white/20"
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
              className={`mr-auto rounded-md border px-3 py-2 text-sm font-medium transition-colors ${
                debug
                  ? "border-amber-500/50 bg-amber-500/10 text-amber-700 dark:text-amber-300"
                  : "border-black/15 text-foreground/60 hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
              }`}
            >
              <span
                aria-hidden
                className={`mr-2 inline-block size-1.5 rounded-full align-middle ${
                  debug ? "bg-amber-500" : "bg-foreground/25"
                }`}
              />
              Debug
            </button>
          )}

          {isStreaming ? (
            // Replaces Send from the moment the request goes out, not from the
            // first token — the CLI takes about a second to boot, and a turn that
            // cannot be cancelled during that second is a turn that feels stuck.
            <button
              type="button"
              onClick={stop}
              className="rounded-md border border-black/15 px-4 py-2 text-sm font-medium transition-colors hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
            >
              Stop
            </button>
          ) : (
            <button
              type="button"
              onClick={handleSubmit}
              disabled={!draft.trim() || blocked}
              className="rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              Send
            </button>
          )}
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between text-xs text-foreground/40">
        <span>
          {debugAgent && debug
            ? "Next.js debugger · it will measure the running app before answering"
            : "Enter to send · Shift+Enter for a new line"}
        </span>
        {exchanges.length > 0 && !isStreaming && (
          <button
            type="button"
            onClick={reset}
            className="underline underline-offset-4 hover:no-underline"
          >
            New conversation
          </button>
        )}
      </div>
    </div>
  );
}
