/**
 * The profiling vocabulary for the design surface: which agent-browser commands
 * may be run against the working copy's app, how their argv is built, and how
 * their output is read.
 *
 * Pure, and deliberately so — the same reasoning as next-app.mjs and
 * code-server.mjs. Every decision here is a function of its arguments, so the
 * whole surface is unit-testable without a container, and dev-runner.mjs is left
 * holding only the process and the state.
 *
 * WHY AN ALLOWLIST RATHER THAN PASS-THROUGH. Both consumers of this module are
 * untrusted in different ways: the drawer takes a route from a text box, and the
 * MCP server takes whole flows from a model. agent-browser's own answer to
 * "let an agent do anything" is `--tools all`, which is a fine default for a
 * general automation CLI and the wrong one here — the sandbox's MCP config is an
 * explicit list on purpose (see mcp/servers.mjs). So a probe is a NAME plus
 * typed fields, argv is built here, and **no caller-supplied value may begin
 * with `-`**. Without that last rule a selector is a flag, and a flag is the
 * rest of the CLI.
 *
 * Paths, not URLs, for the same reason: this vocabulary is about the app under
 * design. `agent_browser_open` in the core profile already covers browsing the
 * internet, and it is not this module's job to grow a second way.
 */

/** Bounds on anything a caller supplies. Selectors get the long end. */
const MAX_VALUE_LENGTH = 512;
const MAX_PATH_LENGTH = 2_048;

/** A flow is a debugging recipe, not a test suite. */
export const FLOW_MAX_STEPS = 24;
export const FLOWS_MAX = 20;
export const FLOW_NAME_RE = /^[\w][\w .-]{0,59}$/;

/** Whole-flow ceiling, whatever its steps add up to. */
const FLOW_TIMEOUT_CAP_MS = 180_000;

/**
 * Field validators. Each returns the value to place in argv, or throws with a
 * message naming the field — the message reaches the model and the user, so it
 * has to say which field and why.
 */
const FIELDS = {
  /**
   * A path within the app under design, resolved against the dev server by the
   * caller. Protocol-relative (`//evil.example`) is rejected explicitly: it
   * starts with `/`, so a bare "must start with /" check lets it through and it
   * navigates off-origin.
   */
  path(name, value) {
    const text = requireString(name, value, MAX_PATH_LENGTH);
    if (!text.startsWith("/")) {
      throw new Error(`${name} must be a path beginning with "/" (the app is the only thing this profiles).`);
    }
    if (text.startsWith("//")) {
      throw new Error(`${name} must be a path, not a protocol-relative URL.`);
    }
    return text;
  },

  selector(name, value) {
    return requireString(name, value, MAX_VALUE_LENGTH);
  },

  text(name, value) {
    return requireString(name, value, MAX_VALUE_LENGTH);
  },

  /** Milliseconds, as a string because argv is strings. */
  duration(name, value) {
    const ms = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(ms) || ms < 0 || ms > 60_000) {
      throw new Error(`${name} must be a number of milliseconds between 0 and 60000.`);
    }
    return String(Math.round(ms));
  },

  /** axe-core rule tags, e.g. "wcag2a,wcag2aa". Comma-joined, letters/digits only. */
  tags(name, value) {
    const text = requireString(name, value, MAX_VALUE_LENGTH);
    if (!/^[a-z0-9]+(?:,[a-z0-9]+)*$/i.test(text)) {
      throw new Error(`${name} must be comma-separated rule tags, e.g. "wcag2a,wcag2aa".`);
    }
    return text;
  },
};

function requireString(name, value, maxLength) {
  if (typeof value !== "string") {
    throw new Error(`${name} must be a string.`);
  }
  const text = value.trim();
  if (!text) {
    throw new Error(`${name} must not be empty.`);
  }
  if (text.length > maxLength) {
    throw new Error(`${name} is too long (${text.length} > ${maxLength} characters).`);
  }
  // The rule the allowlist rests on. A value that reads as a flag turns a
  // curated probe back into the whole CLI.
  if (text.startsWith("-")) {
    throw new Error(`${name} must not begin with "-".`);
  }
  // Control characters have no business in a selector and every business in an
  // injection attempt against whatever reads the logs.
  if (/[\x00-\x1f\x7f]/.test(text)) {
    throw new Error(`${name} must not contain control characters.`);
  }
  return text;
}

