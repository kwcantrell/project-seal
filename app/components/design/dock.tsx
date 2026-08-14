"use client";

import { useState } from "react";

import { A11yPanel } from "@/app/components/design/instruments/a11y";
import { ConsolePanel } from "@/app/components/design/instruments/console";
import { ErrorsPanel } from "@/app/components/design/instruments/errors";
import { FlowsPanel } from "@/app/components/design/instruments/flows";
import { ReactPanel } from "@/app/components/design/instruments/react";
import { ServerLogPanel } from "@/app/components/design/instruments/server-log";
import { VitalsPanel } from "@/app/components/design/instruments/vitals";
import { useInspect, type Inspect } from "@/app/components/design/use-inspect";
import { Badge, Button, Dot, Field, Tab, TabList } from "@/app/components/design/ui";
import type { DevStatus, InspectSummary, Rating } from "@/lib/design/types";

/**
 * The instrument dock: one home for everything that measures the running app.
 *
 * It replaces two stacking drawers that each pushed the preview up — open both
 * and the app you were profiling was a sliver. Now there is one region, it
 * resizes, and it starts collapsed so the page opens preview-first.
 *
 * THE STRIP IS THE READOUT. It stays visible while collapsed, and every tab
 * carries a live badge, so the health of the page is legible without opening
 * anything. That replaces an unlabelled coloured dot on the App tab which could
 * only be decoded by hovering it. The counts that were toggle chips INSIDE the
 * old drawer are these badges — which is also how a three-level navigation
 * (open drawer → toggle chip → read detail) became one click.
 */

type Key =
  | "vitals"
  | "errors"
  | "console"
  | "a11y"
  | "react"
  | "flows"
  | "log";

const INSTRUMENTS: { key: Key; label: string }[] = [
  { key: "vitals", label: "Vitals" },
  { key: "errors", label: "Errors" },
  { key: "console", label: "Console" },
  { key: "a11y", label: "Accessibility" },
  { key: "react", label: "React" },
  { key: "flows", label: "Flows" },
  { key: "log", label: "Server log" },
];

const PANEL_ID = "design-dock-panel";

export function Dock({
  dev,
  inspect,
  height,
  dragging,
  separatorProps,
}: {
  dev: DevStatus | null;
  /** The cheap summary from the main status poll — what the badges read. */
  inspect: InspectSummary | null;
  height: number;
  dragging: boolean;
  separatorProps: React.ComponentProps<"div">;
}) {
  const [tab, setTab] = useState<Key>("vitals");
  const [expanded, setExpanded] = useState(false);

  // One poll for the whole dock, handed to whichever panel is showing. It runs
  // only while expanded — see useInspect.
  const inspectState = useInspect({ dev, active: expanded });

  return (
    <>
      {expanded && (
        <div
          {...separatorProps}
          className="group relative h-1.5 shrink-0 cursor-row-resize bg-line transition-colors hover:bg-line-strong focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-foreground"
        >
          <span
            aria-hidden
            className="absolute inset-x-0 top-1/2 mx-auto h-px w-8 -translate-y-1/2 rounded-full bg-faint/50 transition-colors group-hover:bg-faint"
          />
        </div>
      )}

      <div
        className={`flex shrink-0 flex-col border-t border-line bg-surface ${
          expanded ? "min-h-0" : ""
        }`}
        style={expanded ? { height } : undefined}
      >
        <Strip
          tab={tab}
          expanded={expanded}
          inspect={inspect}
          state={inspectState}
          onSelect={(key) => {
            // Clicking the tab you are already reading closes the dock. The
            // chevron does the same thing for people who would rather aim at a
            // control that says so.
            if (expanded && key === tab) setExpanded(false);
            else {
              setTab(key);
              setExpanded(true);
            }
          }}
          onToggle={() => setExpanded((open) => !open)}
        />

        <Banners inspect={inspectState} />

        {expanded && (
          <div
            className={`min-h-0 flex-1 border-t border-line bg-background ${
              // A drag that repaints an iframe-heavy page 60 times a second is
              // a drag that stutters; pointer-events off keeps the cursor from
              // being captured by the panel it is resizing.
              dragging ? "pointer-events-none select-none" : ""
            }`}
          >
            <Panel tab={tab} inspect={inspectState} />
          </div>
        )}
      </div>
    </>
  );
}

