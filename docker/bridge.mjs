/**
 * The in-container half of the chat feature.
 *
 * Runs inside the sandbox, spawns the Claude CLI, and pipes its stdout to the
 * Next server over HTTP — verbatim, byte for byte. Nothing here interprets the
 * CLI's output. That is the whole design: `lib/claude/normalize.ts` on the host
 * already turns raw CLI frames into the ChatEvent protocol and is verified
 * against real transcripts, so putting a second interpretation in here would
 * create two things that can disagree about what a turn means.
 *
 * WHY THIS EXISTS AT ALL, rather than `docker exec` from the Next server:
 *
 *   1. `docker exec` requires the web process to hold /var/run/docker.sock,
 *      which is root-equivalent on the host. Containerising the agent to
 *      contain it, while handing its caller host root, is close to a net loss.
 *   2. Killing a `docker exec` client does not signal the process inside the
 *      container. The disconnect kill would have to be re-implemented as
 *      `docker exec <c> kill -TERM -<pgid>`. In here it is plain spawn(2)
 *      again, so the process-group kill that was verified on the host ports
 *      over unchanged — see killGroup() below.
 *
 * Plain Node, no dependencies, bind-mounted read-only rather than baked into
 * the image, so editing it costs no rebuild and the pinned image stays pure.
 *
 * STDOUT DISCIPLINE: this process's own stdout is not special, but the MCP
 * servers it configures speak JSON-RPC on theirs. Nothing in `docker/mcp/` may
 * ever print to stdout.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";

import { mcpServers } from "./mcp/servers.mjs";

/* -------------------------------------------------------------------------- */
/* Configuration                                                              */
/* -------------------------------------------------------------------------- */

const PORT = Number(process.env.BRIDGE_PORT ?? 4870);

/**
 * 0.0.0.0, not loopback, and the reason is easy to get wrong: a published
 * Docker port is DNATed to the container's eth0 address, so a listener bound to
 * the container's own loopback refuses it. The security boundary is the
 * published-port binding on the host (127.0.0.1) plus the token below, not this
 * bind address.
 */
const HOST = process.env.BRIDGE_BIND ?? "0.0.0.0";

/**
 * Shared secret with the Next server. This endpoint spawns an agent with full
 * tool access, so it is not left open to anything that can route to the
 * container. Absent means refuse everything: an unauthenticated RCE endpoint is
 * not a degraded mode worth having.
 */
const TOKEN = process.env.BRIDGE_TOKEN ?? "";

/** Scratch, writable, and deliberately not the read-only /workspace mount. */
const WORK_DIR = process.env.BRIDGE_WORK_DIR ?? "/work";

/** Mounted read-only. Named so the CLI treats it as an allowed root. */
const REPO_DIR = process.env.BRIDGE_REPO_DIR ?? "/workspace";

/** Request body cap. The host also caps the prompt; this is the outer guard. */
const MAX_BODY_BYTES = 1024 * 1024;

/**
 * Backstop only. The host owns the real timeouts (idle 5min, total 30min) and
 * a client disconnect already kills the group, so this exists purely for the
 * case where the host vanishes without closing the socket cleanly.
 */
const HARD_CAP_MS = 35 * 60_000;

/** Matches the host's kill grace. SIGKILL mid-write truncates session JSONL. */
const KILL_GRACE_MS = 3_000;

/**
 * Variables whose presence silently moves billing off the container's own
 * subscription login and onto per-token API charges. The container's
 * environment is controlled by compose, so this is belt-and-braces — but the
 * failure is invisible in the output and only shows up on a bill.
 */
const BILLING_HIJACK_VARS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_MODEL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CONFIG_DIR",
];

/* -------------------------------------------------------------------------- */
/* CLI invocation                                                             */
/* -------------------------------------------------------------------------- */

/**
 * The command line, owned entirely by the bridge.
 *
 * The host sends only {prompt, sessionId, resume} and never argv. It is a
 * trusted caller, but keeping the contract this narrow means a bug on that side
 * cannot turn into "the agent ran with different flags than anyone thinks".
 *
 * ARGUMENT ORDER IS LOAD-BEARING. `--mcp-config`, `--allowed-tools` and
 * `--disallowed-tools` are variadic (`<tools...>`) and each swallows every
 * following bare word. Every variadic flag here is followed by another flag,
 * never by a positional. The prompt is not a positional either — it goes on
 * stdin, both because Linux caps a single argument at 128 KiB (MAX_ARG_STRLEN)
 * and because argv is world-readable through /proc/<pid>/cmdline.
 */
