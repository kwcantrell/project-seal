import * as z from "zod";

import { bridgeFetch } from "@/lib/claude/bridge";
import { guard, parseJsonBody } from "@/lib/claude/route-guard";

/**
 * Putting a Next.js app in /workspace/app in the sandbox — by cloning one, or
 * by scaffolding a new one with create-next-app.
 *
 * Thin authenticated proxy over the bridge's /repo/clone and /repo/create, in
 * the mold of /api/sandbox/auth: the bridge owns all the actual behavior (URL
 * validation, the replace handshake, stopping the dev server first, refusing
 * anything that is not a Next app), and its error messages are the actionable
 * ones, so responses pass through verbatim.
 *
 * This returns immediately — the bridge kicks the work off and reports progress
 * through /api/design/status (`cloning`/`cloneKind`/`cloneError`) and
 * /api/design/dev/logs. Holding the request open for a multi-minute clone, or a
 * scaffold that also installs, would just add timeout layers to a thing the UI
 * already polls.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * A discriminated union rather than an optional `url`, so "create" can never be
 * a clone that forgot its URL. `replace` means the same thing in both arms: the
 * caller has confirmed discarding the working copy.
 */
const BodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("clone"),
    url: z.string().min(1, "A repository URL is required").max(2_000),
    ref: z.string().max(255).optional(),
    replace: z.boolean().optional(),
  }),
  z.object({
    action: z.literal("create"),
    replace: z.boolean().optional(),
  }),
]);

export async function POST(request: Request): Promise<Response> {
  const denied = await guard(request);
  if (denied) return denied;

  const parsed = await parseJsonBody(request, BodySchema);
  if (parsed.error) return parsed.error;

  const { action, ...body } = parsed.data;

  try {
    const response = await bridgeFetch(
      action === "create" ? "/repo/create" : "/repo/clone",
      { method: "POST", body, timeoutMs: 15_000 },
    );
    const payload = await response.json();
    return Response.json(payload, { status: response.status });
  } catch (cause) {
    console.error(`[design] repo "${action}" request failed:`, cause);
    return Response.json(
      { error: "Could not reach the agent sandbox." },
      { status: 502 },
    );
  }
}
