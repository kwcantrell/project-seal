"use client";

import { useCallback, useRef, useState } from "react";

import { usePoll } from "@/app/components/design/hooks";
import { SmallButton } from "@/app/components/design/small-button";
import { askDoctor } from "@/app/components/design/ask-claude";
import type { DevStatus } from "@/app/components/design/preview-pane";

/**
 * The Inspect drawer: what the running app is actually doing, measured live.
 *
 * WHAT IS BEING MEASURED, because it is the one thing that would otherwise
 * mislead: the page open in CLAUDE'S BROWSER — the session the "Claude's
 * browser" tab shows live — not the App-tab iframe two inches away. They are
 * the same URL and usually the same state, but they are different sessions.
 * The iframe is cross-origin, so nothing in this page can read its console or
 * its timings, and the alternative (proxying the app to inject an
 * instrumentation script) would mean rewriting the user's own HTML. So the
 * probes measure the session that CAN be read, and the header says so.
 *
 * Every probe runs through the same bridge endpoint the agent's own tools use,
 * so a measurement Claude took shows up here, and this drawer's results are
 * what Claude reads back. That is the point of the feature: one set of numbers,
 * two readers.
 */

type Rating = "good" | "needs-improvement" | "poor";

type VitalMetric = {
  value: number | null;
  unit: string;
  rating: Rating | null;
  /** Why it is missing, when it is — shown instead of a bare dash. */
  absent: string | null;
  good: number;
  poor: number;
};

type Vitals = {
  metrics: Record<string, VitalMetric>;
  url: string | null;
  lcpElement: string | null;
  worst: Rating | null;
};

type ProbeResult = {
  probe: string;
  ok: boolean;
  error: string | null;
  ranAt: number;
  ms: number | null;
  data: {
    vitals?: Vitals;
    text?: string;
    counts?: Record<string, number> | null;
    messages?: { type: string; text: string }[];
    errors?: { text: string; stack?: string | null; url?: string | null }[];
    count?: number;
    violations?: {
      id: string;
      impact: string | null;
      help: string;
      helpUrl: string | null;
      nodeCount: number;
      targets: string[];
    }[];
    requests?: { method: string; url: string; status: number | null }[];
    truncated?: number;
  } | null;
};

export type SavedFlow = {
  name: string;
  description: string;
  steps: { step: string; [key: string]: unknown }[];
};

type InspectState = {
  running: string | null;
  recording: boolean;
  reactHook: boolean | null;
  results: Record<string, ProbeResult>;
  flows: SavedFlow[];
  nextMcp: { available: boolean; checkedAt: number | null };
  appUrl: string;
  devState: string;
  error?: string;
};

type Step = { step: string; [key: string]: unknown };

/** Fast while a probe is in flight, slow otherwise — nothing changes on its own. */
const BUSY_POLL_MS = 1_000;
const IDLE_POLL_MS = 15_000;

/** The order the vitals strip reads in: what the user waited for, in order. */
const VITAL_KEYS = ["ttfb", "fcp", "lcp", "cls", "inp"] as const;

const VITAL_LABELS: Record<string, string> = {
  ttfb: "TTFB",
  fcp: "FCP",
  lcp: "LCP",
  cls: "CLS",
  inp: "INP",
};

