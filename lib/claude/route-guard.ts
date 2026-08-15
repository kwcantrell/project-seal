import "server-only";

import type * as z from "zod";

import { isAgentAllowed, warnAgentDenied } from "@/lib/allowlist";
import { getOptionalUser, type SessionUser } from "@/lib/dal";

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
 * `guard`, but it hands back the caller.
 *
 * The four chat routes all need the user id after passing the gate — to derive
 * the session id, to own a chat row, to scope a live turn — and `guard` returns
 * only a verdict. Copying the three checks into each of them is precisely the
 * drift this module was extracted to stop, and here it would be drift in an
 * authorization boundary in front of a `bypassPermissions` agent.
 *
 * Same order, same wording, same reasons as `guard` above; the only addition is
 * `surface`, which names the caller in the denial log so a refused request can
 * be traced to the endpoint that refused it.
 */
export async function guardAgentUser(
  surface: string,
  request?: Request,
): Promise<{ user: SessionUser; error?: never } | { user?: never; error: Response }> {
  const user = await getOptionalUser();
  if (!user) {
    return { error: Response.json({ error: "Not signed in." }, { status: 401 }) };
  }

  if (!isAgentAllowed(user.id)) {
    warnAgentDenied(surface, user.id);
    return {
      error: Response.json(
        { error: "This account is not allowed to use the agent." },
        { status: 403 },
      ),
    };
  }

  if (request) {
    const originError = checkOrigin(request);
    if (originError) {
      return { error: Response.json({ error: originError }, { status: 403 }) };
    }
  }

  return { user };
}

/**
 * Same-origin only, and same-origin proved by a header the page cannot forge.
 *
 * Requiring `application/json` is the second half: it is not a content type a
 * cross-site `<form>` can produce, so it forces a preflight that a simple
 * request cannot satisfy. Returns an error message, or null when allowed.
 */
function checkOrigin(request: Request): string | null {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    return "Expected application/json.";
  }

  const origin = request.headers.get("origin");

  // Absent Origin is not a same-origin proof, but browsers omit it on some
  // same-origin requests. The content-type requirement above already excludes
  // the cross-site forms that could reach here without one.
  if (origin === null) return null;

  const host = request.headers.get("host");
  if (!host) return "Missing Host header.";

  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return "Invalid Origin header.";
  }

  return originHost === host ? null : "Cross-origin request rejected.";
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
