"use client";

import { useChat } from "@ai-sdk/react";
import { DefaultChatTransport } from "ai";
import { useCallback, useEffect, useRef, useState } from "react";

import { SandboxAuth } from "@/app/components/chat/sandbox-auth";
import { TurnView } from "@/app/components/chat/turn-view";
import { onAskClaude } from "@/app/components/design/ask-claude";
import { Button, Dot, fieldClass } from "@/app/components/design/ui";
import { DEFAULT_AGENT, NEXTJS_DOCTOR } from "@/lib/claude/agents";
import type { SealUIMessage } from "@/lib/claude/ui-message";

/**
 * The chat surface. Composition and input only — the stream belongs to
 * `useChat`, and everything about rendering a turn lives in `TurnView`.
 *
 * The turn no longer belongs to the connection that started it: the server runs
 * it and this page subscribes, so a reload reattaches instead of cancelling, and
 * stopping is an explicit request rather than a closed socket. That inversion is
 * why `resume` is on, why there is a stop endpoint, and why nothing here aborts
 * the request on unmount.
 */

/**
 * The transport is stateless — the chat id, the messages and the agent all
 * arrive per request — so it is built once for the module rather than per
 * render.
 */
const transport = new DefaultChatTransport<SealUIMessage>({
  fetch: chatFetch,

  /**
   * The route wants the one new message, not the transcript: it already has the
   * history, and re-uploading a turn's worth of tool output on every send would
   * put the whole conversation back on the wire each time.
   */
  prepareSendMessagesRequest: ({ id, messages, body }) => ({
    body: {
      id,
      message: messages[messages.length - 1],
      resume: canResume(messages),
      // Set per send by `handleSubmit`. The default is what "Debug off" means,
      // and the bridge validates the name again before it becomes `--agent`.
      agent: body?.agent ?? DEFAULT_AGENT,
    },
  }),

  /**
   * Where a reload goes looking for a turn that is still running. This is the
   * URL the SDK would derive anyway (`${api}/${id}/stream`); naming it here is
   * what stops a future change to `api` from silently moving the resume
   * endpoint out from under the route that serves it.
   */
  prepareReconnectToStreamRequest: ({ id }) => ({ api: `/api/chat/${id}/stream` }),
});

/**
 * Everything this panel sends, with two behaviours the SDK's plain `fetch` does
 * not have.
 *
 * **Never follow a redirect.** If auth ever regresses to redirecting, the body
 * would be a login page and the stream parser would report malformed JSON
 * instead of "you are signed out".
 *
 * **Turn a status into words.** The transport's own failure path throws the
 * response body as-is; 401, 403 and 409 are all normal outcomes here and each
 * one needs its own sentence. Thrown from inside the fetch so both the send and
 * the resume request get the same treatment.
 *
 * (`Content-Type: application/json` — which the route's CSRF check requires, and
 * the reason a cross-site form cannot reach the endpoint — is set by the
 * transport on every request.)
 */
async function chatFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const response = await fetch(input, { ...init, redirect: "error" });
  // `ok` covers 204, which is the resume endpoint saying nothing is live rather
  // than a failure; the transport reads that status itself.
  if (!response.ok) throw new ChatRequestError(await readErrorMessage(response));
  return response;
}

/** A failure the server described, already worded for the person reading it. */
class ChatRequestError extends Error {}

async function readErrorMessage(response: Response): Promise<string> {
  let detail = "";
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string") detail = body.error;
  } catch {
    // Non-JSON error body; the status alone still says enough.
  }

  switch (response.status) {
    case 401:
      return detail || "You are signed out. Reload the page and sign in again.";
    case 403:
      return detail || "This account is not allowed to use the agent.";
    case 409:
      return detail || "A turn is already running.";
    default:
      return detail || `Request failed (${response.status}).`;
  }
}

/**
 * Whether the next turn may `--resume` the CLI session behind this chat.
 *
 * Only a turn that actually finished leaves a transcript on disk, and resuming a
 * session that was never written fails — so a first turn that errored, or one
 * the user stopped, must start fresh. Derived from the stored messages rather
 * than remembered in a ref, which is what makes it survive a reload, and what
 * makes "New conversation" (which clears them) mean a new CLI session.
 */
