"use client";

import { AskClaude } from "@/app/components/design/instruments/ask";
import { Empty, Instrument } from "@/app/components/design/instruments/shell";
import type { Inspect } from "@/app/components/design/use-inspect";
import { Well } from "@/app/components/design/ui";

/** Everything the page logged, tinted by level. */
export function ConsolePanel({
  id,
  inspect,
}: {
  id: string;
  inspect: Inspect;
}) {
  const { results } = inspect;
  const result = results.console;
  const messages = result?.data?.messages ?? [];
  const noisy =
    (result?.data?.counts?.error ?? 0) + (result?.data?.counts?.warning ?? 0) > 0;

  return (
    <Instrument
      id={id}
      title="Console"
      hint="What the page logged in Claude’s browser."
    >
      {!result ? (
        <Empty>Not measured yet. Press Measure.</Empty>
      ) : !result.ok ? (
        <Empty>{result.error ?? "That probe failed."}</Empty>
      ) : messages.length === 0 ? (
        <Empty>Nothing in the console.</Empty>
      ) : (
        <>
          <Well className="max-h-72">
            {messages.map((message, index) => (
              <span
                key={index}
                className={
                  message.type === "error"
                    ? "text-bad"
                    : message.type === "warning"
                      ? "text-warn"
                      : "text-muted"
                }
              >
                {`[${message.type}] ${message.text}\n`}
              </span>
            ))}
          </Well>

          {noisy && (
            <AskClaude
              className="mt-2 block"
              prompt={`The app’s console has these warnings and errors:\n\n${messages
                .filter(
                  (message) =>
                    message.type === "error" || message.type === "warning",
                )
                .map((message) => `[${message.type}] ${message.text}`)
                .join(
                  "\n",
                )}\n\nExplain what is causing them and fix what should be fixed.`}
            />
          )}
        </>
      )}
    </Instrument>
  );
}
