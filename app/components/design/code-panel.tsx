"use client";

import { useState } from "react";

import { SmallButton } from "@/app/components/design/small-button";
import {
  canEmbedCodeServer,
  codeServerUrl,
  hostnameOf,
} from "@/lib/design/config";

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
  /** False when the sandbox is not reachable at all. */
  running?: boolean;
  designMode?: boolean;
  /** Set when the bridge answered with a status instead of a design payload. */
  error?: string;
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
  // Where the page itself is, so the card can name both sides of a mismatch
  // instead of guessing which loopback spelling to suggest.
  const pageHost = typeof window === "undefined" ? "" : window.location.host;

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
        pageHost={pageHost}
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
  pageHost,
  embeddable,
  onAction,
}: {
  code: CodeStatus | null;
  url: string;
  pageHost: string;
  embeddable: boolean;
  onAction: (action: "start" | "stop" | "restart") => Promise<void>;
}) {
  const state = code?.state ?? "idle";
  const reason = code?.reason ?? null;
  // null when NEXT_PUBLIC_CODE_SERVER_URL is set to something that is not a
  // URL — which is one of the reasons this card is on screen, so it must not
  // be parsed with anything that throws.
  const editorHost = hostnameOf(url);

  let title: string;
  let detail: string;

  if (code && code.running === false) {
    // BEFORE the enabled check, because a sandbox that is not answering
    // reports no `code` half at all, which defaults to enabled:false — so the
    // old order told people to set a variable that was very likely already
    // set, while the container was simply down.
    title = "The sandbox is not running";
    detail = "Start it with `npm run design:up`.";
  } else if (code?.error) {
    title = "The sandbox answered with an error";
    detail = `${code.error} Check \`npm run design:logs\`.`;
  } else if (code?.designMode === false) {
    title = "The sandbox is running in chat mode";
    detail =
      "Restart it with `npm run design:up` to enable the design surface, including this editor.";
  } else if (code?.enabled === false) {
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
  } else if (editorHost === null) {
    // Checked before the state branches: with an unparseable URL there is
    // nothing to frame and nothing to link to, whatever the editor is doing.
    title = "NEXT_PUBLIC_CODE_SERVER_URL is not a valid URL";
    detail = `It is set to “${url}”. It needs a scheme — http://host:port. (The bare host:port form is what CODE_SERVER_TRUSTED_ORIGINS wants, not this.) Unset it and the page derives the right URL from its own address.`;
  } else if (state === "starting") {
    title = "Starting the editor…";
    detail = "code-server takes a few seconds to accept connections. Open Logs to watch.";
  } else if (state === "exited") {
    title = "The editor exited";
    detail =
      reason === "timeout"
        ? "It started but never accepted a connection. Check Logs for its own message, then press Start."
        : "Check Logs for its own message, then press Start.";
  } else if (state === "running" && !embeddable) {
    // The one case where everything works and the frame still cannot: the
    // session cookie would be third-party here.
    title = "The editor is running, but cannot be framed from this address";
    detail = `Its login cookie is SameSite=Lax, so it is only sent to a frame served from the same hostname as this page. This page is on ${pageHost || "another host"} and the editor is on ${editorHost}. Open it in a new tab, or serve the dashboard from ${editorHost} to match.`;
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
          {/* Nothing to press when the sandbox itself is unreachable. */}
          {code?.running === false || code?.error ? null : (
            <Controls
              state={state}
              enabled={code?.enabled}
              url={editorHost === null ? null : url}
              onAction={onAction}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function Controls({
  state,
  enabled,
  /** Null when the configured URL is unusable — a dead link helps nobody. */
  url,
  onAction,
}: {
  state: string;
  enabled?: boolean;
  url: string | null;
  onAction: (action: "start" | "stop" | "restart") => Promise<void>;
}) {
  return (
    <>
      {state !== "starting" && enabled !== false && (
        <SmallButton onClick={() => void onAction("start")}>Start</SmallButton>
      )}
      {/* Reachable at last: `starting` and `running` previously offered no
          control at all, so a wedged editor could only be recovered by
          restarting the container. */}
      {(state === "running" || state === "starting") && (
        <SmallButton onClick={() => void onAction("stop")}>Stop</SmallButton>
      )}
      {state === "running" && url !== null && (
        <SmallButton href={url} label="Open the editor in a new tab">
          Open ↗
        </SmallButton>
      )}
    </>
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
