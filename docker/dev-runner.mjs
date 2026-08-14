/**
 * The design-mode runtime, used by bridge.mjs when ENABLE_DESIGN=1.
 *
 * Owns everything /dashboard/design needs inside the container:
 *
 *   - cloning a git repo into the app dir (a named volume at /workspace/app)
 *   - running that repo's `npm run dev` and watching it come up
 *   - a shared log ring buffer the UI polls (clone + install + dev output)
 *   - an L4 TCP forwarder so the dev server is reachable through a published
 *     port even when it binds container-loopback
 *   - keeping the agent-browser dashboard alive, fronted by an L7 proxy that
 *     blocks its unauthenticated /api/exec
 *
 * WHY THE FORWARDERS EXIST: a published Docker port is DNATed to the
 * container's eth0 address, so a process bound to 127.0.0.1 inside the
 * container is unreachable through it (same reason bridge.mjs binds 0.0.0.0).
 * The agent-browser dashboard binds loopback with no bind flag, and an
 * arbitrary repo's dev server may too. Publishing the forwarders instead of
 * the processes makes the upstream bind address stop mattering.
 *
 * WHY THE DASHBOARD PROXY IS L7, NOT L4: the dashboard is tokenless and
 * exposes /api/exec — remote command execution. The proxy exists to 403 that
 * path; everything else, including the WebSocket live view, passes through.
 * The dev-server forwarder has no such requirement, so it stays a dumb splice
 * and HMR websockets need no special handling.
 *
 * Plain Node, no dependencies, bind-mounted read-only over the image copy —
 * same deal as bridge.mjs: edits cost a restart, not a rebuild.
 */

import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { join } from "node:path";

/** Clone of a pathological repo should fail loudly, not hold the slot all day. */
const CLONE_TIMEOUT_MS = 10 * 60_000;

/** How long devStop waits for the process group to actually die. */
const STOP_TIMEOUT_MS = 5_000;

/** How long a restart waits for the old dev server to release the port. */
const PORT_FREE_TIMEOUT_MS = 10_000;

/** Log ring buffer bounds. Entries are single lines. */
const LOG_MAX_LINES = 1_000;

/** Re-check the dashboard daemon this often (it is a separate background process). */
const DASHBOARD_CHECK_MS = 60_000;

function httpError(status, message, extra = {}) {
  const error = new Error(message);
  error.status = status;
  Object.assign(error, extra);
  return error;
}

