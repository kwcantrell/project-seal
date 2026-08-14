"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { CodePanel } from "@/app/components/design/code-panel";
import { Dock } from "@/app/components/design/dock";
import { usePoll, useEverTrue } from "@/app/components/design/hooks";
import { SessionPanel } from "@/app/components/design/session-panel";
import { useSplit } from "@/app/components/design/use-split";
import { Button, Dot, Tab, TabList, Value } from "@/app/components/design/ui";
import {
  AGENT_DASHBOARD_URL,
  codeServerUrl,
  DESIGN_APP_URL,
} from "@/lib/design/config";
import type {
  ClonePayload,
  CodeStatus,
  DesignStatus,
  DevStatus,
  InspectSummary,
  Lifecycle,
  Rating,
  RepoAction,
  RepoStatus,
} from "@/lib/design/types";

/**
 * The right half of /dashboard/design: a header, the preview, and the
 * instrument dock under it.
 *
 * App = the working copy's `next dev`, reached through the bridge's published
 * forwarder, fully interactive. Claude's browser = the agent-browser
 * dashboard's live viewport of the Chrome session Claude drives. Code = VS Code
 * on the same working copy. All three iframes STAY MOUNTED once created and
 * toggle via `hidden`: remounting the app iframe would reload the app and drop
 * its state, remounting the dashboard would drop its WebSocket stream
 * mid-frame, and remounting the editor would drop every open file and terminal.
 *
 * This component owns all the polling; the session panel and the dock are
 * presentational + callbacks. One poller, one source of truth, no two
 * components disagreeing about whether a clone is running.
 *
 * The header carries five controls where it used to carry nine. What left did
 * not disappear: the lifecycle buttons and the repo form are behind the repo
 * chip (see SessionPanel), and the two drawer toggles became the dock's own
 * always-visible strip.
 */

/** Poll cadence: fast while something is in motion, slow when it is not. */
const ACTIVE_POLL_MS = 2_000;
const IDLE_POLL_MS = 10_000;

type Tab_ = "app" | "browser" | "code";

const TABS: { key: Tab_; label: string }[] = [
  { key: "app", label: "App" },
  { key: "browser", label: "Claude’s browser" },
  { key: "code", label: "Code" },
];

