import { bridgeFetch } from "@/lib/claude/bridge";
import { guard } from "@/lib/claude/route-guard";

/**
 * The shared design-mode log buffer (clone, npm install, dev server,
 * agent-browser), polled by the log drawer with ?after=<seq> so lines are
 * delivered exactly once. Plain polling, no long-poll: the drawer polls at
 * 1–2s only while it is open, which is not a load worth a smarter transport.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const denied = await guard();
  if (denied) return denied;

  const after = Number(new URL(request.url).searchParams.get("after") ?? 0);

  const cursor = Number.isFinite(after) ? after : 0;

  try {
    const response = await bridgeFetch(`/dev/logs?after=${cursor}`);
    if (!response.ok) return Response.json({ lines: [], next: cursor });
    return Response.json(await response.json());
  } catch {
    return Response.json({ lines: [], next: cursor });
  }
}