/** A flag field: true, false, or absent. Anything else is a mistake worth naming. */
function requireFlag(name, value) {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") {
    throw new Error(`${name} must be true or false.`);
  }
  return value;
}

/**
 * The probes themselves.
 *
 * `reads` marks the ones that produce a measurement worth caching and showing;
 * the rest are the navigation and interaction steps a flow needs to GET
 * somewhere before measuring. Both kinds go through the same validation.
 *
 * `json: true` means the command honours `--json` and returns the
 * `{success,data,error}` envelope parseProbeOutput expects. Verified by running
 * each one against a live app in the sandbox rather than read off the help
 * text — `vitals`, `console`, `errors`, `a11y`, `react suspense` and
 * `network requests` all answered in that shape.
 */
export const PROBES = {
  /* -- measurements ----------------------------------------------------- */

  vitals: {
    reads: true,
    json: true,
    timeoutMs: 45_000,
    fields: {},
    args: () => ["vitals"],
    describe: () => "Core Web Vitals (LCP, CLS, INP, FCP, TTFB) plus React hydration timing for the page currently open.",
  },

  console: {
    reads: true,
    json: true,
    timeoutMs: 20_000,
    fields: { clear: "flag" },
    args: (input) => (requireFlag("clear", input.clear) ? ["console", "--clear"] : ["console"]),
    describe: () => "Console output buffered from the page (log, info, warning, error). Pass clear:true to empty the buffer after reading.",
  },

  errors: {
    reads: true,
    json: true,
    timeoutMs: 20_000,
    fields: { clear: "flag" },
    args: (input) => (requireFlag("clear", input.clear) ? ["errors", "--clear"] : ["errors"]),
    describe: () => "Uncaught page errors and unhandled rejections.",
  },

  a11y: {
    reads: true,
    json: true,
    // axe-core is injected and walks the whole tree; on a large page this is
    // the slowest probe by an order of magnitude.
    timeoutMs: 120_000,
    fields: { tags: "tags", selector: "selector" },
    args: (input) => {
      // `!== undefined` rather than truthiness: an empty selector is a mistake
      // that deserves its error, not a silent audit of the whole page.
      const args = ["a11y"];
      if (input.tags !== undefined) args.push("--tags", FIELDS.tags("tags", input.tags));
      if (input.selector !== undefined) args.push("--selector", FIELDS.selector("selector", input.selector));
      return args;
    },
    describe: () => "axe-core accessibility audit of the current page, with the offending selectors.",
  },

  react_tree: {
    reads: true,
    json: true,
    timeoutMs: 45_000,
    fields: {},
    args: () => ["react", "tree"],
    describe: () => "The React component tree (id, parent, name). Needs the app opened with the React DevTools hook.",
  },

  react_suspense: {
    reads: true,
    json: true,
    timeoutMs: 45_000,
    fields: {},
    args: () => ["react", "suspense"],
    describe: () => "Suspense boundaries and how each resolves. Needs the React DevTools hook.",
  },

  react_renders_stop: {
    reads: true,
    json: true,
    timeoutMs: 45_000,
    fields: {},
    args: () => ["react", "renders", "stop"],
    describe: () => "Stop a render recording and return the profile: which components re-rendered, how often, and for how long.",
  },

  network_requests: {
    reads: true,
    json: true,
    timeoutMs: 20_000,
    fields: { filter: "text", clear: "flag" },
    args: (input) => {
      const args = ["network", "requests"];
      if (input.filter !== undefined) args.push("--filter", FIELDS.text("filter", input.filter));
      if (requireFlag("clear", input.clear)) args.push("--clear");
      return args;
    },
    describe: () => "Requests the page has made, with method, type and response headers.",
  },

  /* -- getting somewhere first ------------------------------------------ */

  react_renders_start: {
    reads: false,
    json: true,
    timeoutMs: 30_000,
    fields: {},
    args: () => ["react", "renders", "start"],
    describe: () => "Begin recording React re-renders. Pair with react_renders_stop.",
  },

  navigate: {
    reads: false,
    json: true,
    timeoutMs: 60_000,
    fields: { path: "path" },
    args: (input, context) => ["navigate", appUrl(context, FIELDS.path("path", input.path))],
    describe: () => "Navigate the app to a path, e.g. \"/dashboard\".",
  },

  click: {
    reads: false,
    json: true,
    timeoutMs: 30_000,
    fields: { selector: "selector" },
    args: (input) => ["click", FIELDS.selector("selector", input.selector)],
    describe: () => "Click an element by CSS selector.",
  },

  fill: {
    reads: false,
    json: true,
    timeoutMs: 30_000,
    fields: { selector: "selector", text: "text" },
    args: (input) => ["fill", FIELDS.selector("selector", input.selector), FIELDS.text("text", input.text)],
    describe: () => "Clear an input and type into it.",
  },

  wait: {
    reads: false,
    json: true,
    timeoutMs: 65_000,
    fields: { ms: "duration" },
    args: (input) => ["wait", FIELDS.duration("ms", input.ms)],
    describe: () => "Wait a number of milliseconds — for an animation, a fetch, or a debounce.",
  },

  reload: {
    reads: false,
    json: true,
    timeoutMs: 60_000,
    fields: {},
    args: () => ["reload"],
    describe: () => "Reload the current page. The only way to measure a cold load's vitals twice.",
  },
};

