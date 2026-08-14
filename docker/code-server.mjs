/**
 * code-server (VS Code in the browser) for the design surface's Code tab.
 *
 * WHY THIS IS ITS OWN MODULE, and why the planning half is a pure function:
 * this feature puts a full VS Code — with an integrated terminal — on a host
 * port. That terminal is an unrestricted shell in the sandbox as the agent uid.
 * The authentication decision is therefore the whole security story of the
 * feature, not a detail of it, so it is expressed as a function that takes
 * values and returns argv, and is asserted on in tests/code-server.spec.ts
 * without a container in the loop.
 *
 * The invariant, stated once: **there is no code path here that produces
 * `--auth none`.** No password means no process, not an open one.
 *
 * WHY NO FORWARDER, unlike the dev server and the agent-browser dashboard:
 * those two bind container-loopback and are unreachable through a published
 * port (which arrives DNATed on eth0). code-server takes `--bind-addr`, so it
 * binds 0.0.0.0 itself and compose publishes it directly on host loopback.
 *
 * Measured against code-server 4.132.0 — every claim below was checked against
 * a running instance, because all three surprises here are invisible in the
 * docs:
 *
 *   - No X-Frame-Options and no `frame-ancestors` in its CSP, so the iframe is
 *     permitted.
 *   - Its session cookie is `SameSite=Lax` without `Secure`, so it is withheld
 *     from a cross-site frame. The page derives the code-server URL from its
 *     own hostname to keep the two same-site (lib/design/config.ts).
 *   - It rejects a websocket whose Origin does not match its own host:port —
 *     403 rather than 101 — and the workbench is carried by that websocket.
 *     `--trusted-origins` admits the dashboard, and wants the bare `host:port`
 *     form; the full-URL form was measured to still 403.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { connect as netConnect } from "node:net";

/** How long to wait for the editor to start accepting connections. */
const HEALTH_TIMEOUT_MS = 90_000;

/**
 * A password nobody has to type from memory, so there is no reason to make it
 * short or memorable. Alphanumeric only: it travels through a shell-quoted
 * form post and a JSON response, and an escaping bug in either would present
 * as "the password is wrong".
 */
export function randomPassword(length = 32) {
  // Refilled in a loop rather than sliced from one batch: base64 of 24 bytes is
  // 32 characters, but stripping `+`, `/` and `=` takes an unpredictable number
  // of them away — so the obvious one-liner returns a password whose length
  // varies per call and is sometimes shorter than intended. (Written that way
  // first; the unit test is what noticed.)
  let out = "";
  while (out.length < length) {
    out += randomBytes(length).toString("base64").replace(/[^A-Za-z0-9]/g, "");
  }
  return out.slice(0, length);
}

/**
 * Everything needed to spawn code-server, or a reason not to.
 *
 * Pure: no filesystem, no spawning, no clock. `binary` is resolved by the
 * caller precisely so this stays that way.
 */
export function codeServerPlan({
  enabled,
  password,
  port,
  appDir,
  binary,
  trustedOrigins = [],
  env = {},
}) {
  if (!enabled) return { run: false, reason: "disabled" };
  if (!binary) return { run: false, reason: "no-binary" };

  // The one branch that must never grow an `else`. A blank password is the
  // shape a missing CODE_SERVER_PASSWORD arrives in, and the tempting
  // "helpfully fall back to --auth none" is an unauthenticated shell.
  if (typeof password !== "string" || password.trim() === "") {
    return { run: false, reason: "no-password" };
  }

  const args = [
    "--auth",
    "password",
    "--bind-addr",
    `0.0.0.0:${port}`,
    // Repeated flag rather than one comma-joined value: this option is an
    // array in code-server's parser, and the repeated form is unambiguous.
    ...trustedOrigins.flatMap((origin) => ["--trusted-origins", origin]),
    // Everything below is noise reduction inside a container that is recreated
    // often: no telemetry, no update nag (the binary is pinned by whatever
    // sandbox:code-install fetched), no trust prompt on a directory the agent
    // is already editing, and no "Getting Started" override.
    "--disable-telemetry",
    "--disable-update-check",
    "--disable-workspace-trust",
    "--disable-getting-started-override",
    "--app-name",
    "Seal Design",
    // ORDER IS LOAD-BEARING: --trusted-origins is variadic, so the directory
    // must never follow it directly or it is parsed as one more origin. The
    // fixed flags above are what keep them apart.
    appDir,
  ];

  const childEnv = { ...env };
  // PASSWORD, not --password: argv is world-readable through /proc/<pid>/cmdline
  // and every process in this container shares a uid.
  //
  // The two deletions are not tidiness. HASHED_PASSWORD OUTRANKS PASSWORD in
  // code-server, so a leftover one would mean the password reported by the
  // status endpoint is not the password the login accepts — a bug that looks
  // exactly like "the UI is showing the wrong password". CODE_SERVER_PASSWORD
  // is this project's own input name and has no meaning to the child.
  delete childEnv.HASHED_PASSWORD;
  delete childEnv.CODE_SERVER_PASSWORD;
  childEnv.PASSWORD = password;

  return { run: true, command: binary, args, env: childEnv };
}

