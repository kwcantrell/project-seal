"use client";

import { useState } from "react";

import { Button, Field, Value } from "@/app/components/design/ui";
import { DEFAULT_REPO_URL } from "@/lib/design/config";
import type {
  ClonePayload,
  CodeStatus,
  DevStatus,
  Lifecycle,
  RepoAction,
  RepoStatus,
} from "@/lib/design/types";

/**
 * Everything you do once per session, in one place, closed by default.
 *
 * The three things in here — start the dev server, put an app in the working
 * copy, open the editor — used to hold permanent furniture in the toolbar and a
 * full-width band of their own, for actions taken once each. The band in
 * particular cost the preview a fixed slice of every screen forever so that a
 * URL box could sit there being already used.
 *
 * It opens itself when there is no working copy, because then it IS the job:
 * the surface starts as "get an app in here" and becomes "watch the app" the
 * moment one lands.
 */
export function SessionPanel({
  repo,
  dev,
  code,
  onRepo,
  onDev,
  onCode,
}: {
  repo: RepoStatus | null;
  dev: DevStatus | null;
  code: CodeStatus | null;
  onRepo: (
    action: RepoAction,
    url: string,
    replace: boolean,
  ) => Promise<ClonePayload>;
  onDev: (action: Lifecycle) => Promise<void>;
  onCode: (action: Lifecycle) => Promise<void>;
}) {
  return (
    <div className="shrink-0 border-b border-line bg-surface px-4 py-4">
      <div className="flex flex-wrap items-start gap-x-10 gap-y-5">
        <DevServer dev={dev} onAction={onDev} />
        <WorkingCopy repo={repo} onAction={onRepo} />
        <Editor code={code} onAction={onCode} />
      </div>
    </div>
  );
}

/** One labelled group inside the panel. */
function Group({
  label,
  className = "",
  children,
}: {
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <section className={`min-w-0 ${className}`}>
      <h2 className="mb-2 text-xs font-medium text-faint">{label}</h2>
      {children}
    </section>
  );
}

/* -------------------------------------------------------------- dev server */

function DevServer({
  dev,
  onAction,
}: {
  dev: DevStatus | null;
  onAction: (action: Lifecycle) => Promise<void>;
}) {
  const state = dev?.running === true ? (dev.state ?? "idle") : "offline";
  const busy = state === "installing" || state === "starting";
  const running = state === "running";

  return (
    <Group label="Dev server">
      <div className="flex items-center gap-1.5">
        {running || busy ? (
          <>
            <Button onClick={() => void onAction("restart")}>Restart</Button>
            <Button onClick={() => void onAction("stop")}>Stop</Button>
          </>
        ) : (
          <Button
            variant="primary"
            disabled={state === "offline"}
            title={
              state === "offline"
                ? "The sandbox is not running. Start it with `npm run design:up`."
                : undefined
            }
            onClick={() => void onAction("start")}
          >
            Start
          </Button>
        )}
      </div>
    </Group>
  );
}

/* ------------------------------------------------------------ working copy */

/**
 * The two ways to put a Next.js app at /workspace/app: clone an existing repo,
 * or scaffold a new one.
 *
 * The one piece of ceremony it owns is the replace handshake — the bridge
 * refuses to overwrite a non-empty working copy unless told `replace: true`,
 * and this is where that explicit second click happens. Discarding a working
 * copy discards anything the agent has not pushed.
 */
function WorkingCopy({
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
  // "restart with npm run design:up" the placeholder shows below.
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
    <Group label="Working copy" className="flex-1">
      <form
        className="flex flex-wrap items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void submit("clone", false);
        }}
      >
        <Field
          type="url"
          value={url}
          onChange={(value) => {
            setUrl(value);
            setConfirmingReplace(null);
          }}
          placeholder="https://github.com/you/next-app.git"
          label="Repository to clone"
          className="w-full max-w-80 flex-1"
        />

        {confirmingReplace === "clone" ? (
          <Button
            variant="danger"
            disabled={disabled}
            onClick={() => void submit("clone", true)}
          >
            Replace and clone
          </Button>
        ) : (
          <Button
            type="submit"
            variant="primary"
            disabled={disabled || !url.trim()}
          >
            {repo?.cloning && repo.cloneKind !== "create" ? "Cloning…" : "Clone"}
          </Button>
        )}

        {/* The second entry point. Nothing to clone means nothing to type, so
            it ignores the input beside it entirely. */}
        {confirmingReplace === "create" ? (
          <Button
            variant="danger"
            disabled={disabled}
            onClick={() => void submit("create", true)}
          >
            Replace and create
          </Button>
        ) : (
          <Button disabled={disabled} onClick={() => void submit("create", false)}>
            {repo?.cloning && repo.cloneKind === "create"
              ? "Creating…"
              : "New Next.js app"}
          </Button>
        )}
      </form>

      {confirmingReplace && (
        <p className="mt-2 max-w-prose text-xs text-bad">
          There is already a working copy — replacing it discards everything in
          it, including unpushed commits. Click “
          {confirmingReplace === "create"
            ? "Replace and create"
            : "Replace and clone"}
          ” to proceed.
        </p>
      )}
      {(error || repo?.cloneError) && !confirmingReplace && (
        <p className="mt-2 max-w-prose text-xs text-bad">
          {error ?? `Last attempt failed: ${repo?.cloneError}`}
        </p>
      )}
    </Group>
  );
}

/* ------------------------------------------------------------------ editor */

/**
 * The editor's lifecycle and its password.
 *
 * Stop lives here because it was previously unreachable: the Code tab shows a
 * card with the controls only when the editor ISN'T framed, so a running,
 * embeddable editor could only be stopped by restarting the container. The
 * diagnostic states stay on that card, where there is room to explain them.
 */
function Editor({
  code,
  onAction,
}: {
  code: CodeStatus | null;
  onAction: (action: Lifecycle) => Promise<void>;
}) {
  const state = code?.state ?? "idle";
  const unavailable = code?.running === false || Boolean(code?.error);

  return (
    <Group label="Editor">
      <div className="flex items-center gap-1.5">
        {state === "running" || state === "starting" ? (
          <Button onClick={() => void onAction("stop")}>Stop</Button>
        ) : (
          <Button
            disabled={unavailable || code?.enabled === false}
            title={
              code?.enabled === false
                ? "Set ENABLE_CODE_SERVER=1 in .env.local and restart with `npm run design:up`."
                : undefined
            }
            onClick={() => void onAction("start")}
          >
            Start
          </Button>
        )}
        {state === "running" && <Password />}
      </div>
    </Group>
  );
}

/**
 * Reveals the editor's password on request.
 *
 * Fetched here rather than carried in the polled status: it is needed once per
 * browser session, and a value that only /api/design/code returns is a value
 * that does not sit in React state for the life of the page.
 */
function Password() {
  const [password, setPassword] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (password) {
    return (
      <Value className="h-7 rounded-md border border-line-strong bg-background px-2 text-xs leading-7 select-all">
        {password}
      </Value>
    );
  }

  return (
    <Button
      onClick={async () => {
        setError(null);
        try {
          const response = await fetch("/api/design/code", {
            cache: "no-store",
          });
          const payload = (await response.json()) as {
            password?: string | null;
          };
          if (payload.password) setPassword(payload.password);
          else setError("none yet");
        } catch {
          setError("failed");
        }
      }}
    >
      {error ? `Password (${error})` : "Show password"}
    </Button>
  );
}
