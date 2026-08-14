"use client";

import { useState } from "react";

import type {
  ClonePayload,
  RepoAction,
  RepoStatus,
} from "@/app/components/design/preview-pane";
import { DEFAULT_REPO_URL } from "@/lib/design/config";

/**
 * What Next.js app is at /workspace/app, and the two ways to put a different
 * one there: clone an existing repo, or scaffold a new one.
 *
 * Presentational + one callback: PreviewPane owns polling and passes status
 * down, so this never fetches on its own. The one piece of ceremony it does
 * own is the replace handshake — the bridge refuses to overwrite a non-empty
 * working copy unless told `replace: true`, and this component is where that
 * explicit second click happens. Discarding a working copy discards anything
 * the agent has not pushed.
 */
export function RepoCard({
  repo,
  onAction,
}: {
  repo: RepoStatus | null;
  onAction: (
    action: RepoAction,
    url: string,
    replace: boolean,
  ) => Promise<ClonePayload>;
}) {
  // Prefilled, so the common case is one click. Cleared rather than restored
  // after a successful clone: the box is then empty next to a summary naming
  // what was just cloned, which reads as "done" — where the URL sitting there
  // again beside an enabled button reads as "not done yet", one click from a
  // replace prompt for the repo you already have.
  const [url, setUrl] = useState(DEFAULT_REPO_URL);
  const [error, setError] = useState<string | null>(null);
  // Which action the pending replace confirmation is FOR. Shared between the
  // two buttons, so confirming applies to the one that asked: without this,
  // clicking Clone and then confirming could scaffold instead.
  const [confirmingReplace, setConfirmingReplace] =
    useState<RepoAction | null>(null);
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

  async function submit(action: RepoAction, replace: boolean) {
    const trimmed = url.trim();
    // A URL is required to clone and meaningless to create.
    if (action === "clone" && !trimmed) return;
    if (disabled) return;
    setSubmitting(true);
    setError(null);
    try {
      const result = await onAction(action, trimmed, replace);
      if (result.requiresReplace) {
        // The second click is the confirmation. Nothing else is a dialog.
        setConfirmingReplace(action);
      } else if (result.status >= 400 || result.status === 0) {
        setError(
          result.error ??
            (action === "create"
              ? "The app could not be created."
              : "The clone could not be started."),
        );
      } else {
        setConfirmingReplace(null);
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
            void submit("clone", false);
          }}
        >
          <input
            type="url"
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              setConfirmingReplace(null);
            }}
            placeholder="https://github.com/you/next-app.git"
            className="w-72 rounded-md border border-black/15 bg-transparent px-2 py-1 font-mono text-xs outline-none placeholder:text-foreground/40 focus:border-foreground/40 dark:border-white/20"
          />
          {confirmingReplace === "clone" ? (
            <ConfirmButton
              disabled={disabled}
              onClick={() => void submit("clone", true)}
            >
              Replace and clone
            </ConfirmButton>
          ) : (
            <button
              type="submit"
              disabled={disabled || !url.trim()}
              className="rounded-md bg-foreground px-3 py-1 text-xs font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {repo?.cloning && repo.cloneKind !== "create"
                ? "Cloning…"
                : "Clone"}
            </button>
          )}

          {/* The second entry point. Nothing to clone means nothing to type,
              so it ignores the input beside it entirely. */}
          {confirmingReplace === "create" ? (
            <ConfirmButton
              disabled={disabled}
              onClick={() => void submit("create", true)}
            >
              Replace and create
            </ConfirmButton>
          ) : (
            <button
              type="button"
              disabled={disabled}
              onClick={() => void submit("create", false)}
              className="rounded-md border border-black/15 px-3 py-1 text-xs font-medium transition-colors hover:bg-black/5 disabled:opacity-50 dark:border-white/20 dark:hover:bg-white/5"
            >
              {repo?.cloning && repo.cloneKind === "create"
                ? "Creating…"
                : "New Next.js app"}
            </button>
          )}
        </form>
      </div>

      {confirmingReplace && (
        <p className="mt-2 text-xs text-red-600 dark:text-red-400">
          There is already a working copy — replacing it discards everything in
          it, including unpushed commits. Click “
          {confirmingReplace === "create"
            ? "Replace and create"
            : "Replace and clone"}
          ” to proceed.
        </p>
      )}
      {(error || repo?.cloneError) && !confirmingReplace && (
        <p className="mt-2 text-xs text-red-600 dark:text-red-400">
          {error ??
            `Last attempt failed: ${repo?.cloneError}`}
        </p>
      )}
    </div>
  );
}

/**
 * The armed half of the replace handshake. Red, and it names the action it will
 * take rather than just "Replace" — two of these can be on screen at once.
 */
function ConfirmButton({
  disabled,
  onClick,
  children,
}: {
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className="rounded-md border border-red-500/40 px-3 py-1 text-xs font-medium text-red-600 transition-colors hover:bg-red-500/10 disabled:opacity-50 dark:text-red-400"
    >
      {children}
    </button>
  );
}

function RepoSummary({ repo }: { repo: RepoStatus | null }) {
  if (repo?.cloned !== true) {
    return (
      <p className="text-xs text-foreground/50">
        No app yet — clone a Next.js repo, or create a new app.
      </p>
    );
  }
  return (
    <p className="min-w-0 truncate font-mono text-xs text-foreground/70">
      {/* A scaffolded app has no remote until the agent adds one. */}
      {repo.url ?? "(no remote)"}
      {repo.branch ? (
        <span className="text-foreground/50"> · {repo.branch}</span>
      ) : null}
      {repo.head ? (
        <span className="text-foreground/50"> @ {repo.head}</span>
      ) : null}
      {/* The specialization, made visible: this surface only runs Next apps, so
          say which Next the working copy asks for — and, in a workspace repo,
          which directory the preview is actually of. */}
      {repo.next?.version ? (
        <span className="text-foreground/50">
          {" · next "}
          {repo.next.version}
          {repo.next.dir ? ` in ${repo.next.dir}/` : ""}
        </span>
      ) : null}
      {repo.dirty ? (
        <span className="text-amber-600 dark:text-amber-400"> · dirty</span>
      ) : null}
    </p>
  );
}