export function PreviewPane() {
  const [repo, setRepo] = useState<RepoStatus | null>(null);
  const [dev, setDev] = useState<DevStatus | null>(null);
  const [code, setCode] = useState<CodeStatus | null>(null);
  const [inspect, setInspect] = useState<InspectSummary | null>(null);
  const [tab, setTab] = useState<Tab_>("app");
  const [actionError, setActionError] = useState<string | null>(null);

  /**
   * Null until someone touches it, and their choice from then on.
   *
   * While it is null the panel follows the working copy: open when there is no
   * app, because then putting one there IS the job, and closed the moment one
   * lands. Derived rather than set from an effect, so there is no window where
   * the two disagree and no "did I already do this?" ref to keep.
   */
  const [sessionChoice, setSessionChoice] = useState<boolean | null>(null);
  const session = sessionChoice ?? (repo !== null && repo.cloned !== true);

  // Bumping the key is the reload button: same URL, fresh document.
  const [appFrameKey, setAppFrameKey] = useState(0);
  const [browserFrameKey, setBrowserFrameKey] = useState(0);
  const [codeFrameKey, setCodeFrameKey] = useState(0);

  // Once the dev server has been seen running, keep the app iframe mounted
  // through later state flaps (a restart briefly reads `starting`) so an HMR
  // reconnect can do its job instead of a full reload losing app state.
  const appEverRan = useEverTrue(dev?.state === "running");

  const paneRef = useRef<HTMLDivElement>(null);
  const dock = useSplit({
    containerRef: paneRef,
    storageKey: "seal.design.dock",
    initial: 300,
    min: 160,
    max: 720,
    axis: "y",
    label: "Instrument dock height",
    // The container is the whole right pane, and the preview only gets what is
    // left after the header and the session panel. 160 let a drag with the
    // session panel open squeeze the preview to a few pixels — the exact
    // failure the dock exists to remove, reachable by dragging.
    reserve: 280,
  });

  // The previous response, verbatim. Comparing the raw text before parsing is
  // what keeps an idle page idle: the status is identical on almost every
  // tick, and calling setState with a freshly-parsed (therefore
  // referentially-new) object re-rendered the whole right pane — tabs,
  // controls, session panel, iframe wrappers — every 10 seconds, forever, and
  // re-fired the auto-start effect each time for good measure.
  const lastRef = useRef<{ text: string; value: DesignStatus | null }>({
    text: "",
    value: null,
  });

  const refresh = useCallback(async (): Promise<DesignStatus | null> => {
    try {
      // One endpoint, one auth check, one hop to the bridge — the two halves
      // are rendered together and were previously fetched separately.
      const response = await fetch("/api/design/status", { cache: "no-store" });
      if (!response.ok) return lastRef.current.value;

      const text = await response.text();
      if (text !== lastRef.current.text) {
        const value = JSON.parse(text) as DesignStatus;
        lastRef.current = { text, value };
        setRepo(value.repo);
        setDev(value.dev);
        setCode(value.code ?? null);
        setInspect(value.inspect ?? null);
      }
      return lastRef.current.value;
    } catch {
      // Transient — the next poll answers.
      return lastRef.current.value;
    }
  }, []);

  // One loop, started once. The cadence comes from what the tick just read,
  // not from a dependency list — see usePoll.
  usePoll(
    useCallback(async () => {
      const status = await refresh();
      const active =
        status?.repo?.cloning === true ||
        status?.dev?.state === "installing" ||
        status?.dev?.state === "starting" ||
        status?.code?.state === "starting" ||
        // A probe in flight, including one the AGENT started: the dock's badges
        // are about to change and its buttons are disabled meanwhile.
        Boolean(status?.inspect?.running);
      return active ? ACTIVE_POLL_MS : IDLE_POLL_MS;
    }, [refresh]),
  );

  // Auto-start once per page visit: a cloned repo with an idle dev server is
  // someone arriving at the page expecting a preview. `exited` deliberately
  // does not auto-start — that is a crash, and silently relaunching a
  // crashing dev script in a loop helps nobody.
  const autoStartedRef = useRef(false);
  useEffect(() => {
    if (autoStartedRef.current) return;
    if (repo?.cloned !== true || repo.cloning) return;
    if (dev?.running !== true || dev.state !== "idle") return;
    autoStartedRef.current = true;
    void devAction("start");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo, dev]);

  async function devAction(action: Lifecycle) {
    setActionError(null);
    try {
      const response = await fetch("/api/design/dev", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const payload = (await response.json()) as DevStatus & { error?: string };
      if (!response.ok) {
        setActionError(payload.error ?? `Could not ${action} the dev server.`);
      } else {
        setDev({ ...payload, running: true, designMode: true });
      }
    } catch {
      setActionError("Could not reach the server.");
    }
    void refresh();
  }

  async function codeAction(action: Lifecycle) {
    setActionError(null);
    try {
      const response = await fetch("/api/design/code", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const payload = (await response.json()) as CodeStatus & { error?: string };
      if (!response.ok) {
        setActionError(payload.error ?? `Could not ${action} the editor.`);
      } else {
        // The reachability flags come from the polled status, not from this
        // response — dropping them would make the card claim the sandbox is
        // down the moment someone pressed a button that just worked.
        setCode({ ...payload, running: true, designMode: true });
      }
    } catch {
      setActionError("Could not reach the server.");
    }
    void refresh();
  }

  async function repoAction(
    action: RepoAction,
    url: string,
    replace: boolean,
  ): Promise<ClonePayload> {
    setActionError(null);
    try {
      const response = await fetch("/api/design/repo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // `url` is meaningless to the create arm and the schema rejects it
        // outright, so it is only sent on the arm that has one.
        body: JSON.stringify(
          action === "create" ? { action, replace } : { action, url, replace },
        ),
      });
      const payload = (await response.json()) as Omit<ClonePayload, "status">;
      void refresh();
      return { status: response.status, ...payload };
    } catch {
      return { status: 0, error: "Could not reach the server." };
    }
  }

  const state = dev?.state ?? "idle";
  const showAppFrame = state === "running" || appEverRan;

  // The Code tab's URL follows the page's own hostname (SameSite again — see
  // lib/design/config.ts), so it is only knowable in the browser. Safe to read
  // during render: `tab` starts on "app" and only a click can move it, so this
  // branch is never taken on the server.
  const openHref =
    tab === "app"
      ? DESIGN_APP_URL
      : tab === "browser"
        ? AGENT_DASHBOARD_URL
        : typeof window === "undefined"
          ? ""
          : codeServerUrl(window.location);

  return (
    <div ref={paneRef} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <header className="flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2.5">
        <SessionChip
          repo={repo}
          dev={dev}
          open={session}
          onToggle={() => setSessionChoice(!session)}
        />

        <TabList label="Preview" className="gap-1">
          {TABS.map((entry) => (
            <Tab
              key={entry.key}
              selected={tab === entry.key}
              controls={`design-view-${entry.key}`}
              onClick={() => setTab(entry.key)}
            >
              {entry.label}
            </Tab>
          ))}
        </TabList>

        <div className="ml-auto flex items-center gap-1.5">
          <Button
            variant="ghost"
            label="Reload this view"
            onClick={() => {
              if (tab === "app") setAppFrameKey((k) => k + 1);
              else if (tab === "browser") setBrowserFrameKey((k) => k + 1);
              else setCodeFrameKey((k) => k + 1);
            }}
          >
            <span aria-hidden>⟳</span>
          </Button>
          <Button href={openHref} variant="ghost" label="Open in a new tab">
            Open <span aria-hidden>↗</span>
          </Button>
        </div>
      </header>

      {session && (
        <SessionPanel
          repo={repo}
          dev={dev}
          code={code}
          onRepo={repoAction}
          onDev={devAction}
          onCode={codeAction}
        />
      )}

      {actionError && (
        <p className="shrink-0 border-b border-bad-line bg-bad-soft px-4 py-2 text-xs text-bad">
          {actionError}
        </p>
      )}

      {/* The preview, which now gets everything the two drawers used to take. */}
      <div className="relative min-h-0 flex-1 bg-sunken">
        <div
          id="design-view-app"
          role="tabpanel"
          className={tab === "app" ? "h-full" : "hidden"}
        >
          {showAppFrame ? (
            <iframe
              key={appFrameKey}
              src={DESIGN_APP_URL}
              title="App preview"
              className="h-full w-full border-0 bg-white"
            />
          ) : (
            <AppPlaceholder
              repo={repo}
              dev={dev}
              onOpenSession={() => setSessionChoice(true)}
            />
          )}
        </div>

        {/* Mounted on first visit, then kept alive. */}
        <BrowserFrame visible={tab === "browser"} frameKey={browserFrameKey} />

        {/* Same deal — an editor that remounts loses its open files, its
            cursor, and its terminal. */}
        <CodeTab
          visible={tab === "code"}
          frameKey={codeFrameKey}
          code={code}
          onAction={codeAction}
        />
      </div>

      <Dock
        dev={dev}
        inspect={inspect}
        height={dock.size}
        dragging={dock.dragging}
        separatorProps={dock.separatorProps}
      />
    </div>
  );
}

/* ----------------------------------------------------------------- header */

/**
 * What is loaded and what it is doing, as one control that opens the panel
 * where you change either.
 *
 * The dev state used to be told four ways at once — a pill, a changing button
 * set, a coloured dot on the App tab, and the placeholder's prose. This is the
 * one that stayed.
 */
function SessionChip({
  repo,
  dev,
  open,
  onToggle,
}: {
  repo: RepoStatus | null;
  dev: DevStatus | null;
  open: boolean;
  onToggle: () => void;
}) {
  const state = dev?.running === true ? (dev.state ?? "idle") : "offline";
  const tone: Rating | null =
    state === "running"
      ? "good"
      : state === "installing" || state === "starting"
        ? "needs-improvement"
        : state === "exited"
          ? "poor"
          : null;

  const label =
    state === "exited" && typeof dev?.exitCode === "number"
      ? `exited (${dev.exitCode})`
      : state;

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-expanded={open}
      title="Dev server, working copy and editor"
      className="flex h-7 min-w-0 items-center gap-2 rounded-md px-2 text-xs text-muted transition-colors hover:bg-surface hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground"
    >
      <span className="flex shrink-0 items-center gap-1.5">
        <Dot tone={tone} />
        {label}
      </span>

      <span aria-hidden className="text-line-strong">
        │
      </span>

      {repo?.cloned === true ? (
        <Value className="min-w-0 truncate">
          {shortRepo(repo.url)}
          {repo.branch ? ` · ${repo.branch}` : ""}
          {repo.head ? ` · ${repo.head}` : ""}
          {repo.next?.version ? ` · next ${repo.next.version}` : ""}
          {repo.next?.dir ? ` · ${repo.next.dir}/` : ""}
        </Value>
      ) : (
        <span className="shrink-0">No app yet</span>
      )}

      {repo?.dirty ? <span className="shrink-0 text-warn">· dirty</span> : null}

      <span aria-hidden className="shrink-0 text-faint">
        {open ? "⌃" : "⌄"}
      </span>
    </button>
  );
}

