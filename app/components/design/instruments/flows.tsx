"use client";

import { Empty, Instrument } from "@/app/components/design/instruments/shell";
import type { Inspect } from "@/app/components/design/use-inspect";
import { Button } from "@/app/components/design/ui";

/**
 * Saved flows — a sequence of steps under a name.
 *
 * The interesting direction is the agent's: Claude works out how to reproduce a
 * problem, saves the sequence, and it appears here as a button. A repeatable
 * diagnosis rather than a transcript of one.
 *
 * It has its own tab now rather than appearing and vanishing inside the drawer
 * depending on whether any exist, so the empty state can say what the feature
 * is instead of the feature being invisible until Claude happens to use it.
 */
export function FlowsPanel({
  id,
  inspect,
}: {
  id: string;
  inspect: Inspect;
}) {
  const { state, disabled, post } = inspect;
  const flows = state?.flows ?? [];

  return (
    <Instrument
      id={id}
      title="Saved flows"
      hint="Named step sequences that reproduce something, replayable in one click."
    >
      {flows.length === 0 ? (
        <Empty>
          No flows yet. Ask Claude to save the steps that reproduce a problem and
          they appear here.
        </Empty>
      ) : (
        <ul className="space-y-1.5">
          {flows.map((flow) => (
            <li
              key={flow.name}
              className="flex items-center gap-3 rounded-md border border-line bg-surface px-3 py-2"
            >
              <Button
                variant="ghost"
                disabled={disabled}
                className="-ml-1.5"
                onClick={() => post({ action: "run", name: flow.name }, flow.name)}
              >
                ▶ {flow.name}
              </Button>
              <span className="min-w-0 flex-1 truncate text-xs text-faint">
                {flow.description || `${flow.steps.length} steps`}
              </span>
              <Button
                variant="ghost"
                label={`Delete the ${flow.name} flow`}
                className="text-faint hover:text-bad"
                onClick={() =>
                  post({ action: "delete-flow", name: flow.name }, flow.name)
                }
              >
                ✕
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Instrument>
  );
}
