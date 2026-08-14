import "server-only";

import type * as z from "zod";

import { isAgentAllowed } from "@/lib/allowlist";
import { getOptionalUser } from "@/lib/dal";

/**
 * The shared gate for every route that fronts the sandbox bridge
 * (/api/sandbox/auth, /api/design/*). Returns a response when the request
 * must be refused, or null when it may proceed.
 *
 * Extracted from app/api/sandbox/auth/route.ts once a third caller appeared —
 * three hand-copied session/allowlist/origin checks is how one of them drifts.
 *
 * `getOptionalUser`, never `verifySession` — the latter redirects, which in a
 * route handler becomes a 307 to an HTML page that `fetch` would follow and
 * hand to `response.json()` as a parse error instead of "you are signed out".
 *
 * Pass the request for anything state-changing: it adds the content-type and
 * same-origin Origin checks that stand in for CSRF protection on JSON POSTs.
 * GETs may omit it.
 */
export async function guard(request?: Request): Promise<Response | null> {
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

/**
 * Reads a JSON body and validates it, returning either the parsed value or the
 * 400 to send back.
 *
 * The two failures are deliberately reported differently — a body that is not
 * JSON at all is a different bug from one that is JSON of the wrong shape —
 * and this pairs with `guard` above for the same reason that one exists:
 * hand-copied into every route, the wording and the status drift apart, and
 * the version in the route nobody has touched lately is the one that is wrong.
 */
export async function parseJsonBody<T extends z.ZodType>(
  request: Request,
  schema: T,
): Promise<{ data: z.infer<T>; error?: never } | { data?: never; error: Response }> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return {
      error: Response.json({ error: "Malformed request body." }, { status: 400 }),
    };
  }

  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return {
      error: Response.json(
        { error: parsed.error.issues[0]?.message ?? "Invalid request." },
        { status: 400 },
      ),
    };
  }

  return { data: parsed.data };
}