function cliArgs({ sessionId, resume }) {
  const args = [
    "--print",
    "--output-format",
    "stream-json",
    // Not a debugging aid: --print with stream-json requires it.
    "--verbose",
    // What makes the chat feel live. Without it the CLI emits only whole
    // assistant messages and the UI sits blank for the length of a response.
    "--include-partial-messages",
    "--permission-mode",
    "bypassPermissions",
  ];

  const servers = mcpServers();
  if (Object.keys(servers).length > 0) {
    args.push("--mcp-config", JSON.stringify({ mcpServers: servers }));
  }

  // Always, even with no servers: it stops the CLI merging any user- or
  // project-level MCP config it finds inside the container. What this agent can
  // reach should be decided in docker/mcp/servers.mjs and nowhere else.
  args.push("--strict-mcp-config");

  // The repo is mounted read-only; naming it here makes it an allowed root
  // rather than something the agent reaches incidentally.
  args.push("--add-dir", REPO_DIR);

  // --session-id names a new transcript; --resume continues one and errors if
  // it was never written. The host only sets resume after a turn succeeded.
  args.push(resume ? "--resume" : "--session-id", sessionId);

  return args;
}

/**
 * Variables the agent must not inherit from the bridge.
 *
 * `BRIDGE_TOKEN` above all: it is the credential for *this* endpoint, so an
 * agent holding it can call the bridge and start turns of its own — bypassing
 * the host's mutex, its allowlist, and every check in the route. Verified as a
 * real leak before this list existed (`env | grep BRIDGE_TOKEN` inside a turn
 * found it), because the child was handed a copy of the bridge's whole
 * environment.
 *
 * The MCP servers' own credentials are NOT stripped here, and cannot be: they
 * are passed to each server explicitly in `mcp/servers.mjs`, and those servers
 * run as the same user as the agent. A credential given to an MCP server is
 * reachable by the agent, full stop — which is why the guidance there is to
 * scope the credential itself rather than to rely on the tool surface.
 */
const PRIVATE_VARS = ["BRIDGE_TOKEN", "BRIDGE_PORT", "BRIDGE_BIND"];

function childEnv() {
  const env = { ...process.env };
  for (const name of BILLING_HIJACK_VARS) delete env[name];
  for (const name of PRIVATE_VARS) delete env[name];
  return env;
}

/**
 * Terminates the CLI and everything it started. Idempotent — the disconnect
 * handler, the hard cap, and the exit handler can all reach it.
 *
 * Ported unchanged from the host implementation that was verified by waiting
 * for an agent's own `sleep 240` to actually exist and then confirming both it
 * and the CLI died.
 */
function killGroup(child) {
  // Already dead. Skipping matters beyond tidiness: once the pid is released
  // the OS may reuse it, and signalling a recycled pid kills something else.
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (typeof child.pid !== "number") return;

  const pid = child.pid;

  try {
    // Negative pid means the whole process group, which is what reaches the
    // bash/rg/node processes the agent's tools started. Requires detached:true
    // at spawn; without it this would signal the bridge's own group.
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    if (error.code !== "ESRCH") console.error("[bridge] SIGTERM failed:", error);
    return;
  }

  // The grace period is not politeness: SIGKILL mid-write truncates the session
  // JSONL, which breaks every future --resume of that conversation.
  const timer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        process.kill(-pid, "SIGKILL");
      }
    } catch {
      // Exited during the grace period. Throwing from a cleanup path would
      // strand the next one.
    }
  }, KILL_GRACE_MS);

  timer.unref();
  child.once("exit", () => clearTimeout(timer));
}

/* -------------------------------------------------------------------------- */
/* Auth status                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Whether the container has its own subscription login.
 *
 * Cached briefly, and only a *positive* result is cached for long: a login that
 * appears mid-run should be noticed without restarting the container, while a
 * working one should not cost a subprocess on every health poll.
 */
let authCache = { value: false, until: 0 };

