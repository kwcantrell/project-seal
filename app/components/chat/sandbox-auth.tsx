"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Signs the sandbox in to an Anthropic account, without a terminal.
 *
 * The sandbox holds its own `claude login` in a named volume — never the host's
 * — so it starts signed out and stays that way until someone does this. Doing
 * it here rather than only via `npm run sandbox:login` is what makes the
 * feature usable by someone who is not sitting at the machine.
 *
 * Three states, driven by what the CLI actually does headlessly:
 *
 *   idle   → nothing in flight
 *   link   → the CLI produced a sign-in URL; the user opens it, authorises, and
 *            Anthropic shows them a code to paste back
 *   done   → the sandbox reports loggedIn
 *
 * The retry path is not decorative. An invalid code does not end the CLI's
 * flow: it re-prompts with a FRESH url carrying a new PKCE challenge, so the
 * link on screen must be replaced rather than reused. The server returns that
 * new url alongside the error, and this swaps it in.
 */

type Status = { running: boolean; loggedIn: boolean; busy?: boolean };

/**
 * Pure fetch, no state. Kept separate so the mount effect can update state from
 * inside its own async closure — see the effect for why that matters.
 *
 * A sandbox that is down is a normal state with a known fix, so it resolves to
 * `running: false` rather than throwing.
 */
async function fetchStatus(): Promise<Status> {
  try {
    const response = await fetch("/api/sandbox/auth", { cache: "no-store" });
    if (!response.ok) return { running: false, loggedIn: false };
    return (await response.json()) as Status;
  } catch {
    return { running: false, loggedIn: false };
  }
}

export function SandboxAuth({ onReady }: { onReady?: (ready: boolean) => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const apply = useCallback(
    (next: Status) => {
      setStatus(next);
      onReady?.(next.running && next.loggedIn);
    },
    [onReady],
  );

  const refresh = useCallback(async () => {
    apply(await fetchStatus());
  }, [apply]);

  useEffect(() => {
    // The state update lives in the async closure rather than the effect body:
    // a synchronous setState here would be a cascading render, and `cancelled`
    // keeps a slow response from landing after unmount.
    let cancelled = false;
    void (async () => {
      const next = await fetchStatus();
      if (!cancelled) apply(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [apply]);

  async function post(body: Record<string, unknown>) {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/sandbox/auth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
      });
      return (await response.json()) as {
        url?: string;
        ok?: boolean;
        error?: string;
      };
    } catch {
      return { error: "Could not reach the server." };
    } finally {
      setBusy(false);
    }
  }

  async function start() {
    const result = await post({ action: "start" });
    if (result.url) {
      setUrl(result.url);
      setCode("");
    } else {
      setError(result.error ?? "Could not start sign-in.");
    }
  }

  async function submit() {
    if (!code.trim()) return;
    const result = await post({ action: "code", code: code.trim() });

    if (result.ok) {
      setUrl(null);
      setCode("");
      await refresh();
      return;
    }

    setError(result.error ?? "That code was not accepted.");
    // A rejected code invalidates the old challenge — take the replacement link
    // if the server sent one, rather than leaving a dead URL on screen.
    if (result.url) setUrl(result.url);
    setCode("");
  }

  // Nothing to say until the first status lands, and nothing to say once the
  // sandbox is ready — this component should be invisible in the normal case.
  if (!status || (status.running && status.loggedIn)) return null;

  if (!status.running) {
    return (
      <Panel tone="error">
        <p>
          The agent sandbox is not running. Start it with{" "}
          <code className="font-mono text-xs">npm run sandbox:up</code>, then{" "}
          <button type="button" onClick={refresh} className="underline underline-offset-4 hover:no-underline">
            check again
          </button>
          .
        </p>
      </Panel>
    );
  }

  return (
    <Panel tone="warn">
      <p className="font-medium">The agent sandbox is not signed in.</p>
      <p className="mt-1 text-foreground/60">
        It uses its own Claude account, separate from anything on this machine.
        Signing in here spends that subscription on every turn.
      </p>

      {!url ? (
        <button
          type="button"
          onClick={start}
          disabled={busy}
          className="mt-3 rounded-md bg-foreground px-3 py-1.5 text-sm font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
        >
          {busy ? "Starting…" : "Sign in"}
        </button>
      ) : (
        <div className="mt-3 space-y-2">
          <p>
            <a
              href={url}
              target="_blank"
              // noreferrer alongside noopener: this URL carries a PKCE state
              // parameter and there is no reason to leak it in a Referer.
              rel="noopener noreferrer"
              className="font-medium underline underline-offset-4 hover:no-underline"
            >
              Open the Anthropic sign-in page ↗
            </a>{" "}
            <span className="text-foreground/60">
              then paste the code it gives you.
            </span>
          </p>

          <div className="flex gap-2">
            <input
              value={code}
              onChange={(event) => setCode(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  void submit();
                }
              }}
              placeholder="Paste code"
              autoComplete="off"
              spellCheck={false}
              className="min-w-0 flex-1 rounded-md border border-black/15 bg-transparent px-3 py-1.5 font-mono text-xs outline-none focus:border-foreground/40 dark:border-white/20"
            />
            <button
              type="button"
              onClick={submit}
              disabled={busy || !code.trim()}
              className="rounded-md bg-foreground px-3 py-1.5 text-sm font-medium text-background transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {busy ? "Checking…" : "Submit"}
            </button>
          </div>
        </div>
      )}

      {error && <p className="mt-2 text-red-600 dark:text-red-400">{error}</p>}
    </Panel>
  );
}

function Panel({
  tone,
  children,
}: {
  tone: "warn" | "error";
  children: React.ReactNode;
}) {
  const colors =
    tone === "error"
      ? "border-red-500/30 bg-red-500/5"
      : "border-amber-500/40 bg-amber-500/5";

  return (
    <div className={`mb-4 rounded-md border px-3 py-2 text-sm ${colors}`}>
      {children}
    </div>
  );
}
