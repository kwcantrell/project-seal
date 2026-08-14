"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import {
  DevServerControls,
  LogDrawer,
} from "@/app/components/design/dev-server-controls";
import { RepoCard } from "@/app/components/design/repo-card";
import { AGENT_DASHBOARD_URL, DESIGN_APP_URL } from "@/lib/design/config";

/**
 * The right half of /dashboard/design: repo card, dev-server controls, log
 * drawer, and the preview itself — two iframes behind a tab strip.
 *
 * App = the cloned repo's dev server, reached through the bridge's published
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
  cloneError?: string | null;
  url?: string | null;
  branch?: string | null;
  head?: string | null;
  dirty?: boolean | null;
};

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

type Tab = "app" | "browser";

export function PreviewPane() {
  const [repo, setRepo] = useState<RepoStatus | null>(null);
  const [dev, setDev] = useState<DevStatus | null>(null);
  const [tab, setTab] = useState<Tab>("app");
  const [showLogs, setShowLogs] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  // Bumping the key is the reload button: same URL, fresh document.
  const [appFrameKey, setAppFrameKey] = useState(0);
  const [browserFrameKey, setBrowserFrameKey] = useState(0);

  // Once the dev server has been seen running, keep the app iframe mounted
  // through later state flaps (a restart briefly reads `starting`) so an HMR
  // reconnect can do its job instead of a full reload losing app state.
  // (Guarded set-during-render is React's own "adjust state on prop change"
  // pattern — a latch, not a loop.)
  const [appEverRan, setAppEverRan] = useState(false);
  if (dev?.state === "running" && !appEverRan) setAppEverRan(true);

  const refresh = useCallback(async () => {
    try {
      const [repoRes, devRes] = await Promise.all([
        fetch("/api/design/repo", { cache: "no-store" }),
        fetch("/api/design/dev", { cache: "no-store" }),
      ]);
      if (repoRes.ok) setRepo((await repoRes.json()) as RepoStatus);
      if (devRes.ok) setDev((await devRes.json()) as DevStatus);
    } catch {
      // Transient — the next poll answers.
    }
  }, []);

  // One polling loop for both statuses. Fast while something is in motion
  // (clone, install, cold start), slow once the surface is just sitting there.
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await refresh();
      if (cancelled) return;
      const active =
        repo?.cloning === true ||
        dev?.state === "installing" ||
        dev?.state === "starting";
      timer = setTimeout(tick, active ? 2_000 : 10_000);
    };
    void tick();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [refresh, repo?.cloning, dev?.state]);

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

  async function cloneRepo(
    url: string,
    replace: boolean,
  ): Promise<ClonePayload> {
    setActionError(null);
    try {
      const response = await fetch("/api/design/repo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, replace }),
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

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Header: tabs + dev controls */}
      <div className="flex items-center gap-2 border-b border-black/10 px-4 py-2 dark:border-white/15">
        <TabButton active={tab === "app"} onClick={() => setTab("app")}>
          App
        </TabButton>
        <TabButton active={tab === "browser"} onClick={() => setTab("browser")}>
          Claude’s browser
        </TabButton>

        <div className="ml-auto flex items-center gap-2">
          <DevServerControls
            dev={dev}
            onAction={devAction}
            showLogs={showLogs}
            onToggleLogs={() => setShowLogs((value) => !value)}
          />
          <HeaderIconButton
            label="Reload"
            onClick={() =>
              tab === "app"
                ? setAppFrameKey((k) => k + 1)
                : setBrowserFrameKey((k) => k + 1)
            }
          >
            ⟳
          </HeaderIconButton>
          <a
            href={tab === "app" ? DESIGN_APP_URL : AGENT_DASHBOARD_URL}
            target="_blank"
            rel="noreferrer"
            className="rounded-md border border-black/15 px-2 py-1 text-xs text-foreground/70 transition-colors hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
          >
            Open ↗
          </a>
        </div>
      </div>

      <RepoCard repo={repo} onClone={cloneRepo} />

      {actionError && (
        <p className="border-b border-red-500/30 bg-red-500/5 px-4 py-2 text-sm text-red-600 dark:text-red-400">
          {actionError}
        </p>
      )}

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
          ? "rounded-md bg-foreground px-3 py-1 text-xs font-medium text-background"
          : "rounded-md px-3 py-1 text-xs font-medium text-foreground/60 transition-colors hover:bg-black/5 dark:hover:bg-white/5"
      }
    >
      {children}
    </button>
  );
}

function HeaderIconButton({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="rounded-md border border-black/15 px-2 py-1 text-xs text-foreground/70 transition-colors hover:bg-black/5 dark:border-white/20 dark:hover:bg-white/5"
    >
      {children}
    </button>
  );
}

/** Mounts its iframe on first visibility and never unmounts it after. */
function BrowserFrame({
  visible,
  frameKey,
}: {
  visible: boolean;
  frameKey: number;
}) {
  const [everVisible, setEverVisible] = useState(visible);
  if (visible && !everVisible) setEverVisible(true);
  if (!everVisible) return null;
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
    message = "Cloning the repository… (open Logs to watch)";
  } else if (!repo.cloned) {
    message = "Clone a repository above to get started.";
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