async function loggedIn() {
  if (Date.now() < authCache.until) return authCache.value;

  const value = await new Promise((resolve) => {
    const probe = spawn("claude", ["auth", "status"], { stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    probe.stdout.on("data", (c) => (out += c));
    probe.on("error", () => resolve(false));
    probe.on("close", () => {
      try {
        resolve(JSON.parse(out).loggedIn === true);
      } catch {
        resolve(false);
      }
    });
    // Never let a wedged probe hold the health endpoint open.
    setTimeout(() => {
      probe.kill("SIGKILL");
      resolve(false);
    }, 5_000).unref();
  });

  authCache = { value, until: Date.now() + (value ? 60_000 : 5_000) };
  return value;
}

/* -------------------------------------------------------------------------- */
/* Interactive login                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Drives `claude auth login` so the sign-in can happen in the web UI instead of
 * requiring a terminal on the host.
 *
 * This works because of a specific property of the CLI's headless flow, checked
 * rather than assumed:
 *
 *   - It does NOT use a loopback callback in this mode. The authorize URL
 *     carries `code=true` and `redirect_uri=platform.claude.com/oauth/code/
 *     callback`, so Anthropic shows the user a code to copy. Nothing has to be
 *     published, proxied, or port-guessed.
 *   - It reads that code from **plain stdin**. No TTY, so no pty dependency.
 *   - An invalid code does not kill the process: it prints "Invalid code" and
 *     re-prompts, so the user can try again against the same running flow.
 *     Whether it also emits a fresh url varies — observed both ways — so the
 *     rejection is detected from the message, never from "a new url appeared".
 *     Waiting for a url is what an earlier version did, and it timed out for
 *     30s on every bad paste.
 *
 * One login at a time, and it is deliberately separate from the turn slot: a
 * login is possible precisely when turns are not.
 */

/** Abandoned logins must not hold a process forever. */
const AUTH_IDLE_MS = 15 * 60_000;

/** How long to wait for the CLI to emit a url, or to accept a code. */
const AUTH_STEP_MS = 30_000;

const AUTH_URL_RE = /https:\/\/\S*oauth\/authorize\?\S+/;

/** How the CLI reports a bad paste. Detected by message, not by side effect. */
const AUTH_INVALID_RE = /invalid code/i;

let auth = null;

function killLogin() {
  if (!auth) return;
  clearTimeout(auth.idleTimer);
  killGroup(auth.child);
  auth = null;
}

/**
 * Starts the flow and resolves with the url the user must visit.
 * Any previous attempt is discarded — a stale one holds a dead PKCE challenge.
 */
async function authStart() {
  killLogin();

  const child = spawn("claude", ["auth", "login", "--claudeai"], {
    cwd: WORK_DIR,
    env: childEnv(),
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
  });

  const state = {
    child,
    url: null,
    onUrl: null,
    onInvalid: null,
    onExit: null,
    idleTimer: setTimeout(killLogin, AUTH_IDLE_MS),
  };
  state.idleTimer.unref();
  auth = state;

  const consume = (chunk) => {
    const textChunk = String(chunk);

    // The url is the user's own sign-in link, but it carries a PKCE state, so
    // it is handed to the caller and never logged. Only a url DIFFERENT from
    // the one already issued counts as news — the CLI reprints its prompt, and
    // re-reporting the same link as "new" would make a retry look like progress.
    const match = textChunk.match(AUTH_URL_RE);
    if (match && match[0] !== state.url && state.onUrl) {
      state.url = match[0];
      const fire = state.onUrl;
      state.onUrl = null;
      fire(match[0]);
    }

    if (AUTH_INVALID_RE.test(textChunk) && state.onInvalid) {
      const fire = state.onInvalid;
      state.onInvalid = null;
      fire();
    }
  };

  child.stdout.on("data", consume);
  child.stderr.on("data", consume);
  child.stdin.on("error", () => {});
  child.on("close", (code) => {
    if (state.onExit) {
      const fire = state.onExit;
      state.onExit = null;
      fire(code);
    }
  });

  const outcome = await nextOutcome(state);
  if (outcome.type !== "url") {
    killLogin();
    throw new Error("The CLI did not produce a sign-in link.");
  }
  return outcome.url;
}

/**
 * Submits a pasted code.
 *
 * Returns {ok:true} once the CLI exits and `auth status` confirms it, or
 * {ok:false, url} with the replacement link when the code was rejected —
 * because the CLI re-prompts with a new challenge rather than exiting.
 */
async function authCode(code) {
  if (!auth) throw new Error("No sign-in is in progress. Start one first.");

  const state = auth;
  state.child.stdin.write(`${code}\n`);

  const outcome = await nextOutcome(state);

  if (outcome.type === "exit") {
    killLogin();
    // The CLI's exit code is not trusted on its own — `auth status` is what the
    // rest of the system actually reads, so it is what gets checked.
    authCache = { value: false, until: 0 };
    const ok = await loggedIn();
    return ok
      ? { ok: true }
      : { ok: false, error: "Sign-in finished but the sandbox is still signed out." };
  }

  // Rejected. The flow is still alive and still prompting, so the login is NOT
  // killed — the user can paste again against the same link.
  if (outcome.type === "invalid") {
    return { ok: false, error: "That code was not accepted. Check you copied all of it, then try again." };
  }

  // A url with no rejection message means the CLI restarted its challenge; the
  // old link is dead, so hand back the replacement.
  if (outcome.type === "url") {
    return { ok: false, error: "The sign-in restarted. Use the new link.", url: outcome.url };
  }

  killLogin();
  return { ok: false, error: "Timed out waiting for the CLI." };
}

function nextOutcome(state) {
  return new Promise((resolve) => {
    let settled = false;
    const once = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    state.onUrl = (url) => once({ type: "url", url });
    state.onInvalid = () => once({ type: "invalid" });
    state.onExit = (code) => once({ type: "exit", code });
    setTimeout(() => once({ type: "timeout" }), AUTH_STEP_MS).unref();
  });
}

/* -------------------------------------------------------------------------- */
/* Concurrency                                                                */
/* -------------------------------------------------------------------------- */

/**
 * One turn at a time, enforced here as well as on the host.
 *
 * Not redundant: this is a separate process reachable independently of the Next
 * server, and the reason for the limit is a property of the CLI rather than of
 * the caller. Two overlapping --resume runs append to one JSONL transcript,
 * forking its parentUuid chain, and a 419 KB record is not one atomic write(2).
 * It also removes the concurrent OAuth-refresh race on .credentials.json.
 */
let live = null;

/* -------------------------------------------------------------------------- */
/* HTTP                                                                       */
/* -------------------------------------------------------------------------- */

function authorized(req) {
  if (!TOKEN) return false;
  const given = req.headers["x-bridge-token"];
  if (typeof given !== "string") return false;

  const a = Buffer.from(given);
  const b = Buffer.from(TOKEN);
  // timingSafeEqual throws on a length mismatch, which would itself leak the
  // length, so compare lengths first and always run the comparison.
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const server = createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    // Deliberately unauthenticated, and deliberately says almost nothing
    // beyond this: a health endpoint that leaks configuration is a gift.
    //
    // `loggedIn` earns its place because it is the single most likely first-run
    // failure. Without it, an unauthenticated sandbox looks identical to a
    // broken one — the CLI exits instantly and the user gets "the agent stopped
    // without finishing", which points nowhere near `claude auth login`.
    json(res, 200, { ok: true, busy: live !== null, loggedIn: await loggedIn() });
    return;
  }

  if (!authorized(req)) {
    json(res, 401, { error: "Bad or missing bridge token." });
    return;
  }

  // Sign-in, driven from the web UI. Same token as everything else: binding the
  // sandbox to an Anthropic account is at least as consequential as running a
  // turn on it, so it is not a lesser-privileged operation.
  if (req.method === "POST" && req.url?.startsWith("/auth/")) {
    let body = {};
    try {
      const raw = await readBody(req);
      if (raw) body = JSON.parse(raw);
    } catch {
      json(res, 400, { error: "Malformed request body." });
      return;
    }

    try {
      if (req.url === "/auth/start") {
        json(res, 200, { url: await authStart() });
      } else if (req.url === "/auth/code") {
        const code = typeof body.code === "string" ? body.code.trim() : "";
        if (!code) {
          json(res, 400, { error: "A code is required." });
          return;
        }
        // The code is never logged: it is a live one-time OAuth credential.
        json(res, 200, await authCode(code));
      } else if (req.url === "/auth/cancel") {
        killLogin();
        json(res, 200, { ok: true });
      } else {
        json(res, 404, { error: "Not found." });
      }
    } catch (cause) {
      console.error("[bridge] auth failed:", cause.message);
      json(res, 500, { error: cause.message });
    }
    return;
  }

  if (req.method !== "POST" || req.url !== "/turn") {
    json(res, 404, { error: "Not found." });
    return;
  }

  if (live !== null) {
    json(res, 409, { error: "A turn is already running." });
    return;
  }

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    json(res, 400, { error: "Malformed request body." });
    return;
  }

  const { prompt, sessionId, resume } = body ?? {};
  if (typeof prompt !== "string" || prompt.length === 0) {
    json(res, 400, { error: "prompt is required." });
    return;
  }
  if (typeof sessionId !== "string" || !/^[0-9a-fA-F-]{36}$/.test(sessionId)) {
    // It becomes an argv value and a path segment under ~/.claude/projects.
    json(res, 400, { error: "sessionId must be a uuid." });
    return;
  }

  runTurn(req, res, { prompt, sessionId, resume: resume === true });
});

