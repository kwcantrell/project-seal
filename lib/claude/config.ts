import "server-only";

import * as z from "zod";

/**
 * Server-side configuration for the chat feature.
 *
 * A separate module from `lib/env.ts` on purpose. That file validates two
 * `NEXT_PUBLIC_` variables and is therefore reachable from the browser bundle;
 * everything here is a server secret (who may run an agent, and the token that
 * opens a remote shell into the sandbox). Putting them in a client-reachable
 * module would inline `undefined` into the bundle and turn a missing variable
 * into a mystery, so this module carries the `server-only` guard instead and an
 * accidental client import fails the build.
 *
 * The CLI itself is no longer configured here. It lives in a container now, and
 * the container owns its own binary path, working directory, environment and
 * credentials — see `compose.yml` and `docker/bridge.mjs`. What is left on this
 * side is how to reach the bridge and who is allowed to.
 */

const ConfigSchema = z.object({
  /**
   * The in-container bridge. Loopback by default because the published port is
   * bound to 127.0.0.1: the bridge spawns an agent with full tool access, and
   * the token below is the only thing in front of it.
   */
  CLAUDE_BRIDGE_URL: z
    .string()
    .default("http://127.0.0.1:4871")
    .pipe(z.url({ error: "CLAUDE_BRIDGE_URL must be a valid URL" })),

  /**
   * Shared secret with the bridge. Required, with no default and no empty
   * fallback: an unauthenticated endpoint that spawns an agent is not a
   * degraded mode worth having, and any local process can reach loopback.
   */
  CLAUDE_BRIDGE_TOKEN: z
    .string()
    .min(16, "CLAUDE_BRIDGE_TOKEN must be at least 16 characters"),

  /**
   * Comma-separated Supabase user ids. Authentication is not the boundary here
   * — anyone who can sign up is authenticated. This is.
   */
  CHAT_ALLOWED_USER_IDS: z.string().default(""),
});

const parsed = ConfigSchema.safeParse({
  CLAUDE_BRIDGE_URL: process.env.CLAUDE_BRIDGE_URL,
  CLAUDE_BRIDGE_TOKEN: process.env.CLAUDE_BRIDGE_TOKEN,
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

export const BRIDGE_URL = parsed.data.CLAUDE_BRIDGE_URL.replace(/\/+$/, "");
export const BRIDGE_TOKEN = parsed.data.CLAUDE_BRIDGE_TOKEN;

/**
 * Fails closed. An unset or empty allowlist denies everyone rather than
 * allowing everyone — the failure mode of the inverse is "a deploy without this
 * variable hands a shell to every registered user", which is not something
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

/** Cheap enough to re-probe, expensive enough not to do it on every delta. */
const HEALTH_TTL_MS = 30_000;
const HEALTH_TIMEOUT_MS = 3_000;

let healthyUntil = 0;

/**
 * Confirms the sandbox is up before a turn starts.
 *
 * Returns null when ready, or a message safe to show the user. Returning
 * instead of throwing keeps the caller's error handling uniform: by the time a
 * turn runs, response headers may already be committed and the only way to
 * report anything is an in-band `error` event.
 *
 * Success is cached briefly; failure is never cached, so starting the container
 * after the server does not require restarting the server. That asymmetry is
 * the point — a stale "unavailable" would be indistinguishable from a genuinely
 * broken sandbox.
 */
export async function assertRuntimeReady(): Promise<string | null> {
  if (Date.now() < healthyUntil) return null;

  const unavailable =
    "The agent sandbox is not running. Start it with `docker compose up -d sandbox`.";

  try {
    const response = await fetch(`${BRIDGE_URL}/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      cache: "no-store",
    });

    if (!response.ok) {
      console.error(`[chat] bridge health returned ${response.status}`);
      return unavailable;
    }

    const health = (await response.json()) as { loggedIn?: unknown };

    // Distinguished from "not running" because the fix is completely different
    // and the symptom is otherwise identical: an unauthenticated CLI exits
    // immediately, which without this check reaches the user as "the agent
    // stopped without finishing" and points nowhere near a login command.
    // Deliberately not cached — the state changes the moment they log in.
    if (health.loggedIn !== true) {
      return "The agent sandbox is running but not signed in. Run `npm run sandbox:login`.";
    }

    healthyUntil = Date.now() + HEALTH_TTL_MS;
    return null;
  } catch (cause) {
    // The full error names the URL and the connection failure; the client gets
    // the actionable sentence instead.
    console.error("[chat] bridge health probe failed:", cause);
    return unavailable;
  }
}
