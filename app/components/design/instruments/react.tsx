"use client";

import { useState } from "react";

import { AskClaude } from "@/app/components/design/instruments/ask";
import { Empty, Instrument } from "@/app/components/design/instruments/shell";
import type { Inspect } from "@/app/components/design/use-inspect";
import { Button, Tab, TabList, Well } from "@/app/components/design/ui";

type View = "report" | "tree" | "suspense";

const VIEWS: { key: View; label: string; probe: string }[] = [
  { key: "report", label: "Render profile", probe: "react_renders_stop" },
  { key: "tree", label: "Component tree", probe: "react_tree" },
  { key: "suspense", label: "Suspense", probe: "react_suspense" },
];

const RESULT_KEYS: Record<View, string> = {
  report: "react_renders_stop",
  tree: "react_tree",
  suspense: "react_suspense",
};

/**
 * The React half. `renders stop` and `tree` answer with a preformatted report
 * rather than structured data, and it is shown as one: re-parsing a table
 * agent-browser already laid out would be a second thing to keep in step with
 * its output, for no gain.
 *
 * Recording collapsed from two buttons to one. "Stop recording" and "Stop and
 * read" fired the same probe from two different rows, which read as a choice
 * and was not one.
 */
export function ReactPanel({
  id,
  inspect,
}: {
  id: string;
  inspect: Inspect;
}) {
  const { state, results, disabled, busy, probe, flow, post } = inspect;
  const [shown, setShown] = useState<View>("report");

  const recording = state?.recording === true;
  const current = results[RESULT_KEYS[shown]];

  // The hook can only be injected before page JS, so a session opened without
  // it cannot be upgraded — which is exactly why this offers the reload rather
  // than showing "No React renderer attached" and leaving the user there.
  if (state?.reactHook === false) {
    return (
      <Instrument id={id} title="React">
        <div className="rounded-md border border-warn-line bg-warn-soft p-3">
          <p className="text-xs text-warn">
            The React DevTools hook is not attached to this page, so the React
            probes cannot see the component tree. It can only be injected before
            the page’s JavaScript runs.
          </p>
          <div className="mt-3">
            <Button
              disabled={disabled}
              onClick={() => post({ action: "reopen" }, "reopen")}
            >
              Reopen the app with the hook
            </Button>
          </div>
        </div>
      </Instrument>
    );
  }

  return (
    <Instrument
      id={id}
      title="React"
      hint={
        shown === "report"
          ? "Which components rendered, how often, and for how long."
          : shown === "tree"
            ? "The component tree as React currently holds it."
            : "Where the Suspense boundaries are, and what they wrap."
      }
      actions={
        shown === "report" ? (
          recording ? (
            <Button
              variant="primary"
              disabled={busy !== null}
              onClick={() => probe("react_renders_stop")}
            >
              Stop and read
            </Button>
          ) : (
            <>
              <Button
                disabled={disabled}
                title="Reload the page and record every React render during the load"
                onClick={() =>
                  flow(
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
              </Button>
              <Button
                disabled={disabled}
                title="Start recording, interact with the app in Claude’s browser, then stop"
                onClick={() => probe("react_renders_start")}
              >
                Record
              </Button>
            </>
          )
        ) : (
          <Button
            disabled={disabled}
            onClick={() => probe(RESULT_KEYS[shown])}
          >
            {current ? "Refresh" : "Read"}
          </Button>
        )
      }
    >
      <TabList label="React report" className="mb-3 gap-1.5">
        {VIEWS.map((view) => (
          <Tab
            key={view.key}
            selected={shown === view.key}
            onClick={() => setShown(view.key)}
          >
            {view.label}
          </Tab>
        ))}
      </TabList>

      {recording && shown === "report" && (
        <p className="mb-3 text-xs text-warn">
          Recording. Interact with the app in Claude’s browser, then press Stop
          and read.
        </p>
      )}

      {current?.ok && current.data?.text ? (
        <>
          <Well className="max-h-80">{current.data.text}</Well>
          <AskClaude
            className="mt-2 block"
            prompt={`Here is a ${
              shown === "report"
                ? "React render profile"
                : shown === "tree"
                  ? "React component tree"
                  : "Suspense boundary report"
            } from the running app:\n\n${current.data.text.slice(0, 6_000)}\n\n${
              shown === "report"
                ? "Identify the components re-rendering more than they need to and fix the causes."
                : shown === "suspense"
                  ? "Tell me which Suspense boundaries are not earning their place and what to change."
                  : "Summarise the structure and flag anything that looks wrong."
            }`}
          />
        </>
      ) : (
        <Empty>
          {current?.error ??
            (shown === "report"
              ? "No render profile yet. Press Profile load, or Record and then Stop and read."
              : "Not read yet. Press Read.")}
        </Empty>
      )}
    </Instrument>
  );
}
