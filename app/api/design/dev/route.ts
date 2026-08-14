import * as z from "zod";

import { bridgeFetch } from "@/lib/claude/bridge";
import { guard, parseJsonBody } from "@/lib/claude/route-guard";

/**
 * Dev-server lifecycle for the design surface. Same thin-proxy shape as
 * /api/design/repo — the bridge's dev runner owns the state machine
 * (idle → installing → starting → running → exited) and this passes it
 * through.
 *
 * `start` returns as soon as the runner accepts it (state `installing` or
 * `starting`); the UI then polls /api/design/status until `running`.
 * `restart` is stop-then-start composed here, because the bridge keeps its
 * endpoint surface minimal and stop already waits for the process group.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ActionSchema = z.object({
  action: z.enum(["start", "stop", "restart"]),
});

/** stop waits up to ~5s for the group to die; start returns immediately. */
const bridgePost = (path: string) =>
  bridgeFetch(path, { method: "POST", timeoutMs: 15_000 });

export async function POST(request: Request): Promise<Response> {
  const denied = await guard(request);
  if (denied) return denied;

  const parsed = await parseJsonBody(request, ActionSchema);
  if (parsed.error) return parsed.error;

  try {
    if (parsed.data.action === "restart") {
      const stopped = await bridgePost("/dev/stop");
      if (!stopped.ok) {
        const payload = await stopped.json();
        return Response.json(payload, { status: stopped.status });
      }
    }
    const response = await bridgePost(
      parsed.data.action === "stop" ? "/dev/stop" : "/dev/start",
    );
    const payload = await response.json();
    return Response.json(payload, { status: response.status });
  } catch (cause) {
    console.error(`[design] dev "${parsed.data.action}" failed:`, cause);
    return Response.json(
      { error: "Could not reach the agent sandbox." },
      { status: 502 },
    );
  }
}