function runTurn(req, res, { prompt, sessionId, resume }) {
  let child;
  try {
    child = spawn("claude", cliArgs({ sessionId, resume }), {
      cwd: WORK_DIR,
      env: childEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so killGroup() reaches the tools it starts.
      detached: true,
    });
  } catch (cause) {
    console.error("[bridge] spawn failed:", cause);
    json(res, 500, { error: "Could not start the Claude CLI." });
    return;
  }

  live = child;

  res.writeHead(200, {
    "Content-Type": "application/x-ndjson; charset=utf-8",
    "Cache-Control": "no-cache, no-store, no-transform",
    "X-Content-Type-Options": "nosniff",
  });
  // Per-token writes are the product here; Nagle would coalesce them into
  // whatever the kernel felt like sending.
  res.socket?.setNoDelay(true);

  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(hardCap);
    killGroup(child);
    if (live === child) live = null;
    res.end();
  };

  const hardCap = setTimeout(() => {
    console.error(`[bridge] hard cap reached for session ${sessionId}`);
    finish();
  }, HARD_CAP_MS);
  hardCap.unref();

  /**
   * The disconnect path, and the reason this whole architecture works. When the
   * host aborts its fetch the socket closes, this fires, and the group dies —
   * the same chain that `docker exec` cannot provide.
   */
  res.on("close", () => {
    if (!finished) console.log(`[bridge] client gone, killing ${sessionId}`);
    finish();
  });

  // Raw passthrough. No setEncoding and no string handling at all: this is a
  // byte pipe, and decoding here would risk splitting a multi-byte codepoint
  // that the host's decoder handles correctly anyway.
  child.stdout.on("data", (chunk) => {
    if (finished) return;
    if (!res.write(chunk)) {
      // Consumer is slower than the CLI. Pausing turns the host's socket
      // backpressure into pipe backpressure instead of buffering the turn here.
      child.stdout.pause();
      res.once("drain", () => child.stdout.resume());
    }
  });

  // stderr must always have a consumer: an unread pipe fills at 64 KB and the
  // child then blocks forever in write(2), which presents as a hang. It is
  // never mixed into the response — one CLI warning line would corrupt the
  // NDJSON stream the host is parsing.
  child.stderr.on("data", (chunk) => {
    process.stderr.write(`[claude:${sessionId.slice(0, 8)}] ${chunk}`);
  });

  child.on("error", (cause) => {
    console.error("[bridge] child error:", cause);
    finish();
  });

  // 'close', not 'exit': exit can fire before stdout has been fully read.
  child.on("close", (code) => {
    console.log(`[bridge] turn ${sessionId.slice(0, 8)} exited code=${code}`);
    finish();
  });

  child.stdin.on("error", (error) => {
    // EPIPE means the child exited before reading the prompt; its own exit is
    // the real signal and an unhandled stream error would take the bridge down.
    if (error.code !== "EPIPE") console.error("[bridge] stdin error:", error);
  });

  // Closing stdin is not optional: with --print the CLI reads the prompt to
  // EOF, so an open pipe leaves it waiting forever with no output.
  child.stdin.end(prompt, "utf8");
}

/** Kill any live turn on shutdown rather than orphaning it in the container. */
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    if (live) killGroup(live);
    process.exit(0);
  });
}

if (!TOKEN) {
  console.error(
    "[bridge] BRIDGE_TOKEN is not set. Every request will be refused — " +
      "an unauthenticated endpoint that spawns an agent is not a usable default.",
  );
}

server.listen(PORT, HOST, async () => {
  console.log(`[bridge] listening on ${HOST}:${PORT} cwd=${WORK_DIR} repo=${REPO_DIR}`);
  console.log(`[bridge] mcp servers: ${Object.keys(mcpServers()).join(", ") || "(none)"}`);

  // Said at boot as well as on /health, because this is the one piece of state
  // that makes every turn fail instantly and says nothing useful when it does.
  if (await loggedIn()) {
    console.log("[bridge] claude auth: logged in");
  } else {
    console.error(
      "[bridge] claude auth: NOT logged in — run `npm run sandbox:login` on the host. " +
        "Turns will fail until then.",
    );
  }
});