/* ------------------------------------------------------------------ strip */

function Strip({
  tab,
  expanded,
  inspect,
  state,
  onSelect,
  onToggle,
}: {
  tab: Key;
  expanded: boolean;
  /** The cheap summary the badges read. */
  inspect: InspectSummary | null;
  /** The live probe state, for the Measure control. */
  state: Inspect;
  onSelect: (key: Key) => void;
  onToggle: () => void;
}) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-2">
      <TabList label="Instruments" className="gap-1">
        {INSTRUMENTS.map((instrument) => {
          const selected = tab === instrument.key;
          const open = expanded && selected;
          return (
            <Tab
              key={instrument.key}
              selected={selected}
              filled={open}
              onClick={() => onSelect(instrument.key)}
              controls={open ? PANEL_ID : undefined}
              title={
                open ? `Close ${instrument.label}` : `Open ${instrument.label}`
              }
            >
              {instrument.label}
              <Signal
                instrument={instrument.key}
                inspect={inspect}
                active={open}
              />
            </Tab>
          );
        })}
      </TabList>

      <div className="ml-auto flex items-center gap-4">
        <Measure state={state} agentBusy={Boolean(inspect?.running)} />
        <Button
          variant="ghost"
          onClick={onToggle}
          label={expanded ? "Collapse the dock" : "Expand the dock"}
        >
          <span aria-hidden>{expanded ? "⌄" : "⌃"}</span>
        </Button>
      </div>
    </div>
  );
}

/**
 * What a tab says about itself before you open it. Vitals gets a rating dot
 * because it has no count; the three that can be counted get a badge.
 *
 * Nothing shows until something has been measured. Probes do not run on their
 * own, and a green dot on a page nobody has profiled would be a claim rather
 * than a reading — this surface has enough of those already.
 */
function Signal({
  instrument,
  inspect,
  active,
}: {
  instrument: Key;
  inspect: InspectSummary | null;
  active: boolean;
}) {
  if (!inspect?.ranAt) return null;

  if (instrument === "vitals") {
    return inspect.worstVital ? <Dot tone={inspect.worstVital} /> : null;
  }

  const counts: Partial<Record<Key, { count: number; tone: Rating }>> = {
    errors: { count: inspect.pageErrors ?? 0, tone: "poor" },
    console: { count: inspect.consoleErrors ?? 0, tone: "poor" },
    a11y: { count: inspect.a11yViolations ?? 0, tone: "needs-improvement" },
  };

  const signal = counts[instrument];
  if (!signal) return null;
  return <Badge count={signal.count} tone={signal.tone} active={active} />;
}

/* ----------------------------------------------------------------- measure */

/**
 * The dock's one primary action, and the route field beside it.
 *
 * Six probe buttons used to sit here at equal weight. Four of them moved into
 * the panel that shows what they produce; these two stayed because they are the
 * ones that fill three panels at once.
 */
