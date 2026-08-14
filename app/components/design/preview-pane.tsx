"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  CodePanel,
  CodePassword,
  type CodeStatus,
} from "@/app/components/design/code-panel";
import {
  DevServerControls,
  LogDrawer,
} from "@/app/components/design/dev-server-controls";
import { usePoll, useEverTrue } from "@/app/components/design/hooks";
import { InspectDrawer } from "@/app/components/design/inspect-drawer";
import { RepoCard } from "@/app/components/design/repo-card";
import { SmallButton } from "@/app/components/design/small-button";
import {
  AGENT_DASHBOARD_URL,
  codeServerUrl,
  DESIGN_APP_URL,
} from "@/lib/design/config";

/**
 * The right half of /dashboard/design: repo card, dev-server controls, log
 * drawer, and the preview itself — two iframes behind a tab strip.
 *
 * App = the working copy's `next dev`, reached through the bridge's published
 * forwarder, fully interactive. Browser = the agent-browser dashboard's live
 * viewport of the Chrome session Claude drives. Both iframes STAY MOUNTED once
 * created and toggle via `hidden`: remounting the app iframe would reload the
 * app and drop its state, and remounting the dashboard would drop its
 * WebSocket stream mid-frame.
 *
 * This component owns all the polling; RepoCard and DevServerControls are
 * presentational + callbacks. One poller, one source of truth, no two
 * components disagreeing about whether a clone is running.
 */

export type RepoStatus = {
  running: boolean;
  designMode?: boolean;
  /** Set when the bridge answered with a status instead of a design payload. */
  error?: string;
  cloned?: boolean;
  cloning?: boolean;
  /** Which kind of work is replacing the working copy, while `cloning`. */
  cloneKind?: RepoAction | null;
  cloneError?: string | null;
  url?: string | null;
  branch?: string | null;
  head?: string | null;
  dirty?: boolean | null;
  /**
   * The working copy's Next declaration, and which directory it is in ("" for
   * the root, a workspace path otherwise). The bridge refuses to leave a
   * non-Next tree here, so `isNext: false` means the agent changed package.json
   * after the fact — worth showing rather than hiding.
   */
  next?: { isNext: boolean; version: string | null; dir: string | null };
};

/** Clone an existing repo, or scaffold a new app. Both replace the working copy. */
export type RepoAction = "clone" | "create";

export type DevStatus = {
  running: boolean;
  designMode?: boolean;
  state?: "idle" | "installing" | "starting" | "running" | "exited";
  exitCode?: number | null;
  pid?: number | null;
  cloning?: boolean;
};

export type ClonePayload = {
  status: number;
  error?: string;
  requiresReplace?: boolean;
};

/**
 * The small half of the profiling state — enough for the dot on the App tab and
 * nothing more. The drawer fetches the full results separately, because a render
 * profile is tens of kilobytes and this rides on the status everything polls.
 */
export type InspectSummary = {
  running?: string | null;
  recording?: boolean;
  ranAt?: number | null;
  pageErrors?: number | null;
  consoleErrors?: number | null;
  a11yViolations?: number | null;
  worstVital?: "good" | "needs-improvement" | "poor" | null;
};

type Tab = "app" | "browser" | "code";

/** Every half, as /api/design/status returns them. */
type DesignStatus = {
  repo: RepoStatus;
  dev: DevStatus;
  code?: CodeStatus;
  inspect?: InspectSummary;
};

/** Poll cadence: fast while something is in motion, slow when it is not. */
const ACTIVE_POLL_MS = 2_000;
const IDLE_POLL_MS = 10_000;