/**
 * The supervising half: resolves the binary, spawns what the plan describes,
 * and reports a state machine. Side effects are injected (pushLog, childEnv,
 * killGroup) so this composes with the design runtime rather than duplicating
 * its logging and process handling.
 */
export function createCodeServer({
  enabled,
  appDir,
  port,
  password,
  trustedOrigins,
  binary,
  pushLog,
  childEnv,
  killGroup,
}) {
  // Generated when unconfigured, so the out-of-the-box posture is
  // "authenticated with a password you can read in the UI" rather than either
  // "open" or "a dead tab until you set a variable". Never logged.
  const secret = password?.trim() ? password.trim() : randomPassword();

  // idle → starting → running → exited, plus `unavailable` for the two
  // conditions no restart can fix by itself (feature off, binary not installed).
  const state = { value: enabled ? "idle" : "unavailable", reason: enabled ? null : "disabled" };
  let child = null;
  let generation = 0;

  /**
   * The binary lives in the agent-home NAMED VOLUME, not an image layer —
   * /home/agent is masked at runtime, the same reason Chrome needs its own
   * install step. So this is re-checked on every start rather than at boot:
   * `npm run sandbox:code-install` should not need a container restart to take
   * effect.
   */
  function resolveBinary() {
    const candidates = [
      binary,
      `${process.env.HOME ?? "/home/agent"}/.local/bin/code-server`,
      "/usr/bin/code-server",
    ].filter(Boolean);
    return candidates.find((path) => existsSync(path)) ?? "";
  }

  function status() {
    return {
      enabled: enabled === true,
      state: state.value,
      reason: state.reason,
      port,
      pid: child?.pid ?? null,
    };
  }

  /** The same status plus the password — for the authenticated endpoint only. */
  function statusWithPassword() {
    return { ...status(), password: state.value === "running" ? secret : null };
  }

  function start() {
    if (!enabled) return status();
    if (state.value === "starting" || state.value === "running") return status();

    const plan = codeServerPlan({
      enabled,
      password: secret,
      port,
      appDir,
      binary: resolveBinary(),
      trustedOrigins,
      env: childEnv(),
    });

    if (!plan.run) {
      state.value = "unavailable";
      state.reason = plan.reason;
      if (plan.reason === "no-binary") {
        pushLog(
          "code",
          "code-server is not installed — run `npm run sandbox:code-install` on the host",
        );
      }
      return status();
    }

    const mine = ++generation;
    state.value = "starting";
    state.reason = null;

    pushLog("code", `starting code-server on ${port} (${appDir})`);
    child = spawn(plan.command, plan.args, {
      cwd: appDir,
      env: plan.env,
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group: the editor forks an extension host and a
      // terminal per session, and stopping it has to reach all of them.
      detached: true,
    });

    // Both pipes must be consumed — an unread one fills at 64KB and the child
    // then blocks in write(2), which presents as an editor that hangs.
    child.stdout?.on("data", (chunk) => pushLog("code", chunk));
    child.stderr?.on("data", (chunk) => pushLog("code", chunk));

    child.on("error", (cause) => {
      if (mine !== generation) return;
      pushLog("code", `code-server error: ${cause.message}`);
      state.value = "exited";
      state.reason = null;
      child = null;
    });

    child.on("close", (code) => {
      if (mine !== generation) return;
      pushLog("code", `code-server exited code=${code}`);
      state.value = "exited";
      state.reason = null;
      child = null;
    });

    waitForPort(mine);
    return status();
  }

  /**
   * Health by TCP accept rather than by log line, same as the dev server: the
   * banner wording is not a contract, an accepted connection is.
   */
  function waitForPort(mine) {
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    const poll = setInterval(() => {
      if (mine !== generation || state.value !== "starting") {
        clearInterval(poll);
        return;
      }
      if (Date.now() > deadline) {
        clearInterval(poll);
        pushLog("code", `code-server did not accept connections on ${port} in time`);
        return;
      }
      const probe = netConnect(port, "127.0.0.1");
      probe.once("connect", () => {
        probe.destroy();
        clearInterval(poll);
        if (mine !== generation || state.value !== "starting") return;
        state.value = "running";
        pushLog("code", `code-server listening on ${port}`);
      });
      probe.once("error", () => probe.destroy());
    }, 500);
    poll.unref();
  }

  function stop() {
    generation += 1;
    const current = child;
    child = null;
    state.value = enabled ? "idle" : "unavailable";
    state.reason = enabled ? null : "disabled";
    if (current) killGroup(current);
    return status();
  }

  return { start, stop, status, statusWithPassword };
}
