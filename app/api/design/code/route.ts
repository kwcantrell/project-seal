import * as z from "zod";

import { bridgeFetch, bridgeStatus } from "@/lib/claude/bridge";
import { guard, parseJsonBody } from "@/lib/claude/route-guard";

/**
 * code-server's status and lifecycle.
 *
 * SEPARATE FROM /api/design/status, and not for tidiness: the GET here answers
 * with the editor's password. That response should be fetched when someone
 * asks to see it, not polled into the page's state every two seconds alongside
 * the repo and dev-server status.
 *
 * The password is a container-local credential guarding a shell in the sandbox.
 * `guard()` is the same gate that lets a caller start an agent turn with full
 * tool access, so anyone who can read this could already run commands in that
 * container by other means — it grants no new authority, it just needs to not
 * leak past that gate.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ActionSchema = z.object({
  action: z.enum(["start", "stop", "restart"]),
});

export async function GET(): Promise<Response> {
  const denied = await guard();
  if (denied) return denied;

  const status = await bridgeStatus("/code/status");
  return Response.json({ enabled: false, state: "idle", ...status });
}

export async function POST(request: Request): Promise<Response> {
  const denied = await guard(request);
  if (denied) return denied;

  const parsed = await parseJsonBody(request, ActionSchema);
  if (parsed.error) return parsed.error;

  const post = (path: string) =>
    bridgeFetch(path, { method: "POST", timeoutMs: 15_000 });

  try {
    if (parsed.data.action === "restart") {
      const stopped = await post("/code/stop");
      if (!stopped.ok) {
        return Response.json(await stopped.json(), { status: stopped.status });
      }
    }
    const response = await post(
      parsed.data.action === "stop" ? "/code/stop" : "/code/start",
    );
    return Response.json(await response.json(), { status: response.status });
  } catch (cause) {
    console.error(`[design] code-server "${parsed.data.action}" failed:`, cause);
    return Response.json(
      { error: "Could not reach the agent sandbox." },
      { status: 502 },
    );
  }
}
