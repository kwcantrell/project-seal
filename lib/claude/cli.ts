import "server-only";

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";

import { CLAUDE_BIN, HOME_DIR, WORKSPACE_DIR } from "@/lib/claude/config";

/**
 * Spawns the Claude CLI and kills it cleanly.
 *
 * This is the most dangerous file in the repository, and it is worth being
 * blunt about why: the child runs with `--permission-mode bypassPermissions`,
 * which means whatever text reaches its stdin can read, write, and execute
 * anything the server's uid can. That was a deliberate choice, not an
 * oversight.
 *
 * Be equally blunt about what the measures below do and do not do. **None of
 * them contains the agent** — verified, not assumed: a live turn asked to read
 * `../project-seal/.env.local` read it and quoted the contents back. Anyone who
 * gets past the allowlist has a shell. What these do is make the *ordinary*
 * case well-behaved and the failure modes debuggable:
 *
 *   - `cwd` is a workspace outside this repo, so relative paths and globs land
 *     somewhere harmless by default. Blast radius, not a boundary.
 *   - The child's environment is an allowlist, never `process.env` — this one
 *     is real, and it is what keeps the subscription from being bypassed.
 *   - The child gets its own process group, so killing it kills the tools it
 *     started rather than orphaning them. Also real, also verified.
 *   - The prompt travels on stdin, never argv.
 *
 * The check that decides *who* reaches this is the allowlist in `config.ts`,
 * enforced by the route handler. It is the only boundary there is. Nothing here
 * re-checks it; nothing here should be reachable without it.
 */

/**
 * Variables whose mere presence in the child's environment silently moves
 * billing off the Max subscription and onto per-token API charges — or points
 * the CLI at a different backend entirely.
 *
 * The allowlist below already excludes them. This list exists because the
 * failure is silent and expensive: nothing in the output changes, the turn
 * succeeds, and the bill arrives later. `assertNoBillingHijack` is the loud
 * second check.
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
] as const;

/**
 * The child's entire environment.
 *
 * Built fresh rather than reusing `CHILD_ENV` from `lib/scripts.ts`. That one
 * falls back to `HOME: "/tmp"`, which is exactly the value verified to produce
 * `loggedIn: false` — it would convert an unset variable into a silent auth
 * failure. `config.ts` refuses to run without a real HOME instead.
 *
 * Next loads `.env.local` into `process.env`, so this allowlist is not defense
 * against a hostile operator; it is defense against the ordinary day someone
 * adds `ANTHROPIC_API_KEY` for an unrelated script and quietly changes how this
 * feature is billed. Add variables here deliberately.
 */
export function claudeChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    // Where the CLI finds ~/.claude/.credentials.json — i.e. the subscription.
    HOME: HOME_DIR,

    // Must contain the CLI's own directory: it re-execs its versioned binary
    // and shells out for tools. The /usr/local/bin:/usr/bin:/bin fallback used
    // in lib/scripts.ts does not include ~/.local/bin, so it is not reusable.
    PATH: [path.dirname(CLAUDE_BIN), process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"].join(
      ":",
    ),

    LANG: process.env.LANG ?? "C.UTF-8",
    TZ: process.env.TZ ?? "UTC",

    // Next augments ProcessEnv to require this.
    NODE_ENV: process.env.NODE_ENV,
  };

  assertNoBillingHijack(env);
  return env;
}

function assertNoBillingHijack(env: NodeJS.ProcessEnv): void {
  const leaked = BILLING_HIJACK_VARS.filter((name) => env[name] !== undefined);
  if (leaked.length > 0) {
    // Names only, never values — these are credentials.
    throw new Error(
      `Refusing to spawn: ${leaked.join(", ")} present in the child environment. ` +
        "The chat feature must use subscription auth; these would switch it to API billing.",
    );
  }
}

export type SpawnOptions = {
  /** Fresh uuid on the first turn of a conversation. */
  sessionId: string;
  /** True once a turn has actually succeeded against this session id. */
  resume: boolean;
};

