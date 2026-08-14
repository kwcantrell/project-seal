"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { DEFAULT_AGENT, type ChatAgent } from "@/lib/claude/agents";
import type { ChatEvent, TurnState } from "@/lib/claude/events";
import { emptyTurn, foldEvents, splitLines } from "@/lib/claude/events";

/**
 * Consumes the NDJSON turn stream from /api/chat.
 *
 * **This deliberately does not use `startTransition`, and that is not an
 * oversight to fix.** The usual reason to reach for one — calling a Server
 * Action from an event handler, which requires it — does not apply here, and
 * the opposite rule does: `useState` setters called inside a transition are
 * deferred until the transition completes, so wrapping the read loop would hold
 * every token until the turn ended and then paint the whole response at once —
 * the exact behaviour this feature exists to avoid. The fetch is kicked off
 * from a plain handler and pending is plain `useState`.
 *
 * Renders are batched instead. A turn emits on the order of fifty events a
 * second for minutes; one `setState` per event is tens of thousands of renders
 * over a growing array, and the UI stops responding to input well before the
 * model stops talking. Events accumulate in a ref and fold once per animation
 * frame.
 *
 * The one non-obvious rule: **a stream that ends without a `turn_end` is a
 * failure.** A dropped connection produces a clean end-of-body with no error,
 * so without that check a disconnect is indistinguishable from a finished turn
 * and the UI spins forever.
 */

export type Exchange = {
  id: string;
  prompt: string;
  /**
   * Which agent answered. Recorded per exchange rather than read from the
   * composer, because the Debug toggle is sticky: scrolling back through a
   * conversation, "who said this" is not answerable from the current toggle.
   */
  agent: ChatAgent;
  turn: TurnState;
};

/** rAF does not fire in a background tab; this is the safety net. */
const FLUSH_FALLBACK_MS = 250;

export function useChatStream() {
  const [exchanges, setExchanges] = useState<Exchange[]>([]);
  const [isStreaming, setIsStreaming] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);

  /**
   * Conversation continuity. In refs rather than state because `send` reads them
   * synchronously at call time, and a state value captured in a closure would be
   * one turn stale.
   *
   * This is a conversation *key*, not a session id. The server derives the real
   * session id from this and the signed-in user, so a key belonging to someone
   * else is simply inert here — there is nothing worth guessing to hold onto.
   */
  const conversationIdRef = useRef<string | null>(null);
  const canResumeRef = useRef(false);

  const pendingRef = useRef<ChatEvent[]>([]);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flush = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    const batch = pendingRef.current;
    if (batch.length === 0) return;
    pendingRef.current = [];

    setExchanges((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      return [
        ...prev.slice(0, -1),
        { ...last, turn: foldEvents(last.turn, batch) },
      ];
    });
  }, []);

  const schedule = useCallback(() => {
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        flush();
      });
    }
    if (timerRef.current === null) {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        flush();
      }, FLUSH_FALLBACK_MS);
    }
  }, [flush]);

  const stop = useCallback(() => {
    // Aborting the fetch closes the socket, which is what makes the server see
    // the disconnect, cancel the stream, and kill the process group. Nothing is
    // sent to say "stop" — the disconnect *is* the message.
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  // An unmount with a turn in flight would otherwise leave the agent running
  // with nobody reading it.
  useEffect(() => () => abortRef.current?.abort(), []);

  const send = useCallback(
    async (prompt: string, { agent = DEFAULT_AGENT }: { agent?: ChatAgent } = {}) => {
      const trimmed = prompt.trim();
      if (!trimmed || isStreaming) return;

      const controller = new AbortController();
      abortRef.current = controller;

      const id =
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : String(Date.now());

      // One key for the life of the conversation, minted on the first message.
      conversationIdRef.current ??= crypto.randomUUID();

      setError(null);
      setIsStreaming(true);
      pendingRef.current = [];
      setExchanges((prev) => [
        ...prev,
        { id, prompt: trimmed, agent, turn: emptyTurn(id, Date.now()) },
      ]);

      let sawTerminal = false;

      try {
        const response = await fetch("/api/chat", {
          method: "POST",
          // Required by the route's CSRF check, and the reason a cross-site
          // form cannot reach this endpoint.
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt: trimmed,
            conversationId: conversationIdRef.current,
            resume: canResumeRef.current,
            agent,
          }),
          signal: controller.signal,
          // Never follow a redirect. If auth ever regresses to redirecting, the
          // body would be a login page and the parser would report malformed
          // JSON instead of "you are signed out".
          redirect: "error",
        });

        if (!response.ok) {
          setError(await readErrorMessage(response));
          return;
        }

        const contentType = response.headers.get("content-type") ?? "";
        if (!contentType.includes("application/x-ndjson") || !response.body) {
          setError("Unexpected response from the server.");
          return;
        }

        const reader = response.body
          .pipeThrough(new TextDecoderStream())
          .getReader();

        let carry = "";

        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;

          // The same splitter the server uses on the child's stdout. One
          // implementation means the two cannot disagree about where a record
          // ends — and both ends see the 2 KB whitespace priming line, which it
          // drops as blank.
          const split = splitLines(carry, value);
          carry = split.carry;

          for (const line of split.lines) {
            let event: ChatEvent;
            try {
              event = JSON.parse(line) as ChatEvent;
            } catch {
              continue;
            }

            pendingRef.current.push(event);

            // The init frame's session_id is no longer adopted here: the server
            // derives the id and is the only party entitled to decide it.
            // A CLI that ignored `--session-id` would break resume, so the
            // server checks that invariant and logs it — see `runTurn`.

            if (event.type === "turn_end") {
              sawTerminal = true;
              // Only now is the transcript on disk and resumable. Flipping this
              // optimistically would leave a failed first turn trying to resume
              // a session that was never written.
              if (event.ok) canResumeRef.current = true;
              // Flush synchronously so the final tokens and the footer land in
              // the same paint as the turn ending.
              flush();
              continue;
            }
          }

          schedule();
        }

        flush();

        if (!sawTerminal) {
          setError("The connection dropped before the turn finished.");
          markLastTurn(setExchanges, "error");
        }
      } catch (cause) {
        flush();

        if (controller.signal.aborted) {
          // Deliberate stop, or an unmount. Marked locally rather than waiting
          // for an acknowledgement that by definition cannot arrive.
          markLastTurn(setExchanges, "aborted");
        } else {
          console.error("[chat] stream failed:", cause);
          setError("Lost the connection to the server.");
          markLastTurn(setExchanges, "error");
        }
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
        setIsStreaming(false);
      }
    },
    [flush, isStreaming, schedule],
  );

  const reset = useCallback(() => {
    stop();
    // A fresh key is what makes this a new conversation rather than a cleared
    // view of the old one — the next send mints it.
    conversationIdRef.current = null;
    canResumeRef.current = false;
    setExchanges([]);
    setError(null);
  }, [stop]);

  return { exchanges, isStreaming, error, send, stop, reset };
}

function markLastTurn(
  setExchanges: React.Dispatch<React.SetStateAction<Exchange[]>>,
  status: TurnState["status"],
) {
  setExchanges((prev) => {
    if (prev.length === 0) return prev;
    const last = prev[prev.length - 1];
    if (last.turn.status !== "streaming") return prev;
    return [
      ...prev.slice(0, -1),
      {
        ...last,
        turn: {
          ...last.turn,
          status,
          blocks: last.turn.blocks.map((b) => (b.done ? b : { ...b, done: true })),
        },
      },
    ];
  });
}

/** 401, 403 and 409 are all normal outcomes here and each needs its own words. */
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
