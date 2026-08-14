"use client";

import { useState } from "react";

import { SmallButton } from "@/app/components/design/small-button";
import { canEmbedCodeServer, codeServerUrl } from "@/lib/design/config";

/**
 * The Code tab: VS Code (code-server) opened on the cloned repo.
 *
 * Rendered only after its tab has been visited, so `window` is available
 * during render here — the parent gates it behind `useEverTrue(visible)`, and
 * the tab state starts on "app", meaning this subtree never renders on the
 * server. The URL has to come from `window.location` rather than a build-time
 * constant: code-server's session cookie is SameSite=Lax, so it is only sent
 * to a frame whose hostname matches the page's. See lib/design/config.ts.
 */

export type CodeStatus = {
  enabled?: boolean;
  state?: "idle" | "starting" | "running" | "exited" | "unavailable";
  reason?: string | null;
  port?: number;
};

export function CodePanel({
  code,
  visible,
  frameKey,
  onAction,
}: {
  code: CodeStatus | null;
  visible: boolean;
  frameKey: number;
  onAction: (action: "start" | "stop" | "restart") => Promise<void>;
}) {
  const url = typeof window === "undefined" ? "" : codeServerUrl(window.location);
  const embeddable = url !== "" && canEmbedCodeServer(window.location.hostname, url);
  const state = code?.state ?? "idle";

  if (state === "running" && embeddable) {
    return (
      <div className={visible ? "h-full" : "hidden"}>
        <iframe
          key={frameKey}
          src={url}
          title="Editor (code-server)"
          className="h-full w-full border-0 bg-white"
          // The editor needs a clipboard and its own workers; it is our own
          // container's port, not third-party content.
          allow="clipboard-read; clipboard-write"
        />
      </div>
    );
  }

  return (
    <div className={visible ? "h-full" : "hidden"}>
      <CodeCard
        code={code}
        url={url}
        embeddable={embeddable}
        onAction={onAction}
      />
    </div>
  );
}

/** Everything that is not a working iframe: not installed, off, or not same-site. */
function CodeCard({
  code,
  url,
  embeddable,
  onAction,
}: {
  code: CodeStatus | null;
  url: string;
  embeddable: boolean;
  onAction: (action: "start" | "stop" | "restart") => Promise<void>;
}) {
  const state = code?.state ?? "idle";
  const reason = code?.reason ?? null;

  let title: string;
  let detail: string;

  if (code?.enabled === false) {
    title = "The editor is turned off";
    detail =
      "Set ENABLE_CODE_SERVER=1 in .env.local and restart with `npm run design:up`. It is off by default because the editor's integrated terminal is an unrestricted shell in the sandbox.";
  } else if (reason === "no-binary") {
    title = "code-server is not installed";
    detail =
      "Run `npm run sandbox:code-install` on the host, then press Start. It installs into the container's home volume (~750MB) rather than the image, because that volume masks the image's own /home/agent.";
  } else if (reason === "no-password") {
    // The plan refuses to run rather than falling back to open access, so this
    // state is a deliberate stop, not a crash.
    title = "The editor has no password";
    detail =
      "It will not start unauthenticated. Set CODE_SERVER_PASSWORD in .env.local, or leave it empty to have one generated at boot.";
  } else if (state === "starting") {
    title = "Starting the editor…";
    detail = "code-server takes a few seconds to accept connections. Open Logs to watch.";
  } else if (state === "exited") {
    title = "The editor exited";
    detail = "Check Logs for its own message, then press Start.";
  } else if (state === "running" && !embeddable) {
    // The one case where everything works and the frame still cannot: the
    // session cookie would be third-party here.
    title = "The editor is running, but cannot be framed from this address";
    detail = `Its login cookie is SameSite=Lax, so it is only sent to a frame served from the same hostname as this page. Open it in a new tab, or browse this dashboard at ${new URL(url).hostname === "localhost" ? "127.0.0.1:3000" : "localhost:3000"} to match.`;
  } else {
    title = "The editor is not running";
    detail = "Press Start to open VS Code on the cloned repo.";
  }

  return (
    <div className="flex h-full items-center justify-center p-8">
      <div className="max-w-md space-y-3 text-center">
        <p className="text-sm font-medium text-foreground/80">{title}</p>
        <p className="text-sm text-foreground/50">{detail}</p>
        <div className="flex items-center justify-center gap-2 pt-1">
          {state !== "starting" && code?.enabled !== false && (
            <SmallButton onClick={() => void onAction("start")}>Start</SmallButton>
          )}
          {state === "running" && (
            <SmallButton href={url} label="Open the editor in a new tab">
              Open ↗
            </SmallButton>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Reveals the editor's password on request.
 *
 * Fetched here rather than carried in the polled status: it is needed once per
 * browser session, and a value that only /api/design/code returns is a value
 * that does not sit in React state for the life of the page.
 */
export function CodePassword() {
  const [password, setPassword] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (password) {
    return (
      <code className="rounded bg-black/5 px-2 py-1 font-mono text-[11px] select-all dark:bg-white/10">
        {password}
      </code>
    );
  }

  return (
    <SmallButton
      onClick={async () => {
        setError(null);
        try {
          const response = await fetch("/api/design/code", { cache: "no-store" });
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
    </SmallButton>
  );
}