export function createDesignRuntime({
  appDir,
  devPort,
  devProxyPort,
  dashPort,
  dashProxyPort,
  childEnv,
  killGroup,
}) {
  /* ------------------------------------------------------------------ */
  /* Log ring buffer                                                    */
  /* ------------------------------------------------------------------ */

  // One buffer for clone, install, dev and dashboard output, each line tagged
  // with its source. The UI polls with ?after=<seq>; seq is monotonic so a
  // poller can never see a line twice, and eviction from the front just means
  // very old lines stop being retrievable.
  const logs = [];
  let logSeq = 0;

  function pushLog(source, text) {
    for (const line of String(text).split(/\r?\n/)) {
      if (!line) continue;
      logs.push({ seq: ++logSeq, ts: Date.now(), source, line });
    }
    if (logs.length > LOG_MAX_LINES) logs.splice(0, logs.length - LOG_MAX_LINES);
  }

  /**
   * Environment for the CLONED REPO's own processes — its install lifecycle
   * scripts and its dev server.
   *
   * The agent's environment minus DESIGN_GIT_TOKEN. Running a stranger's code
   * is inherent to this feature (`npm run dev` is repo code by definition, and
   * a postinstall script is no different in kind), so this is not a sandbox —
   * it is blast-radius reduction. That code has no use for the git PAT, and
   * handing a postinstall script a credential it does not need is free
   * exposure: it could push to every repo the token covers, or simply POST it
   * out, without the agent being involved at all.
   *
   * `git clone` deliberately still gets the full environment — that is the one
   * operation the token exists for — as does the Claude CLI itself, so the
   * agent's own `git push` keeps working.
   *
   * Accepted cost: installing a PRIVATE `git+https` dependency now fails with
   * git's own "could not read Username" instead of silently authenticating.
   */
  function repoChildEnv() {
    const env = { ...childEnv() };
    delete env.DESIGN_GIT_TOKEN;
    return env;
  }

  function attachOutput(child, source) {
    child.stdout?.on("data", (chunk) => pushLog(source, chunk));
    // stderr must always be consumed — an unread pipe fills at 64KB and the
    // child blocks in write(2), which presents as a mysterious hang.
    child.stderr?.on("data", (chunk) => pushLog(source, chunk));
  }

  function logsAfter(after) {
    const from = Number.isFinite(after) ? after : 0;
    const lines = logs.filter((entry) => entry.seq > from);
    return { lines, next: logSeq };
  }

  /* ------------------------------------------------------------------ */
  /* Small process helper                                               */
  /* ------------------------------------------------------------------ */

  /** Run a command to completion, capturing stdout. Never throws — returns null on failure. */
  function capture(cmd, args, timeoutMs = 10_000) {
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", () => {});
      child.on("error", () => resolve(null));
      child.on("close", (code) => resolve(code === 0 ? out.trim() : null));
      setTimeout(() => {
        child.kill("SIGKILL");
        resolve(null);
      }, timeoutMs).unref();
    });
  }

  /* ------------------------------------------------------------------ */
  /* Repo: status + clone                                               */
  /* ------------------------------------------------------------------ */

  // Clone state, kept out-of-band because /repo/clone returns immediately: a
  // large repo takes minutes, and holding the Next server's fetch open for
  // the duration would turn every proxy/timeout layer between here and the
  // browser into a failure mode. The UI polls /repo/status and /dev/logs
  // instead, exactly as it does for the dev server's install step.
  const clone = { running: false, error: null };

  async function repoStatus() {
    if (!existsSync(join(appDir, ".git"))) {
      return { cloned: false, cloning: clone.running, cloneError: clone.error };
    }
    const [remote, branch, head, porcelain] = await Promise.all([
      capture("git", ["-C", appDir, "remote", "get-url", "origin"]),
      capture("git", ["-C", appDir, "branch", "--show-current"]),
      capture("git", ["-C", appDir, "rev-parse", "--short", "HEAD"]),
      capture("git", ["-C", appDir, "status", "--porcelain"]),
    ]);

    // Strip any credentials from the reported URL. None should ever be in
    // there (embedded-credential URLs are rejected below), but the status
    // response reaches the browser and this is cheap insurance.
    let url = remote;
    if (remote) {
      try {
        const parsed = new URL(remote);
        parsed.username = "";
        parsed.password = "";
        url = parsed.toString();
      } catch {
        // Not URL-shaped (ssh shorthand etc.) — report as-is.
      }
    }

    return {
      cloned: true,
      cloning: clone.running,
      cloneError: clone.error,
      url,
      branch: branch || null,
      head: head || null,
      dirty: porcelain === null ? null : porcelain.length > 0,
    };
  }

  /**
   * Validates synchronously, starts the clone, returns immediately. Progress
   * and failure are observable through /repo/status (cloning/cloneError) and
   * the log buffer.
   */
  async function repoClone({ url, ref, replace }) {
    // https only. The egress filter already stops private hosts; this stops
    // file://, ssh agents-don't-have, and git:// cleartext. Embedded
    // credentials are rejected rather than laundered: git writes the remote
    // URL into .git/config, which the agent reads, and DESIGN_GIT_TOKEN via
    // the credential helper is the supported path.
    let parsed;
    try {
      parsed = new URL(String(url));
    } catch {
      throw httpError(400, "That is not a valid URL.");
    }
    if (parsed.protocol !== "https:") {
      throw httpError(400, "Only https:// clone URLs are supported.");
    }
    if (parsed.username || parsed.password) {
      throw httpError(400, "Do not embed credentials in the URL — set DESIGN_GIT_TOKEN instead.");
    }

    // The ref becomes argv. `--` before the URL protects the positional slots;
    // this guards the one flag value we pass through.
    const branchRef = typeof ref === "string" && ref.trim() ? ref.trim() : null;
    if (branchRef && (branchRef.startsWith("-") || !/^[\w./-]+$/.test(branchRef))) {
      throw httpError(400, "That does not look like a branch or tag name.");
    }

    if (clone.running) throw httpError(409, "A clone is already in progress.");

    const existing = readdirSync(appDir);
    if (existing.length > 0 && replace !== true) {
      throw httpError(409, "The working copy is not empty. Pass replace:true to discard it.", {
        requiresReplace: true,
      });
    }

    clone.running = true;
    clone.error = null;
    doClone(parsed, branchRef)
      .catch((cause) => {
        clone.error = cause.message;
        pushLog("clone", `clone failed: ${cause.message}`);
      })
      .finally(() => {
        clone.running = false;
      });

    return { started: true, cloning: true };
  }

  async function doClone(parsed, branchRef) {
    // A dev server running out of a directory that is about to be emptied is
    // not a state worth reasoning about.
    await devStop();

    pushLog("clone", `cloning ${parsed.toString()}${branchRef ? ` (${branchRef})` : ""}`);

    // The directory is listed HERE, after the stop — not reused from
    // repoClone's pre-check listing, which is taken before it. A dev server
    // shutting down writes as it goes (.next/cache, trace files), and a
    // killed mid-flight install leaves node_modules entries; none of those
    // paths are in the older listing, so deleting it left them behind and
    // `git clone -- <url> .` then refused the non-empty directory — an
    // explicitly confirmed replace failing with the working copy already
    // half-deleted.
    //
    // async rm, not rmSync: a stale node_modules is tens of thousands of
    // files, and a sync walk would stall every other bridge request —
    // including the turn stream — for the duration.
    for (const entry of readdirSync(appDir)) {
      await rm(join(appDir, entry), { recursive: true, force: true });
    }

    const leftover = readdirSync(appDir);
    if (leftover.length > 0) {
      // Better than letting git report "already exists and is not an empty
      // directory", which says nothing about what is still in there.
      pushLog("clone", `could not empty the working copy; still present: ${leftover.join(", ")}`);
      throw httpError(500, "Could not empty the working copy before cloning.");
    }

    const args = ["clone", "--progress"];
    if (branchRef) args.push("--branch", branchRef);
    args.push("--", parsed.toString(), ".");

    const code = await new Promise((resolve, reject) => {
      const child = spawn("git", args, {
        cwd: appDir,
        // GIT_TERMINAL_PROMPT=0: a private repo without a (working) token
        // must fail with an error in the logs, not hang waiting for a
        // username on a pipe nobody is reading.
        env: { ...childEnv(), GIT_TERMINAL_PROMPT: "0" },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      attachOutput(child, "clone");
      const timer = setTimeout(() => {
        pushLog("clone", `clone timed out after ${CLONE_TIMEOUT_MS / 60000} minutes — killing`);
        killGroup(child);
        reject(httpError(504, "The clone timed out."));
      }, CLONE_TIMEOUT_MS);
      timer.unref();
      child.on("error", (cause) => {
        clearTimeout(timer);
        reject(httpError(500, `Could not run git: ${cause.message}`));
      });
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });

    if (code !== 0) {
      throw httpError(502, "git clone failed — see the logs for git's own message.");
    }
    pushLog("clone", "clone complete");
  }

  /* ------------------------------------------------------------------ */
  /* Dev server                                                         */
  /* ------------------------------------------------------------------ */

  // idle → installing → starting → running → exited. `exited` means the
  // process died without devStop() asking it to, and carries the exit code;
  // there is deliberately no auto-restart — a repo with a broken dev script
  // would just burn CPU in a loop, and the UI's Restart button is the
  // recovery path a human can actually see failing.
  const dev = {
    state: "idle",
    child: null,
    exitCode: null,
    startedAt: null,
    restarts: 0,
  };

  // Bumped on every start/stop so async continuations from a previous
  // generation (install finishing, health poll firing) can tell they are
  // stale and must not touch the current state.
  let devGeneration = 0;

  function devStatus() {
    return {
      state: dev.state,
      pid: dev.child?.pid ?? null,
      exitCode: dev.exitCode,
      startedAt: dev.startedAt,
      restarts: dev.restarts,
      port: devPort,
      cloning: clone.running,
    };
  }

  function needsInstall() {
    const nodeModules = join(appDir, "node_modules");
    if (!existsSync(nodeModules)) return true;

    // npm writes this hidden lockfile at the END of a successful install, so a
    // populated node_modules WITHOUT it is an install that was interrupted —
    // Stop or Restart pressed while the pill read "installing", which kills
    // the group mid-reification.
    //
    // This case used to fall through to `return false`, which meant the
    // wedge was permanent: every subsequent Start saw node_modules, skipped
    // the install, and ran `npm run dev` against half-written dependencies,
    // exiting with "Cannot find module" and no way out short of exec'ing into
    // the container to delete node_modules by hand.
    if (!existsSync(join(nodeModules, ".package-lock.json"))) return true;

    try {
      const lockfile = join(appDir, "package-lock.json");
      if (!existsSync(lockfile)) return false;
      return (
        statSync(lockfile).mtimeMs >
        statSync(join(nodeModules, ".package-lock.json")).mtimeMs
      );
    } catch {
      // Racing an install the agent itself is running; a spurious re-install
      // is the safe direction.
      return true;
    }
  }

  function devStart() {
    if (clone.running) throw httpError(409, "A clone is in progress.");
    if (dev.state === "installing" || dev.state === "starting" || dev.state === "running") {
      return devStatus(); // Idempotent: the UI can mash the button.
    }
    if (!existsSync(join(appDir, "package.json"))) {
      throw httpError(400, "No package.json in the working copy — clone a repo first.");
    }

    const generation = ++devGeneration;
    if (dev.state === "exited") dev.restarts += 1;
    dev.exitCode = null;
    dev.startedAt = Date.now();
    dev.state = needsInstall() ? "installing" : "starting";

    // Fire and forget: the caller gets the state machine, the log buffer gets
    // the story. Failures land in state "exited" + logs, never as an
    // unhandled rejection.
    startSequence(generation).catch((cause) => {
      pushLog("dev", `start failed: ${cause.message}`);
      if (generation === devGeneration) {
        dev.state = "exited";
        dev.child = null;
      }
    });

    return devStatus();
  }

  async function startSequence(generation) {
    if (dev.state === "installing") {
      // `npm ci` for the two cases where the tree should be built from
      // scratch — a fresh clone, and a node_modules left half-written by an
      // interrupted install (ci removes node_modules itself, which is exactly
      // the repair that case needs). Ordinary lockfile drift uses `npm
      // install`, which tolerates a lockfile that is merely out of step with
      // package.json where ci hard-fails.
      const hasLockfile = existsSync(join(appDir, "package-lock.json"));
      const nodeModules = join(appDir, "node_modules");
      const fromScratch =
        !existsSync(nodeModules) ||
        !existsSync(join(nodeModules, ".package-lock.json"));
      const useCi = hasLockfile && fromScratch;
      const installArgs = useCi ? ["ci"] : ["install"];
      pushLog("install", `npm ${installArgs[0]} starting`);

      const code = await new Promise((resolve, reject) => {
        const child = spawn("npm", installArgs, {
          cwd: appDir,
          env: repoChildEnv(),
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        });
        if (generation === devGeneration) dev.child = child;
        attachOutput(child, "install");
        child.on("error", (cause) => reject(new Error(`could not run npm: ${cause.message}`)));
        child.on("close", resolve);
      });

      if (generation !== devGeneration) return; // stopped or restarted underneath us
      if (code !== 0) {
        dev.state = "exited";
        dev.exitCode = code;
        dev.child = null;
        pushLog("install", `npm ${useCi ? "ci" : "install"} exited ${code}`);
        return;
      }
      dev.state = "starting";
    }

    if (generation !== devGeneration) return;

    // A SIGTERM'd process group does not give up its listening socket the
    // instant the direct npm child exits: next-server workers and other
    // framework children outlive it by a beat, and devStop resolves on the
    // child's close (or a 5s cap), not on the port going quiet.
    //
    // Spawning into that window is how Restart lands the app on the WRONG
    // PORT — dev servers auto-increment when PORT is taken, so it would come
    // up on 4873, which is the forwarder's own published port, while the
    // health poll and the forwarder both still watch 4872. The surface then
    // sits in "starting" forever, and the only clue is a log line blaming the
    // repo's dev script for a race this runner created.
    if (!(await waitForDevPortFree())) {
      pushLog(
        "dev",
        `port ${devPort} is still in use — starting anyway, but the dev server may pick a different port`,
      );
    }
    if (generation !== devGeneration) return;

    // PORT + HOSTNAME/HOST is the convention: Next, CRA and most Node dev
    // servers honor it. A repo whose dev script ignores these (vite wants
    // `--host --port "$PORT"` in its own script) shows up in the logs as
    // "listening on 3000" while the health poll below never flips to running
    // — which is exactly the diagnostic the UI's log drawer surfaces.
    const child = spawn("npm", ["run", "dev"], {
      cwd: appDir,
      env: {
        ...repoChildEnv(),
        PORT: String(devPort),
        HOSTNAME: "0.0.0.0",
        HOST: "0.0.0.0",
        BROWSER: "none",
      },
      stdio: ["ignore", "pipe", "pipe"],
      // Its own process group, so stopping it also reaches whatever the dev
      // script forked (next-server workers, esbuild, watchers).
      detached: true,
    });
    dev.child = child;
    attachOutput(child, "dev");
    pushLog("dev", `npm run dev started (pid ${child.pid}, PORT=${devPort})`);

    child.on("error", (cause) => {
      if (generation !== devGeneration) return;
      pushLog("dev", `dev server error: ${cause.message}`);
      dev.state = "exited";
      dev.child = null;
    });

    child.on("close", (code) => {
      if (generation !== devGeneration) return;
      pushLog("dev", `dev server exited code=${code}`);
      dev.state = "exited";
      dev.exitCode = code;
      dev.child = null;
    });

    // Poll the port rather than parse the logs: "ready" banners vary across
    // frameworks, an accepted TCP connection does not. Polls for as long as
    // the process lives — a slow first compile beats a false "exited".
    const pollStarted = Date.now();
    const poll = setInterval(() => {
      if (generation !== devGeneration || dev.state !== "starting") {
        clearInterval(poll);
        return;
      }
      const probe = netConnect(devPort, "127.0.0.1");
      probe.once("connect", () => {
        probe.destroy();
        clearInterval(poll);
        if (generation !== devGeneration || dev.state !== "starting") return;
        dev.state = "running";
        pushLog("dev", `dev server accepting connections on ${devPort}`);
        openInAgentBrowser();
      });
      probe.once("error", () => {
        probe.destroy();
        if (Date.now() - pollStarted > 30_000 && (Date.now() - pollStarted) % 30_000 < 600) {
          pushLog("dev", `still waiting for something to listen on ${devPort} — is the dev script honoring PORT?`);
        }
      });
    }, 500);
    poll.unref();
  }

  /**
   * Resolves true once nothing is accepting on the dev port, false if it is
   * still occupied when the budget runs out. A refused connection is the
   * signal — the same one the health poll reads, inverted.
   */
  function waitForDevPortFree(timeoutMs = PORT_FREE_TIMEOUT_MS) {
    const deadline = Date.now() + timeoutMs;
    return new Promise((resolve) => {
      const attempt = () => {
        const probe = netConnect(devPort, "127.0.0.1");
        const finish = (free) => {
          probe.destroy();
          if (free) return resolve(true);
          if (Date.now() >= deadline) return resolve(false);
          setTimeout(attempt, 250).unref();
        };
        probe.once("connect", () => finish(false));
        probe.once("error", () => finish(true));
      };
      attempt();
    });
  }

  /**
   * Point Claude's browser session at the app, once per successful start. The
   * MCP browser tools and this command share the same agent-browser session
   * (AGENT_BROWSER_SESSION), so the dashboard's live viewport is already
   * showing the app when the user first looks at it, and Claude's own
   * browsing continues from there.
   */
  function openInAgentBrowser() {
    const child = spawn(
      "agent-browser",
      ["--session", process.env.AGENT_BROWSER_SESSION ?? "chat", "open", `http://localhost:${devPort}`],
      { env: childEnv(), stdio: ["ignore", "pipe", "pipe"], detached: true },
    );
    attachOutput(child, "browser");
    // Best-effort: the browser may not be installed yet (named volume masks
    // the image layer — `npm run sandbox:browser-install`). The failure lands
    // in the logs and nothing else depends on it.
    child.on("error", (cause) => pushLog("browser", `agent-browser open failed: ${cause.message}`));
  }

  function devStop() {
    const child = dev.child;
    // Invalidate first: the close handler from the old generation must not
    // record a deliberate stop as a crash.
    devGeneration += 1;
    dev.state = "idle";
    dev.child = null;
    dev.exitCode = null;

    if (!child) return Promise.resolve(devStatus());

    return new Promise((resolve) => {
      const done = () => resolve(devStatus());
      const timer = setTimeout(done, STOP_TIMEOUT_MS);
      timer.unref();
      child.once("close", () => {
        clearTimeout(timer);
        done();
      });
      killGroup(child);
    });
  }

  /* ------------------------------------------------------------------ */
  /* L4 forwarder: published dev port → container-loopback dev server   */
  /* ------------------------------------------------------------------ */

  const devForwarder = createNetServer((client) => {
    const upstream = netConnect(devPort, "127.0.0.1");
    const teardown = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", teardown);
    upstream.on("error", teardown);
    upstream.on("connect", () => {
      client.pipe(upstream);
      upstream.pipe(client);
    });
  });
  devForwarder.listen(devProxyPort, "0.0.0.0", () => {
    console.log(`[design] dev forwarder on 0.0.0.0:${devProxyPort} -> 127.0.0.1:${devPort}`);
  });

  /* ------------------------------------------------------------------ */
  /* agent-browser dashboard: keepalive + filtered L7 proxy             */
  /* ------------------------------------------------------------------ */

  // `dashboard start` forks a standalone background daemon and exits, so
  // "respawn on exit" would relaunch forever. Instead: probe the port, start
  // it when nothing answers, re-check on a slow cadence.
  let dashboardStarting = false;

  function ensureDashboard() {
    if (dashboardStarting) return;
    const probe = netConnect(dashPort, "127.0.0.1");
    probe.once("connect", () => probe.destroy());
    probe.once("error", () => {
      probe.destroy();
      dashboardStarting = true;
      const child = spawn("agent-browser", ["dashboard", "start", "--port", String(dashPort)], {
        env: { ...childEnv(), AGENT_BROWSER_DASHBOARD_PORT: String(dashPort) },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      attachOutput(child, "dashboard");
      child.on("error", (cause) => {
        dashboardStarting = false;
        pushLog("dashboard", `could not run agent-browser: ${cause.message}`);
      });
      child.on("close", (code) => {
        dashboardStarting = false;
        if (code !== 0) {
          pushLog(
            "dashboard",
            `dashboard start exited ${code} — if the browser is missing, run \`npm run sandbox:browser-install\` on the host`,
          );
        }
      });
    });
  }

  ensureDashboard();
  const dashboardTimer = setInterval(ensureDashboard, DASHBOARD_CHECK_MS);
  dashboardTimer.unref();

  /**
   * The one rule this proxy exists to enforce.
   *
   * Every step here is a spelling of /api/exec that reached the upstream at
   * some point during review, so none of them are hypothetical:
   *
   *   - percent-escapes (%61pi/exec), decoded to a fixed point rather than
   *     once, so a second layer (%2561pi) cannot hide from the matcher;
   *   - duplicate slashes (/api//exec);
   *   - backslashes, which enough servers treat as separators to be worth
   *     folding in;
   *   - **dot segments** (/x/../api/exec) — the one that actually got through.
   *     The old matcher was anchored at the start of the string, so a path
   *     with a leading decoy segment did not match, while any upstream that
   *     resolves `..` (the dashboard's router does) still routed it to
   *     /api/exec: an unauthenticated exec through the proxy whose entire
   *     purpose is to refuse it.
   *
   * Over-blocking is the safe direction here and is chosen deliberately: an
   * undecodable escape is refused outright rather than guessed at, and the
   * match is a prefix, so /api/execute goes too. The dashboard needs none of
   * these spellings for its own UI.
   */
  function blockedDashboardPath(rawUrl) {
    let path = String(rawUrl).split("?")[0].split("#")[0];

    for (let i = 0; i < 3; i += 1) {
      let next;
      try {
        next = decodeURIComponent(path);
      } catch {
        return true;
      }
      if (next === path) break;
      path = next;
    }

    const resolved = [];
    for (const segment of path.replace(/\\/g, "/").split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") resolved.pop();
      else resolved.push(segment);
    }

    return /^api\/exec/i.test(resolved.join("/"));
  }

  const dashProxy = createHttpServer((req, res) => {
    if (blockedDashboardPath(req.url)) {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "exec is not exposed through this proxy" }));
      return;
    }
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port: dashPort,
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "dashboard is not running yet" }));
      } else {
        res.destroy();
      }
    });
    req.on("error", () => upstream.destroy());
    req.pipe(upstream);
  });

  // The live viewport is WebSocket-based; replay the upgrade head to the
  // upstream verbatim and splice the sockets. Raw header order is preserved
  // via rawHeaders — some servers care.
  dashProxy.on("upgrade", (req, socket, head) => {
    if (blockedDashboardPath(req.url)) {
      socket.destroy();
      return;
    }
    const upstream = netConnect(dashPort, "127.0.0.1");
    const teardown = () => {
      socket.destroy();
      upstream.destroy();
    };
    socket.on("error", teardown);
    upstream.on("error", teardown);
    upstream.on("connect", () => {
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      }
      raw += "\r\n";
      upstream.write(raw);
      if (head?.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
  });

  dashProxy.listen(dashProxyPort, "0.0.0.0", () => {
    console.log(
      `[design] dashboard proxy on 0.0.0.0:${dashProxyPort} -> 127.0.0.1:${dashPort} (/api/exec blocked)`,
    );
  });

  /* ------------------------------------------------------------------ */

  return {
    repoStatus,
    repoClone,
    devStart,
    devStop,
    devStatus,
    logsAfter,
    /** Non-null while the working copy is being replaced — turns must not run. */
    turnBlockReason() {
      return clone.running
        ? "The working copy is being replaced (clone in progress). Try again shortly."
        : null;
    },
    /** Best-effort, synchronous: the process is exiting right after this. */
    shutdown() {
      clearInterval(dashboardTimer);
      devForwarder.close();
      dashProxy.close();
      if (dev.child) killGroup(dev.child);
    },
  };
}
