"use client";

import { useEffect, useRef, useState } from "react";

import type { DevStatus } from "@/app/components/design/preview-pane";

/**
 * Status pill + lifecycle buttons for the cloned repo's dev server.
 * Presentational: PreviewPane owns the polling and the POSTs; this renders
 * whatever state arrives and asks for actions by name.
 */
export function DevServerControls({
  dev,
  onAction,
  showLogs,
  onToggleLogs,
}: {
  dev: DevStatus | null;
  onAction: (action: "start" | "stop" | "restart") => Promise<void>;
  showLogs: boolean;
  onToggleLogs: () => void;
}) {
  const state = dev?.running === true ? (dev.state ?? "idle") : "offline";

  const pill: Record<string, string> = {
    offline: "bg-black/10 text-foreground/50 dark:bg-white/10",
    idle: "bg-black/10 text-foreground/60 dark:bg-white/10",
    installing: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
    starting: "bg-amber-500/15 text-amber-700 dark:text-amber-400",
    running: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400",
    exited: "bg-red-500/15 text-red-600 dark:text-red-400",
  };

  const busy = state === "installing" || state === "starting";
  const running = state === "running";

  return (
    <div className="flex items-center gap-2">
      <span
        className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${pill[state] ?? pill.idle}`}
      >
        {state === "exited" && typeof dev?.exitCode === "number"
          ? `exited (${dev.exitCode})`
          : state}
      </span>

      {running || busy ? (
        <>
          <SmallButton onClick={() => void onAction("restart")}>
            Restart
          </SmallButton>
          <SmallButton onClick={() => void onAction("stop")}>Stop</SmallButton>
        </>
      ) : (
        <SmallButton
          onClick={() => void onAction("start")}
          disabled={state === "offline"}
        >
          Start
        </SmallButton>
      )}

      <SmallButton onClick={onToggleLogs}>
        {showLogs ? "Hide logs" : "Logs"}
      </SmallButton>
    </div>
  );
}

function SmallButton({
  onClick,
  disabled,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="rounded-md border border-black/15 px-2 py-1 text-xs text-foreground/70 transition-colors hover:bg-black/5 disabled:opacity-50 dark:border-white/20 dark:hover:bg-white/5"
    >
      {children}
    </button>
  );
}

type LogLine = { seq: number; ts: number; source: string; line: string };

/**
 * The shared design-mode log stream: clone, npm install, dev server and
 * agent-browser output, in one buffer, tagged by source. Polls only while
 * mounted — closing the drawer stops the traffic — and keeps its cursor in a
 * ref so a re-render never re-fetches lines it already has.
 */
export function LogDrawer() {
  const [lines, setLines] = useState<LogLine[]>([]);
  const afterRef = useRef(0);
  const scrollRef = useRef<HTMLPreElement | null>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;

    const tick = async () => {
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
          if (!cancelled && payload.lines.length > 0) {
            afterRef.current = payload.next;
            // Cap what the DOM holds to what the bridge itself retains.
            setLines((existing) =>
              [...existing, ...payload.lines].slice(-1_000),
            );
          }
        }
      } catch {
        // Transient — the next poll answers.
      }
      if (!cancelled) timer = setTimeout(tick, 1_500);
    };

    void tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);

  // Follow the tail, but never yank the view away from someone scrolled up.
  useEffect(() => {
    const element = scrollRef.current;
    if (element && pinnedRef.current) element.scrollTop = element.scrollHeight;
  }, [lines]);

  return (
    <pre
      ref={scrollRef}
      onScroll={() => {
        const element = scrollRef.current;
        if (!element) return;
        pinnedRef.current =
          element.scrollHeight - element.scrollTop - element.clientHeight < 40;
      }}
      className="max-h-48 overflow-y-auto border-b border-black/10 bg-black/[0.03] px-4 py-2 font-mono text-[11px] leading-5 whitespace-pre-wrap text-foreground/70 dark:border-white/15 dark:bg-white/[0.04]"
    >
      {lines.length === 0
        ? "No output yet."
        : lines.map((entry) => `[${entry.source}] ${entry.line}`).join("\n")}
    </pre>
  );
}
