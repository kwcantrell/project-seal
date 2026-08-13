export const DEFAULT_REDIRECT = "/dashboard";

/**
 * Guards against open redirects on `?next=`.
 *
 * Only same-origin absolute paths are accepted. The case that matters most is
 * `//evil.com`: browsers treat a protocol-relative URL as absolute, so a naive
 * `startsWith("/")` check would happily send users off-site. `/\evil.com` is
 * the same trick with a backslash, which some browsers normalize to `/`.
 */
export function safeRedirectPath(
  candidate: string | null | undefined,
  fallback: string = DEFAULT_REDIRECT,
): string {
  if (!candidate) return fallback;
  if (!candidate.startsWith("/")) return fallback;
  // Reject protocol-relative ("//host") and backslash variants ("/\host").
  if (candidate.startsWith("//") || candidate.startsWith("/\\")) return fallback;
  // Reject control characters (CR/LF/TAB/NUL et al), which can smuggle past
  // naive URL parsers and enable response-header injection.
  for (let i = 0; i < candidate.length; i++) {
    const code = candidate.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return fallback;
  }
  return candidate;
}

/**
 * Request header proxy uses to forward the current pathname to the app.
 *
 * The DAL needs it to preserve the post-login destination when it rejects a
 * request that proxy's check let through. `next-url` is not a substitute: it is
 * only present on client-side RSC navigations.
 */
export const PATHNAME_HEADER = "x-pathname";
