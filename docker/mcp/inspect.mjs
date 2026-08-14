/**
 * Profiling tools for the design surface's agent.
 *
 * Protocol: JSON-RPC 2.0, one object per line, over stdin/stdout — the same
 * hand-rolled shape as supabase.mjs, and the same hard rule: **nothing may ever
 * write to stdout except `send()`**. stdout is the protocol; one stray line is a
 * parse error at handshake and the server dies.
 *
 * WHAT IT DOES. Every tool here is a thin call to the bridge's
 * `/design/inspect*` endpoints, which run agent-browser against the app in the
 * SAME browser session the Claude's-browser tab shows live. It does not shell
 * out to agent-browser itself, and that is the design rather than an accident:
 *
 *   - the bridge holds a single slot, so the model's probe and the user's
 *     button press cannot interleave two commands into one browser session;
 *   - results land in the drawer the user is looking at, and the command lands
 *     in the log buffer, so there is one story rather than two;
 *   - argv is built from the validated vocabulary in probes.mjs, in the bridge,
 *     which is the only place that decides what agent-browser may be asked.
 *
 * WHAT THE CREDENTIAL IS. SEAL_INSPECT_TOKEN authorizes `/design/inspect*` and
 * nothing else — it cannot start a turn. It is not a boundary (this process and
 * the bridge share a uid, and the model has a shell), it is the same
 * blast-radius reasoning as everything else in this directory: hand out the
 * narrow credential, not the broad one.
 */

import { request as httpRequest } from "node:http";
import { createInterface } from "node:readline";

/**
 * A unix socket, not a port. entrypoint.sh drops agent-uid TCP to the bridge's
 * port deliberately — "stop the agent reaching the bridge itself" — so this
 * would simply not connect, and the right fix is a channel that carries only
 * profiling rather than an exception in the egress filter.
 */
const SOCKET = process.env.SEAL_INSPECT_SOCKET ?? "";
const TOKEN = process.env.SEAL_INSPECT_TOKEN ?? "";

/**
 * A probe can be slow (axe on a big page); the bridge caps each one itself.
 *
 * Deliberately ABOVE that cap — matching the host route's own margin — so the
 * bridge's "took longer than 180s and was stopped" is what reaches the model.
 * Set equal to it, this timer fires while the bridge is still serializing the
 * reply it just produced, and the model is told the socket is unreachable and
 * the sandbox may not be in design mode: a true timeout reported as a
 * misconfiguration, which is the wrong thing to go and fix.
 */
const REQUEST_TIMEOUT_MS = 200_000;

const PROTOCOL_VERSION = "2025-06-18";

const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const text = (id, body) => reply(id, { content: [{ type: "text", text: body }] });
const fail = (id, body) =>
  reply(id, { content: [{ type: "text", text: body }], isError: true });

/* -------------------------------------------------------------------- */
/* Tools                                                                 */
/* -------------------------------------------------------------------- */

/**
 * The probe names are the vocabulary in probes.mjs; the descriptions are what
 * decides whether the model reaches for the right one, so they say what the
 * measurement IS and what it needs, not just what it is called.
 */
const MEASURED_IN = "Measured in the page open in Claude's browser (agent-browser session), which is what the design surface's Browser tab shows live — not in the dashboard's app iframe.";

