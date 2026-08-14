"use client";

import { AskClaude } from "@/app/components/design/instruments/ask";
import { Empty, Instrument } from "@/app/components/design/instruments/shell";
import type { Inspect } from "@/app/components/design/use-inspect";
import { Button, Value } from "@/app/components/design/ui";

/**
 * Accessibility violations found by axe in the running page.
 *
 * The run button lives here rather than in a shared toolbar — this is the probe
 * whose result nobody sees until they come looking for it, so the place they
 * come looking is the place to offer it.
 */
export function A11yPanel({
  id,
  inspect,
}: {
  id: string;
  inspect: Inspect;
}) {
  const { results, disabled, probe, busy } = inspect;
  const result = results.a11y;
  const violations = result?.data?.violations ?? [];

  return (
    <Instrument
      id={id}
      title="Accessibility"
      hint="An axe audit of the page open in Claude’s browser."
      actions={
        <Button disabled={disabled} onClick={() => probe("a11y")}>
          {busy === "a11y" ? "Running…" : result ? "Run again" : "Run audit"}
        </Button>
      }
    >
      {!result ? (
        <Empty>Not run yet. Press Run audit.</Empty>
      ) : !result.ok ? (
        <Empty>{result.error ?? "That probe failed."}</Empty>
      ) : violations.length === 0 ? (
        <Empty>No accessibility violations found.</Empty>
      ) : (
        <ul className="space-y-2">
          {violations.map((violation) => (
            <li
              key={violation.id}
              className="rounded-md border border-line bg-surface p-3"
            >
              <p className="text-xs font-medium text-foreground">
                {violation.help}{" "}
                <span className="font-normal text-faint">
                  ({violation.impact ?? "unknown"}, {violation.nodeCount} element
                  {violation.nodeCount === 1 ? "" : "s"})
                </span>
              </p>
              <div className="mt-1.5 space-y-0.5">
                {violation.targets.map((target) => (
                  <Value key={target} className="block text-xs text-faint">
                    {target}
                  </Value>
                ))}
              </div>
              <AskClaude
                className="mt-2 block"
                prompt={`The app has an accessibility violation: ${violation.help} (${violation.id}, impact ${
                  violation.impact ?? "unknown"
                }), affecting ${violation.nodeCount} element(s) such as ${violation.targets.join(", ")}. Fix it.`}
              />
            </li>
          ))}
        </ul>
      )}
    </Instrument>
  );
}
