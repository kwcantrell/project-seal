/**
 * Read-only Supabase access for the sandboxed agent, over PostgREST.
 *
 * Protocol: JSON-RPC 2.0, one object per line, over stdin/stdout. **Nothing may
 * ever write to stdout except `send()`** — stdout is the protocol, and one
 * stray line is a parse error that kills the server at handshake. Diagnostics
 * go to stderr, which the CLI captures.
 *
 * WHY NOT THE OFFICIAL SERVER. `@supabase/mcp-server-supabase` drives
 * supabase.com's *management* API; this project's Supabase is self-hosted
 * (supabase.cantrell-systems.com), so that server has nothing to talk to. This
 * is a deliberately small PostgREST client instead.
 *
 * WHAT THE CREDENTIAL DECIDES. The wiring here is not the security boundary —
 * the key you give it is. Three options, in increasing order of what a
 * compromised agent could do:
 *
 *   - The publishable key with no user JWT: RLS applies with no authenticated
 *     role, so most tables return nothing. Safe, and often useless.
 *   - A service-role key: bypasses RLS entirely. Do NOT put this here. It
 *     would sit inside a container running an agent with full tool access, and
 *     the agent can read its own environment.
 *   - A purpose-made restricted role with a token minted for it, granted SELECT
 *     on exactly the tables you intend. This is the one worth the effort.
 *
 * SUPABASE_MCP_TABLES narrows it further, and is enforced here rather than
 * trusted to the database. Empty means no table is reachable — absent, not
 * degraded. That is the same fail-closed posture as CHAT_ALLOWED_USER_IDS.
 */

import { createInterface } from "node:readline";

const URL_BASE = (process.env.SUPABASE_MCP_URL ?? "").replace(/\/+$/, "");
const KEY = process.env.SUPABASE_MCP_KEY ?? "";

/**
 * Allowlist, comma-separated. Fails closed: an unset value reaches no table at
 * all rather than every table. The server is still registered so the model gets
 * a legible "not configured" answer instead of a missing tool.
 */