/**
 * The exact argv, kept in one place so the verification steps can run it
 * outside the app and compare like for like.
 *
 * `--include-partial-messages` is what makes the chat feel live: without it the
 * CLI emits only whole assistant messages and the UI would sit blank for the
 * length of a response. `--verbose` is a hard requirement of `-p` combined with
 * `stream-json`, not a debugging aid.
 *
 * The prompt is deliberately absent — it goes on stdin. Linux caps a single
 * argument at 128 KiB (`MAX_ARG_STRLEN`), so a pasted stack trace would fail
 * with a bare `E2BIG`, and argv is world-readable through `/proc/<pid>/cmdline`
 * for the life of the process.
 */
export function buildArgv({ sessionId, resume }: SpawnOptions): string[] {
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-mode",
    "bypassPermissions",
    // Both flags take the same uuid. --session-id creates the transcript;
    // --resume continues it, and errors if it was never written.
    ...(resume ? ["--resume", sessionId] : ["--session-id", sessionId]),
  ];
}

export function spawnClaude(options: SpawnOptions): ChildProcessWithoutNullStreams {
  return spawn(CLAUDE_BIN, buildArgv(options), {
    cwd: WORKSPACE_DIR,
    env: claudeChildEnv(),
    stdio: ["pipe", "pipe", "pipe"],

    // The child leads its own process group, which is the only reason
    // killGroup() below can reach the bash/rg/node processes its tools start.
    // Without it those survive as orphans holding CPU and file handles.
    detached: true,

    windowsHide: true,
  });

  // Note the absence of a `signal:` option. Node's implementation of it calls
  // child.kill(), which signals the direct child only — precisely the orphaning
  // this file exists to avoid. Aborts route through killGroup() instead.
}

/**
 * Writes the prompt and closes stdin.
 *
 * Closing is not optional. With `-p` the CLI reads the prompt to EOF, so an
 * open pipe leaves it waiting forever and the turn presents as a hang with no
 * output — indistinguishable from a slow model.
 */
export function writePrompt(
  child: ChildProcessWithoutNullStreams,
  prompt: string,
): void {
  child.stdin.on("error", (error: NodeJS.ErrnoException) => {
    // EPIPE here means the child exited before reading — its own exit is the
    // real signal, and an unhandled 'error' on a stream would take the server
    // down with it.
    if (error.code !== "EPIPE") console.error("[chat] stdin error:", error);
  });

  child.stdin.end(prompt, "utf8");
}

export const KILL_GRACE_MS = 3_000;

/**
 * Terminates the child and everything it started. Idempotent — the abort
 * signal, the stream's cancel(), and both watchdog timers all call it, often
 * within the same tick.
 */
export function killGroup(child: ChildProcessWithoutNullStreams): void {
  // Already dead. Skipping matters beyond tidiness: once the pid is released
  // the OS may reuse it, and signalling a recycled pid kills an unrelated
  // process.
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (typeof child.pid !== "number") return;

  const pid = child.pid;

  try {
    // Negative pid means "the process group". This requires detached: true —
    // and note that without it, the group would be the *server's* group and
    // this line would kill Next itself.
    process.kill(-pid, "SIGTERM");
  } catch (error) {
    // ESRCH is the expected race: the child exited between the guard and here.
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      console.error("[chat] SIGTERM failed:", error);
    }
    return;
  }

  // The grace period is not politeness. SIGKILL mid-write truncates the session
  // JSONL, and a truncated transcript breaks every future --resume of that
  // conversation.
  const timer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) {
        process.kill(-pid, "SIGKILL");
      }
    } catch {
      // Exited on its own during the grace period. Nothing to do — and throwing
      // from a cleanup path would strand the next one.
    }
  }, KILL_GRACE_MS);

  // unref so a pending kill timer cannot hold the event loop open.
  timer.unref();
  child.once("exit", () => clearTimeout(timer));
}
