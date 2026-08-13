"use client";

import { useState, useTransition } from "react";

import { runScriptAction } from "@/app/actions/scripts";
import type { ScriptResult } from "@/lib/scripts";

/**
 * Button that runs a server-side shell script and renders its output.
 *
 * Not a <form>. The auth forms in this app use useActionState because they
 * submit fields and want progressive enhancement; there is nothing to submit
 * here, so this takes the other documented path — calling the action from an
 * event handler inside startTransition.
 *
 * `id` and `label` arrive as props instead of being read from the SCRIPTS
 * registry, because that module is `server-only`. The `import type` above is
 * erased at compile time and never reaches the bundle, so the result shape can
 * still be shared.
 */
export function RunScriptButton({
  id,
  label,
  description,
}: {
  id: string;
  label: string;
  description?: string;
}) {
  const [isPending, startTransition] = useTransition();
  const [result, setResult] = useState<ScriptResult | null>(null);

  function handleClick() {
    // Server Actions called outside a form must run in a transition — that is
    // what keeps `isPending` accurate and lets React commit any re-rendered
    // server tree the action's response carries back.
    startTransition(async () => {
      try {
        setResult(await runScriptAction(id));
      } catch (error) {
        // A rejected action means the request itself failed: the server is
        // down, or the client is running a build whose action IDs no longer
        // exist after a deploy. Both are fixed by retrying, so this renders as
        // a retryable message rather than a thrown error boundary.
        console.error("runScriptAction failed:", error);
        setResult({
          ok: false,
          exitCode: null,
          stdout: "",
          stderr: "",
          durationMs: 0,
          error: "Could not reach the server. Try again.",
        });
      }
    });
  }

  return (
    <div>
      <div className="flex items-center gap-3">
        <button
          type="button"
          onClick={handleClick}
          disabled={isPending}
          className="rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {isPending ? "Running…" : label}
        </button>

        {result && !isPending && (
          <span
            className={
              result.ok
                ? "text-sm text-green-700 dark:text-green-400"
                : "text-sm text-red-600 dark:text-red-400"
            }
          >
            {result.ok ? "Completed" : (result.error ?? "Failed")} in{" "}
            {result.durationMs}ms
          </span>
        )}
      </div>

      {description && (
        <p className="mt-2 text-sm text-foreground/60">{description}</p>
      )}

      {result && !isPending && (result.stdout || result.stderr) && (
        <div className="mt-4 space-y-3">
          {result.stdout && <Output title="stdout" body={result.stdout} />}
          {result.stderr && (
            // stderr is shown even on success: scripts routinely log warnings
            // there while still exiting 0, and hiding it makes those invisible.
            <Output title="stderr" body={result.stderr} muted />
          )}
        </div>
      )}
    </div>
  );
}

function Output({
  title,
  body,
  muted,
}: {
  title: string;
  body: string;
  muted?: boolean;
}) {
  return (
    <div>
      <p className="mb-1 text-xs font-medium tracking-wide text-foreground/50 uppercase">
        {title}
      </p>
      <pre
        className={`overflow-x-auto rounded-md border border-black/10 bg-black/[0.03] p-3 font-mono text-xs whitespace-pre-wrap dark:border-white/15 dark:bg-white/[0.04] ${
          muted ? "text-foreground/60" : ""
        }`}
      >
        {body}
      </pre>
    </div>
  );
}
