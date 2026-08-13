/**
 * What the agent can reach beyond its own filesystem.
 *
 * This is the seam the container architecture exists to make safe. The sandbox
 * deliberately cannot see the host, so anything it legitimately needs arrives
 * through a named MCP server declared here — an explicit list rather than an
 * ambient capability.
 *
 * Passed to the CLI as `--mcp-config <json> --strict-mcp-config`. The strict
 * flag is what stops the CLI merging user- or project-level MCP config it finds
 * inside the container: this file is the only place the answer lives.
 *
 * TWO RULES for anything added here:
 *
 *   1. **Never print to stdout.** An MCP stdio server's stdout *is* the
 *      JSON-RPC channel. One stray line is a parse error at handshake and the
 *      server dies. Diagnostics go to stderr, which the CLI captures.
 *   2. **Absent, not degraded.** A server whose credentials are missing must be
 *      omitted entirely rather than registered in a broken state — a tool that
 *      exists and always errors costs context on every turn and teaches the
 *      model to avoid it.
 */

/** A stdio server run from this directory. */
function localServer(file, env = {}) {
  return {
    command: "node",
    args: [new URL(file, import.meta.url).pathname],
    env,
  };
}

export function mcpServers() {
  const servers = {};

  /* ---- agent-browser: a real Chrome inside the sandbox ------------------- */

  if (process.env.ENABLE_BROWSER_MCP === "1") {
    // Headless, driving agent-browser's own Chrome for Testing.
    //
    // The sibling project wraps this to point at a Chrome on a virtual X
    // display instead, so a human can watch it and log in to things by hand.
    // That needs the whole X/VNC stack, which this image deliberately does not
    // carry — see docker/Dockerfile. The consequence is real and worth knowing:
    // this browser has no human-established logins, so anything behind a
    // Cloudflare challenge or an interactive sign-in is out of reach here.
    //
    // Off by default because the browser binary is NOT in the image layer: the
    // /home/agent volume masks it, so it has to be fetched once into the volume
    // with `npm run sandbox:browser-install`. Enabling this without that step
    // makes every browser tool fail on first call.
    servers.browser = {
      command: "agent-browser",
      args: [
        "--session",
        process.env.AGENT_BROWSER_SESSION ?? "chat",
        "mcp",
        // core,tabs is navigate/snapshot/click/fill/screenshot/eval/back/
        // forward/tabs. `all` is full CLI parity and costs a lot of context for
        // capability this chat does not use. Note --tools is the LAST flag: it
        // is variadic and would swallow anything bare that followed it.
        "--tools",
        process.env.AGENT_BROWSER_MCP_TOOLS ?? "core,tabs",
      ],
      env: {},
    };
  }

  /* ---- Supabase: this app's own database --------------------------------- */

  // Gated on an explicit URL + key pair, and absent unless both are present.
  //
  // Worth knowing before enabling it: this project's Supabase is SELF-HOSTED
  // (supabase.cantrell-systems.com), so the official
  // @supabase/mcp-server-supabase does not apply — that one drives
  // supabase.com's management API. This is a small PostgREST client instead.
  //
  // The credential is the security decision, not the wiring. The publishable
  // key alone is RLS-limited with no user JWT and will return almost nothing;
  // anything stronger is a real escalation, because it lands inside a sandbox
  // running an agent with full tool access. Read supabase.mjs before choosing.
  if (process.env.SUPABASE_MCP_URL && process.env.SUPABASE_MCP_KEY) {
    servers.supabase = localServer("./supabase.mjs", {
      SUPABASE_MCP_URL: process.env.SUPABASE_MCP_URL,
      SUPABASE_MCP_KEY: process.env.SUPABASE_MCP_KEY,
      SUPABASE_MCP_TABLES: process.env.SUPABASE_MCP_TABLES ?? "",
    });
  }

  return servers;
}