/** The last path segment, which is what anyone calls the repo. */
function shortRepo(url: string | null | undefined): string {
  // A scaffolded app has no remote until the agent adds one.
  if (!url) return "(no remote)";
  const name = url.replace(/\.git$/, "").split("/").filter(Boolean).pop();
  return name || url;
}

/* ------------------------------------------------------------------ views */

/**
 * Mounts its iframe on first visibility and never unmounts it after.
 *
 * The PANEL always renders even before that, empty — the tab above points at it
 * with `aria-controls`, and a reference to an element that does not exist yet is
 * one a screen reader cannot follow.
 */
function BrowserFrame({
  visible,
  frameKey,
}: {
  visible: boolean;
  frameKey: number;
}) {
  // Unmounting would drop the dashboard's live WebSocket mid-frame.
  const mounted = useEverTrue(visible);
  return (
    <div
      id="design-view-browser"
      role="tabpanel"
      className={visible ? "h-full" : "hidden"}
    >
      {mounted && (
        <iframe
          key={frameKey}
          src={AGENT_DASHBOARD_URL}
          title="Claude’s browser (agent-browser dashboard)"
          className="h-full w-full border-0"
        />
      )}
    </div>
  );
}

/**
 * Mounts the Code tab on first visibility and never unmounts it after.
 * Deferring the first mount is also what keeps `window.location` safe to read
 * inside CodePanel: nothing here renders on the server.
 */