function Measure({
  state,
  agentBusy,
}: {
  state: Inspect;
  /**
   * A probe the AGENT started, as reported by the main status poll.
   *
   * `state.disabled` knows about this too, but only from the dock's own poll —
   * which is gated off while the dock is collapsed, exactly when this control
   * is still on screen. Without this the button would look pressable and
   * collect the 409 the bridge's single slot answers with.
   */
  agentBusy: boolean;
}) {
  const { busy, flow } = state;
  const disabled = state.disabled || agentBusy;
  const [path, setPath] = useState("");

  /**
   * Navigate first, then measure — as ONE flow, so the numbers are guaranteed
   * to be of the page that was just navigated to. Two calls could not promise
   * that: the agent shares this browser session and may move between them.
   */
  function profileRoute(event: React.FormEvent) {
    event.preventDefault();
    if (disabled) return;
    flow(
      [
        { step: "navigate", path: path.trim() || "/" },
        { step: "vitals" },
        { step: "errors" },
        { step: "console" },
      ],
      "route",
    );
  }

  return (
    <div className="flex items-center gap-1.5">
      <form onSubmit={profileRoute} className="flex items-center gap-1">
        <Field
          value={path}
          onChange={setPath}
          placeholder="/"
          label="Route to profile"
          className="w-28"
        />
        <Button
          type="submit"
          variant="ghost"
          disabled={disabled}
          label="Go to this route in Claude’s browser, then measure it"
        >
          <span aria-hidden>→</span>
        </Button>
      </form>

      <Button
        variant="primary"
        disabled={disabled}
        title="Measure the page currently open in Claude’s browser"
        onClick={() =>
          flow(
            [{ step: "vitals" }, { step: "errors" }, { step: "console" }],
            "measure",
          )
        }
      >
        {busy === "measure" || busy === "route" ? "Measuring…" : "Measure"}
      </Button>
    </div>
  );
}

/* ------------------------------------------------------------------ panel */

/**
 * What a probe had to say, rendered OUTSIDE the expanded gate.
 *
 * Measure sits in the strip and the strip outlives the panel, so an error from
 * a press made against a closed dock has to be able to reach the screen on its
 * own. Otherwise the button flicks back from "Measuring…" and nothing else
 * happens, which is what a 409 from an agent-started probe looks like.
 */
function Banners({ inspect }: { inspect: Inspect }) {
  const { error, state } = inspect;
  if (!error && !state?.error && !state?.running) return null;

  return (
    <>
      {(error || state?.error) && (
        <p className="shrink-0 border-t border-bad-line bg-bad-soft px-4 py-2 text-xs text-bad">
          {error ?? state?.error}
        </p>
      )}
      {state?.running && (
        <p className="shrink-0 border-t border-warn-line bg-warn-soft px-4 py-2 text-xs text-warn">
          Running “{state.running}” in Claude’s browser…
        </p>
      )}
    </>
  );
}

/** Only the active panel is mounted, so only its poll runs. */
function Panel({ tab, inspect }: { tab: Key; inspect: Inspect }) {
  // The server log is the bridge's shared buffer — clone, install, dev server,
  // agent-browser — and not a measurement of a running page, so it is the one
  // tab that must not sit behind this gate. It is exactly what the App
  // placeholder points at while a clone or an install runs, and what it tells
  // you to read after the dev server exits: the three states where there is no
  // running app AND the log is the only thing left to look at.
  if (!inspect.measurable && tab !== "log") {
    return (
      <div
        id={PANEL_ID}
        role="tabpanel"
        className="flex h-full items-center justify-center px-6 py-8"
      >
        <p className="max-w-sm text-center text-xs text-faint">
          There is no running app to measure. Start the dev server from the
          session panel above, or open the server log to see why.
        </p>
      </div>
    );
  }

  return (
    <>
      {tab === "vitals" && <VitalsPanel id={PANEL_ID} inspect={inspect} />}
      {tab === "errors" && <ErrorsPanel id={PANEL_ID} inspect={inspect} />}
      {tab === "console" && <ConsolePanel id={PANEL_ID} inspect={inspect} />}
      {tab === "a11y" && <A11yPanel id={PANEL_ID} inspect={inspect} />}
      {tab === "react" && <ReactPanel id={PANEL_ID} inspect={inspect} />}
      {tab === "flows" && <FlowsPanel id={PANEL_ID} inspect={inspect} />}
      {tab === "log" && <ServerLogPanel id={PANEL_ID} />}
    </>
  );
}
