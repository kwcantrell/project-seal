import * as z from "zod";

import { BRIDGE_TOKEN, BRIDGE_URL, isAgentAllowed } from "@/lib/claude/config";
import { getOptionalUser } from "@/lib/dal";

/**
 * Signing the sandbox in to an Anthropic account, from the browser.
 *
 * The alternative is `npm run sandbox:login` in a terminal on the host, which
 * works but makes the feature undeployable to anyone who is not sitting at that
 * machine. This exists so the last manual step can happen in the UI.
 *
 * It is possible at all because of how the CLI behaves headlessly — verified,
 * not assumed: the flow uses a **hosted** callback
 * (`platform.claude.com/oauth/code/callback`) rather than a loopback port, so
 * nothing needs publishing or port-guessing, and it reads the resulting code
 * from **plain stdin**, so no pty is involved. `docker/bridge.mjs` drives it.
 *
 * **Gated exactly like running a turn**, deliberately. Binding the sandbox to
 * an account is not a lesser operation than using it: whoever does this decides
 * whose subscription every future turn spends. Same session check, same
 * allowlist, same origin check.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start") }),
  z.object({
    action: z.literal("code"),
    // Not logged anywhere: a live one-time OAuth credential.
    //
    // No whitespace, because the bridge writes this to the CLI's stdin and a
    // newline there would begin a second answer to whatever it asks next.
    // Rejected at both ends rather than relying on either alone.
    code: z
      .string()
      .min(1, "A code is required")
      .max(2_000)
      .regex(/^\S+$/, "Paste just the code, with no spaces or line breaks"),
  }),
  z.object({ action: z.literal("cancel") }),
]);

/** Whether the sandbox is up and signed in, for the UI to render against. */
export async function GET(): Promise<Response> {
  const denied = await guard();
  if (denied) return denied;

  try {
    const response = await fetch(`${BRIDGE_URL}/health`, {
      // Required for `loggedIn`/`busy`: the bridge gives an anonymous caller
      // liveness only, so without this the panel would think it is signed out.
      headers: { "X-Bridge-Token": BRIDGE_TOKEN },
      signal: AbortSignal.timeout(5_000),
      cache: "no-store",
    });
    if (!response.ok) return Response.json({ running: false, loggedIn: false });

    const health = (await response.json()) as { loggedIn?: unknown; busy?: unknown };
    return Response.json({
      running: true,
      loggedIn: health.loggedIn === true,
      busy: health.busy === true,
    });
  } catch {
    // "Not running" is a normal state with a known fix, not a server error.
    return Response.json({ running: false, loggedIn: false });
  }
}

export async function POST(request: Request): Promise<Response> {
  const denied = await guard(request);
  if (denied) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Malformed request body." }, { status: 400 });
  }

  const parsed = ActionSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid request." },
      { status: 400 },
    );
  }

  const { action } = parsed.data;

  try {
    const response = await fetch(`${BRIDGE_URL}/auth/${action}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Token": BRIDGE_TOKEN,
      },
      body: JSON.stringify(
        parsed.data.action === "code" ? { code: parsed.data.code } : {},
      ),
      // Generous: `start` waits on the CLI to produce a link, and `code` waits
      // on Anthropic to validate it.
      signal: AbortSignal.timeout(45_000),
      cache: "no-store",
    });

    // Passed through verbatim. The bridge's messages are the actionable ones
    // ("that code was not accepted", "no sign-in is in progress"), and
    // rewriting them here would only blur them.
    const payload = await response.json();
    return Response.json(payload, { status: response.status });
  } catch (cause) {
    console.error(`[chat] sandbox auth "${action}" failed:`, cause);
    return Response.json(
      { error: "Could not reach the agent sandbox." },
      { status: 502 },
    );
  }
}

/**
 * The shared gate. Returns a response when the request must be refused, or null
 * when it may proceed.
 *
 * `getOptionalUser`, never `verifySession` — the latter redirects, which in a
 * route handler becomes a 307 to an HTML page that `fetch` would follow and
 * hand to `response.json()` as a parse error instead of "you are signed out".
 */
async function guard(request?: Request): Promise<Response | null> {
  const user = await getOptionalUser();
  if (!user) return Response.json({ error: "Not signed in." }, { status: 401 });

  if (!isAgentAllowed(user.id)) {
    return Response.json(
      { error: "This account is not allowed to use the agent." },
      { status: 403 },
    );
  }

  if (request) {
    const contentType = request.headers.get("content-type") ?? "";
    if (!contentType.toLowerCase().startsWith("application/json")) {
      return Response.json({ error: "Expected application/json." }, { status: 403 });
    }

    const origin = request.headers.get("origin");
    if (origin !== null) {
      const host = request.headers.get("host");
      let originHost: string | null = null;
      try {
        originHost = new URL(origin).host;
      } catch {
        return Response.json({ error: "Invalid Origin header." }, { status: 403 });
      }
      if (!host || originHost !== host) {
        return Response.json(
          { error: "Cross-origin request rejected." },
          { status: 403 },
        );
      }
    }
  }

  return null;
}
