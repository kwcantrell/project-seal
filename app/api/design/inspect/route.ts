import * as z from "zod";

import { bridgeFetch } from "@/lib/claude/bridge";
import { guard, parseJsonBody } from "@/lib/claude/route-guard";

/**
 * Profiling for the design surface: run a probe against the running app, run or
 * save a flow of them, or read what the last ones found.
 *
 * Same thin-proxy shape as /api/design/dev — the bridge owns the vocabulary
 * (docker/probes.mjs), the single browser slot and the result cache; this adds
 * the session check and passes the answer through verbatim.
 *
 * GET is separate from /api/design/status on purpose. That one is polled every
 * couple of seconds by the whole page and carries a deliberately tiny `inspect`
 * summary — enough for the dot on the App tab. This one carries the full
 * results, including render profiles that run to tens of kilobytes of report
 * text, and is fetched only while the drawer is open.
 *
 * The timeouts are the reason each shape is named rather than proxied blind: an
 * axe-core audit on a large page legitimately takes a minute, and the bridge
 * caps every probe itself, so the ceiling here only has to be higher than the
 * one that matters.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Above the bridge's own per-probe caps, so its message is what surfaces. */
const PROBE_TIMEOUT_MS = 200_000;

/**
 * Steps are validated in the bridge against the real vocabulary — duplicating
 * that here would be a second list to keep in step, and it is the one that
 * would go stale. This checks only the envelope.
 */
const StepSchema = z.object({ step: z.string().min(1) }).catchall(z.unknown());

const BodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("probe"),
    probe: z.string().min(1),
    input: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    action: z.literal("flow"),
    steps: z.array(StepSchema).min(1),
    save: z.string().optional(),
    description: z.string().optional(),
  }),
  z.object({ action: z.literal("run"), name: z.string().min(1) }),
  z.object({ action: z.literal("reopen") }),
  z.object({ action: z.literal("delete-flow"), name: z.string().min(1) }),
]);

export async function GET(): Promise<Response> {
  const denied = await guard();
  if (denied) return denied;

  try {
    const response = await bridgeFetch("/design/inspect");
    return Response.json(await response.json(), { status: response.status });
  } catch {
    // The drawer polls this; a stopped sandbox is a normal state the page
    // already reports elsewhere, not something to log on every tick.
    return Response.json(
      { error: "Could not reach the agent sandbox.", results: {}, flows: [] },
      { status: 502 },
    );
  }
}

export async function POST(request: Request): Promise<Response> {
  const denied = await guard(request);
  if (denied) return denied;

  const parsed = await parseJsonBody(request, BodySchema);
  if (parsed.error) return parsed.error;
  const body = parsed.data;

  const [path, payload] = bridgeRequest(body);

  try {
    const response = await bridgeFetch(path, {
      method: "POST",
      body: payload,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
    return Response.json(await response.json(), { status: response.status });
  } catch (cause) {
    console.error(`[design] inspect "${body.action}" failed:`, cause);
    return Response.json(
      { error: "Could not reach the agent sandbox." },
      { status: 502 },
    );
  }
}

/** The one place the host's action names map onto the bridge's endpoints. */
function bridgeRequest(body: z.infer<typeof BodySchema>): [string, unknown] {
  switch (body.action) {
    case "probe":
      return ["/design/inspect", { probe: body.probe, input: body.input ?? {} }];
    case "flow":
      return [
        "/design/inspect/flow",
        { steps: body.steps, save: body.save, description: body.description },
      ];
    case "run":
      return ["/design/inspect/flow", { run: body.name }];
    case "reopen":
      return ["/design/inspect/reopen", {}];
    case "delete-flow":
      return ["/design/inspect/flows", { delete: body.name }];
  }
}
