/**
 * The design-mode runtime, used by bridge.mjs when ENABLE_DESIGN=1.
 *
 * Owns everything /dashboard/design needs inside the container:
 *
 *   - putting a NEXT.JS APP in the app dir (a named volume at /workspace/app),
 *     by cloning a git repo or by scaffolding one with create-next-app
 *   - refusing anything that is not a Next app, so every path downstream can
 *     rely on that (see requireNextApp, and next-app.mjs for the detection)
 *   - running its dev server on a port passed as argv, and watching it come up
 *   - a shared log ring buffer the UI polls (clone + install + dev output)
 *   - an L4 TCP forwarder so the dev server is reachable through a published
 *     port even when it binds container-loopback
 *   - keeping the agent-browser dashboard alive, fronted by an L7 proxy that
 *     blocks its unauthenticated /api/exec
 *   - PROFILING the running app through that same browser — vitals, React
 *     renders, console, errors, a11y — for the drawer and for the agent's own
 *     tools, which come through here so both see one result (see probes.mjs)
 *
 * WHY THE FORWARDERS EXIST: a published Docker port is DNATed to the
 * container's eth0 address, so a process bound to 127.0.0.1 inside the
 * container is unreachable through it (same reason bridge.mjs binds 0.0.0.0).
 * The agent-browser dashboard binds loopback with no bind flag, and a repo with
 * a custom server may too — `--hostname 0.0.0.0` only binds what `next dev`
 * itself listens on. Publishing the forwarders instead of the processes makes
 * the upstream bind address stop mattering.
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
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createCodeServer } from "./code-server.mjs";
import {
  createNextAppArgs,
  devCommandPlan,
  findNextApp,
  readPackageJson,
  SCAFFOLD_DIR,
} from "./next-app.mjs";
import {
  flowsFilePath,
  flowStdin,
  flowTimeoutMs,
  needsReactHook,
  normalizeFlow,
  parseFlowOutput,
  parseFlowsFile,
  parseProbeOutput,
  probeArgs,
  probeTimeoutMs,
  PROBES,
  summarizeProbe,
  upsertFlow,
} from "./probes.mjs";
import { dirname } from "node:path";
import { rename, rm } from "node:fs/promises";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import { join } from "node:path";

/** Clone of a pathological repo should fail loudly, not hold the slot all day. */
const CLONE_TIMEOUT_MS = 10 * 60_000;

/**
 * Scaffolding gets its own, larger budget: create-next-app fetches a template
 * AND runs a full npm install, so the clone budget would kill a healthy
 * scaffold on a slow link partway through writing node_modules.
 */
const CREATE_TIMEOUT_MS = 20 * 60_000;

/** How long devStop waits for the process group to actually die. */
const STOP_TIMEOUT_MS = 5_000;

/** How long a restart waits for the old dev server to release the port. */
const PORT_FREE_TIMEOUT_MS = 10_000;

/**
 * Log ring buffer bounds.
 *
 * The line cap alone is not a memory bound: `git clone --progress` and npm
 * spinners emit bare-\r progress that never breaks a line, and a bundler can
 * print a minified module or a giant stack as ONE line. A thousand entries of
 * unbounded length is tens of megabytes pinned in the bridge and re-encoded
 * into every poll response, so the byte caps below are the real limit and the
 * line count is just the tail length.
 */
const LOG_MAX_LINES = 1_000;
const LOG_MAX_LINE_BYTES = 4_000;
const LOG_MAX_TOTAL_BYTES = 512 * 1024;

/** Re-check the dashboard daemon this often (it is a separate background process). */
const DASHBOARD_CHECK_MS = 60_000;

/**
 * The agent-browser session everything shares — the MCP browser tools, the
 * open-on-start below, and every probe. One session is the point: the dashboard
 * tab is then a live view OF THE PAGE THE PROBES MEASURED, rather than of some
 * other tab that happens to have the same URL.
 */
const BROWSER_SESSION = process.env.AGENT_BROWSER_SESSION ?? "chat";

