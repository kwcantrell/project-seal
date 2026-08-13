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
