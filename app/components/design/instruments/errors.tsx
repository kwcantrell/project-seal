"use client";

import { AskClaude } from "@/app/components/design/instruments/ask";
import { Empty, Instrument } from "@/app/components/design/instruments/shell";
import type { Inspect } from "@/app/components/design/use-inspect";
import { Value } from "@/app/components/design/ui";

/** Uncaught errors thrown by the page, each with one click to hand it over. */
export function ErrorsPanel({
  id,
  inspect,
}: {
  id: string;
  inspect: Inspect;
}) {
  const { results } = inspect;
  const result = results.errors;
  const errors = result?.data?.errors ?? [];

  return (
    <Instrument
      id={id}
      title="Page errors"
      hint="Uncaught exceptions thrown while the page was running."
    >
      {!result ? (
        <Empty>Not measured yet. Press Measure.</Empty>
      ) : !result.ok ? (
        <Empty>{result.error ?? "That probe failed."}</Empty>
      ) : errors.length === 0 ? (
        <Empty>No uncaught errors.</Empty>
      ) : (
        <ul className="space-y-2">
          {errors.map((entry, index) => (
            <li
              key={index}
              className="rounded-md border border-bad-line bg-bad-soft p-3"
            >
              <Value className="text-xs text-bad">{entry.text}</Value>
              {entry.stack && (
                // Not <Well>: it sets its own background and border, and
                // overriding them from a className is a coin toss on which rule
                // the stylesheet emits last. The stack sits inside a tinted box
                // already and wants no second fill.
                <pre className="mt-2 max-h-32 overflow-auto font-mono text-xs leading-5 whitespace-pre-wrap text-muted">
                  {entry.stack}
                </pre>
              )}
              <AskClaude
                className="mt-2 block"
                prompt={`The app has an uncaught error: ${entry.text}${
                  entry.stack ? `\n\n${entry.stack}` : ""
                }\n\nFind the cause and fix it.`}
              />
            </li>
          ))}
        </ul>
      )}
    </Instrument>
  );
}
