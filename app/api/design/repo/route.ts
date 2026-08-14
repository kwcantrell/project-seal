import * as z from "zod";

import { bridgeFetch, bridgeStatus } from "@/lib/claude/bridge";
import { guard } from "@/lib/claude/route-guard";

/**
 * The design surface's repo endpoint: what is cloned at /workspace/app in the
 * sandbox, and cloning something else there.
 *
 * Thin authenticated proxy over the bridge's /repo/* routes, in the mold of
 * /api/sandbox/auth: the bridge owns all the actual behavior (URL validation,
 * the replace handshake, stopping the dev server first), and its error
 * messages are the actionable ones, so responses pass through verbatim.
 *
 * POST returns immediately — the bridge kicks the clone off and reports
 * progress through GET here (`cloning`/`cloneError`) and /api/design/dev/logs.
 * Holding the request open for a multi-minute clone would just add timeout
 * layers to a thing the UI already polls.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CloneSchema = z.object({
  url: z.string().min(1, "A repository URL is required").max(2_000),
  ref: z.string().max(255).optional(),
  replace: z.boolean().optional(),
});

export async function GET(): Promise<Response> {
  const denied = await guard();
  if (denied) return denied;

  // The running/designMode trichotomy — including "up but in chat mode", whose
  // fix (`npm run design:up`) is nothing like "start the container" — lives in
  // bridgeStatus so this route and /api/design/dev cannot drift apart on it.
  const status = await bridgeStatus("/repo/status");
  return Response.json({ cloned: false, ...status });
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

  const parsed = CloneSchema.safeParse(body);
  if (!parsed.success) {
    return Response.json(
      { error: parsed.error.issues[0]?.message ?? "Invalid request." },
      { status: 400 },
    );
  }

  try {
    const response = await bridgeFetch("/repo/clone", {
      method: "POST",
      body: parsed.data,
      timeoutMs: 15_000,
    });
    const payload = await response.json();
    return Response.json(payload, { status: response.status });
  } catch (cause) {
    console.error("[design] repo clone request failed:", cause);
    return Response.json(
      { error: "Could not reach the agent sandbox." },
      { status: 502 },
    );
  }
}
