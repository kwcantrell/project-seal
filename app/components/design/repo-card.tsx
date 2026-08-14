"use client";

import { useState } from "react";

import type { ClonePayload, RepoStatus } from "@/app/components/design/preview-pane";
import { DEFAULT_REPO_URL } from "@/lib/design/config";

/**
 * What is cloned at /workspace/app, and the way to clone something else.
 *
 * Presentational + one callback: PreviewPane owns polling and passes status
 * down, so this never fetches on its own. The one piece of ceremony it does
 * own is the replace handshake — the bridge refuses to clone over a non-empty
 * working copy unless told `replace: true`, and this component is where that
 * explicit second click happens. Discarding a working copy discards anything
 * the agent has not pushed.
 */
export function RepoCard({
  repo,
  onClone,
}: {
  repo: RepoStatus | null;
  onClone: (url: string, replace: boolean) => Promise<ClonePayload>;
}) {
  // Prefilled, so the common case is one click. Cleared rather than restored
  // after a successful clone: the box is then empty next to a summary naming
  // what was just cloned, which reads as "done" — where the URL sitting there
  // again beside an enabled button reads as "not done yet", one click from a
  // replace prompt for the repo you already have.
  const [url, setUrl] = useState(DEFAULT_REPO_URL);
  const [error, setError] = useState<string | null>(null);
  const [confirmingReplace, setConfirmingReplace] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // designMode matters as much as running: in chat mode the bridge has no
  // /repo/clone route at all, so an enabled button bought the user an opaque
  // "Not found." from the bridge's catch-all instead of the actionable
  // "restart with npm run design:up" the placeholder shows two inches below.
  const disabled =
    submitting ||
    repo?.cloning === true ||
    repo?.running !== true ||
    repo?.designMode === false;

  async function submit(replace: boolean) {
    const trimmed = url.trim();
    if (!trimmed || disabled) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await onClone(trimmed, replace);
      if (result.requiresReplace) {
        // The second click is the confirmation. Nothing else is a dialog.
        setConfirmingReplace(true);
      } else if (result.status >= 400 || result.status === 0) {
        setError(result.error ?? "The clone could not be started.");
      } else {
        setConfirmingReplace(false);
        setUrl("");
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="border-b border-black/10 px-4 py-2 dark:border-white/15">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <RepoSummary repo={repo} />

        <form
          className="ml-auto flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(false);
          }}
        >
          <input
            type="url"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              setConfirmingReplace(false);
            }}
            placeholder="https://github.com/you/repo.git"
            className="w-72 rounded-md border border-black/15 bg-transparent px-2 py-1 font-mono text-xs outline-none placeholder:text-foreground/40 focus:border-foreground/40 dark:border-white/20"
          />
          {confirmingReplace ? (
            <button
              type="button"
              disabled={disabled}
              onClick={() => void submit(true)}
              className="rounded-md border border-red-500/40 px-3 py-1 text-xs font-medium text-red-600 transition-colors hover:bg-red-500/10 disabled:opacity-50 dark:text-red-400"
            >
              Replace working copy
            </button>
          ) : (
            <button
              type="submit"
              disabled={disabled || !url.trim()}
              className="rounded-md bg-foreground px-3 py-1 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {repo?.cloning ? "Cloning…" : "Clone"}
            </button>
          )}
        </form>
      </div>

      {confirmingReplace && (
        <p className="mt-2 text-xs text-red-600 dark:text-red-400">
          There is already a working copy — replacing it discards everything in
          it, including unpushed commits. Click “Replace working copy” to
          proceed.
        </p>
      )}
      {(error || repo?.cloneError) && !confirmingReplace && (
        <p className="mt-2 text-xs text-red-600 dark:text-red-400">
          {error ?? `Last clone failed: ${repo?.cloneError}`}
        </p>
      )}
    </div>
  );
}

function RepoSummary({ repo }: { repo: RepoStatus | null }) {
  if (repo?.cloned !== true) {
    return (
      <p className="text-xs text-foreground/50">
        No repository yet — clone one to begin.
      </p>
    );
  }
  return (
    <p className="min-w-0 truncate font-mono text-xs text-foreground/70">
      {repo.url ?? "(no remote)"}
      {repo.branch ? (
        <span className="text-foreground/50"> · {repo.branch}</span>
      ) : null}
      {repo.head ? (
        <span className="text-foreground/50"> @ {repo.head}</span>
      ) : null}
      {repo.dirty ? (
        <span className="text-amber-600 dark:text-amber-400"> · dirty</span>
      ) : null}
    </p>
  );
}