const TOOLS = [
  {
    name: "inspect_vitals",
    description: `Core Web Vitals for the running app: LCP, CLS, INP, FCP, TTFB, each rated good/needs-improvement/poor, plus React hydration timing. ${MEASURED_IN} INP is null until something has been clicked.`,
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    call: () => probe("vitals"),
  },
  {
    name: "inspect_console",
    description: `Console output buffered from the running app (log, info, warning, error), with counts by level. ${MEASURED_IN}`,
    inputSchema: {
      type: "object",
      properties: {
        clear: { type: "boolean", description: "Empty the buffer after reading, so the next call shows only new output." },
      },
      additionalProperties: false,
    },
    call: (args) => probe("console", { clear: args.clear }),
  },
  {
    name: "inspect_errors",
    description: `Uncaught errors and unhandled rejections from the running app, with stacks where the page reported them. ${MEASURED_IN}`,
    inputSchema: {
      type: "object",
      properties: { clear: { type: "boolean", description: "Empty the buffer after reading." } },
      additionalProperties: false,
    },
    call: (args) => probe("errors", { clear: args.clear }),
  },
  {
    name: "inspect_a11y",
    description: `Run an axe-core accessibility audit on the current page and return the violations with their selectors and fix guidance. Slow (seconds) on a large page. ${MEASURED_IN}`,
    inputSchema: {
      type: "object",
      properties: {
        tags: { type: "string", description: 'Comma-separated axe rule tags, e.g. "wcag2a,wcag2aa". Omit for the default rule set.' },
        selector: { type: "string", description: "CSS selector to scope the audit to a region." },
      },
      additionalProperties: false,
    },
    call: (args) => probe("a11y", pick(args, ["tags", "selector"])),
  },
  {
    name: "inspect_react_tree",
    description:
      "The React component tree of the running app (depth, id, parent, name), as a preformatted listing. Use the ids with the react inspect CLI for props and hooks. Requires the app to have been opened with the React DevTools hook — if it was not, this returns a hook-missing error and inspect_reopen fixes it.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    call: () => probe("react_tree"),
  },
  {
    name: "inspect_react_suspense",
    description:
      "Walk the app's Suspense boundaries and classify each as dynamic (actually suspended) or static. The fastest way to find a boundary that is not buying anything. Requires the React DevTools hook.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    call: () => probe("react_suspense"),
  },
  {
    name: "inspect_react_renders",
    description:
      "Record React re-renders and return a profile: every component by render count, total and self time, DOM mutations, and the top reason it re-rendered — plus FPS and dropped frames. Call with durationMs to record for a fixed window (use with reload:true to profile a cold load), or with action:'start' / action:'stop' to bracket your own interactions. Requires the React DevTools hook.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["start", "stop"], description: "Bracket a recording yourself. Omit to use durationMs instead." },
        durationMs: { type: "number", description: "Record for this many milliseconds and return the profile in one call (max 60000)." },
        reload: { type: "boolean", description: "With durationMs: reload the page after starting, to profile a cold load including mounts." },
      },
      additionalProperties: false,
    },
    call: reactRenders,
  },
  {
    name: "inspect_network",
    description: `Requests the running app has made, with method, url, status and resource type. ${MEASURED_IN}`,
    inputSchema: {
      type: "object",
      properties: {
        filter: { type: "string", description: "Only requests whose url contains this." },
        clear: { type: "boolean", description: "Empty the buffer after reading." },
      },
      additionalProperties: false,
    },
    call: (args) => probe("network_requests", pick(args, ["filter", "clear"])),
  },
  {
    name: "inspect_flow",
    description:
      "Run several probes and navigation steps as ONE sequence against the app — the way to measure something that is not the page as it currently sits. Steps run in order in a single browser session, so they are guaranteed to address the same page: e.g. navigate to a route, start a render recording, click something, stop it, then read vitals and errors. " +
      "Steps are objects like {\"step\":\"navigate\",\"path\":\"/dashboard\"} or {\"step\":\"vitals\"}. " +
      "Available steps: navigate(path), click(selector), fill(selector,text), wait(ms), reload, react_renders_start, react_renders_stop, vitals, console, errors, a11y, react_tree, react_suspense, network_requests. " +
      "Paths only — this profiles the app under design, not the internet. Pass `save` to keep the sequence under a name; saved flows appear as buttons in the user's Inspect drawer and can be re-run with inspect_flows.",
    inputSchema: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: 'Ordered steps, e.g. [{"step":"navigate","path":"/"},{"step":"react_renders_start"},{"step":"click","selector":"#load"},{"step":"wait","ms":1500},{"step":"react_renders_stop"}]',
          items: { type: "object" },
        },
        save: { type: "string", description: "Save the sequence under this name so the user can press it again." },
        description: { type: "string", description: "What the saved flow is for, shown next to its button." },
      },
      required: ["steps"],
      additionalProperties: false,
    },
    call: (args) =>
      post("/design/inspect/flow", {
        steps: args.steps,
        save: args.save,
        description: args.description,
      }),
  },
  {
    name: "inspect_flows",
    description:
      "List the saved flows, or run one by name. Saved flows persist across container restarts and are shared with the user's Inspect drawer, so this is how you hand someone a repeatable diagnosis rather than a transcript of one.",
    inputSchema: {
      type: "object",
      properties: {
        run: { type: "string", description: "Name of a saved flow to run. Omit to list them." },
        delete: { type: "string", description: "Name of a saved flow to delete." },
      },
      additionalProperties: false,
    },
    call: async (args) => {
      if (typeof args.run === "string") return post("/design/inspect/flow", { run: args.run });
      if (typeof args.delete === "string") return post("/design/inspect/flows", { delete: args.delete });
      const status = await get("/design/inspect");
      return { flows: status.flows ?? [] };
    },
  },
  {
    name: "inspect_status",
    description:
      "What the profiling surface currently knows: the last result of each probe and when it was taken, whether a render recording is open, whether the React DevTools hook is attached, whether this repo's dev server exposes Next's own MCP tools, and the app's url. Cheap — read this before re-running probes.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    call: () => get("/design/inspect"),
  },
  {
    name: "inspect_reopen",
    description:
      "Reload the app in Claude's browser with the React DevTools hook injected. The hook can only be installed before page JS runs, so this is the fix when a react probe reports 'No React renderer attached'. Costs a page reload, and clears any open render recording.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    call: () => post("/design/inspect/reopen", {}),
  },
];

const BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

/**
 * durationMs is sugar over start/stop, done HERE rather than in the vocabulary
 * because it is a convenience for a model with one call to spend, not a thing
 * agent-browser can do. `reload` makes it a cold-load profile, which is the
 * measurement people usually mean by "why is this page slow".
 */
async function reactRenders(args) {
  if (args.action === "start") return probe("react_renders_start");
  if (args.action === "stop") return probe("react_renders_stop");

  const durationMs = typeof args.durationMs === "number" ? args.durationMs : 3_000;
  const steps = [{ step: "react_renders_start" }];
  if (args.reload === true) steps.push({ step: "reload" });
  steps.push({ step: "wait", ms: durationMs }, { step: "react_renders_stop" });
  // One flow, so the recording cannot be left open by a failure between calls.
  return post("/design/inspect/flow", { steps });
}

function probe(name, input = {}) {
  return post("/design/inspect", { probe: name, input: prune(input) });
}

function pick(source, keys) {
  const out = {};
  for (const key of keys) if (source[key] !== undefined) out[key] = source[key];
  return out;
}

/** Undefined fields must not reach the bridge: it refuses unknown ones by name. */
function prune(input) {
  return pick(input, Object.keys(input).filter((key) => input[key] !== undefined));
}

/* -------------------------------------------------------------------- */
/* Bridge transport                                                      */
/* -------------------------------------------------------------------- */

async function get(path) {
  return request("GET", path, null);
}

async function post(path, body) {
  return request("POST", path, body);
}

/**
 * node:http rather than fetch: undici has no first-class unix-socket option,
 * and this is two dozen lines with no dependency.
 */
function request(method, path, body) {
  const payload = body === null ? null : JSON.stringify(body);

  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath: SOCKET,
        method,
        path,
        headers: {
          "x-inspect-token": TOKEN,
          ...(payload === null
            ? {}
            : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }),
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          let parsed = {};
          try {
            parsed = JSON.parse(raw);
          } catch {
            // Falls through to the status check below, which has the better
            // message anyway.
          }
          if (res.statusCode >= 400) {
            // The bridge's own message is the useful one — "a flow probe is
            // already running", "the dev server is not running" — so it is
            // passed through rather than replaced with a status code.
            reject(new Error(parsed.error ?? `The bridge answered ${res.statusCode}.`));
            return;
          }
          resolve(parsed);
        });
      },
    );

    req.on("timeout", () => req.destroy(new Error("The probe did not answer in time.")));
    req.on("error", (cause) =>
      reject(
        new Error(
          `Could not reach the profiling socket (${SOCKET}): ${cause.message}. Is the sandbox in design mode?`,
        ),
      ),
    );
    req.end(payload ?? undefined);
  });
}

/* -------------------------------------------------------------------- */
/* JSON-RPC loop                                                         */
/* -------------------------------------------------------------------- */

const rl = createInterface({ input: process.stdin });

/** A render profile is already capped in the bridge; this is the outer guard. */
function render(result) {
  const body = JSON.stringify(result, null, 2);
  return body.length > 60_000
    ? `${body.slice(0, 60_000)}\n… truncated.`
    : body;
}

async function handle(msg) {
  // Notifications have no id and must never be answered.
  if (msg.id === undefined) return;

  switch (msg.method) {
    case "initialize":
      return reply(msg.id, {
        protocolVersion: msg.params?.protocolVersion ?? PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: "seal-inspect", version: "1.0.0" },
      });

    case "tools/list":
      return reply(msg.id, {
        tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
      });

    case "tools/call": {
      const tool = BY_NAME.get(msg.params?.name);
      if (!tool) return fail(msg.id, `Unknown tool: ${msg.params?.name}`);
      if (!SOCKET || !TOKEN) {
        return fail(msg.id, "The profiling bridge is not configured; this sandbox is not in design mode.");
      }
      try {
        return text(msg.id, render(await tool.call(msg.params?.arguments ?? {})));
      } catch (cause) {
        // A refusal the model can act on — 409 contention, 400 bad step, "the
        // dev server is not running" — reads as a tool error, not a crash.
        return fail(msg.id, cause.message);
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

rl.on("line", (line) => {
  if (!line.trim()) return;

  // Parse first, so a throw from handle() can still be answered. Staying silent
  // leaves the client waiting during `initialize` or `tools/list`, which is a
  // hung handshake — much worse than an error the caller can read.
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (cause) {
    process.stderr.write(`inspect-mcp: unparseable line: ${cause.message}\n`);
    return;
  }

  handle(msg).catch((cause) => {
    if (msg.id !== undefined) fail(msg.id, cause.message);
    process.stderr.write(`inspect-mcp: ${cause.stack ?? cause.message}\n`);
  });
});