/** Probe names, for error messages and tool schemas. */
export const PROBE_NAMES = Object.keys(PROBES);

/**
 * Which probes produce a measurement the drawer caches and renders. The rest
 * are steps: running `click` on its own and showing the user its output would be
 * noise.
 */
export const READ_PROBES = PROBE_NAMES.filter((name) => PROBES[name].reads);

/**
 * The one thing a probe needs from the outside world: where the app is. Kept as
 * a parameter rather than read from the environment so this module stays pure
 * and the tests can assert the exact URL.
 */
function appUrl(context, path) {
  const port = context?.devPort;
  if (!port) {
    throw new Error("The dev server port is unknown, so there is nothing to navigate.");
  }
  return `http://localhost:${port}${path}`;
}

/**
 * argv for one probe, after the global flags (`--session`, `--json`), or a
 * throw naming the offending field.
 */
export function probeArgs(name, input = {}, context = {}) {
  const spec = PROBES[name];
  if (!spec) {
    throw new Error(`Unknown probe "${name}". Known probes: ${PROBE_NAMES.join(", ")}.`);
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error(`Input for "${name}" must be an object.`);
  }

  // Unknown fields are refused rather than ignored: a typo'd `selector` that
  // silently probes the whole page is a worse answer than an error.
  for (const field of Object.keys(input)) {
    if (field !== "step" && !(field in spec.fields)) {
      const known = Object.keys(spec.fields);
      throw new Error(
        `"${name}" does not take a "${field}" field.` +
          (known.length ? ` It takes: ${known.join(", ")}.` : " It takes no fields."),
      );
    }
  }

  return spec.args(input, context);
}

/** How long a probe may run before it is killed. */
export function probeTimeoutMs(name) {
  return PROBES[name]?.timeoutMs ?? 30_000;
}

/**
 * A flow, compiled to the ONE input form agent-browser 0.33.2 actually accepts.
 *
 * The documented argv form (`batch '["get","url"]' '["errors"]'`) does not work
 * in this version — each JSON array arrives comma-joined as a single token and
 * comes back "Unknown command: [get,url]". Piping ONE array-of-arrays on stdin
 * does work, and it is the better transport anyway: a selector containing
 * spaces survives it intact, where the space-separated form
 * (`batch "click .a b"`) would split it.
 */
export function flowStdin(steps, context = {}) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error("A flow needs at least one step.");
  }
  if (steps.length > FLOW_MAX_STEPS) {
    throw new Error(`A flow may have at most ${FLOW_MAX_STEPS} steps (got ${steps.length}).`);
  }

  const commands = steps.map((step, index) => {
    if (step === null || typeof step !== "object" || Array.isArray(step)) {
      throw new Error(`Step ${index + 1} must be an object like {"step":"vitals"}.`);
    }
    const { step: name, ...input } = step;
    try {
      return probeArgs(name, input, context);
    } catch (cause) {
      // Which step failed matters more than which field, and the field is in
      // there too — a model rewriting a 12-step flow needs both.
      throw new Error(`Step ${index + 1} (${name ?? "unnamed"}): ${cause.message}`);
    }
  });

  return JSON.stringify(commands);
}

