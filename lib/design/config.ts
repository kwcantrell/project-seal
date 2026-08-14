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
  try {
    return new URL(url).hostname === pageHostname;
  } catch {
    return false;
  }
}
