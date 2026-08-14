/**
 * Client-safe design-surface configuration. Deliberately NOT in
 * lib/claude/config.ts — that module is `server-only` and holds the bridge
 * token; these two values are the opposite: NEXT_PUBLIC_, inlined into the
 * client bundle, and pointing at ports that carry no secrets.
 *
 * The defaults match compose.design.yml's loopback-published ports, which is
 * correct exactly when the browser runs on the machine hosting the sandbox.
 * Anyone fronting these ports differently sets the variables (see
 * .env.example) and owns how those ports are reached.
 */

export const DESIGN_APP_URL =
  process.env.NEXT_PUBLIC_DESIGN_APP_URL ?? "http://127.0.0.1:4873";

export const AGENT_DASHBOARD_URL =
  process.env.NEXT_PUBLIC_AGENT_DASHBOARD_URL ?? "http://127.0.0.1:4849";

/**
 * What the Clone box comes up holding. A default, not a policy: it is the
 * input's initial value and nothing else re-applies it, so typing over it
 * clones something else with no ceremony.
 *
 * It must be a NEXT.JS repo — the bridge refuses anything else and discards the
 * clone (docker/next-app.mjs). This particular one serves Next from its own dev
 * script rather than being started by the runner, which is the one case where
 * the repo and DEV_APP_PORT (8787) still have to agree on a number; an app the
 * runner starts itself is handed `--port` and does not care.
 */
export const DEFAULT_REPO_URL =
  process.env.NEXT_PUBLIC_DESIGN_REPO_URL ??
  "https://github.com/kwcantrell/autologger-2";

/** Published by compose.design.yml on host loopback. */
const CODE_SERVER_PORT = process.env.NEXT_PUBLIC_CODE_SERVER_PORT ?? "4874";

/**
 * Where the browser reaches code-server — DERIVED FROM THE PAGE, not fixed at
 * 127.0.0.1 like its two siblings above, and the difference is not cosmetic.
 *
 * code-server authenticates with a `SameSite=Lax` cookie that carries no
 * `Secure` attribute, so a browser withholds it from a cross-site iframe.
 * SameSite ignores the port, so `localhost:3000` framing `localhost:4874` is
 * same-site and works, while `localhost:3000` framing `127.0.0.1:4874` is not
 * and fails — as a login form that accepts the password and immediately
 * returns to the login form, with nothing in any log to explain it.
 *
 * Following the page's own hostname makes that mismatch unreachable no matter
 * which spelling was typed into the address bar. An explicit
 * NEXT_PUBLIC_CODE_SERVER_URL still wins, for anyone fronting the port
 * themselves — hence canEmbedCodeServer below, which re-checks the property
 * this derivation guarantees.
 *
 * The SCHEME is followed too, which is the right guess rather than a certain
 * one: code-server on the published port speaks plain HTTP, but a browser will
 * not frame http:// content inside an https:// page anyway, so guessing http
 * there would trade a reachable-but-blocked frame for an unreachable one.
 * Serving the dashboard over TLS means terminating TLS in front of the editor
 * too, and pointing NEXT_PUBLIC_CODE_SERVER_URL at that.
 */
export function codeServerUrl(location: {
  protocol: string;
  hostname: string;
}): string {
  const configured = process.env.NEXT_PUBLIC_CODE_SERVER_URL;
  if (configured) return configured;
  return `${location.protocol}//${location.hostname}:${CODE_SERVER_PORT}`;
}

/**
 * Whether the Code tab can show an iframe, or has to offer a link instead.
 *
 * Hostname equality, deliberately stricter than SameSite's registrable-domain
 * rule: getting this wrong yields a silent login loop, while being too strict
 * yields a card with a working "open in a new tab" link. Only the first of
 * those is worth avoiding.
 */
export function canEmbedCodeServer(
  pageHostname: string,
  url: string,
): boolean {
  if (!pageHostname) return false;
  const hostname = hostnameOf(url);
  return hostname !== null && hostname === pageHostname;
}

/**
 * The hostname of a URL, or null if it is not one.
 *
 * Every caller here is on the path that runs *because* the URL may be
 * unparseable — an explicit NEXT_PUBLIC_CODE_SERVER_URL is the only way to get
 * one, and `127.0.0.1:4874` is the likely typo, since the neighbouring
 * CODE_SERVER_TRUSTED_ORIGINS setting genuinely wants that bare form. A bare
 * `new URL()` in the code that explains the problem throws while explaining
 * it, which replaces the tab with an error boundary.
 */
export function hostnameOf(url: string): string | null {
  try {
    // The empty check is the load-bearing half, not the catch. A host that
    // starts with a LETTER makes a valid scheme, so `localhost:4874` parses
    // without complaint as protocol "localhost:" with no hostname at all —
    // only the digit-leading spelling (`127.0.0.1:4874`) actually throws.
    // Asking "did it throw?" therefore lets exactly half of the scheme-less
    // mistake through, as an empty string that reads like a hostname.
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}