function CodeTab({
  visible,
  frameKey,
  code,
  onAction,
}: {
  visible: boolean;
  frameKey: number;
  code: CodeStatus | null;
  onAction: (action: Lifecycle) => Promise<void>;
}) {
  const mounted = useEverTrue(visible);
  return (
    <div
      id="design-view-code"
      role="tabpanel"
      className={visible ? "h-full" : "hidden"}
    >
      {mounted && (
        <CodePanel code={code} frameKey={frameKey} onAction={onAction} />
      )}
    </div>
  );
}

/** What the App tab shows before there is anything to iframe. */
function AppPlaceholder({
  repo,
  dev,
  onOpenSession,
}: {
  repo: RepoStatus | null;
  dev: DevStatus | null;
  onOpenSession: () => void;
}) {
  let message: string;
  let action: string | null = null;

  if (!repo) {
    message = "Checking the sandbox…";
  } else if (!repo.running) {
    message = "The sandbox is not running. Start it with `npm run design:up`.";
  } else if (repo.error) {
    // A bridge that answered with a status rather than a payload — broken, not
    // merely in the wrong mode, and the two need different fixes.
    message = `${repo.error} Check \`npm run design:logs\`.`;
  } else if (repo.designMode === false) {
    message =
      "The sandbox is running in chat mode. Restart it with `npm run design:up` to enable the design surface.";
  } else if (repo.cloning) {
    message =
      repo.cloneKind === "create"
        ? "Creating a new Next.js app…"
        : "Cloning the repository…";
    action = "Watch the server log";
  } else if (!repo.cloned) {
    message = "Nothing is loaded yet. Clone a Next.js repository, or create a new app.";
    action = "Open the session panel";
  } else if (repo.next?.isNext === false) {
    // The bridge never leaves a non-Next tree here, so reaching this means the
    // working copy changed underneath — the dev server will refuse to start and
    // this says why before someone presses Start and reads a bare 400.
    message =
      "The working copy no longer has a `next` dependency. This surface only runs Next.js apps.";
  } else if (dev?.state === "installing") {
    message = "Installing dependencies…";
    action = "Watch the server log";
  } else if (dev?.state === "starting") {
    message = "Starting the dev server…";
  } else if (dev?.state === "exited") {
    message = `The dev server exited${
      typeof dev.exitCode === "number" ? ` with code ${dev.exitCode}` : ""
    }. Check the server log, then restart it.`;
    action = "Open the session panel";
  } else {
    message = "The dev server is not running.";
    action = "Open the session panel";
  }

  return (
    <div className="flex h-full items-center justify-center p-8">
      <div className="max-w-sm space-y-4 text-center">
        <p className="text-sm text-muted">{message}</p>
        {action === "Open the session panel" && (
          <Button variant="quiet" size="content" onClick={onOpenSession}>
            {action}
          </Button>
        )}
        {action === "Watch the server log" && (
          <p className="text-xs text-faint">
            Open <span className="text-muted">Server log</span> in the dock below
            to watch.
          </p>
        )}
      </div>
    </div>
  );
}
