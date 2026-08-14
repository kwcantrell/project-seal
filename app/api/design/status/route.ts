import { bridgeStatus } from "@/lib/claude/bridge";
import { guard } from "@/lib/claude/route-guard";

/**
 * Both design state machines — the cloned repo and the dev server — in one
 * response, because the page renders them side by side and asks for them
 * together.
 *
 * As two endpoints this cost two authenticated round trips per poll: each ran
 * its own `guard()`, and `getOptionalUser()` is a call to the Supabase auth
 * server, not a local cookie check (React's `cache()` dedupes within a single
 * render pass, not across requests). Half the design surface's steady-state
 * traffic was that duplication. The bridge owns both machines in one module,
 * so it answers both in one hop too.
 *
 * The mutating routes stay separate: /api/design/repo POSTs a clone or a
 * create, /api/design/dev POSTs a lifecycle action.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const denied = await guard();
  if (denied) return denied;

  const status = await bridgeStatus("/design/status");

  // Flattened onto each half so the two keep the running/designMode contract
  // the UI already reads, without the caller having to merge anything.
  const { running, designMode, error, repo, dev, code, inspect } = status as typeof status & {
    repo?: Record<string, unknown>;
    dev?: Record<string, unknown>;
    code?: Record<string, unknown>;
    inspect?: Record<string, unknown>;
  };

  return Response.json({
    repo: { cloned: false, ...(repo ?? {}), running, designMode, error },
    dev: { state: "idle", ...(dev ?? {}), running, designMode, error },
    // Never carries the password — that is /api/design/code, fetched on
    // request rather than polled. `error` rides along like the other two
    // halves: without it a stopped container is indistinguishable from
    // ENABLE_CODE_SERVER=0, and the tab confidently tells you to set a
    // variable that is very likely already set.
    code: {
      enabled: false,
      state: "idle",
      ...(code ?? {}),
      running,
      designMode,
      error,
    },
    // Passed through as-is, with no running/designMode of its own: it is a
    // summary of the last measurement rather than a state machine, and the App
    // tab's dot hides itself when there has not been one.
    inspect: inspect ?? null,
  });
}