/** Sum of the steps' budgets, capped — a flow is not a place to wait all day. */
export function flowTimeoutMs(steps) {
  const total = steps.reduce((sum, step) => sum + probeTimeoutMs(step?.step), 0);
  return Math.min(total, FLOW_TIMEOUT_CAP_MS);
}

/**
 * agent-browser's `{success, data, error}` envelope.
 *
 * Tolerant of preamble: a warning printed before the payload must not read as a
 * failed probe, so the LAST JSON-looking line wins rather than the whole
 * buffer. Anything unparseable becomes an error carrying the raw text, because
 * "it printed something we could not read" is a diagnosis and "probe failed" is
 * not.
 */
export function parseProbeOutput(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { ok: false, data: null, error: "The probe produced no output." };

  const parsed = lastJson(text);
  if (parsed === undefined) {
    return { ok: false, data: null, error: `Unreadable probe output: ${clip(text)}` };
  }
  if (parsed && typeof parsed === "object" && "success" in parsed) {
    return {
      ok: parsed.success === true,
      data: parsed.data ?? null,
      error: parsed.success === true ? null : (parsed.error ?? "The probe failed without saying why."),
    };
  }
  // A command that answers with a bare value rather than the envelope.
  return { ok: true, data: parsed, error: null };
}

/**
 * `batch --json` answers with an ARRAY of per-command results, each
 * `{command, success, result, error}` — a different shape from a single probe,
 * and one where some steps can succeed and others fail.
 */
export function parseFlowOutput(raw) {
  const text = String(raw ?? "").trim();
  const parsed = lastJson(text);
  if (!Array.isArray(parsed)) {
    // Not an array: the batch never ran. Fall back to the single-probe reader so
    // agent-browser's own error message survives.
    const single = parseProbeOutput(text);
    return { ok: false, steps: [], error: single.error ?? "The flow produced no step results." };
  }

  const steps = parsed.map((entry, index) => ({
    index,
    command: Array.isArray(entry?.command) ? entry.command.join(" ") : String(entry?.command ?? ""),
    ok: entry?.success === true,
    data: entry?.result ?? null,
    error: entry?.success === true ? null : (entry?.error ?? "This step failed without saying why."),
  }));

  const failed = steps.filter((step) => !step.ok);
  return {
    ok: failed.length === 0,
    steps,
    error: failed.length === 0 ? null : `${failed.length} of ${steps.length} steps failed.`,
  };
}

