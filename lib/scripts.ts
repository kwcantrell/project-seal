import "server-only";

import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Runs shell scripts from `scripts/` on behalf of a Server Action.
 *
 * `server-only` is not decoration here. A Server Action is a public POST
 * endpoint, so this module is one import mistake away from being the most
 * dangerous code in the app; the guard turns "accidentally imported into a
 * Client Component" from a shipped bundle into a build error.
 *
 * Three rules hold the safety of this file together:
 *
 *   1. The client names a script by ID, never by path. Anything path-shaped from
 *      a request — even one that looks sanitized — eventually resolves to
 *      `../../something`. The registry below is the only set of runnable files.
 *   2. No shell. `execFile` spawns the interpreter directly with an argv array,
 *      so nothing in an argument is ever parsed as syntax. `exec()` builds a
 *      command string and hands it to /bin/sh, which is how a filename with a
 *      `;` in it becomes remote code execution.
 *   3. Every run is bounded — wall clock, output size, and environment.
 */

export const SCRIPTS = {
  hello: {
    file: "hello.sh",
    label: "Run hello.sh",
    description: "Prints the user, directory, and time from the server process.",
  },
} as const satisfies Record<
  string,
  { file: string; label: string; description: string }
>;

export type ScriptId = keyof typeof SCRIPTS;

/** Tuple form, for the zod enum the Server Action validates against. */
export const SCRIPT_IDS = Object.keys(SCRIPTS) as [ScriptId, ...ScriptId[]];

/**
 * Resolved from `process.cwd()` — the project root under `next dev` and
 * `next start`, and the standalone root under `output: "standalone"`, where the
 * server chdirs before booting. Both resolve correctly.
 *
 * This reads the real filesystem, so `scripts/` has to exist in the deployed
 * artifact. It does: Next's file tracing picks up this directory from the
 * `path.join(process.cwd(), "scripts")` expression below and copies the whole
 * tree, including files only bash knows about (a sourced helper, a data file).
 * Verified against a standalone build of this project.
 *
 * Two things would break that, and both are worth knowing before they bite:
 *   - Computing this path so nft cannot see it (reading the directory name from
 *     an env var, say). Pin it with `outputFileTracingIncludes` in
 *     next.config.ts if that ever happens.
 *   - A runtime without bash. Alpine and distroless base images do not ship it,
 *     and it surfaces as ENOENT on the first click, in production only.
 */
const SCRIPTS_DIR = path.join(process.cwd(), "scripts");

/** SIGTERM after this long. A hung script otherwise pins a server worker. */
const TIMEOUT_MS = 30_000;

/** Node buffers all output in memory; past this the child is killed. */
const MAX_OUTPUT_BYTES = 256 * 1024;

/** Return values are serialized to the browser, so cap what crosses the wire. */
const MAX_RETURNED_CHARS = 10_000;

/**
 * The child gets an explicit allowlist rather than `process.env`. The server
 * process holds Supabase keys and everything else in .env.local, and inheriting
 * that whole environment hands it to any script — and to anything a script
 * shells out to. Add variables here deliberately, per script if needed.
 */
const CHILD_ENV: NodeJS.ProcessEnv = {
  PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
  HOME: process.env.HOME ?? "/tmp",
  LANG: process.env.LANG ?? "C.UTF-8",
  // Not optional: Next augments ProcessEnv to require it. Passing it through is
  // the right call anyway, so a script can tell dev from a deployed run.
  NODE_ENV: process.env.NODE_ENV,
};

export type ScriptResult = {
  ok: boolean;
  /** Exit status, or null when the process was killed by a signal. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  /** Present only on failure: a message safe to render to the user. */
  error?: string;
};

/** Node's typing for exec errors is `Error`; the useful fields are untyped. */
type ExecFileError = Error & {
  code?: number | string;
  signal?: NodeJS.Signals | null;
  killed?: boolean;
  stdout?: string;
  stderr?: string;
};

function truncate(output: string | undefined): string {
  if (!output) return "";
  if (output.length <= MAX_RETURNED_CHARS) return output;
  return `${output.slice(0, MAX_RETURNED_CHARS)}\n… output truncated`;
}

/**
 * Executes a registered script and resolves with its outcome.
 *
 * Deliberately does not throw on a non-zero exit: a script that fails is a
 * normal result the UI needs to render, not an exception. It only rejects for
 * programmer error (an unregistered ID).
 *
 * @param args Extra arguments appended after the script path. Safe to pass user
 *   input here — they land in the argv array, never in a shell string — but the
 *   *script* still has to quote its own "$@" expansions.
 */
export async function runScript(
  id: ScriptId,
  args: readonly string[] = [],
): Promise<ScriptResult> {
  const entry = SCRIPTS[id];
  if (!entry) throw new Error(`Unknown script: ${id}`);

  const scriptPath = path.join(SCRIPTS_DIR, entry.file);
  const startedAt = Date.now();

  try {
    // Invoking `bash <path>` rather than `<path>` directly, so the run does not
    // depend on the file's execute bit surviving checkout, Docker COPY, or a
    // deploy tarball — a failure mode that only ever shows up in production.
    const { stdout, stderr } = await execFileAsync("bash", [scriptPath, ...args], {
      cwd: SCRIPTS_DIR,
      env: CHILD_ENV,
      timeout: TIMEOUT_MS,
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
    });

    return {
      ok: true,
      exitCode: 0,
      stdout: truncate(stdout),
      stderr: truncate(stderr),
      durationMs: Date.now() - startedAt,
    };
  } catch (cause) {
    const error = cause as ExecFileError;
    const durationMs = Date.now() - startedAt;

    // `code` is the exit status on a normal failure, but a string errno
    // ("ENOENT" when bash or the script is missing) when the spawn itself
    // failed. Only the numeric form is an exit code.
    const exitCode = typeof error.code === "number" ? error.code : null;

    // The full error goes to the server log; the client gets a short summary.
    // Node puts the failing command in error.message, which is a filesystem
    // path — no reason to ship that to a browser.
    console.error(`Script "${id}" failed:`, error);

    let message: string;
    if (error.killed && error.signal === "SIGTERM") {
      message = `Timed out after ${TIMEOUT_MS / 1000}s.`;
    } else if (error.code === "ENOENT") {
      // Only fires when bash itself is missing. A missing *script* is bash
      // exiting 127, which falls through to the exit-code branch below with the
      // real explanation already on stderr.
      message = "Interpreter (bash) not found on the server.";
    } else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      message = "Script produced too much output.";
    } else if (exitCode === 127) {
      message = "Script not found on the server (exit 127).";
    } else if (exitCode !== null) {
      message = `Exited with code ${exitCode}.`;
    } else {
      message = "Script failed to run.";
    }

    return {
      ok: false,
      exitCode,
      // execFile attaches whatever the child managed to write before failing,
      // which is usually the only clue about why it failed.
      stdout: truncate(error.stdout),
      stderr: truncate(error.stderr),
      durationMs,
      error: message,
    };
  }
}