const TABLES = new Set(
  (process.env.SUPABASE_MCP_TABLES ?? "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean),
);

/** PostgREST will happily return the whole table; this is the outer bound. */
const MAX_ROWS = 200;
const DEFAULT_ROWS = 25;
const REQUEST_TIMEOUT_MS = 15_000;

const PROTOCOL_VERSION = "2025-06-18";

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const text = (id, body) => reply(id, { content: [{ type: "text", text: body }] });
const fail = (id, body) =>
  reply(id, { content: [{ type: "text", text: body }], isError: true });

function tools() {
  const configured = TABLES.size > 0;
  const tableList = configured
    ? [...TABLES].join(", ")
    : "(none configured — SUPABASE_MCP_TABLES is empty)";

  return [
    {
      name: "supabase_list_tables",
      description:
        "List the Supabase tables this agent is permitted to read. " +
        "Start here — querying anything not on this list is refused.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "supabase_select",
      description:
        `Read rows from a permitted Supabase table (${tableList}). ` +
        "Read-only: there is no insert, update or delete. Results are JSON and " +
        `capped at ${MAX_ROWS} rows.`,
      inputSchema: {
        type: "object",
        properties: {
          table: { type: "string", description: "Table name; must be permitted." },
          columns: {
            type: "string",
            description: "Comma-separated column list, or * for all. Default *.",
          },
          filter: {
            type: "string",
            description:
              "Optional PostgREST filter, e.g. \"id=eq.7\" or \"status=in.(a,b)\". " +
              "One expression; combine with `and=(...)` if needed.",
          },
          order: { type: "string", description: 'Optional, e.g. "created_at.desc".' },
          limit: {
            type: "number",
            description: `Rows to return, 1–${MAX_ROWS}. Default ${DEFAULT_ROWS}.`,
          },
        },
        required: ["table"],
      },
    },
  ];
}

function assertConfigured() {
  if (!URL_BASE || !KEY) {
    throw new Error(
      "Supabase MCP is not configured (SUPABASE_MCP_URL / SUPABASE_MCP_KEY unset).",
    );
  }
}

function listTables() {
  if (TABLES.size === 0) {
    return (
      "No tables are permitted.\n\n" +
      "SUPABASE_MCP_TABLES is empty, which denies everything by design. " +
      "Set it in the sandbox environment to a comma-separated allowlist."
    );
  }
  return `Permitted tables:\n${[...TABLES].map((t) => `  - ${t}`).join("\n")}`;
}

async function select(args) {
  assertConfigured();

  const table = String(args.table ?? "").trim();
  if (!table) throw new Error("`table` is required.");

  // Checked here rather than left to the database. The point of the allowlist
  // is that it holds even if the credential turns out to be broader than
  // intended — which is exactly the case worth defending against.
  if (!TABLES.has(table)) {
    throw new Error(
      `Table "${table}" is not permitted. Use supabase_list_tables to see which are.`,
    );
  }

  const limit = Math.min(
    Math.max(Number.isFinite(args.limit) ? Math.trunc(args.limit) : DEFAULT_ROWS, 1),
    MAX_ROWS,
  );

  const params = new URLSearchParams();
  params.set("select", typeof args.columns === "string" && args.columns.trim() ? args.columns.trim() : "*");
  params.set("limit", String(limit));
  if (typeof args.order === "string" && args.order.trim()) {
    params.set("order", args.order.trim());
  }

  // The filter is one raw PostgREST expression. It cannot escape the table —
  // that is pinned above — and PostgREST parses it rather than a SQL engine, so
  // there is no string-concatenation injection surface here.
  let url = `${URL_BASE}/rest/v1/${encodeURIComponent(table)}?${params}`;
  if (typeof args.filter === "string" && args.filter.trim()) {
    url += `&${args.filter.trim()}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(url, {
      headers: {
        apikey: KEY,
        Authorization: `Bearer ${KEY}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
  } catch (cause) {
    throw new Error(
      controller.signal.aborted
        ? `Supabase did not respond within ${REQUEST_TIMEOUT_MS / 1000}s.`
        : `Could not reach Supabase: ${cause.message}`,
    );
  } finally {
    clearTimeout(timer);
  }

  const body = await response.text();

  if (!response.ok) {
    // PostgREST's errors are actionable (missing column, bad filter syntax, RLS
    // denial), so pass them through rather than flattening to "request failed".
    // The key is never echoed.
    throw new Error(`Supabase returned ${response.status}: ${body.slice(0, 500)}`);
  }

  let rows;
  try {
    rows = JSON.parse(body);
  } catch {
    return body.slice(0, 4000);
  }

  if (Array.isArray(rows) && rows.length === 0) {
    return (
      `No rows in "${table}" matched.\n\n` +
      "If you expected some, this is often row-level security rather than an " +
      "empty table: the configured key may have no policy granting it access."
    );
  }

  const rendered = JSON.stringify(rows, null, 2);
  return rendered.length > 40_000
    ? `${rendered.slice(0, 40_000)}\n… truncated; narrow with \`columns\` or \`filter\`.`
    : rendered;
}

function handle(msg) {
  // Notifications have no id and must never be answered.
  if (msg.id === undefined) return;

  switch (msg.method) {
    case "initialize":
      return reply(msg.id, {
        protocolVersion: msg.params?.protocolVersion ?? PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "seal-supabase", version: "1.0.0" },
      });

    case "tools/list":
      return reply(msg.id, { tools: tools() });

    case "tools/call": {
      const args = msg.params?.arguments ?? {};
      switch (msg.params?.name) {
        case "supabase_list_tables":
          return text(msg.id, listTables());
        case "supabase_select":
          // Async, so errors are handled in the promise rather than by the
          // caller's try/catch.
          return select(args).then(
            (body) => text(msg.id, body),
            (err) => fail(msg.id, err.message),
          );
        default:
          return fail(msg.id, `Unknown tool: ${msg.params?.name}`);
      }
    }

    // Claude Code probes these on connect; answering keeps it from logging
    // "method not found" noise on every run.
    case "resources/list":
      return reply(msg.id, { resources: [] });
    case "prompts/list":
      return reply(msg.id, { prompts: [] });

    default:
      return send({
        jsonrpc: "2.0",
        id: msg.id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      });
  }
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;

  // Parse first, so a throw from handle() can still be answered. Staying silent
  // leaves the client waiting for a response that never comes, which during
  // `initialize` or `tools/list` is a hung handshake — much worse than an error
  // the caller can read.
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (err) {
    process.stderr.write(`supabase-mcp: unparseable line: ${err.message}\n`);
    return;
  }

  try {
    handle(msg);
  } catch (err) {
    process.stderr.write(`supabase-mcp: ${err.message}\n`);
    if (msg?.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: err.message } });
    }
  }
});