function lastJson(text) {
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{") && !line.startsWith("[")) continue;
    try {
      return JSON.parse(line);
    } catch {
      // Keep looking: a truncated line above the real payload is possible.
    }
  }
  return undefined;
}

function clip(text, max = 300) {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * The React probes need the DevTools hook, which is injected at `open` time and
 * cannot be added to a page that is already loaded. That failure has one exact
 * spelling, and recognising it is what lets the UI offer "reopen the app"
 * instead of showing the model's stack trace to a human.
 */
export function needsReactHook(error) {
  return typeof error === "string" && /No React renderer attached/i.test(error);
}

/* -------------------------------------------------------------------- */
/* Summaries                                                             */
/* -------------------------------------------------------------------- */

/** How many list entries a summary keeps. Both consumers are size-sensitive. */
const SUMMARY_CAP = 50;

/**
 * Compact a probe's raw output into what the drawer renders and the agent
 * reads.
 *
 * There are two reasons this is not "just return the JSON". Size: a single
 * `network requests` answered with 699 entries carrying full request AND
 * response headers on a page that had been open for minutes — that lands in a
 * polled endpoint and in a model's context. And noise: every agent-browser
 * payload carries a `lifecycle` object about whether the browser was relaunched,
 * which answers a question nobody profiling an app is asking.
 *
 * Several probes answer with a preformatted report rather than structured data
 * (`react tree`, `react renders stop`, `react suspense`). Those are passed
 * through as text on purpose: re-parsing a table agent-browser already formatted
 * would be a second thing to keep in step with its output for no gain.
 */
export function summarizeProbe(name, data) {
  const source = data && typeof data === "object" ? data : {};
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { lifecycle, ...rest } = source;

  switch (name) {
    case "vitals":
      return { vitals: rateVitals(rest) };

    case "console": {
      const messages = Array.isArray(rest.messages) ? rest.messages : [];
      const counts = { log: 0, info: 0, warning: 0, error: 0, other: 0 };
      for (const message of messages) {
        const type = String(message?.type ?? "other");
        if (type in counts) counts[type] += 1;
        else counts.other += 1;
      }
      return {
        counts,
        // Newest last is how a console reads; the cap therefore takes the TAIL.
        messages: messages.slice(-SUMMARY_CAP).map((message) => ({
          type: String(message?.type ?? "log"),
          text: clip(String(message?.text ?? ""), 1_000),
        })),
        truncated: Math.max(0, messages.length - SUMMARY_CAP),
      };
    }

    case "errors": {
      const errors = Array.isArray(rest.errors) ? rest.errors : [];
      return {
        count: errors.length,
        errors: errors.slice(-SUMMARY_CAP).map((error) =>
          typeof error === "string"
            ? { text: clip(error, 2_000) }
            : {
                text: clip(String(error?.message ?? error?.text ?? JSON.stringify(error)), 2_000),
                stack: error?.stack ? clip(String(error.stack), 2_000) : null,
                url: typeof error?.url === "string" ? error.url : null,
              },
        ),
      };
    }

    case "a11y": {
      const violations = Array.isArray(rest.violations) ? rest.violations : [];
      return {
        counts: rest.counts ?? null,
        axeVersion: rest.axeVersion ?? null,
        violations: violations.slice(0, SUMMARY_CAP).map((violation) => ({
          id: String(violation?.id ?? ""),
          impact: violation?.impact ?? null,
          help: clip(String(violation?.help ?? ""), 300),
          helpUrl: typeof violation?.helpUrl === "string" ? violation.helpUrl : null,
          nodeCount: violation?.nodeCount ?? (Array.isArray(violation?.nodes) ? violation.nodes.length : 0),
          // Three selectors is enough to find the problem; fifty is a wall.
          targets: (Array.isArray(violation?.nodes) ? violation.nodes : [])
            .slice(0, 3)
            .map((node) => (Array.isArray(node?.target) ? node.target.join(" ") : String(node?.target ?? ""))),
        })),
      };
    }

    case "network_requests": {
      const requests = Array.isArray(rest.requests) ? rest.requests : [];
      return {
        count: requests.length,
        // Headers dropped deliberately: they are the bulk of the payload, and a
        // request's own headers can carry cookies from the app under design.
        requests: requests.slice(-SUMMARY_CAP).map((request) => ({
          method: String(request?.method ?? ""),
          url: clip(String(request?.url ?? ""), 300),
          status: request?.status ?? null,
          resourceType: request?.resourceType ?? null,
          mimeType: request?.mimeType ?? null,
        })),
        truncated: Math.max(0, requests.length - SUMMARY_CAP),
      };
    }

    default: {
      // The report-shaped probes, and anything added to the CLI later.
      const text = firstString(rest, ["report", "tree", "text", "summary"]);
      return text === null ? rest : { text: clip(text, 40_000) };
    }
  }
}

function firstString(source, keys) {
  for (const key of keys) {
    if (typeof source[key] === "string" && source[key]) return source[key];
  }
  return null;
}

/* -------------------------------------------------------------------- */
/* Vitals ratings                                                        */
/* -------------------------------------------------------------------- */

/**
 * web.dev's published good/needs-improvement boundaries. Here rather than in the
 * component so the agent and the drawer reach the same verdict about the same
 * number — a panel that says "poor" while the model says "fine" is worse than
 * either alone.
 */
const VITALS_THRESHOLDS = {
  lcp: { good: 2_500, poor: 4_000, unit: "ms" },
  cls: { good: 0.1, poor: 0.25, unit: "" },
  inp: { good: 200, poor: 500, unit: "ms" },
  fcp: { good: 1_800, poor: 3_000, unit: "ms" },
  ttfb: { good: 800, poor: 1_800, unit: "ms" },
};

/** Why a metric can be absent, said once so three call sites agree. */
const VITALS_ABSENT = {
  inp: "INP needs an interaction — click something in Claude’s browser, then re-run.",
  lcp: "No largest-contentful-paint entry yet.",
  cls: "No layout-shift entries yet.",
  fcp: "No first-contentful-paint entry yet.",
  ttfb: "No navigation timing for this page.",
};

/**
 * Normalize `vitals --json` into five rated metrics.
 *
 * The shapes differ per metric in the CLI's own output — `lcp` is an object
 * with `startTime`, `cls` an object with `score`, and the rest are bare
 * numbers — so this is where that is absorbed rather than in the component.
 */
export function rateVitals(data) {
  const source = data ?? {};
  const raw = {
    lcp: numberFrom(source.lcp, "startTime"),
    cls: numberFrom(source.cls, "score"),
    inp: numberFrom(source.inp, "value"),
    fcp: numberFrom(source.fcp, "value"),
    ttfb: numberFrom(source.ttfb, "value"),
  };

  const metrics = {};
  for (const [key, threshold] of Object.entries(VITALS_THRESHOLDS)) {
    const value = raw[key];
    metrics[key] = {
      value,
      unit: threshold.unit,
      rating: value === null ? null : value <= threshold.good ? "good" : value <= threshold.poor ? "needs-improvement" : "poor",
      absent: value === null ? VITALS_ABSENT[key] : null,
      good: threshold.good,
      poor: threshold.poor,
    };
  }

  return {
    metrics,
    url: typeof source.url === "string" ? source.url : null,
    // The element that WAS the largest paint is the actionable half of LCP.
    lcpElement: typeof source.lcp?.element === "string" ? source.lcp.element : null,
    hydration: source.hydration ?? null,
    /** The worst rating present, which is what a single indicator has to show. */
    worst: worstRating(metrics),
  };
}

function numberFrom(value, key) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object") {
    const inner = value[key];
    if (typeof inner === "number" && Number.isFinite(inner)) return inner;
  }
  return null;
}

