import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { PATHNAME_HEADER } from "@/lib/redirect";
import { updateSession } from "@/utils/supabase/proxy";

const PROTECTED_PREFIXES = ["/dashboard", "/reset-password"];

/**
 * Token refresh plus an optimistic access check.
 *
 * Next 16 renamed this convention from `middleware` to `proxy`; the exported
 * function must be named `proxy` (or be the default export). Note also that
 * `export const runtime` must NOT be set here — proxy is Node-only and setting
 * the runtime option throws.
 *
 * The redirect below is a UX guard, not the security boundary: it keeps users
 * from seeing a flash of protected UI. Real enforcement is verifySession() in
 * lib/dal.ts, which every protected page calls, plus the independent check
 * inside every Server Action.
 */
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Runs on every matched request so the access token is refreshed before it
  // expires. `supabaseResponse` carries any rotated cookies.
  const { supabaseResponse, user } = await updateSession(request);

  const isProtected = PROTECTED_PREFIXES.some(
    (prefix) => pathname === prefix || pathname.startsWith(`${prefix}/`),
  );

  if (isProtected && !user) {
    const url = new URL("/login", request.nextUrl);
    url.searchParams.set("next", pathname);
    const redirectResponse = NextResponse.redirect(url);

    // Carry the refreshed cookies across. A bare NextResponse.redirect() would
    // drop them, discarding a token Supabase may have just rotated.
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      redirectResponse.cookies.set(cookie);
    });

    return redirectResponse;
  }

  // Forward the pathname so the DAL can rebuild its own /login?next=… when it
  // rejects a request proxy let through. `request` (not the bare `headers`
  // option) keeps this server-only rather than exposing it to the client.
  //
  // Only set on the pass-through path: the redirect above already carries the
  // destination in its query string.
  supabaseResponse.headers.set(PATHNAME_HEADER, pathname);

  // Deliberately no inverse check — signed-in users are not bounced away from
  // /login here. That belongs on the page, where the session can actually be
  // validated; doing it on cookie presence alone loops forever whenever the
  // cookie outlives the session it points at.
  return supabaseResponse;
}

export const config = {
  matcher: [
    // Static assets are excluded, but nothing else is. In particular /auth/*
    // and the routes hosting Server Actions stay covered: Server Functions POST
    // to the route they live on, so narrowing this would silently strip proxy
    // from them.
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|gif|svg|ico|webp)$).*)",
  ],
};
