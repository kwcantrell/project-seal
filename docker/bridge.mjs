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
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, unlinkSync } from "node:fs";

import { mcpServers } from "./mcp/servers.mjs";
import { agentDefinitions, AGENT_NAMES, PLUGIN_DIR } from "./agents.mjs";
import { createDesignRuntime } from "./dev-runner.mjs";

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
 *
 * **Only the digest is kept.** The agent runs as the same uid as this process,
 * so it can read `/proc/<pid>/environ` and `/proc/<pid>/mem` — stripping the
 * variable from the *child's* environment was not enough, and the plaintext was
 * demonstrably recoverable from here. A digest is not a bearer credential: it
 * cannot be replayed against this endpoint, because what arrives on the wire is
 * hashed before it is compared.
 */
const TOKEN_HASH = readTokenHash();

function readTokenHash() {
  // The normal path. `entrypoint.sh` hashes the token and drops the plaintext
  // before exec'ing this process, so the plaintext is never in our environment
  // and therefore never in /proc/self/environ.
  const provided = process.env.BRIDGE_TOKEN_SHA256?.trim();
  if (provided) {
    if (!/^[0-9a-f]{64}$/i.test(provided)) {
      console.error("[bridge] BRIDGE_TOKEN_SHA256 is not a sha256 hex digest.");
      return null;
    }
    return Buffer.from(provided, "hex");
  }

  // Fallback for running this file directly, outside the entrypoint. Deleting
  // afterwards keeps it out of any child's environment, but NOT out of
  // /proc/self/environ: that reflects the block set at execve, and unsetenv
  // does not rewrite it. Which is exactly why the entrypoint path above exists.
  const plaintext = process.env.BRIDGE_TOKEN;
  delete process.env.BRIDGE_TOKEN;
  if (!plaintext) return null;

  console.warn(
    "[bridge] started with a plaintext BRIDGE_TOKEN; it is readable from " +
      "/proc/self/environ by anything running as this uid. Prefer entrypoint.sh.",
  );
  return createHash("sha256").update(plaintext).digest();
}

/**
 * The agent's profiling channel: a UNIX SOCKET carrying `/design/inspect*` and
 * nothing else, behind its own per-boot credential.
 *
 * WHY A SOCKET AND NOT THE TCP PORT. entrypoint.sh drops agent-uid traffic to
 * BRIDGE_PORT outright — "stop the agent reaching the bridge itself" — so the
 * obvious implementation simply does not work, and the fix is emphatically not
 * to punch a hole in that rule. A unix socket is not routed and iptables does
 * not govern it, so the egress filter is left exactly as it was. (Found by
 * running a turn: the tools connected, and every call returned `fetch failed`.)
 *
 * WHY NOT REUSE THE BRIDGE TOKEN. mcp/inspect.mjs calls back in here so its
 * probes share the drawer's queue and its results. Handing it BRIDGE_TOKEN to
 * do that would undo what PRIVATE_VARS exists for: that token starts TURNS,
 * bypassing the host's mutex and its allowlist, and it was a verified leak
 * before it was stripped.
 *
 * WHAT THIS IS NOT. It is not a boundary. The agent runs as this uid, and it
 * can run `agent-browser` from its own shell regardless — profiling was never a
 * capability being withheld. What this buys is that the credential we
 * deliberately PUT IN THE MODEL'S TOOL CONFIG authorizes profiling and not
 * turn-spawning, and that probes from both sides land in one queue. Same
 * blast-radius reasoning as CODE_SERVER_PASSWORD.
 */
const INSPECT_TOKEN = randomBytes(32).toString("hex");
const INSPECT_TOKEN_HASH = createHash("sha256").update(INSPECT_TOKEN).digest();

/**
 * Container-local and deliberately not in a volume: a stale socket file
 * outliving its process is a confusing failure, and /tmp is emptied by a
 * restart where /home/agent is not.
 */
