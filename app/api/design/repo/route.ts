import * as z from "zod";

import { bridgeFetch } from "@/lib/claude/bridge";
import { guard, parseJsonBody } from "@/lib/claude/route-guard";

/**
 * Cloning a repo into /workspace/app in the sandbox.
 *
 * Thin authenticated proxy over the bridge's /repo/clone, in the mold of
 * /api/sandbox/auth: the bridge owns all the actual behavior (URL validation,
 * the replace handshake, stopping the dev server first), and its error
 * messages are the actionable ones, so responses pass through verbatim.
 *
 * This returns immediately — the bridge kicks the clone off and reports
 * progress through /api/design/status (`cloning`/`cloneError`) and
 * /api/design/dev/logs. Holding the request open for a multi-minute clone
 * would just add timeout layers to a thing the UI already polls.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CloneSchema = z.object({
  url: z.string().min(1, "A repository URL is required").max(2_000),
  ref: z.string().max(255).optional(),
  replace: z.boolean().optional(),
});

export async function POST(request: Request): Promise<Response> {
  const denied = await guard(request);
  if (denied) return denied;

  const parsed = await parseJsonBody(request, CloneSchema);
  if (parsed.error) return parsed.error;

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