export function PreviewPane() {
  const [repo, setRepo] = useState<RepoStatus | null>(null);
  const [dev, setDev] = useState<DevStatus | null>(null);
  const [code, setCode] = useState<CodeStatus | null>(null);
  const [inspect, setInspect] = useState<InspectSummary | null>(null);
  const [tab, setTab] = useState<Tab>("app");
  const [showLogs, setShowLogs] = useState(false);
  const [showInspect, setShowInspect] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Bumping the key is the reload button: same URL, fresh document.
  const [appFrameKey, setAppFrameKey] = useState(0);
  const [browserFrameKey, setBrowserFrameKey] = useState(0);
  const [codeFrameKey, setCodeFrameKey] = useState(0);

  // Once the dev server has been seen running, keep the app iframe mounted
  // through later state flaps (a restart briefly reads `starting`) so an HMR
  // reconnect can do its job instead of a full reload losing app state.
  const appEverRan = useEverTrue(dev?.state === "running");

  // The previous response, verbatim. Comparing the raw text before parsing is
  // what keeps an idle page idle: the status is identical on almost every
  // tick, and calling setState with a freshly-parsed (therefore
  // referentially-new) object re-rendered the whole right pane — tabs,
  // controls, repo card, iframe wrappers — every 10 seconds, forever, and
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
        // A probe in flight, including one the AGENT started: the App tab's dot
        // is about to change and the drawer's buttons are disabled meanwhile.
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

  async function devAction(action: "start" | "stop" | "restart") {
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

  async function codeAction(action: "start" | "stop" | "restart") {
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
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Header: tabs + dev controls */}
      <div className="flex items-center gap-2 border-b border-black/10 px-4 py-2 dark:border-white/15">
        <TabButton active={tab === "app"} onClick={() => setTab("app")}>
          App
          <HealthDot inspect={inspect} />
        </TabButton>
        <TabButton active={tab === "browser"} onClick={() => setTab("browser")}>
          Claude’s browser
        </TabButton>
        <TabButton active={tab === "code"} onClick={() => setTab("code")}>
          Code
        </TabButton>

        <div className="ml-auto flex items-center gap-2">
          {/* Only where it is the answer to a question someone is asking. */}
          {tab === "code" && code?.state === "running" && <CodePassword />}
          <DevServerControls
            dev={dev}
            onAction={devAction}
            showLogs={showLogs}
            onToggleLogs={() => setShowLogs((value) => !value)}
            showInspect={showInspect}
            onToggleInspect={() => setShowInspect((value) => !value)}
          />
          <SmallButton
            label="Reload"
            onClick={() => {
              if (tab === "app") setAppFrameKey((k) => k + 1);
              else if (tab === "browser") setBrowserFrameKey((k) => k + 1);
              else setCodeFrameKey((k) => k + 1);
            }}
          >
            ⟳
          </SmallButton>
          <SmallButton href={openHref} label="Open in a new tab">
            Open ↗
          </SmallButton>
        </div>
      </div>

      <RepoCard repo={repo} onAction={repoAction} />

      {actionError && (
        <p className="border-b border-red-500/30 bg-red-500/5 px-4 py-2 text-sm text-red-600 dark:text-red-400">
          {actionError}
        </p>
      )}

      {/* Both drawers sit above the preview rather than replacing it: the whole
          point of profiling is to read the numbers WHILE looking at the app. */}
      {showInspect && <InspectDrawer dev={dev} />}
      {showLogs && <LogDrawer />}

      {/* Preview area */}
      <div className="relative min-h-0 flex-1 bg-black/[0.02] dark:bg-white/[0.02]">
        {/* App tab */}
        <div className={tab === "app" ? "h-full" : "hidden"}>
          {showAppFrame ? (
            <iframe
              key={appFrameKey}
              src={DESIGN_APP_URL}
              title="App preview"
              className="h-full w-full border-0 bg-white"
            />
          ) : (
            <AppPlaceholder repo={repo} dev={dev} />
          )}
        </div>

        {/* Browser tab: mounted on first visit, then kept alive. */}
        <BrowserFrame
          visible={tab === "browser"}
          frameKey={browserFrameKey}
        />

        {/* Code tab: same deal — an editor that remounts loses its open files,
            its cursor, and its terminal. */}
        <CodeTab
          visible={tab === "code"}
          frameKey={codeFrameKey}
          code={code}
          onAction={codeAction}
        />
      </div>
    </div>
  );
}