const INSPECT_SOCKET = process.env.BRIDGE_INSPECT_SOCKET ?? "/tmp/seal-inspect.sock";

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

/**
 * Variables that silently switch off everything this file configures.
 *
 * `--safe-mode` (or `CLAUDE_CODE_SAFE_MODE=1`) disables plugins *and*
 * user-supplied agents — the CLI's own words are "--agents: ignored in safe
 * mode". Inherited, it would leave the specialist and its skills quietly absent
 * while every surface still said they were there. Same class of failure as the
 * billing vars above: invisible in the output.
 */
const CUSTOMIZATION_KILL_VARS = ["CLAUDE_CODE_SAFE_MODE"];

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
function cliArgs({ sessionId, resume, agent = null }) {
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

  // Evaluated per turn, which is what lets the answer change: a dev server that
  // has since restarted may now expose /_next/mcp, or no longer.
  const servers = mcpServers({
    nextMcpUrl: design?.nextMcpUrl() ?? null,
    inspectToken: INSPECT_TOKEN,
    inspectSocket: INSPECT_SOCKET,
  });
  if (Object.keys(servers).length > 0) {
    args.push("--mcp-config", JSON.stringify({ mcpServers: servers }));
  }

  // Always, even with no servers: it stops the CLI merging any user- or
  // project-level MCP config it finds inside the container. What this agent can
  // reach should be decided in docker/mcp/servers.mjs and nowhere else.
  args.push("--strict-mcp-config");

  // Evaluated per turn for the same reason the servers are: the specialist's
  // prompt says whether Next's own MCP tools are there, and that answer changes
  // when a dev server restarts.
  const agents = agentDefinitions({ nextMcpUrl: design?.nextMcpUrl() ?? null });
  if (Object.keys(agents).length > 0) {
    args.push("--agents", JSON.stringify(agents));

    // The skills the specialist reads. A plugin directory the image owns, loaded
    // for this session only — never discovered from the working copy, which is
    // the user's repo and is emptied by every clone. Same posture as
    // --strict-mcp-config: what the agent knows is decided in docker/, not by
    // whatever happens to be checked out.
    args.push("--plugin-dir", PLUGIN_DIR);
  }

  // Only when the turn asked for one AND the definition actually exists. The
  // second half is not belt-and-braces: an unresolvable name is swallowed
  // silently here, because the CLI errors on one only outside stream-json and
  // outside --resume, and this process is always both. See agents.mjs.
  if (agent && agents[agent]) args.push("--agent", agent);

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
const PRIVATE_VARS = [
  "BRIDGE_TOKEN",
  "BRIDGE_PORT",
  "BRIDGE_BIND",
  // The code-server login. Blast-radius reduction rather than a boundary: the
  // agent shares a uid with this process and could read /proc/<pid>/environ if
  // it went looking (BRIDGE_TOKEN is the one variable that gets the digest
  // treatment for exactly that reason). What this does buy is that the CLONED
  // REPO's own code — its dev server, its postinstall scripts — is not simply
  // handed the credential in its environment. code-server itself receives the
  // password explicitly as PASSWORD, so stripping it here costs nothing.
  "CODE_SERVER_PASSWORD",
];

function childEnv() {
  const env = { ...process.env };
  for (const name of BILLING_HIJACK_VARS) delete env[name];
  for (const name of CUSTOMIZATION_KILL_VARS) delete env[name];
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
/* Design mode                                                                */
/* -------------------------------------------------------------------------- */

/**
 * The /dashboard/design runtime: repo clone, dev server, log buffer, the
 * published-port forwarders and the agent-browser dashboard proxy. Null unless
 * compose.design.yml is layered — in chat mode none of its ports are
 * published and none of its endpoints exist.
 */
const design =
  process.env.ENABLE_DESIGN === "1"
    ? createDesignRuntime({
        // In design mode BRIDGE_WORK_DIR is /workspace/app: the clone target
        // and the CLI's cwd are the same directory by construction.
        appDir: WORK_DIR,
        devPort: Number(process.env.DEV_APP_PORT ?? 4872),
        devProxyPort: Number(process.env.DEV_PROXY_PORT ?? 4873),
        dashPort: Number(process.env.AGENT_BROWSER_DASHBOARD_PORT ?? 4848),
        dashProxyPort: Number(process.env.DASHBOARD_PROXY_PORT ?? 4849),
        code: {
          // Opt-in separately from design mode: the binary is ~750MB and is
          // installed into the agent-home volume by `npm run sandbox:code-install`,
          // so defaulting it on would give most people a tab that only ever
          // says "not installed".
          enabled: process.env.ENABLE_CODE_SERVER === "1",
          port: Number(process.env.CODE_SERVER_PORT ?? 4874),
          // Optional. Unset means one is generated at boot and reported
          // through /code/status — authenticated either way, never open.
          password: process.env.CODE_SERVER_PASSWORD,
          // Bare host:port, comma-separated. code-server 403s a websocket
          // whose Origin does not match its own host, and the workbench IS a
          // websocket, so the dashboard's origin has to be named here or the
          // Code tab renders an empty editor shell.
          trustedOrigins: (process.env.CODE_SERVER_TRUSTED_ORIGINS ?? "")
            .split(",")
            .map((origin) => origin.trim())
            .filter(Boolean),
          binary: process.env.CODE_SERVER_BIN,
        },
        childEnv,
        killGroup,
      })
    : null;

/**
 * Routes for the design runtime, reached only with a valid bridge token —
 * same trust level as /turn, because devStart runs the working copy's own dev
 * server and repoClone/repoCreate rewrite the agent's cwd.
 */
async function handleDesign(req, res) {
  const url = new URL(req.url, "http://bridge");

  // What the design page actually polls: both state machines, one hop.
  if (req.method === "GET" && url.pathname === "/design/status") {
    json(res, 200, await design.status());
    return;
  }
  if (req.method === "GET" && url.pathname === "/repo/status") {
    json(res, 200, await design.repoStatus());
    return;
  }
  if (req.method === "GET" && url.pathname === "/dev/status") {
    json(res, 200, design.devStatus());
    return;
  }
  if (req.method === "GET" && url.pathname === "/dev/logs") {
    json(res, 200, design.logsAfter(Number(url.searchParams.get("after") ?? 0)));
    return;
  }
  // Carries the code-server password, which is why it is a separate endpoint
  // rather than a field on the status everything polls.
  if (req.method === "GET" && url.pathname === "/code/status") {
    json(res, 200, design.codeStatus());
    return;
  }
  // The full profiling state — last result per probe, saved flows, whether the
  // React hook is attached. Separate from /design/status because a render
  // profile is tens of kilobytes of report text and that one is polled every
  // couple of seconds; this is fetched only while the drawer is open.
  if (req.method === "GET" && url.pathname === "/design/inspect") {
    json(res, 200, design.inspectStatus());
    return;
  }

  if (req.method !== "POST") {
    json(res, 404, { error: "Not found." });
    return;
  }

  let body = {};
  try {
    const raw = await readBody(req);
    if (raw) body = JSON.parse(raw);
  } catch {
    json(res, 400, { error: "Malformed request body." });
    return;
  }

  try {
    if (url.pathname === "/repo/clone" || url.pathname === "/repo/create") {
      // Replacing the working copy under a live agent's feet is not a state
      // anyone can reason about afterwards. Both endpoints replace it.
      const creating = url.pathname === "/repo/create";
      if (live !== null) {
        json(res, 409, {
          error: `A turn is running. Stop it before ${creating ? "creating a new app" : "cloning"}.`,
        });
        return;
      }
      json(res, 200, await (creating ? design.repoCreate(body) : design.repoClone(body)));
    } else if (url.pathname === "/dev/start") {
      json(res, 200, design.devStart());
    } else if (url.pathname === "/dev/stop") {
      json(res, 200, await design.devStop());
    } else if (url.pathname === "/code/start") {
      // Recovery path, and the reason it exists: the binary is installed into
      // a volume while the container is already running, so "install it, then
      // press Start" must work without a restart.
      //
      // Refused mid-clone for the same reason doClone stops the editor: the
      // working copy is the editor's cwd and opened folder, and starting one
      // onto a directory being emptied is the exact race that stop exists to
      // prevent. Without this, pressing Start during a replace reintroduced
      // it — and the clone's own restore then did nothing, because start() is
      // idempotent and would see the editor already coming up.
      const busy = design.turnBlockReason();
      if (busy) {
        json(res, 409, { error: busy });
        return;
      }
      json(res, 200, design.codeStart());
    } else if (url.pathname === "/design/inspect") {
      // One probe. Deliberately NOT gated on `live` — profiling a page while the
      // agent is mid-turn is the normal case, and the runner's single slot is
      // what keeps two probes out of one browser session.
      json(res, 200, await design.inspectRun(body.probe, body.input ?? {}));
    } else if (url.pathname === "/design/inspect/flow") {
      // Either an ad-hoc flow or a saved one by name.
      json(
        res,
        200,
        typeof body.run === "string"
          ? await design.inspectRunSaved(body.run)
          : await design.inspectFlow({
              steps: body.steps,
              save: typeof body.save === "string" ? body.save : null,
              description: typeof body.description === "string" ? body.description : "",
            }),
      );
    } else if (url.pathname === "/design/inspect/reopen") {
      json(res, 200, await design.inspectReopen());
    } else if (url.pathname === "/design/inspect/flows") {
      json(
        res,
        200,
        typeof body.delete === "string"
          ? design.deleteFlow(body.delete)
          : { saved: design.saveFlow(body.save ?? {}) },
      );
    } else if (url.pathname === "/code/stop") {
      // Awaited: it resolves when the process is actually gone, which is what
      // makes a stop-then-start from the route safe to sequence.
      json(res, 200, await design.codeStop());
    } else {
      json(res, 404, { error: "Not found." });
    }
  } catch (cause) {
    const status = Number.isInteger(cause.status) ? cause.status : 500;
    if (status >= 500) console.error("[bridge] design request failed:", cause);
    json(res, status, { error: cause.message, ...(cause.requiresReplace ? { requiresReplace: true } : {}) });
  }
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
 *
 * A sign-in already in progress is **resumed, not restarted**. Killing it
 * unconditionally meant anyone who could reach this endpoint could destroy
 * someone else's half-finished sign-in — including by simply opening the chat
 * page in a second tab, which reissues a link whose PKCE challenge no longer
 * matches the code the first tab is waiting to receive.
 *
 * A flow that never produced a link is still discarded: there is nothing to
 * resume, and a stale one holds a dead challenge.
 */
async function authStart() {
  if (auth?.url) return auth.url;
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

  // The code goes onto the CLI's stdin, where a newline ends one answer and
  // begins the next. Anything with whitespace in it is not an OAuth code, and
  // accepting one would let a caller feed extra lines to whatever the CLI
  // prompts for after this.
  if (/\s/.test(code)) {
    return { ok: false, error: "That does not look like a code. Paste just the code." };
  }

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

/**
 * Placeholder held between claiming the slot and having a child to put in it.
 *
 * A distinct value rather than a truthy flag so the shutdown path and
 * `finish()` can tell "a turn is starting" from "a turn is running" — signalling
 * a placeholder would throw, and treating it as a child would clear the slot out
 * from under the real one.
 */
const PENDING = Symbol("pending turn");

/** Real uuids only. The old `[0-9a-fA-F-]{36}` accepted 36 hyphens. */
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/* -------------------------------------------------------------------------- */
/* HTTP                                                                       */
/* -------------------------------------------------------------------------- */

function authorized(req) {
  if (!TOKEN_HASH) return false;
  const given = req.headers["x-bridge-token"];
  if (typeof given !== "string") return false;

  // Hashing both sides makes them the same fixed length, so the comparison is
  // genuinely constant-time with no early return on length — the previous
  // version returned early on a mismatch, which leaked exactly the length its
  // own comment said it was avoiding.
  return timingSafeEqual(createHash("sha256").update(given).digest(), TOKEN_HASH);
}

/**
 * The profiling-only credential. Same constant-time shape as authorized() —
 * both sides hashed to a fixed length, no early return.
 */
function authorizedForInspect(req) {
  const given = req.headers["x-inspect-token"];
  if (typeof given !== "string") return false;
  return timingSafeEqual(createHash("sha256").update(given).digest(), INSPECT_TOKEN_HASH);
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
    // Liveness is safe to give anyone: it is what the compose healthcheck reads
    // and it says nothing a port scan would not. State is not — `loggedIn`
    // costs a `claude auth status` subprocess, so an anonymous caller could
    // otherwise force one every few seconds, and `busy` tells anything watching
    // exactly when a turn is in flight.
    if (!authorized(req)) {
      json(res, 200, { ok: true });
      return;
    }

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

  // Design mode: repo + dev-server management. Deliberately outside the turn
  // slot — a running dev server must never block a turn, and status polls
  // must never contend with one.
  if (
    design &&
    (req.url?.startsWith("/repo/") ||
      req.url?.startsWith("/dev/") ||
      req.url?.startsWith("/code/") ||
      req.url?.startsWith("/design/"))
  ) {
    handleDesign(req, res);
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

  // The one design-mode condition that DOES block a turn: the working copy —
  // which is also the CLI's cwd — is mid-replacement.
  const turnBlock = design?.turnBlockReason();
  if (turnBlock) {
    json(res, 409, { error: turnBlock });
    return;
  }

  /**
   * Claim the slot **synchronously**, before the first `await`.
   *
   * Reading the body yields to the event loop, so two requests arriving
   * together both used to pass the check above and both spawn a CLI — verified,
   * not theorised. Two overlapping `--resume` runs interleave writes into one
   * JSONL transcript and race the OAuth refresh, which is why concurrency here
   * is a correctness requirement rather than a resource policy.
   *
   * Every early return below must release this, or the bridge wedges at 409
   * until it restarts.
   */
  live = PENDING;

  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    live = null;
    json(res, 400, { error: "Malformed request body." });
    return;
  }

  const { prompt, sessionId, resume, agent } = body ?? {};
  if (typeof prompt !== "string" || prompt.length === 0) {
    live = null;
    json(res, 400, { error: "prompt is required." });
    return;
  }
  if (typeof sessionId !== "string" || !UUID_RE.test(sessionId)) {
    // It becomes an argv value and a path segment under ~/.claude/projects.
    live = null;
    json(res, 400, { error: "sessionId must be a uuid." });
    return;
  }

  /**
   * The one thing the host may say about argv, and it is checked here rather
   * than trusted. Refusing loudly is the whole point: the CLI would accept an
   * unknown `--agent` in this configuration and run an ordinary turn, so a typo
   * that reached it would produce a specialist turn that never happened. See
   * the trap documented in agents.mjs.
   */
  let requestedAgent = null;
  if (agent !== undefined && agent !== null && agent !== "default") {
    if (typeof agent !== "string" || !AGENT_NAMES.includes(agent)) {
      live = null;
      json(res, 400, { error: `Unknown agent. Available: ${AGENT_NAMES.join(", ") || "(none)"}` });
      return;
    }
    if (process.env.ENABLE_DESIGN !== "1") {
      live = null;
      json(res, 400, { error: "Specialist agents need design mode." });
      return;
    }
    requestedAgent = agent;
  }

  runTurn(req, res, { prompt, sessionId, resume: resume === true, agent: requestedAgent });
});

function runTurn(req, res, { prompt, sessionId, resume, agent = null }) {
  let child;
  try {
    child = spawn("claude", cliArgs({ sessionId, resume, agent }), {
      cwd: WORK_DIR,
      env: childEnv(),
      stdio: ["pipe", "pipe", "pipe"],
      // Its own process group, so killGroup() reaches the tools it starts.
      detached: true,
    });
  } catch (cause) {
    console.error("[bridge] spawn failed:", cause);
    // Release the claim made before the body was read, or nothing runs again.
    live = null;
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
    console.log(
      `[bridge] turn ${sessionId.slice(0, 8)} agent=${agent ?? "default"} exited code=${code}`,
    );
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

/**
 * The agent's profiling channel (see INSPECT_SOCKET).
 *
 * A separate server rather than a second address on the main one, because the
 * two must not answer the same things: this one serves `/design/inspect*` and
 * refuses everything else BEFORE dispatch, so there is no path from it to
 * /turn, /repo/* or /code/status even if handleDesign grows a route later.
 */
const inspectServer =
  design === null
    ? null
    : createServer((req, res) => {
        if (!authorizedForInspect(req)) {
          json(res, 401, { error: "Bad or missing inspect token." });
          return;
        }
        if (!req.url?.startsWith("/design/inspect")) {
          json(res, 404, { error: "Only the profiling endpoints are served here." });
          return;
        }
        handleDesign(req, res);
      });

function removeInspectSocket() {
  try {
    unlinkSync(INSPECT_SOCKET);
  } catch {
    // Absent is the expected case on a clean boot.
  }
}

/** Kill any live turn on shutdown rather than orphaning it in the container. */
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    // A turn that has claimed the slot but not yet spawned has no process to
    // signal, and killGroup would throw on the placeholder.
    if (live && live !== PENDING) killGroup(live);
    design?.shutdown();
    inspectServer?.close();
    removeInspectSocket();
    process.exit(0);
  });
}

if (!TOKEN_HASH) {
  console.error(
    "[bridge] BRIDGE_TOKEN is not set. Every request will be refused — " +
      "an unauthenticated endpoint that spawns an agent is not a usable default.",
  );
}

server.listen(PORT, HOST, async () => {
  console.log(`[bridge] listening on ${HOST}:${PORT} cwd=${WORK_DIR} repo=${REPO_DIR}`);
  // The same arguments cliArgs() passes, so this line says what a turn would
  // actually get. next-devtools is deliberately absent here even in design
  // mode: it depends on a dev server that has not started yet, and is decided
  // per turn.
  const bootServers = mcpServers({ inspectToken: INSPECT_TOKEN, inspectSocket: INSPECT_SOCKET });
  console.log(`[bridge] mcp servers: ${Object.keys(bootServers).join(", ") || "(none)"}`);

  // Worth saying out loud: safe mode would drop both of these silently, and so
  // would a plugin directory that failed to copy into the image.
  const bootAgents = Object.keys(agentDefinitions());
  console.log(
    bootAgents.length > 0
      ? `[bridge] agents: ${bootAgents.join(", ")} (skills from ${PLUGIN_DIR})`
      : "[bridge] agents: (none)",
  );

  if (inspectServer) {
    // A socket file left by a previous process would make bind fail with
    // EADDRINUSE while nothing is listening on it.
    removeInspectSocket();
    inspectServer.listen(INSPECT_SOCKET, () => {
      // Same uid as the agent, so this is hygiene rather than a boundary — but
      // the default (0777 minus umask) is wider than anything here needs.
      chmodSync(INSPECT_SOCKET, 0o600);
      console.log(`[bridge] profiling socket on ${INSPECT_SOCKET} (/design/inspect only)`);
    });
    inspectServer.on("error", (cause) => {
      console.error("[bridge] profiling socket unavailable:", cause.message);
    });
  }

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
