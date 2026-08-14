"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { usePoll } from "@/app/components/design/hooks";
import { Instrument } from "@/app/components/design/instruments/shell";

type LogLine = { seq: number; ts: number; source: string; line: string };

/** Poll cadence for the log stream, and how far it backs off when quiet. */
const LOG_POLL_MS = 1_500;
const LOG_POLL_MAX_MS = 8_000;

/**
 * The shared design-mode log stream: clone, npm install, dev server and
 * agent-browser output, in one buffer, tagged by source.
 *
 * Polls only while mounted — the dock mounts this only while its tab is the
 * active one, so switching away stops the traffic — and keeps its cursor in a
 * ref so a re-render never re-fetches lines it already has. Every request costs
 * an auth round trip on the server, so a drawer left open during a long quiet
 * stretch was spending ~40 of them a minute to be told nothing had happened.
 * Anything that logs restores the fast cadence on the next tick.
 */
export function ServerLogPanel({ id }: { id: string }) {
  const [lines, setLines] = useState<LogLine[]>([]);
  const afterRef = useRef(0);
  const quietRef = useRef(0);
  const scrollRef = useRef<HTMLPreElement | null>(null);
  const pinnedRef = useRef(true);

  usePoll(
    useCallback(async () => {
      try {
        const response = await fetch(
          `/api/design/dev/logs?after=${afterRef.current}`,
          { cache: "no-store" },
        );
        if (response.ok) {
          const payload = (await response.json()) as {
            lines: LogLine[];
            next: number;
          };
          if (payload.lines.length > 0) {
            afterRef.current = payload.next;
            quietRef.current = 0;
            // Cap what the DOM holds to what the bridge itself retains.
            setLines((existing) =>
              [...existing, ...payload.lines].slice(-1_000),
            );
            return LOG_POLL_MS;
          }
        }
      } catch {
        // Transient — the next poll answers.
      }
      quietRef.current += 1;
      return Math.min(LOG_POLL_MS * 2 ** quietRef.current, LOG_POLL_MAX_MS);
    }, []),
  );

  // Follow the tail, but never yank the view away from someone scrolled up.
  useEffect(() => {
    const element = scrollRef.current;
    if (element && pinnedRef.current) element.scrollTop = element.scrollHeight;
  }, [lines]);

  return (
    <Instrument
      id={id}
      title="Server log"
      hint="Clone, install, dev server and agent-browser output, tagged by source."
    >
      <pre
        ref={scrollRef}
        onScroll={() => {
          const element = scrollRef.current;
          if (!element) return;
          pinnedRef.current =
            element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}
        className="max-h-full overflow-auto rounded-md border border-line bg-sunken p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-muted"
      >
        {lines.length === 0
          ? "No output yet."
          : lines.map((entry) => `[${entry.source}] ${entry.line}`).join("\n")}
      </pre>
    </Instrument>
  );
}