/** How long the Next MCP availability answer is trusted before re-probing. */
const NEXT_MCP_TTL_MS = 30_000;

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
  code = {},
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
  let logBytes = 0;

  function pushLog(source, text) {
    // \r splits too: carriage-return progress output is one endless "line"
    // otherwise, and the truncation below would keep only its first 4KB
    // forever rather than showing the latest state.
    for (const line of String(text).split(/\r\n|[\r\n]/)) {
      if (!line) continue;
      const clipped =
        line.length > LOG_MAX_LINE_BYTES
          ? `${line.slice(0, LOG_MAX_LINE_BYTES)}… (${line.length - LOG_MAX_LINE_BYTES} more characters)`
          : line;
      logs.push({ seq: ++logSeq, ts: Date.now(), source, line: clipped });
      logBytes += clipped.length;
    }

    while (logs.length > LOG_MAX_LINES || (logBytes > LOG_MAX_TOTAL_BYTES && logs.length > 1)) {
      logBytes -= logs.shift().line.length;
    }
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
  /* Repo: status + clone + scaffold                                    */
  /* ------------------------------------------------------------------ */

  // State for whatever is currently REPLACING the working copy — a clone or a
  // scaffold. Kept out-of-band because both endpoints return immediately: a
  // large repo takes minutes (a scaffold's install can take longer still), and
  // holding the Next server's fetch open for the duration would turn every
  // proxy/timeout layer between here and the browser into a failure mode. The
  // UI polls /repo/status and /dev/logs instead, exactly as it does for the dev
  // server's install step.
  //
  // One flag rather than two because the two are mutually exclusive by
  // construction and every consumer — the poll cadence, the dirty-check skip,
  // the devStart guard — asks the same question: "is the working copy being
  // rewritten right now?". `kind` is only ever for wording.
  const clone = { running: false, error: null, kind: null };

  /**
   * Composed status is cached briefly because it is polled, not asked for:
   * four `git` forks per call, one of them a `status --porcelain` that stats
   * the entire worktree. At the page's idle cadence that was a couple of dozen
   * processes a minute, forever, to report a line that changes only when the
   * agent or this runner touches the repo.
   *
   * Short enough (3s) that the UI still feels live after a commit; `bump()`
   * drops it outright on the transitions this runner already knows about.
   */
  const REPO_STATUS_TTL_MS = 3_000;
  let repoStatusCache = { until: 0, value: null };

  function invalidateRepoStatus() {
    repoStatusCache = { until: 0, value: null };
  }

  /** The fields that must never be served from the snapshot. */
  function liveRepoFields() {
    return {
      cloning: clone.running,
      cloneKind: clone.kind,
      cloneError: clone.error,
    };
  }

  /**
   * What the working copy declares about Next, and where. Read on every
   * uncached status rather than remembered from the clone: the agent edits
   * package.json, and a repo card claiming Next 15 after an upgrade would be
   * worse than silent.
   */
  function nextStatus() {
    return findNextApp(appDir);
  }

  async function repoStatus() {
    if (Date.now() < repoStatusCache.until && repoStatusCache.value) {
      // The volatile fields are answered from live state rather than the
      // snapshot, so a clone starting or failing is never up to 3s stale.
      return { ...repoStatusCache.value, ...liveRepoFields() };
    }

    if (!existsSync(join(appDir, ".git"))) {
      return { cloned: false, ...liveRepoFields() };
    }

    // Mid-clone the worktree is being written by git itself: `status
    // --porcelain` would walk a tree that is changing under it, at the fast
    // poll cadence, to report a "dirty" flag that means nothing yet.
    if (clone.running) {
      return { cloned: true, dirty: null, ...liveRepoFields() };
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

    const value = {
      cloned: true,
      url,
      branch: branch || null,
      head: head || null,
      dirty: porcelain === null ? null : porcelain.length > 0,
      // Cached alongside the git facts: it is one small file read, and it goes
      // stale on exactly the same events they do.
      next: nextStatus(),
    };
    repoStatusCache = { until: Date.now() + REPO_STATUS_TTL_MS, value };
    return { ...value, ...liveRepoFields() };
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

    return beginRepoWork("clone", replace, () => cloneInto(parsed, branchRef));
  }

  /**
   * Scaffolds a fresh Next app into the working copy. Same contract as
   * repoClone — validate, start, return immediately — and deliberately the same
   * state, so the UI's cloning indicator, replace handshake and log drawer all
   * work with no new plumbing.
   *
   * There is nothing to validate: the only input is the replace confirmation,
   * which beginRepoWork owns.
   */
  async function repoCreate({ replace }) {
    return beginRepoWork("create", replace, createInto);
  }

  /**
   * The guards and bookkeeping both entry points share.
   *
   * The emptiness pre-check is taken BEFORE the work starts and is only about
   * consent — "you are about to discard a working copy". The listing that
   * decides what to delete is taken later, inside emptyAppDir, after everything
   * writing to the tree has been stopped.
   */
  function beginRepoWork(kind, replace, work) {
    if (clone.running) {
      throw httpError(
        409,
        clone.kind === "create"
          ? "A new app is already being created."
          : "A clone is already in progress.",
      );
    }

    if (readdirSync(appDir).length > 0 && replace !== true) {
      throw httpError(409, "The working copy is not empty. Pass replace:true to discard it.", {
        requiresReplace: true,
      });
    }

    clone.running = true;
    clone.kind = kind;
    clone.error = null;
    invalidateRepoStatus();
    withQuiescedWorkingCopy(kind, work)
      .catch((cause) => {
        clone.error = cause.message;
        pushLog(kind, `${kind === "create" ? "create" : "clone"} failed: ${cause.message}`);
      })
      .finally(() => {
        clone.running = false;
        // Cleared with it, not left behind: `cloneKind` rides on every
        // /repo/status response, so a stale one reads as "a create is what is
        // happening" long after nothing is.
        clone.kind = null;
        // The repo just became a different repo; nothing about the cached
        // snapshot survives that.
        invalidateRepoStatus();
      });

    return { started: true, cloning: true, kind };
  }

  /**
   * Runs `work` with nothing else writing to the working copy — the preamble
   * every path that replaces the tree needs, whether it clones or scaffolds.
   */
  async function withQuiescedWorkingCopy(kind, work) {
    // A dev server running out of a directory that is about to be emptied is
    // not a state worth reasoning about.
    await devStop();

    // Neither is an EDITOR open on it. code-server holds appDir as its cwd and
    // its opened folder, and its integrated terminal can hold whatever a human
    // left running in it. A single autosave or `npm` command landing between
    // the rm loop below and the leftover check turns an explicitly confirmed
    // replace into "Could not empty the working copy" with the tree already
    // half-deleted — the exact failure the dev-server stop above exists to
    // prevent. stop() resolves only once the process is gone, so this is a
    // real barrier rather than a signal.
    // `starting` counts, and missing it was a real hole: with
    // ENABLE_CODE_SERVER=1 the editor starts at bridge boot and its health
    // window is up to 90 seconds, so a clone arriving in that window saw
    // "not running", skipped the stop, and let code-server come up ON A TREE
    // BEING DELETED — after which it was never restarted either, because it
    // had not been recorded as up. Anything that is not a terminal state gets
    // stopped, and stop() is a no-op when there is no child.
    const editorState = codeServer.status().state;
    const editorWasUp = editorState === "running" || editorState === "starting";
    if (editorWasUp) {
      pushLog(kind, "stopping the editor while the working copy is replaced");
    }
    await codeServer.stop();

    try {
      await work();
    } finally {
      // Restored whether or not the work succeeded: on failure the directory
      // is empty or partial, and an editor open on it is still the surface the
      // user needs to see what happened.
      if (editorWasUp) codeServer.start();
    }
  }

  /**
   * Empties the working copy, or throws saying what it could not remove.
   *
   * The directory is listed HERE, after everything writing to it has been
   * stopped — not reused from beginRepoWork's pre-check listing, which is taken
   * before. A dev server shutting down writes as it goes (.next/cache, trace
   * files), and a killed mid-flight install leaves node_modules entries; none
   * of those paths are in the older listing, so deleting it left them behind
   * and `git clone -- <url> .` then refused the non-empty directory — an
   * explicitly confirmed replace failing with the working copy already
   * half-deleted.
   *
   * async rm, not rmSync: a stale node_modules is tens of thousands of files,
   * and a sync walk would stall every other bridge request — including the turn
   * stream — for the duration.
   */
  async function emptyAppDir(source) {
    for (const entry of readdirSync(appDir)) {
      await rm(join(appDir, entry), { recursive: true, force: true });
    }

    const leftover = readdirSync(appDir);
    if (leftover.length > 0) {
      // Better than letting git report "already exists and is not an empty
      // directory", which says nothing about what is still in there.
      pushLog(source, `could not empty the working copy; still present: ${leftover.join(", ")}`);
      throw httpError(500, "Could not empty the working copy.");
    }
  }

  /**
   * The invariant this surface is built on: what is in the working copy is a
   * Next.js app. Called on everything that lands a tree there.
   *
   * A tree that fails is DISCARDED rather than left for inspection. Keeping it
   * would mean every later caller — devStart, the repo card, the agent's own
   * cwd — has to carry a "unless it isn't actually a Next app" branch, which is
   * the genericity this change removes. Nothing is lost by deleting it: it was
   * fetched seconds ago from a URL still sitting in the input box.
   */
  async function requireNextApp(source) {
    const pkg = readPackageJson(appDir);
    const { isNext, version, dir } = findNextApp(appDir);
    if (isNext) {
      pushLog(
        source,
        `Next.js app detected (next ${version}${dir ? ` in ${dir}/` : ""})`,
      );
      return;
    }

    const why = pkg
      ? "no `next` dependency in its package.json or any workspace it declares"
      : "it has no readable package.json";
    pushLog(source, `discarding the working copy: ${why}`);
    await emptyAppDir(source);
    throw httpError(
      422,
      `That is not a Next.js app — ${why}. This surface only builds Next.js apps; the working copy has been left empty.`,
    );
  }

  async function cloneInto(parsed, branchRef) {
    pushLog("clone", `cloning ${parsed.toString()}${branchRef ? ` (${branchRef})` : ""}`);
    await emptyAppDir("clone");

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

    // Only knowable now: nothing about a URL says what is in the repo.
    await requireNextApp("clone");
  }

  /**
   * Scaffolds a new Next app in place with create-next-app.
   *
   * Run through `npx`, which fetches it from the registry at run time. That
   * makes the scaffolder THIRD-PARTY CODE running as the agent uid — the same
   * class of thing as a postinstall script in a cloned repo, arriving one step
   * earlier — which is why it gets repoChildEnv() rather than childEnv(): a
   * scaffolder has no use for DESIGN_GIT_TOKEN, and handing a credential to
   * code that does not need it is free exposure.
   *
   * It is pinned to @latest on purpose. A design surface that scaffolds last
   * year's Next is worse than useless, and the trade is stated in
   * docker/README.md rather than hidden here.
   *
   * It builds in a subdirectory and moves the result up, rather than
   * scaffolding in place — see SCAFFOLD_DIR in next-app.mjs for the measured
   * reason (create-next-app tests the writability of the target's PARENT, and
   * here that is the root-owned /workspace).
   */
  async function createInto() {
    pushLog("create", "creating a new Next.js app with create-next-app");
    await emptyAppDir("create");

    const args = createNextAppArgs();
    pushLog("create", `npx ${args.join(" ")}`);

    // EVERY failure below empties the working copy, not just a non-zero exit.
    // A timeout kills the process group mid-install and a spawn error leaves
    // whatever got written, and both used to reject straight past the cleanup —
    // so the next press of either button met the "replacing it discards
    // everything in it, including unpushed commits" confirmation, for a tree the
    // user never received.
    try {
      await runCreateNextApp(args);
    } catch (cause) {
      await emptyAppDir("create");
      throw cause;
    }

    // Move the project up into the working copy, which is where everything
    // else — the install check, the dev command, the agent's cwd — expects it.
    // Same filesystem, so these are renames rather than copies.
    const staging = join(appDir, SCAFFOLD_DIR);
    for (const entry of readdirSync(staging)) {
      await rename(join(staging, entry), join(appDir, entry));
    }
    await rm(staging, { recursive: true, force: true });
    pushLog("create", "create complete");

    // Belt and braces: this path scaffolds Next by construction, but the check
    // is what makes "the working copy is a Next app" true for EVERY path into
    // it rather than for the ones we remembered.
    await requireNextApp("create");
  }

  /** Runs the scaffolder to completion, throwing on anything but a clean exit. */
  async function runCreateNextApp(args) {
    const code = await new Promise((resolve, reject) => {
      const child = spawn("npx", args, {
        cwd: appDir,
        env: {
          ...repoChildEnv(),
          // create-next-app prompts on a TTY and reads stdin regardless; stdin
          // is /dev/null here, and --yes answers everything. CI=1 additionally
          // stops the template's own tooling from trying to be interactive.
          CI: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      attachOutput(child, "create");
      const timer = setTimeout(() => {
        pushLog("create", `create timed out after ${CREATE_TIMEOUT_MS / 60000} minutes — killing`);
        killGroup(child);
        reject(httpError(504, "Creating the app timed out."));
      }, CREATE_TIMEOUT_MS);
      timer.unref();
      child.on("error", (cause) => {
        clearTimeout(timer);
        reject(httpError(500, `Could not run npx: ${cause.message}`));
      });
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        resolve(exitCode);
      });
    });

    if (code !== 0) {
      throw httpError(
        502,
        "create-next-app failed — see the logs for its own message.",
      );
    }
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
  };

  // Bumped on every start/stop so async continuations from a previous
  // generation (install finishing, health poll firing) can tell they are
  // stale and must not touch the current state.
  let devGeneration = 0;

  // How the current dev server was started ("script" | "root-script" |
  // "binary"). Only the health poll's diagnostic reads it, and only to say the
  // true thing about why a port might be silent.
  let devVia = null;

  function devStatus() {
    return {
      state: dev.state,
      pid: dev.child?.pid ?? null,
      exitCode: dev.exitCode,
      // Config, not bookkeeping — it costs nothing to keep correct, and it is
      // the port `next dev --port` was told to bind.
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
    if (clone.running) {
      throw httpError(
        409,
        clone.kind === "create" ? "The app is still being created." : "A clone is in progress.",
      );
    }
    if (dev.state === "installing" || dev.state === "starting" || dev.state === "running") {
      return devStatus(); // Idempotent: the UI can mash the button.
    }

    // The invariant re-checked at the point of use, not just at the point of
    // arrival. requireNextApp guarantees what a clone or a scaffold LEAVES
    // behind; between then and now the agent may have edited package.json, and
    // the editor's terminal can put anything at all in this directory.
    if (!readPackageJson(appDir)) {
      throw httpError(
        400,
        "No readable package.json in the working copy — clone or create a Next.js app first.",
      );
    }
    if (!findNextApp(appDir).isNext) {
      throw httpError(
        400,
        "The working copy has no `next` dependency — this surface only runs Next.js apps.",
      );
    }

    const generation = ++devGeneration;
    dev.exitCode = null;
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
    // PORT — dev servers auto-increment when PORT is taken, so it comes up one
    // past devPort while the health poll and the forwarder both still watch
    // devPort itself. The surface then sits in "starting" forever, and the only
    // clue is a log line blaming the repo's dev script for a race this runner
    // created.
    if (!(await waitForDevPortFree())) {
      pushLog(
        "dev",
        `port ${devPort} is still in use — starting anyway, but the dev server may pick a different port`,
      );
    }
    if (generation !== devGeneration) return;

    // Where the port comes from is decided in next-app.mjs; see the ordering
    // comment there. PORT/HOSTNAME/HOST stay in the environment in every case —
    // they cost nothing, they are the ONLY lever for a repo that serves Next
    // from its own process, and a `next dev` given `--port` ignores them.
    const found = findNextApp(appDir);
    const plan = devCommandPlan({
      found,
      pkg: readPackageJson(appDir),
      port: devPort,
      nextBinaryDirs: [found.dir, ""].filter(
        (dir) =>
          typeof dir === "string" &&
          existsSync(join(appDir, dir, "node_modules", ".bin", "next")),
      ),
    });
    if (!plan.via) {
      // Reached when the install left no `next` binary, or package.json changed
      // under us since devStart's check. Reporting the reason beats spawning
      // something that cannot work and blaming the repo.
      pushLog("dev", `cannot start: ${plan.reason}`);
      dev.state = "exited";
      dev.child = null;
      return;
    }
    devVia = plan.via;

    const child = spawn(plan.command, plan.args, {
      cwd: join(appDir, plan.cwd ?? ""),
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
    // The exact command, because "what did it actually run" is the first
    // question when a dev server misbehaves — and `via` says whether the repo's
    // own dev script was used, appended to, or bypassed.
    pushLog(
      "dev",
      `${plan.command} ${plan.args.join(" ")} started in ${plan.cwd || "."} (pid ${child.pid}, via ${plan.via})`,
    );
    if (!plan.portOnArgv) {
      // Said once, up front, rather than only after 30 seconds of silence: this
      // is the one shape where the port is still a convention the repo has to
      // honor, and knowing that changes what the next log line means.
      pushLog(
        "dev",
        `this repo's dev script runs its own server, so the port is PORT=${devPort} in the environment rather than a flag — it has to honor it`,
      );
    }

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
    let lastWarnedAt = pollStarted;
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
        // Asked once per start rather than per request: whether this repo
        // exposes /_next/mcp is a property of how its dev server was started,
        // and it decides what tools the agent's next turn is given.
        void probeNextMcp();
      });
      probe.once("error", () => {
        probe.destroy();
        // A plain "has it been 30s since the last one" — the previous version
        // tested elapsed-time-modulo-30s against a 600ms window, which only
        // fired when a 500ms interval happened to land inside it.
        if (Date.now() - lastWarnedAt > 30_000) {
          lastWarnedAt = Date.now();
          // The diagnosis differs by how the server was started, and offering
          // the wrong one costs real time: "is it honoring PORT?" sends someone
          // to read a dev script that was never given the choice.
          pushLog(
            "dev",
            devVia === "root-script"
              ? `still waiting for something to listen on ${devPort} — is the dev script honoring PORT?`
              : `still waiting for Next to listen on ${devPort} — see the output above`,
          );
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
   * MCP browser tools, every probe and this command share the same
   * agent-browser session (BROWSER_SESSION), so the dashboard's live viewport
   * is already showing the app when the user first looks at it, and Claude's
   * own browsing continues from there.
   *
   * `--enable react-devtools` INJECTS THE HOOK BEFORE PAGE JS, which is the
   * only time it can be done — React registers its renderer with whatever hook
   * exists at that moment, so a page already loaded cannot be upgraded and
   * `react tree` answers "No React renderer attached" forever. That is why this
   * lives on the open path and why inspectReopen() exists: recovering costs a
   * reload, and the UI should be able to offer it rather than showing a human
   * the model's stack trace.
   */
  function openInAgentBrowser() {
    const child = spawn(
      "agent-browser",
      [
        "--session",
        BROWSER_SESSION,
        "open",
        `http://localhost:${devPort}`,
        "--enable",
        "react-devtools",
      ],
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

    // Everything the probes learned was about a page served by the process that
    // is going away: an open render recording, whether the React hook attached,
    // and whether this repo's dev server exposed /_next/mcp. The measurements
    // themselves are kept — they are still the last true thing anyone saw, and
    // the drawer stamps them with when they were taken.
    inspect.recording = false;
    inspect.reactHook = null;
    nextMcp = { available: false, checkedAt: 0, checking: false };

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
  /* Profiling: probes run through Claude's browser                     */
  /* ------------------------------------------------------------------ */

  /**
   * WHAT IS BEING MEASURED, said once here because it shapes everything below:
   * the page in CLAUDE'S BROWSER, not the App-tab iframe. The two show the same
   * URL and usually the same state, but they are different browser sessions —
   * the dashboard's iframe is cross-origin to the page hosting it, so nothing
   * there can be read, and the alternative (proxying the app through an L7 that
   * injects an instrumentation script) means rewriting the user's HTML.
   *
   * So the probes measure the session the Browser tab already shows live, and
   * every surface says so.
   *
   * ONE SLOT, for the same reason there is one session: agent-browser commands
   * against a single session interleave badly — a `react renders stop` arriving
   * between a `navigate` and its `vitals` reads a different page than the one
   * that was asked about. The agent's own probes come through here too (see
   * mcp/inspect.mjs), which is what makes that guarantee real rather than
   * a convention the model is trusted to keep.
   */
  const inspect = {
    /** Probe name currently running, or null. The whole mutual exclusion. */
    running: null,
    startedAt: 0,
    /** Last result per read-probe: what the drawer renders on open. */
    results: {},
    /** Whether a react render recording is open, so the UI shows Stop. */
    recording: false,
    /**
     * Whether the React DevTools hook was found. null until a react probe has
     * been tried — "unknown" and "missing" need different words in the UI.
     */
    reactHook: null,
  };

  /**
   * The small half of the profiling state, for the status everything polls.
   *
   * The drawer fetches the full results when it is open; this is what the page
   * needs when it is CLOSED — enough to put a dot on the App tab and no more.
   * Full results ride on a separate endpoint because a render profile is tens of
   * kilobytes of report text, and the design page polls this one every two
   * seconds while anything is in motion.
   */
  function inspectSummary() {
    const errors = inspect.results.errors?.data?.count ?? null;
    const violations = inspect.results.a11y?.data?.counts?.violations ?? null;
    const consoleErrors = inspect.results.console?.data?.counts?.error ?? null;
    const ranAt = Math.max(
      0,
      ...Object.values(inspect.results).map((result) => result.ranAt ?? 0),
    );
    return {
      running: inspect.running,
      recording: inspect.recording,
      reactHook: inspect.reactHook,
      nextMcp: nextMcpStatus(),
      ranAt: ranAt || null,
      pageErrors: errors,
      consoleErrors,
      a11yViolations: violations,
      worstVital: inspect.results.vitals?.data?.vitals?.worst ?? null,
    };
  }

  function inspectStatus() {
    return {
      running: inspect.running,
      recording: inspect.recording,
      reactHook: inspect.reactHook,
      results: inspect.results,
      flows: readFlows(),
      nextMcp: nextMcpStatus(),
      // The page probes actually address, so the drawer can say it rather than
      // implying it profiled the iframe.
      appUrl: `http://localhost:${devPort}`,
      devState: dev.state,
    };
  }

  /**
   * Run one agent-browser invocation to completion.
   *
   * childEnv, not repoChildEnv: agent-browser is OUR tool, in the same class as
   * the dashboard keepalive and the open-on-start above, not code that arrived
   * with the repo. It drives the repo's app but it is not the repo's code.
   */
  function runAgentBrowser(args, { timeoutMs, stdin = null }) {
    return new Promise((resolve, reject) => {
      const child = spawn("agent-browser", ["--session", BROWSER_SESSION, ...args, "--json"], {
        env: childEnv(),
        stdio: [stdin === null ? "ignore" : "pipe", "pipe", "pipe"],
        // Its own group, so a timeout kills the browser command and anything it
        // spawned rather than orphaning it against the shared session.
        detached: true,
      });

      let out = "";
      let err = "";
      // NOT attachOutput: a probe's stdout is its return value, and a vitals
      // payload in the log drawer would bury the clone and dev output the
      // drawer exists for. The COMMAND and its outcome are logged instead.
      child.stdout.on("data", (chunk) => (out += chunk));
      child.stderr.on("data", (chunk) => (err += chunk));

      const timer = setTimeout(() => {
        killGroup(child);
        reject(httpError(504, `The probe took longer than ${Math.round(timeoutMs / 1000)}s and was stopped.`));
      }, timeoutMs);
      timer.unref();

      child.on("error", (cause) => {
        clearTimeout(timer);
        reject(httpError(500, `Could not run agent-browser: ${cause.message}`));
      });
      child.on("close", () => {
        clearTimeout(timer);
        // The exit code is deliberately ignored in favour of the JSON envelope:
        // agent-browser reports a failed probe as {"success":false,...} and
        // exits non-zero for it, and the envelope carries the reason.
        resolve({ out, err });
      });

      if (stdin !== null) {
        child.stdin.end(stdin);
      }
    });
  }

  /** Claim the single slot, or throw the 409 that says what is holding it. */
  function claimInspectSlot(label) {
    if (inspect.running) {
      throw httpError(
        409,
        `A "${inspect.running}" probe is already running in Claude's browser. Probes run one at a time.`,
      );
    }
    inspect.running = label;
    inspect.startedAt = Date.now();
  }

  function releaseInspectSlot() {
    inspect.running = null;
    inspect.startedAt = 0;
  }

  /** What probes.mjs needs from the outside world to build a URL. */
  function probeContext() {
    return { devPort };
  }

  /**
   * Run one probe and record the result.
   *
   * Validation happens BEFORE the slot is claimed: a malformed request should
   * not make a well-formed one wait, and it should not look like contention.
   */
  async function inspectRun(name, input = {}) {
    let args;
    try {
      args = probeArgs(name, input, probeContext());
    } catch (cause) {
      throw httpError(400, cause.message);
    }

    if (dev.state !== "running") {
      throw httpError(
        409,
        "The dev server is not running, so there is no app to profile. Press Start first.",
      );
    }

    claimInspectSlot(name);
    const startedAt = Date.now();
    try {
      pushLog("inspect", `agent-browser ${args.join(" ")}`);
      const { out, err } = await runAgentBrowser(args, { timeoutMs: probeTimeoutMs(name) });
      const parsed = parseProbeOutput(out || err);
      const result = {
        probe: name,
        ok: parsed.ok,
        error: parsed.error,
        data: parsed.ok ? summarizeProbeSafely(name, parsed.data) : null,
        ranAt: Date.now(),
        ms: Date.now() - startedAt,
      };

      // The hook answer is the one piece of cross-probe state worth keeping: it
      // decides whether the UI offers "reopen" or an error nobody can act on.
      if (name.startsWith("react_")) {
        inspect.reactHook = parsed.ok ? true : needsReactHook(parsed.error) ? false : inspect.reactHook;
      }
      if (name === "react_renders_start" && parsed.ok) inspect.recording = true;
      if (name === "react_renders_stop") inspect.recording = false;

      if (PROBES[name].reads) inspect.results[name] = result;
      pushLog(
        "inspect",
        parsed.ok
          ? `${name} ok in ${result.ms}ms`
          : `${name} failed after ${result.ms}ms: ${parsed.error}`,
      );
      return result;
    } finally {
      releaseInspectSlot();
    }
  }

  /** A summary that throws must not lose the probe that succeeded. */
  function summarizeProbeSafely(name, data) {
    try {
      return summarizeProbe(name, data);
    } catch (cause) {
      pushLog("inspect", `could not summarize ${name}: ${cause.message}`);
      return null;
    }
  }

  /**
   * Run a flow: several steps, one browser round trip, one slot.
   *
   * This is the composable half — the agent writes "navigate, start recording,
   * click, stop, read vitals" as one call rather than five, which is also the
   * only way those five are guaranteed to address the same page.
   */
  async function inspectFlow({ steps, save = null, description = "" }) {
    let stdin;
    try {
      stdin = flowStdin(steps, probeContext());
    } catch (cause) {
      throw httpError(400, cause.message);
    }

    if (dev.state !== "running") {
      throw httpError(409, "The dev server is not running, so there is no app to profile.");
    }

    // Saved BEFORE the run, and only after it validated: a flow worth keeping is
    // one that compiled, and a flow that fails at step 4 is exactly the one
    // someone wants to edit and re-run.
    let saved = null;
    if (save) saved = saveFlow({ name: save, description, steps });

    claimInspectSlot("flow");
    const startedAt = Date.now();
    try {
      pushLog("inspect", `agent-browser batch (${steps.length} steps)`);
      const { out, err } = await runAgentBrowser(["batch"], {
        timeoutMs: flowTimeoutMs(steps),
        stdin,
      });
      const parsed = parseFlowOutput(out || err);

      // Each step's own summary, so a flow's vitals read exactly like a vitals
      // probe's — and so a flow that ends in a measurement updates the drawer.
      const results = parsed.steps.map((step, index) => {
        const name = steps[index]?.step;
        const data = step.ok && name ? summarizeProbeSafely(name, step.data) : null;
        if (step.ok && name && PROBES[name]?.reads) {
          inspect.results[name] = {
            probe: name,
            ok: true,
            error: null,
            data,
            ranAt: Date.now(),
            ms: null,
            viaFlow: save ?? true,
          };
        }
        return { ...step, probe: name ?? null, data };
      });

      if (steps.some((step) => step?.step === "react_renders_start")) inspect.recording = true;
      if (steps.some((step) => step?.step === "react_renders_stop")) inspect.recording = false;

      pushLog(
        "inspect",
        parsed.ok
          ? `flow ok in ${Date.now() - startedAt}ms`
          : `flow: ${parsed.error}`,
      );
      return { ok: parsed.ok, error: parsed.error, steps: results, saved, ms: Date.now() - startedAt };
    } finally {
      releaseInspectSlot();
    }
  }

  /**
   * Reload the app with the React DevTools hook injected — the recovery path
   * for a session that was opened before this feature existed, or by the agent's
   * own `agent_browser_open`, which has no reason to know about the hook.
   */
  async function inspectReopen() {
    claimInspectSlot("reopen");
    try {
      pushLog("inspect", "reopening the app in Claude's browser with the React DevTools hook");
      const { out, err } = await runAgentBrowser(
        ["open", `http://localhost:${devPort}`, "--enable", "react-devtools"],
        { timeoutMs: 60_000 },
      );
      const parsed = parseProbeOutput(out || err);
      // Unknown again rather than true: the hook is present, but nothing has
      // asked React whether it attached to it yet.
      inspect.reactHook = parsed.ok ? null : inspect.reactHook;
      inspect.recording = false;
      if (!parsed.ok) throw httpError(502, parsed.error ?? "Could not reopen the app.");
      return { ok: true };
    } finally {
      releaseInspectSlot();
    }
  }

  /* ---- saved flows -------------------------------------------------- */

  /**
   * Flows live in the agent-home volume, NOT in the working copy.
   *
   * The working copy is emptied by every clone and every scaffold, and it is the
   * user's repository besides — writing our own bookkeeping into a tree they are
   * about to `git push` is not ours to do. /home/agent is a named volume, so a
   * flow survives a container recreate, which is the lifetime a saved recipe
   * should have.
   */
  const flowsFile = flowsFilePath(process.env.HOME);

  function readFlows() {
    try {
      return parseFlowsFile(readFileSync(flowsFile, "utf8"), probeContext());
    } catch {
      // Missing is the common case and not a problem worth logging every poll.
      return [];
    }
  }

  function writeFlows(flows) {
    mkdirSync(dirname(flowsFile), { recursive: true });
    writeFileSync(flowsFile, JSON.stringify(flows, null, 2));
  }

  function saveFlow(input) {
    let flow;
    try {
      flow = normalizeFlow(input, probeContext());
    } catch (cause) {
      throw httpError(400, cause.message);
    }
    try {
      writeFlows(upsertFlow(readFlows(), flow));
    } catch (cause) {
      throw httpError(500, `Could not save the flow: ${cause.message}`);
    }
    pushLog("inspect", `saved flow "${flow.name}" (${flow.steps.length} steps)`);
    return flow;
  }

  function deleteFlow(name) {
    const flows = readFlows();
    const remaining = flows.filter((flow) => flow.name !== name);
    if (remaining.length === flows.length) throw httpError(404, `No saved flow named "${name}".`);
    try {
      writeFlows(remaining);
    } catch (cause) {
      throw httpError(500, `Could not delete the flow: ${cause.message}`);
    }
    return { deleted: name };
  }

  /** Run a saved flow by name. */
  async function inspectRunSaved(name) {
    const flow = readFlows().find((entry) => entry.name === name);
    if (!flow) throw httpError(404, `No saved flow named "${name}".`);
    return inspectFlow({ steps: flow.steps });
  }

  /* ---- Next.js dev-server MCP --------------------------------------- */

  /**
   * Next 16 mounts an MCP endpoint at /_next/mcp with no config flag — but only
   * from `next dev`'s own router-server. A repo that serves Next from its own
   * process (the `root-script` shape in next-app.mjs) never reaches that
   * middleware: probing the default repo's live preview returns a plain 404.
   *
   * So this is DETECTED, never assumed. When it is there the agent gets a real
   * source of build, type and runtime errors; when it is not, nothing is
   * registered and the UI says which shape it is rather than reporting a broken
   * tool.
   */
  let nextMcp = { available: false, checkedAt: 0, checking: false };

  function nextMcpStatus() {
    return { available: nextMcp.available, checkedAt: nextMcp.checkedAt || null };
  }

  /** The url to register with the CLI, or null. Read by bridge.mjs at spawn. */
  function nextMcpUrl() {
    return nextMcp.available ? `http://127.0.0.1:${devPort}/_next/mcp` : null;
  }

  async function probeNextMcp() {
    if (nextMcp.checking) return;
    if (Date.now() - nextMcp.checkedAt < NEXT_MCP_TTL_MS) return;
    nextMcp.checking = true;
    try {
      const response = await fetch(`http://127.0.0.1:${devPort}/_next/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          // Streamable HTTP may answer as SSE; without this the server can 406.
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "seal-bridge", version: "1" },
          },
        }),
        signal: AbortSignal.timeout(5_000),
      });
      const available = response.ok;
      if (available !== nextMcp.available) {
        pushLog(
          "inspect",
          available
            ? "Next.js dev tools detected at /_next/mcp — the agent gets build and runtime errors from the dev server"
            : "no /_next/mcp on the dev server (this repo serves Next from its own process) — profiling falls back to the browser probes",
        );
      }
      nextMcp.available = available;
    } catch {
      nextMcp.available = false;
    } finally {
      nextMcp.checkedAt = Date.now();
      nextMcp.checking = false;
    }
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

      // `dashboard stop` FIRST, and it is not belt-and-braces: agent-browser
      // records the daemon's pid under ~/.agent-browser, which is a named
      // volume that outlives the container. After a recreate the process is
      // gone but the record is not, so `dashboard start` reports "Dashboard
      // already running" and exits 0 without starting anything — the proxy
      // then 502s forever while the logs claim success. Stopping clears the
      // stale record; there is nothing live to lose, because this path only
      // runs when nothing is answering on the port.
      const reset = spawn("agent-browser", ["dashboard", "stop"], {
        env: childEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      reset.on("error", () => {});
      reset.on("close", () => {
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
  /* code-server: the Code tab                                          */
  /* ------------------------------------------------------------------ */

  // Unlike the two forwarders above, this one publishes itself: code-server
  // takes --bind-addr, so it binds 0.0.0.0 and needs nothing in front of it.
  // What it does need is authentication, which is why the whole decision lives
  // in a pure function next door rather than inline here.
  const codeServer = createCodeServer({
    enabled: code.enabled === true,
    appDir,
    port: code.port,
    password: code.password,
    trustedOrigins: code.trustedOrigins ?? [],
    binary: code.binary,
    pushLog,
    // childEnv, NOT repoChildEnv — deliberately, and the difference is the git
    // PAT. repoChildEnv exists to keep DESIGN_GIT_TOKEN away from code this
    // runner starts ON THE REPO'S BEHALF: an install lifecycle script and a
    // dev server never need to push, so handing them a credential is free
    // exposure. The editor's terminal is the opposite case — it is a HUMAN's
    // shell, the direct equivalent of the agent's own (which keeps the token
    // for exactly this reason), and `git push` from it is a thing people will
    // reasonably expect to work. Stripping it here would buy nothing anyway:
    // that terminal can read /proc/<bridge>/environ at the same uid.
    childEnv,
    killGroup,
  });

  // Started at boot when enabled, for the same reason the dashboard is: the
  // tab should be usable when someone first opens it, not after a button.
  if (code.enabled === true) codeServer.start();

  /* ------------------------------------------------------------------ */

  return {
    repoStatus,
    repoClone,
    repoCreate,
    codeStart: codeServer.start,
    codeStop: codeServer.stop,
    /** Includes the password — the caller must be authenticated. */
    codeStatus: codeServer.statusWithPassword,
    devStart,
    devStop,
    devStatus,
    logsAfter,
    /* Profiling. inspectRun/inspectFlow are the only two that touch the
       browser; everything else here reads or edits state. */
    inspectStatus,
    inspectRun,
    inspectFlow,
    inspectRunSaved,
    inspectReopen,
    saveFlow,
    deleteFlow,
    /**
     * The Next dev server's own MCP endpoint, or null. Read by bridge.mjs when
     * it builds the CLI's --mcp-config, which is why it is a function: the
     * answer changes when the dev server restarts, and the next turn should get
     * the current one.
     */
    nextMcpUrl,
    /**
     * Both state machines in one response.
     *
     * The design page renders them side by side and polls them together, so
     * two separate endpoints cost two authenticated round trips (each with its
     * own Supabase session check on the Next side) per tick to answer one
     * question. They also live in this same module, so there was never a
     * second hop's worth of work to do.
     */
    async status() {
      // The code half deliberately omits the password: this response is polled
      // every couple of seconds and lands in the page's React state, while the
      // password is needed once, on request, from /code/status.
      return {
        repo: await repoStatus(),
        dev: devStatus(),
        code: codeServer.status(),
        // Small by construction — see inspectSummary.
        inspect: inspectSummary(),
      };
    },
    /** Non-null while the working copy is being replaced — turns must not run. */
    turnBlockReason() {
      if (!clone.running) return null;
      return clone.kind === "create"
        ? "The working copy is being replaced (a new app is being created). Try again shortly."
        : "The working copy is being replaced (clone in progress). Try again shortly.";
    },
    /** Best-effort, synchronous: the process is exiting right after this. */
    shutdown() {
      clearInterval(dashboardTimer);
      devForwarder.close();
      dashProxy.close();
      codeServer.stop();
      if (dev.child) killGroup(dev.child);
    },
  };
}