function worstRating(metrics) {
  const order = ["good", "needs-improvement", "poor"];
  let worst = null;
  for (const metric of Object.values(metrics)) {
    if (!metric.rating) continue;
    if (worst === null || order.indexOf(metric.rating) > order.indexOf(worst)) {
      worst = metric.rating;
    }
  }
  return worst;
}

/* -------------------------------------------------------------------- */
/* Saved flows                                                           */
/* -------------------------------------------------------------------- */

/**
 * A saved flow is a debugging recipe the agent wrote and the user can press
 * again. Validated on the way IN, so a corrupt or hostile file cannot become
 * argv later: the steps are re-checked against the same vocabulary here, which
 * means loading is as safe as saving.
 */
export function normalizeFlow(input, context = {}) {
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("A flow must be an object with a name and steps.");
  }
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!FLOW_NAME_RE.test(name)) {
    throw new Error("A flow name must be 1–60 characters of letters, digits, spaces, dots, dashes or underscores.");
  }

  // Compiling is the validation: if it cannot become argv it cannot be saved.
  flowStdin(input.steps, context);

  return {
    name,
    description: typeof input.description === "string" ? clip(input.description.trim(), 200) : "",
    steps: input.steps.map((step) => ({ ...step })),
  };
}

/** Where saved flows live. Not in the working copy — see dev-runner.mjs. */
export function flowsFilePath(home) {
  return `${home || "/home/agent"}/.seal/inspect-flows.json`;
}

/**
 * Parse the flows file, dropping anything that no longer validates rather than
 * failing the whole list: a probe removed from the vocabulary should cost the
 * user one stale flow, not the feature.
 */
export function parseFlowsFile(raw, context = {}) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw ?? ""));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const flows = [];
  for (const entry of parsed) {
    try {
      flows.push(normalizeFlow(entry, context));
    } catch {
      // Stale or hand-edited; skip it.
    }
    if (flows.length >= FLOWS_MAX) break;
  }
  return flows;
}

/** Upsert by name, newest last, bounded. Returns the list to write back. */
export function upsertFlow(flows, flow) {
  const without = flows.filter((existing) => existing.name !== flow.name);
  const next = [...without, flow];
  return next.slice(-FLOWS_MAX);
}