function canResume(messages: SealUIMessage[]): boolean {
  return messages.some(
    (message) => message.role === "assistant" && message.metadata?.status === "done",
  );
}

export function ChatPanel({
  chat,
  debugAgent = false,
  note,
}: {
  /** Resolved server-side; `useChat` owns the messages from here on. */
  chat: { id: string; messages: SealUIMessage[] };
  debugAgent?: boolean;
  /** What this agent can reach, shown with the composer rather than above the
   *  transcript — it describes the message you are about to send. */
  note?: string;
}) {
  /**
   * The chat being shown, which starts as the one the server resolved and moves
   * when "New conversation" mints a fresh row.
   *
   * `useChat` rebuilds its store when `id` changes and reads `messages` only at
   * construction, so the initial list has to be conditioned on the id as well —
   * handing it the server's messages under a new id would repopulate the old
   * transcript beneath the new conversation.
   */
  const [chatId, setChatId] = useState(chat.id);

  const { messages, status, error, sendMessage, stop, setMessages, clearError } =
    useChat<SealUIMessage>({
      id: chatId,
      messages: chatId === chat.id ? chat.messages : [],
      // Reattach on mount to a turn that outlived the page. The request is a
      // GET that answers 204 when nothing is live, so this costs a round trip
      // and never a spurious "streaming" state.
      resume: true,
      // Replaces the hand-rolled per-frame batching. A turn emits on the order
      // of fifty events a second for minutes; without a throttle that is one
      // render per event over a growing message, and the UI stops responding to
      // input well before the model stops talking.
      throttle: 50,
      transport,
      onError: (cause) => {
        // Anything not already worded for the reader is worth the console.
        if (!(cause instanceof ChatRequestError)) {
          console.error("[chat] stream failed:", cause);
        }
      },
    });

  const [draft, setDraft] = useState("");

  // Covers the gap between the request going out and the first token, which is
  // about a second of CLI boot.
  const busy = status === "submitted" || status === "streaming";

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
   * re-choosing it, which is why each answer is labelled below.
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
  }, [messages]);

  function handleScroll() {
    const element = scrollRef.current;
    if (!element) return;
    const distance =
      element.scrollHeight - element.scrollTop - element.clientHeight;
    pinnedRef.current = distance < 80;
  }

  function handleSubmit() {
    if (!draft.trim() || busy || blocked) return;
    pinnedRef.current = true;
    void sendMessage({ text: draft }, { body: { agent } });
    setDraft("");
  }

  /**
   * Stopping is a request now, not a hang-up.
   *
   * The turn runs on the server and outlives this connection, so aborting the
   * fetch only stops *reading* it — the agent would keep going and the next
   * reload would reattach to it. The endpoint is what cancels the work, and it
   * takes the partial assistant message so the transcript keeps what the agent
   * had already said.
   *
   * Fired without awaiting, then `stop()`: the button has to go dead on the
   * click, and the local abort cannot lose the snapshot because it was taken
   * first.
   *
   * That snapshot is up to one throttle window behind the wire, so it is a floor
   * on what the agent said, never the authority — the server saw every chunk and
   * should prefer its own.
   */
  function handleStop() {
    const last = messages[messages.length - 1];
    const assistantMessage = last?.role === "assistant" ? last : undefined;

    void fetch(`/api/chat/${chatId}/stop`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ assistantMessage }),
      redirect: "error",
    }).catch((cause) => console.error("[chat] could not stop the turn:", cause));

    void stop();
  }

  /**
   * "New conversation": mint a chat row, then move to it.
   *
   * Both halves are needed. Clearing the messages is what makes the next turn go
   * out with `resume: false` and so start a fresh CLI session (see `canResume`);
   * moving to a new id is what makes the break survive a reload, now that the
   * transcript is stored against the id rather than living only in this tab.
   *
   * The clear happens only on success. A failed mint that had already emptied
   * the list would look like it worked until the next reload brought the old
   * conversation back.
   */
  const [resetting, setResetting] = useState(false);

  async function handleReset() {
    if (resetting) return;
    setResetting(true);
    try {
      const response = await fetch("/api/chat/new", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        redirect: "error",
      });
      if (!response.ok) throw new Error(`mint failed (${response.status})`);

      const { id } = (await response.json()) as { id: string };
      setChatId(id);
      setMessages([]);
      clearError();
    } catch (cause) {
      console.error("[chat] could not start a new conversation:", cause);
    } finally {
      setResetting(false);
    }
  }

  const turns = toTurns(messages);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className="min-h-0 flex-1 space-y-8 overflow-y-auto pb-6"
      >
        {turns.length === 0 && (
          <p className="max-w-prose text-sm text-muted">
            Messages run the Claude CLI in an isolated container with full tool
            access. It can read this repo read-only — nothing else on this
            machine.
          </p>
        )}

        {turns.map((turn, index) => {
          // Only the last turn can be the live one; there is exactly one
          // request in flight at a time.
          const live = busy && index === turns.length - 1;

          return (
            <div key={turn.key} className="space-y-3">
              {turn.prompt && (
                <p className="rounded-md bg-surface px-3 py-2 text-sm whitespace-pre-wrap">
                  {promptText(turn.prompt)}
                </p>
              )}

              {/* The toggle is sticky, so which agent answered is not something
                  the current toggle state can be trusted to say later. The
                  server records it on the message it produced. */}
              {turn.answer?.metadata?.agent === NEXTJS_DOCTOR && (
                <p className="text-xs text-faint">Answered by the Next.js debugger</p>
              )}

              {turn.answer && (
                <TurnView message={turn.answer} isStreaming={live} />
              )}

              {live && (turn.answer?.parts.length ?? 0) === 0 && (
                // The CLI takes about a second to boot before the first token,
                // and until the first chunk lands there is no assistant message
                // at all. Without something here the UI looks like the click
                // did nothing.
                <p className="text-sm text-muted">Starting…</p>
              )}
            </div>
          );
        })}
      </div>

      {/* Renders nothing once the sandbox is up and signed in. */}
      <SandboxAuth onReady={handleReady} />

      {error && (
        <p className="mb-3 shrink-0 rounded-md border border-bad-line bg-bad-soft px-3 py-2 text-sm text-bad">
          {error instanceof ChatRequestError
            ? error.message
            : "Lost the connection to the server."}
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

          {busy ? (
            // Replaces Send from the moment the request goes out, not from the
            // first token — the CLI takes about a second to boot, and a turn that
            // cannot be cancelled during that second is a turn that feels stuck.
            // `submitted` is that second; `streaming` is everything after it.
            <Button size="content" onClick={handleStop}>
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
        {turns.length > 0 && !busy && (
          <button
            type="button"
            onClick={() => void handleReset()}
            disabled={resetting}
            className="shrink-0 underline decoration-line-strong underline-offset-4 transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground disabled:opacity-50"
          >
            New conversation
          </button>
        )}
      </div>
    </div>
  );
}

type Turn = {
  key: string;
  prompt: SealUIMessage | null;
  answer: SealUIMessage | null;
};

/**
 * Pairs each prompt with the answer to it.
 *
 * `useChat` keeps a flat list, but the design reads as exchanges: a question and
 * everything the agent did about it, held close together and set apart from the
 * next one. Grouping here keeps that spacing a property of the markup instead of
 * a rule fighting a uniform gap between every message.
 *
 * Tolerates the shapes a transcript can actually have — an answer with no
 * prompt after a reattach, a prompt whose turn died before it was answered —
 * rather than assuming strict alternation.
 */
function toTurns(messages: SealUIMessage[]): Turn[] {
  const turns: Turn[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      turns.push({ key: message.id, prompt: message, answer: null });
      continue;
    }
    if (message.role !== "assistant") continue;

    const open = turns[turns.length - 1];
    if (open && open.answer === null) {
      open.answer = message;
    } else {
      turns.push({ key: message.id, prompt: null, answer: message });
    }
  }

  return turns;
}

/**
 * What the user typed, recovered from the message parts — the same reading the
 * route takes when it builds the prompt for the CLI.
 */
function promptText(message: SealUIMessage): string {
  return message.parts
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n\n");
}