export function InspectDrawer({ dev }: { dev: DevStatus | null }) {
  const [state, setState] = useState<InspectState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [path, setPath] = useState("/");
  const lastText = useRef("");

  // The last parsed value, kept beside the raw text it came from. Returned by
  // refresh so the poll's cadence reads the tick it just did rather than the
  // state from the render it closed over.
  const lastValue = useRef<InspectState | null>(null);

  const refresh = useCallback(async (): Promise<InspectState | null> => {
    try {
      const response = await fetch("/api/design/inspect", { cache: "no-store" });
      const text = await response.text();
      // Same reason PreviewPane compares raw text: this polls while open, and
      // a freshly-parsed object re-renders a panel full of report text every
      // tick for no change.
      if (text !== lastText.current) {
        lastText.current = text;
        lastValue.current = JSON.parse(text) as InspectState;
        setState(lastValue.current);
      }
      return lastValue.current;
    } catch {
      return lastValue.current;
    }
  }, []);

  usePoll(
    useCallback(async () => {
      const status = await refresh();
      return status?.running || busy ? BUSY_POLL_MS : IDLE_POLL_MS;
    }, [refresh, busy]),
  );

  async function post(body: Record<string, unknown>, label: string) {
    setBusy(label);
    setError(null);
    try {
      const response = await fetch("/api/design/inspect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = (await response.json()) as { error?: string };
      if (!response.ok) setError(payload.error ?? "The probe failed.");
    } catch {
      setError("Could not reach the server.");
    } finally {
      setBusy(null);
      lastText.current = "";
      void refresh();
    }
  }

  const probe = (name: string, input?: Record<string, unknown>) =>
    post({ action: "probe", probe: name, input: input ?? {} }, name);

  const flow = (steps: Step[], label: string) =>
    post({ action: "flow", steps }, label);

  /**
   * Navigate first, then measure — as ONE flow, so the numbers are guaranteed
   * to be of the page that was just navigated to. Two calls could not promise
   * that: the agent shares this browser session and may move between them.
   */
  function profileRoute() {
    if (disabled) return;
    void flow(
      [
        { step: "navigate", path: path.trim() || "/" },
        { step: "vitals" },
        { step: "errors" },
        { step: "console" },
      ],
      "route",
    );
  }

  const running = dev?.state === "running";
  // `state.running` is the bridge's single slot: a probe the AGENT started
  // holds it too, and the buttons have to reflect that or they just collect
  // 409s.
  const disabled = !running || busy !== null || Boolean(state?.running);
  const results = state?.results ?? {};
  const vitals = results.vitals?.data?.vitals ?? null;

  return (
    <div className="max-h-[26rem] overflow-y-auto border-b border-black/10 bg-black/[0.02] px-4 py-3 text-xs dark:border-white/15 dark:bg-white/[0.03]">
      {/* Header: what this is, and where it points */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span
          className="font-medium text-foreground/70"
          title="The App tab's iframe is cross-origin, so nothing here can read it. These readings come from the browser session the Claude’s browser tab shows."
        >
          Measured in Claude’s browser
        </span>

        <div className="flex items-center gap-1">
          <input
            value={path}
            onChange={(event) => setPath(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") profileRoute();
            }}
            placeholder="/"
            aria-label="Route to profile"
            className="w-40 rounded-md border border-black/15 bg-transparent px-2 py-1 font-mono text-[11px] outline-none placeholder:text-foreground/40 focus:border-foreground/40 dark:border-white/20"
          />
          <SmallButton
            disabled={disabled}
            label="Navigate Claude’s browser to this route, then measure it"
            onClick={profileRoute}
          >
            Profile route
          </SmallButton>
        </div>

        <div className="ml-auto flex flex-wrap items-center gap-2">
          <SmallButton
            disabled={disabled}
            onClick={() =>
              void flow([{ step: "vitals" }, { step: "errors" }, { step: "console" }], "measure")
            }
          >
            Measure
          </SmallButton>
          <SmallButton
            disabled={disabled}
            label="Reload the page and record every React render during the load"
            onClick={() =>
              void flow(
                [
                  { step: "react_renders_start" },
                  { step: "reload" },
                  { step: "wait", ms: 4_000 },
                  { step: "react_renders_stop" },
                ],
                "load",
              )
            }
          >
            Profile load
          </SmallButton>
          {state?.recording ? (
            <SmallButton disabled={busy !== null} onClick={() => void probe("react_renders_stop")}>
              Stop recording
            </SmallButton>
          ) : (
            <SmallButton
              disabled={disabled}
              label="Start recording renders, interact with the app in Claude’s browser, then stop"
              onClick={() => void probe("react_renders_start")}
            >
              Record
            </SmallButton>
          )}
          <SmallButton disabled={disabled} onClick={() => void probe("a11y")}>
            Accessibility
          </SmallButton>
        </div>
      </div>

      {/* Why nothing can be measured, when that is the case */}
      {!running && (
        <p className="mt-3 text-foreground/50">
          {dev?.running === false
            ? "The sandbox is not running."
            : "The dev server is not running, so there is no app to profile. Press Start."}
        </p>
      )}

      {(error || state?.error) && (
        <p className="mt-3 text-red-600 dark:text-red-400">{error ?? state?.error}</p>
      )}

      {state?.running && (
        <p className="mt-3 text-amber-700 dark:text-amber-400">
          Running “{state.running}” in Claude’s browser…
        </p>
      )}

      {running && (
        <>
          <VitalsStrip vitals={vitals} result={results.vitals ?? null} />

          <Counts
            results={results}
            open={open}
            onToggle={(key) => setOpen((current) => (current === key ? null : key))}
          />

          <Detail open={open} results={results} />

          <ReactSection
            state={state}
            results={results}
            disabled={disabled}
            onProbe={probe}
            onReopen={() => void post({ action: "reopen" }, "reopen")}
          />

          <Flows
            flows={state?.flows ?? []}
            disabled={disabled}
            onRun={(name) => void post({ action: "run", name }, name)}
            onDelete={(name) => void post({ action: "delete-flow", name }, name)}
          />

          <Footer state={state} results={results} />
        </>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------- */

/**
 * The five metrics, rated. The rating comes from the bridge (docker/probes.mjs)
 * rather than being computed here, so the number the agent calls "poor" is the
 * one shown in red.
 */
function VitalsStrip({
  vitals,
  result,
}: {
  vitals: Vitals | null;
  result: ProbeResult | null;
}) {
  if (!vitals) {
    return (
      <p className="mt-3 text-foreground/50">
        {result?.error ?? "No measurement yet — press Measure."}
      </p>
    );
  }

  return (
    <div className="mt-3 flex flex-wrap gap-2">
      {VITAL_KEYS.map((key) => {
        const metric = vitals.metrics[key];
        if (!metric) return null;
        return (
          <div
            key={key}
            title={metric.absent ?? `good ≤ ${format(key, metric.good)}, poor > ${format(key, metric.poor)}`}
            className={`min-w-[6.5rem] rounded-md border px-2 py-1 ${ratingBox(metric.rating)}`}
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-[10px] font-medium tracking-wide uppercase opacity-70">
                {VITAL_LABELS[key]}
              </span>
              <span className="font-mono text-[11px]">
                {metric.value === null ? "—" : format(key, metric.value)}
              </span>
            </div>
            <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-current/15">
              <div
                className="h-full rounded-full bg-current"
                style={{ width: `${barWidth(metric)}%` }}
              />
            </div>
          </div>
        );
      })}
      {vitals.lcpElement && (
        <p className="flex items-center text-[11px] text-foreground/50">
          largest paint: <code className="ml-1 font-mono">{vitals.lcpElement}</code>
        </p>
      )}
    </div>
  );
}

/** How full the bar reads. Capped so a catastrophic value still renders as full. */
function barWidth(metric: VitalMetric): number {
  if (metric.value === null) return 0;
  return Math.max(3, Math.min(100, (metric.value / (metric.poor * 1.25)) * 100));
}

function format(key: string, value: number): string {
  if (key === "cls") return value.toFixed(3);
  return value >= 1_000 ? `${(value / 1_000).toFixed(2)}s` : `${Math.round(value)}ms`;
}

function ratingBox(rating: Rating | null): string {
  switch (rating) {
    case "good":
      return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400";
    case "needs-improvement":
      return "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400";
    case "poor":
      return "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400";
    default:
      return "border-black/10 bg-black/[0.03] text-foreground/50 dark:border-white/15 dark:bg-white/[0.05]";
  }
}

/* -------------------------------------------------------------------- */

/** The one-line counts, each a toggle for its own detail. */
function Counts({
  results,
  open,
  onToggle,
}: {
  results: Record<string, ProbeResult>;
  open: string | null;
  onToggle: (key: string) => void;
}) {
  const consoleCounts = results.console?.data?.counts ?? null;
  const pageErrors = results.errors?.data?.count ?? null;
  const violations = results.a11y?.data?.counts?.violations ?? null;

  const items: { key: string; label: string; tone: Rating | null }[] = [
    {
      key: "errors",
      label: pageErrors === null ? "page errors: not measured" : `${pageErrors} page error${pageErrors === 1 ? "" : "s"}`,
      tone: pageErrors === null ? null : pageErrors > 0 ? "poor" : "good",
    },
    {
      key: "console",
      label:
        consoleCounts === null
          ? "console: not measured"
          : `console: ${consoleCounts.error ?? 0} error, ${consoleCounts.warning ?? 0} warning`,
      tone:
        consoleCounts === null
          ? null
          : (consoleCounts.error ?? 0) > 0
            ? "poor"
            : (consoleCounts.warning ?? 0) > 0
              ? "needs-improvement"
              : "good",
    },
    {
      key: "a11y",
      label:
        violations === null
          ? "accessibility: not run"
          : `${violations} accessibility violation${violations === 1 ? "" : "s"}`,
      tone: violations === null ? null : violations > 0 ? "needs-improvement" : "good",
    },
  ];

  return (
    <div className="mt-3 flex flex-wrap gap-2">
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          onClick={() => onToggle(item.key)}
          className={`rounded-md border px-2 py-1 text-[11px] transition-colors ${ratingBox(item.tone)} ${
            open === item.key ? "ring-1 ring-current/40" : ""
          }`}
        >
          {open === item.key ? "▾ " : "▸ "}
          {item.label}
        </button>
      ))}
    </div>
  );
}

/** The expanded body for whichever count is open. */
function Detail({
  open,
  results,
}: {
  open: string | null;
  results: Record<string, ProbeResult>;
}) {
  if (!open) return null;
  const result = results[open];
  if (!result) return null;
  if (!result.ok) {
    return <Note>{result.error ?? "That probe failed."}</Note>;
  }

  if (open === "errors") {
    const errors = result.data?.errors ?? [];
    if (errors.length === 0) return <Note>No uncaught errors.</Note>;
    return (
      <ul className="mt-2 space-y-2">
        {errors.map((entry, index) => (
          <li key={index} className="rounded-md border border-red-500/25 bg-red-500/5 p-2">
            <p className="font-mono text-[11px] text-red-600 dark:text-red-400">{entry.text}</p>
            {entry.stack && (
              <pre className="mt-1 max-h-24 overflow-auto font-mono text-[10px] whitespace-pre-wrap text-foreground/50">
                {entry.stack}
              </pre>
            )}
            <AskClaude
              className="mt-1"
              prompt={`The app has an uncaught error: ${entry.text}${entry.stack ? `\n\n${entry.stack}` : ""}\n\nFind the cause and fix it.`}
            />
          </li>
        ))}
      </ul>
    );
  }

  if (open === "console") {
    const messages = result.data?.messages ?? [];
    if (messages.length === 0) return <Note>Nothing in the console.</Note>;
    return (
      <>
        <pre className="mt-2 max-h-56 overflow-auto rounded-md border border-black/10 bg-black/[0.03] p-2 font-mono text-[10px] leading-5 whitespace-pre-wrap dark:border-white/15 dark:bg-white/[0.05]">
          {messages.map((message, index) => (
            <span
              key={index}
              className={
                message.type === "error"
                  ? "text-red-600 dark:text-red-400"
                  : message.type === "warning"
                    ? "text-amber-700 dark:text-amber-400"
                    : "text-foreground/60"
              }
            >
              {`[${message.type}] ${message.text}\n`}
            </span>
          ))}
        </pre>
        {(result.data?.counts?.error ?? 0) + (result.data?.counts?.warning ?? 0) > 0 && (
          <AskClaude
            className="mt-1"
            prompt={`The app’s console has these warnings and errors:\n\n${messages
              .filter((message) => message.type === "error" || message.type === "warning")
              .map((message) => `[${message.type}] ${message.text}`)
              .join("\n")}\n\nExplain what is causing them and fix what should be fixed.`}
          />
        )}
      </>
    );
  }

  const violations = result.data?.violations ?? [];
  if (violations.length === 0) return <Note>No accessibility violations found.</Note>;
  return (
    <ul className="mt-2 space-y-2">
      {violations.map((violation) => (
        <li
          key={violation.id}
          className="rounded-md border border-black/10 bg-black/[0.02] p-2 dark:border-white/15 dark:bg-white/[0.04]"
        >
          <p className="font-medium">
            {violation.help}{" "}
            <span className="font-normal text-foreground/50">
              ({violation.impact ?? "unknown"}, {violation.nodeCount} element
              {violation.nodeCount === 1 ? "" : "s"})
            </span>
          </p>
          {violation.targets.map((target) => (
            <code key={target} className="mt-1 block font-mono text-[10px] text-foreground/50">
              {target}
            </code>
          ))}
          <AskClaude
            className="mt-1"
            prompt={`The app has an accessibility violation: ${violation.help} (${violation.id}, impact ${violation.impact ?? "unknown"}), affecting ${violation.nodeCount} element(s) such as ${violation.targets.join(", ")}. Fix it.`}
          />
        </li>
      ))}
    </ul>
  );
}

/* -------------------------------------------------------------------- */

/**
 * The React half. `renders stop` and `tree` answer with a preformatted report
 * rather than structured data, and it is shown as one: re-parsing a table
 * agent-browser already laid out would be a second thing to keep in step with
 * its output, for no gain.
 */
function ReactSection({
  state,
  results,
  disabled,
  onProbe,
  onReopen,
}: {
  state: InspectState | null;
  results: Record<string, ProbeResult>;
  disabled: boolean;
  onProbe: (name: string) => void;
  onReopen: () => void;
}) {
  const report = results.react_renders_stop;
  const tree = results.react_tree;
  const suspense = results.react_suspense;
  const [shown, setShown] = useState<"report" | "tree" | "suspense">("report");

  // The hook can only be injected before page JS, so a session opened without
  // it cannot be upgraded — which is exactly why this offers the reload rather
  // than showing "No React renderer attached" and leaving the user there.
  if (state?.reactHook === false) {
    return (
      <div className="mt-3 rounded-md border border-amber-500/30 bg-amber-500/10 p-2 text-amber-700 dark:text-amber-400">
        <p>
          The React DevTools hook is not attached to this page, so the React
          probes cannot see the component tree. It can only be injected before
          the page’s JavaScript runs.
        </p>
        <div className="mt-2">
          <SmallButton disabled={disabled} onClick={onReopen}>
            Reopen the app with the hook
          </SmallButton>
        </div>
      </div>
    );
  }

  const current = shown === "report" ? report : shown === "tree" ? tree : suspense;

  return (
    <div className="mt-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-foreground/70">React</span>
        <Tab active={shown === "report"} onClick={() => setShown("report")}>
          Render profile
        </Tab>
        <Tab active={shown === "tree"} onClick={() => setShown("tree")}>
          Component tree
        </Tab>
        <Tab active={shown === "suspense"} onClick={() => setShown("suspense")}>
          Suspense
        </Tab>
        <div className="ml-auto">
          <SmallButton
            disabled={disabled}
            onClick={() =>
              onProbe(shown === "tree" ? "react_tree" : shown === "suspense" ? "react_suspense" : "react_renders_stop")
            }
          >
            {shown === "report" ? "Stop and read" : "Refresh"}
          </SmallButton>
        </div>
      </div>

      {current?.ok && current.data?.text ? (
        <>
          <pre className="mt-2 max-h-64 overflow-auto rounded-md border border-black/10 bg-black/[0.03] p-2 font-mono text-[10px] leading-5 dark:border-white/15 dark:bg-white/[0.05]">
            {current.data.text}
          </pre>
          <AskClaude
            className="mt-1"
            prompt={`Here is a ${shown === "report" ? "React render profile" : shown === "tree" ? "React component tree" : "Suspense boundary report"} from the running app:\n\n${current.data.text.slice(0, 6_000)}\n\n${
              shown === "report"
                ? "Identify the components re-rendering more than they need to and fix the causes."
                : shown === "suspense"
                  ? "Tell me which Suspense boundaries are not earning their place and what to change."
                  : "Summarise the structure and flag anything that looks wrong."
            }`}
          />
        </>
      ) : (
        <Note>
          {current?.error ??
            (shown === "report"
              ? "No render profile yet — press Profile load, or Record and then Stop recording."
              : "Not read yet — press Refresh.")}
        </Note>
      )}
    </div>
  );
}

function Tab({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        active
          ? "rounded-md bg-foreground px-2 py-0.5 text-[11px] font-medium text-background"
          : "rounded-md px-2 py-0.5 text-[11px] text-foreground/60 transition-colors hover:bg-black/5 dark:hover:bg-white/5"
      }
    >
      {children}
    </button>
  );
}

/* -------------------------------------------------------------------- */

/**
 * Saved flows — a sequence of steps under a name.
 *
 * The interesting direction is the agent's: Claude works out how to reproduce a
 * problem, saves the sequence, and it appears here as a button. A repeatable
 * diagnosis rather than a transcript of one.
 */
function Flows({
  flows,
  disabled,
  onRun,
  onDelete,
}: {
  flows: SavedFlow[];
  disabled: boolean;
  onRun: (name: string) => void;
  onDelete: (name: string) => void;
}) {
  if (flows.length === 0) return null;
  return (
    <div className="mt-3">
      <p className="font-medium text-foreground/70">Saved flows</p>
      <ul className="mt-1 space-y-1">
        {flows.map((flow) => (
          <li key={flow.name} className="flex items-center gap-2">
            <SmallButton disabled={disabled} onClick={() => onRun(flow.name)}>
              ▶ {flow.name}
            </SmallButton>
            <span className="min-w-0 flex-1 truncate text-foreground/50">
              {flow.description || `${flow.steps.length} steps`}
            </span>
            <button
              type="button"
              onClick={() => onDelete(flow.name)}
              className="text-foreground/40 transition-colors hover:text-red-600"
              aria-label={`Delete the ${flow.name} flow`}
              title={`Delete the ${flow.name} flow`}
            >
              ✕
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** When the readings were taken, and what else is available on this repo. */
function Footer({
  state,
  results,
}: {
  state: InspectState | null;
  results: Record<string, ProbeResult>;
}) {
  const ranAt = Math.max(0, ...Object.values(results).map((result) => result.ranAt ?? 0));
  return (
    <p className="mt-3 border-t border-black/10 pt-2 text-[11px] text-foreground/40 dark:border-white/15">
      {ranAt > 0 ? `Last measured ${ago(ranAt)}. ` : ""}
      {/* `nextMcp?`, not just `state?`: refresh() stores whatever body came
          back regardless of status, and the route's own 502 envelope carries
          `results` and `flows` but no `nextMcp`. This footer renders on the dev
          server's status, not on that body, so one timed-out poll with the
          drawer open would otherwise unmount the tree. */}
      {state?.nextMcp?.available
        ? "Next.js dev tools are available to the agent (build, type and runtime errors from the dev server)."
        : "This repo’s dev server does not expose Next’s /_next/mcp — it serves Next from its own process — so the agent profiles through the browser only."}
    </p>
  );
}

function ago(timestamp: number): string {
  const seconds = Math.round((Date.now() - timestamp) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3_600) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3_600)}h ago`;
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="mt-2 text-foreground/50">{children}</p>;
}

/**
 * The loop this whole drawer exists to close: a finding, and one click to put
 * it in front of the agent that can fix it.
 *
 * `askDoctor`, not `askClaude`: everything reachable from here is a measurement
 * of the running app, which is exactly the specialist's job. It arms the
 * composer's Debug toggle rather than sending — the user still edits, still
 * sees which agent will answer, and can still turn it off.
 */
function AskClaude({ prompt, className = "" }: { prompt: string; className?: string }) {
  return (
    <button
      type="button"
      onClick={() => askDoctor(prompt)}
      className={`text-[11px] text-foreground/50 underline underline-offset-2 transition-colors hover:text-foreground ${className}`}
    >
      Ask Claude to fix this
    </button>
  );
}
