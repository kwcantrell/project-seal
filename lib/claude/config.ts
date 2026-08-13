import "server-only";

import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";
import * as z from "zod";

/**
 * Server-side configuration for the chat feature.
 *
 * A separate module from `lib/env.ts` on purpose. That file validates two
 * `NEXT_PUBLIC_` variables and is therefore reachable from the browser bundle;
 * every variable here is a secret-adjacent server value (who may run an agent,
 * where it runs, which binary it runs). Putting them in a client-reachable
 * module would inline `undefined` into the bundle and turn a missing variable
 * into a mystery, so this module carries the `server-only` guard instead and an
 * accidental client import fails the build.
 *
 * Env parsing is eager; filesystem checks are not. `next build` imports route
 * modules to collect their config exports, and a build machine has no reason to
 * have the CLI installed — an eager `accessSync` would fail builds that are
 * otherwise fine. `assertRuntimeReady()` runs the filesystem checks once, on the
 * first turn, where a failure is legible and confined to that request.
 */

const ConfigSchema = z.object({
  /**
   * Absolute path. Resolving via PATH would make what runs depend on how the
   * server was launched, and this process spawns it with full tool access.
   */
  CLAUDE_BIN: z
    .string()
    .min(1, "CLAUDE_BIN is required")
    .refine((value) => path.isAbsolute(value), {
      error: "CLAUDE_BIN must be an absolute path",
    }),

  /**
   * The agent's cwd.
   *
   * **This is not a sandbox, and it is worth being exact about that.** Verified
   * by asking a live turn to read `../project-seal/.env.local`: it did, and
   * quoted the Supabase URL back. With `bypassPermissions` and the server's own
   * uid, every file that uid can read is reachable no matter what cwd is.
   *
   * What pointing it outside the repo actually buys is blast radius, not
   * containment: relative paths, globs, and "look around the project" instincts
   * all land somewhere harmless by default, so casual damage takes a deliberate
   * absolute path. The only real boundaries available are the allowlist in this
   * file and, if one is ever wanted, a container or a separate uid.
   *
   * It also determines `~/.claude/projects/<slug>/`, where session transcripts
   * live. Changing it later silently orphans every resumable session.
   */
  CLAUDE_WORKSPACE_DIR: z
    .string()
    .min(1, "CLAUDE_WORKSPACE_DIR is required")
    .refine((value) => path.isAbsolute(value), {
      error: "CLAUDE_WORKSPACE_DIR must be an absolute path",
    }),

  /**
   * Comma-separated Supabase user ids. Authentication is not the boundary here
   * — anyone who can sign up is authenticated. This is.
   */
  CHAT_ALLOWED_USER_IDS: z.string().default(""),
});

const parsed = ConfigSchema.safeParse({
  CLAUDE_BIN: process.env.CLAUDE_BIN,
  CLAUDE_WORKSPACE_DIR: process.env.CLAUDE_WORKSPACE_DIR,
  CHAT_ALLOWED_USER_IDS: process.env.CHAT_ALLOWED_USER_IDS,
});

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join(".")}: ${issue.message}`)
    .join("\n");
  throw new Error(
    `Invalid chat environment variables:\n${details}\n\nSee .env.example for the chat block.`,
  );
}

export const CLAUDE_BIN = parsed.data.CLAUDE_BIN;
export const WORKSPACE_DIR = parsed.data.CLAUDE_WORKSPACE_DIR;

/**
 * Fails closed. An unset or empty allowlist denies everyone rather than
 * allowing everyone — the failure mode of the inverse is "a deploy without this
 * variable hands a root shell to every registered user", which is not a failure
 * anything downstream would catch.
 */
const ALLOWED_USER_IDS: ReadonlySet<string> = new Set(
  parsed.data.CHAT_ALLOWED_USER_IDS.split(",")
    .map((id) => id.trim())
    .filter(Boolean),
);

export function isChatAllowed(userId: string): boolean {
  return ALLOWED_USER_IDS.has(userId);
}

/**
 * The credentials file backing subscription auth. Never read, only checked for
 * existence — it holds an OAuth refresh token, and this process has no reason
 * to have its contents in memory. The CLI reads it itself from `HOME`.
 */
export const HOME_DIR = process.env.HOME ?? "";

let runtimeChecked: string | null | undefined;

/**
 * Verifies everything the spawn depends on, once per process.
 *
 * Returns null when ready, or a message safe to show the user. Returning
 * instead of throwing keeps the caller's error handling uniform: by the time a
 * turn starts, response headers may already be committed and the only way to
 * report anything is an in-band `error` event.
 */
export function assertRuntimeReady(): string | null {
  if (runtimeChecked !== undefined) return runtimeChecked;
  runtimeChecked = check();
  if (runtimeChecked) console.error("[chat] runtime not ready:", runtimeChecked);
  return runtimeChecked;
}

function check(): string | null {
  // No fallback for HOME. `lib/scripts.ts` defaults it to /tmp, which is fine
  // for a shell script and catastrophic here: the CLI would find no credentials
  // there and report `loggedIn: false`, so a missing variable would present as
  // an auth failure rather than as the configuration error it is. Verified on
  // this machine — HOME=/tmp breaks auth, no HOME at all still works via
  // getpwuid, and neither is a state worth guessing at.
  if (!HOME_DIR) {
    return "HOME is not set for the server process; the Claude CLI cannot find its credentials.";
  }

  try {
    accessSync(CLAUDE_BIN, constants.X_OK);
  } catch {
    return `Claude CLI is not executable at ${CLAUDE_BIN}.`;
  }

  try {
    if (!statSync(WORKSPACE_DIR).isDirectory()) {
      return `Workspace path ${WORKSPACE_DIR} is not a directory.`;
    }
    accessSync(WORKSPACE_DIR, constants.R_OK | constants.W_OK | constants.X_OK);
  } catch {
    return `Workspace directory ${WORKSPACE_DIR} is missing or not writable.`;
  }

  try {
    accessSync(path.join(HOME_DIR, ".claude", ".credentials.json"), constants.R_OK);
  } catch {
    // Not fatal — the CLI also accepts a token in the environment, and a
    // keychain-backed install has no file. Worth a loud log because on this
    // deployment shape it is the likeliest cause of a turn failing instantly.
    console.warn(
      `[chat] no readable ${path.join(HOME_DIR, ".claude", ".credentials.json")}; ` +
        "subscription auth may not be available to the child process.",
    );
  }

  return null;
}
