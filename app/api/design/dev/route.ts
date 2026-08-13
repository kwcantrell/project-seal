import * as z from "zod";

import { BRIDGE_TOKEN, BRIDGE_URL } from "@/lib/claude/config";
import { guard } from "@/lib/claude/route-guard";

/**
 * Dev-server lifecycle for the design surface. Same thin-proxy shape as
 * /api/design/repo — the bridge's dev runner owns the state machine
 * (idle → installing → starting → running → exited) and this passes it
 * through.
 *
 * `start` returns as soon as the runner accepts it (state `installing` or
 * `starting`); the UI polls GET until `running`. `restart` is stop-then-start
 * composed here, because the bridge keeps its endpoint surface minimal and
 * stop already waits for the process group to die.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ActionSchema = z.object({
  action: z.enum(["start", "stop", "restart"]),
});

async function bridgePost(path: string): Promise<Response> {
  return fetch(`${BRIDGE_URL}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Bridge-Token": BRIDGE_TOKEN,
    },
    body: "{}",
    // stop waits up to ~5s for the group to die; start returns immediately.
    signal: AbortSignal.timeout(15_000),
    cache: "no-store",
  });
}

export async function GET(): Promise<Response> {
  const denied = await guard();
  if (denied) return denied;

  try {
    const response = await fetch(`${BRIDGE_URL}/dev/status`, {
      headers: { "X-Bridge-Token": BRIDGE_TOKEN },
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (!response.ok) {
      return Response.json({
        running: false,
        designMode: response.status !== 404,
        state: "idle",
      });
    }
    const payload = await response.json();
    return Response.json({ running: true, designMode: true, ...payload });
  } catch {
    return Response.json({ running: false, state: "idle" });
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