function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        active
          ? "flex items-center gap-1.5 rounded-md bg-foreground px-3 py-1 text-xs font-medium text-background"
          : "flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium text-foreground/60 transition-colors hover:bg-black/5 dark:hover:bg-white/5"
      }
    >
      {children}
    </button>
  );
}

/**
 * The always-on indicator: one dot on the App tab summarising what the last
 * probe found.
 *
 * Deliberately shows NOTHING until something has been measured. Probes do not
 * run on their own — a green dot on a page nobody has profiled would be a claim
 * rather than a reading, and this surface has enough of those already. Once
 * there is a measurement, red means the page threw, amber means it is slow or
 * inaccessible, and green means the last look was clean.
 */
function HealthDot({ inspect }: { inspect: InspectSummary | null }) {
  if (!inspect?.ranAt) return null;

  const errors = (inspect.pageErrors ?? 0) + (inspect.consoleErrors ?? 0);
  const warn = (inspect.a11yViolations ?? 0) > 0 || inspect.worstVital === "poor";

  const [tone, title] = errors
    ? ["bg-red-500", `${errors} error${errors === 1 ? "" : "s"} on the page — open Inspect`]
    : warn
      ? ["bg-amber-500", "Slow or inaccessible — open Inspect"]
      : ["bg-emerald-500", "No errors in the last measurement"];

  return <span className={`h-1.5 w-1.5 rounded-full ${tone}`} title={title} aria-label={title} />;
}

/** Mounts its iframe on first visibility and never unmounts it after. */
function BrowserFrame({
  visible,
  frameKey,
}: {
  visible: boolean;
  frameKey: number;
}) {
  // Unmounting would drop the dashboard's live WebSocket mid-frame.
  if (!useEverTrue(visible)) return null;
  return (
    <div className={visible ? "h-full" : "hidden"}>
      <iframe
        key={frameKey}
        src={AGENT_DASHBOARD_URL}
        title="Claude’s browser (agent-browser dashboard)"
        className="h-full w-full border-0"
      />
    </div>
  );
}

/**
 * Mounts the Code tab on first visibility and never unmounts it after —
 * remounting would drop the editor's websocket, and with it every open file
 * and terminal. Deferring the first mount is also what keeps `window.location`
 * safe to read inside CodePanel: nothing here renders on the server.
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
  onAction: (action: "start" | "stop" | "restart") => Promise<void>;
}) {
  if (!useEverTrue(visible)) return null;
  return (
    <CodePanel
      code={code}
      visible={visible}
      frameKey={frameKey}
      onAction={onAction}
    />
  );
}

/** What the App tab shows before there is anything to iframe. */
function AppPlaceholder({
  repo,
  dev,
}: {
  repo: RepoStatus | null;
  dev: DevStatus | null;
}) {
  let message: string;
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
        ? "Creating a new Next.js app… (open Logs to watch)"
        : "Cloning the repository… (open Logs to watch)";
  } else if (!repo.cloned) {
    message =
      "Clone a Next.js repository above, or create a new app, to get started.";
  } else if (repo.next?.isNext === false) {
    // The bridge never leaves a non-Next tree here, so reaching this means the
    // working copy changed underneath — the dev server will refuse to start and
    // this says why before someone presses Start and reads a bare 400.
    message =
      "The working copy no longer has a `next` dependency. This surface only runs Next.js apps.";
  } else if (dev?.state === "installing") {
    message = "Installing dependencies… (open Logs to watch)";
  } else if (dev?.state === "starting") {
    message = "Starting the dev server…";
  } else if (dev?.state === "exited") {
    message = `The dev server exited${
      typeof dev.exitCode === "number" ? ` with code ${dev.exitCode}` : ""
    }. Check Logs, then Restart.`;
  } else {
    message = "The dev server is not running. Press Start.";
  }

  return (
    <div className="flex h-full items-center justify-center p-8">
      <p className="max-w-md text-center text-sm text-foreground/50">
        {message}
      </p>
    </div>
  );
}
