import { describe, expect, it } from "vitest";

// Relative, not the `@` alias: this is a plain Node module that runs inside the
// container, not part of the Next module graph.
import {
  flowStdin as flowStdinRaw,
  flowTimeoutMs as flowTimeoutMsRaw,
  needsReactHook,
  normalizeFlow as normalizeFlowRaw,
  parseFlowOutput as parseFlowOutputRaw,
  parseFlowsFile as parseFlowsFileRaw,
  parseProbeOutput as parseProbeOutputRaw,
  probeArgs as probeArgsRaw,
  PROBE_NAMES,
  rateVitals as rateVitalsRaw,
  READ_PROBES,
  summarizeProbe as summarizeProbeRaw,
  upsertFlow as upsertFlowRaw,
} from "../docker/probes.mjs";

/* Inferred from plain JS these are all `any`; naming the shapes here keeps the
   assertions about behaviour rather than about narrowing. */

type Rating = "good" | "needs-improvement" | "poor" | null;
type Metric = { value: number | null; rating: Rating; absent: string | null };
type Vitals = { metrics: Record<string, Metric>; worst: Rating; lcpElement: string | null };
type Step = Record<string, unknown>;
type Flow = { name: string; description: string; steps: Step[] };

const probeArgs = probeArgsRaw as (name: string, input?: unknown, context?: unknown) => string[];
const flowStdin = flowStdinRaw as (steps: unknown, context?: unknown) => string;
const flowTimeoutMs = flowTimeoutMsRaw as (steps: unknown) => number;
const parseProbeOutput = parseProbeOutputRaw as (
  raw: unknown,
) => { ok: boolean; data: unknown; error: string | null };
const parseFlowOutput = parseFlowOutputRaw as (
  raw: unknown,
) => { ok: boolean; steps: { command: string; ok: boolean; error: string | null }[]; error: string | null };
// Through `unknown`: inferred from plain JS the metrics map is `{}`, which does
// not overlap a Record well enough for a direct assertion.
const rateVitals = rateVitalsRaw as unknown as (data: unknown) => Vitals;
const summarizeProbe = summarizeProbeRaw as (name: string, data: unknown) => Record<string, unknown>;
const normalizeFlow = normalizeFlowRaw as (input: unknown, context?: unknown) => Flow;
const parseFlowsFile = parseFlowsFileRaw as (raw: unknown, context?: unknown) => Flow[];
const upsertFlow = upsertFlowRaw as (flows: Flow[], flow: Flow) => Flow[];

const CONTEXT = { devPort: 8787 };

describe("probeArgs", () => {
  it("builds the argv for each measurement", () => {
    expect(probeArgs("vitals")).toEqual(["vitals"]);
    expect(probeArgs("console")).toEqual(["console"]);
    expect(probeArgs("errors")).toEqual(["errors"]);
    expect(probeArgs("a11y")).toEqual(["a11y"]);
    expect(probeArgs("react_tree")).toEqual(["react", "tree"]);
    expect(probeArgs("react_suspense")).toEqual(["react", "suspense"]);
    expect(probeArgs("react_renders_start")).toEqual(["react", "renders", "start"]);
    expect(probeArgs("react_renders_stop")).toEqual(["react", "renders", "stop"]);
    expect(probeArgs("network_requests")).toEqual(["network", "requests"]);
  });

  it("resolves a path against the dev server", () => {
    expect(probeArgs("navigate", { path: "/dashboard" }, CONTEXT)).toEqual([
      "navigate",
      "http://localhost:8787/dashboard",
    ]);
  });

  it("takes optional fields only when they are given", () => {
    expect(probeArgs("console", { clear: true })).toEqual(["console", "--clear"]);
    expect(probeArgs("console", { clear: false })).toEqual(["console"]);
    expect(probeArgs("a11y", { tags: "wcag2a,wcag2aa" })).toEqual([
      "a11y",
      "--tags",
      "wcag2a,wcag2aa",
    ]);
    expect(probeArgs("network_requests", { filter: "api" })).toEqual([
      "network",
      "requests",
      "--filter",
      "api",
    ]);
  });

  it("refuses a value that would read as a flag", () => {
    // The rule the whole allowlist rests on: without it, a selector is argv.
    expect(() => probeArgs("click", { selector: "--tools" })).toThrow(/must not begin with "-"/);
    expect(() => probeArgs("fill", { selector: "#a", text: "-rf" })).toThrow(/must not begin with "-"/);
    expect(() => probeArgs("navigate", { path: "-/x" }, CONTEXT)).toThrow(/must not begin with "-"/);
  });

  it("keeps navigation on the app's own origin", () => {
    expect(() => probeArgs("navigate", { path: "https://evil.example" }, CONTEXT)).toThrow(
      /must be a path/,
    );
    // Starts with "/", so a naive check passes it — and it navigates off-origin.
    expect(() => probeArgs("navigate", { path: "//evil.example" }, CONTEXT)).toThrow(
      /protocol-relative/,
    );
  });

  it("refuses unknown probes and unknown fields", () => {
    expect(() => probeArgs("rm")).toThrow(/Unknown probe "rm"/);
    expect(() => probeArgs("vitals", { selector: "#a" })).toThrow(/does not take a "selector" field/);
    // A typo'd field silently ignored is a worse answer than an error.
    expect(() => probeArgs("a11y", { tag: "wcag2a" })).toThrow(/does not take a "tag" field/);
  });

  it("refuses malformed values", () => {
    expect(() => probeArgs("click", { selector: 42 })).toThrow(/must be a string/);
    expect(() => probeArgs("click", { selector: "   " })).toThrow(/must not be empty/);
    expect(() => probeArgs("click", { selector: "a".repeat(600) })).toThrow(/too long/);
    expect(() => probeArgs("click", { selector: "a\nb" })).toThrow(/control characters/);
    expect(() => probeArgs("console", { clear: "yes" })).toThrow(/must be true or false/);
    expect(() => probeArgs("wait", { ms: 999_999 })).toThrow(/between 0 and 60000/);
    expect(() => probeArgs("a11y", { tags: "wcag2a;rm -rf" })).toThrow(/comma-separated rule tags/);
  });

  it("needs a dev port before it will build a url", () => {
    expect(() => probeArgs("navigate", { path: "/" }, {})).toThrow(/dev server port is unknown/);
  });

  it("marks the measurements as the ones worth caching", () => {
    expect(READ_PROBES).toContain("vitals");
    expect(READ_PROBES).toContain("a11y");
    // Steps produce no measurement, so caching one would just be noise.
    expect(READ_PROBES).not.toContain("navigate");
    expect(READ_PROBES).not.toContain("react_renders_start");
    expect(PROBE_NAMES.length).toBeGreaterThan(READ_PROBES.length);
  });
});

describe("flowStdin", () => {
  it("compiles steps into one array of argv arrays", () => {
    const stdin = flowStdin(
      [
        { step: "navigate", path: "/checkout" },
        { step: "react_renders_start" },
        { step: "click", selector: "#pay" },
        { step: "wait", ms: 1_500 },
        { step: "react_renders_stop" },
      ],
      CONTEXT,
    );

    // One JSON document on stdin — the documented argv form is broken in
    // agent-browser 0.33.2, which collapses each array into a single token.
    expect(JSON.parse(stdin)).toEqual([
      ["navigate", "http://localhost:8787/checkout"],
      ["react", "renders", "start"],
      ["click", "#pay"],
      ["wait", "1500"],
      ["react", "renders", "stop"],
    ]);
  });

  it("survives a value containing spaces", () => {
    // The reason stdin is the transport rather than `batch "click .a b"`.
    const stdin = flowStdin([{ step: "click", selector: "div.card > a" }], CONTEXT);
    expect(JSON.parse(stdin)).toEqual([["click", "div.card > a"]]);
  });

  it("names the step that failed, and the field", () => {
    expect(() =>
      flowStdin([{ step: "vitals" }, { step: "click", selector: "--headed" }], CONTEXT),
    ).toThrow(/Step 2 \(click\): selector must not begin with "-"/);
    expect(() => flowStdin([{ step: "nope" }], CONTEXT)).toThrow(/Step 1 \(nope\): Unknown probe/);
    expect(() => flowStdin(["vitals"], CONTEXT)).toThrow(/Step 1 must be an object/);
  });

  it("bounds the flow", () => {
    expect(() => flowStdin([], CONTEXT)).toThrow(/at least one step/);
    expect(() => flowStdin(Array(25).fill({ step: "vitals" }), CONTEXT)).toThrow(/at most 24 steps/);
  });

  it("caps the total budget however long the steps add up to", () => {
    expect(flowTimeoutMs([{ step: "vitals" }])).toBe(45_000);
    // Ten a11y audits at two minutes each would otherwise be twenty minutes.
    expect(flowTimeoutMs(Array(10).fill({ step: "a11y" }))).toBe(180_000);
  });
});

describe("parseProbeOutput", () => {
  it("reads the success envelope", () => {
    expect(parseProbeOutput('{"success":true,"data":{"ttfb":77},"error":null}')).toEqual({
      ok: true,
      data: { ttfb: 77 },
      error: null,
    });
  });

  it("reads the failure envelope and keeps its message", () => {
    const result = parseProbeOutput(
      '{"success":false,"data":null,"error":"Evaluation error: Error: No React renderer attached"}',
    );
    expect(result.ok).toBe(false);
    // The exact string the reopen affordance keys off.
    expect(needsReactHook(result.error)).toBe(true);
  });

  it("ignores a warning printed before the payload", () => {
    const result = parseProbeOutput('warning: something\n{"success":true,"data":{"a":1},"error":null}');
    expect(result.ok).toBe(true);
    expect(result.data).toEqual({ a: 1 });
  });

  it("reports unreadable output as unreadable, not as a failed probe", () => {
    const result = parseProbeOutput("Segmentation fault");
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/Unreadable probe output: Segmentation fault/);
    expect(parseProbeOutput("").error).toMatch(/no output/);
  });
});

describe("parseFlowOutput", () => {
  it("reads per-step results", () => {
    const parsed = parseFlowOutput(
      '[{"command":["get","url"],"error":null,"result":{"url":"x"},"success":true},' +
        '{"command":["click","#a"],"error":"not found","result":null,"success":false}]',
    );
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("1 of 2 steps failed.");
    expect(parsed.steps[0]).toMatchObject({ command: "get url", ok: true });
    expect(parsed.steps[1]).toMatchObject({ command: "click #a", ok: false, error: "not found" });
  });

  it("falls back to the single-probe reader when the batch never ran", () => {
    const parsed = parseFlowOutput('{"success":false,"data":null,"error":"browser not installed"}');
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toBe("browser not installed");
  });
});

describe("rateVitals", () => {
  it("absorbs the per-metric shapes the CLI actually returns", () => {
    // Measured against the running sandbox: lcp is an object with startTime,
    // cls an object with score, the rest bare numbers.
    const rated = rateVitals({
      cls: { entries: [], score: 0.0007 },
      fcp: 164,
      lcp: { element: "h1", size: 13860, startTime: 896 },
      inp: null,
      ttfb: 77.3,
      url: "http://localhost:8787/",
    });

    expect(rated.metrics.lcp).toMatchObject({ value: 896, rating: "good" });
    expect(rated.metrics.cls).toMatchObject({ value: 0.0007, rating: "good" });
    expect(rated.metrics.ttfb).toMatchObject({ value: 77.3, rating: "good" });
    expect(rated.lcpElement).toBe("h1");
    expect(rated.worst).toBe("good");
  });

  it("rates each metric on the published boundaries", () => {
    expect(rateVitals({ lcp: 2_500 }).metrics.lcp.rating).toBe("good");
    expect(rateVitals({ lcp: 2_501 }).metrics.lcp.rating).toBe("needs-improvement");
    expect(rateVitals({ lcp: 4_000 }).metrics.lcp.rating).toBe("needs-improvement");
    expect(rateVitals({ lcp: 4_001 }).metrics.lcp.rating).toBe("poor");
    expect(rateVitals({ cls: 0.1 }).metrics.cls.rating).toBe("good");
    expect(rateVitals({ cls: 0.26 }).metrics.cls.rating).toBe("poor");
    expect(rateVitals({ inp: 200 }).metrics.inp.rating).toBe("good");
    expect(rateVitals({ ttfb: 2_000 }).metrics.ttfb.rating).toBe("poor");
  });

  it("says why a metric is missing rather than showing a bare dash", () => {
    const rated = rateVitals({ lcp: 900 });
    expect(rated.metrics.inp.value).toBeNull();
    expect(rated.metrics.inp.rating).toBeNull();
    expect(rated.metrics.inp.absent).toMatch(/needs an interaction/);
  });

  it("reports the worst rating present, which is what one dot has to show", () => {
    expect(rateVitals({ lcp: 900, ttfb: 5_000 }).worst).toBe("poor");
    expect(rateVitals({ lcp: 900, ttfb: 1_000 }).worst).toBe("needs-improvement");
    expect(rateVitals({}).worst).toBeNull();
  });
});

describe("summarizeProbe", () => {
  it("drops the lifecycle noise every payload carries", () => {
    const summary = summarizeProbe("errors", {
      lifecycle: { launched: false, reused: true },
      errors: [],
    });
    expect(summary).not.toHaveProperty("lifecycle");
    expect(summary.count).toBe(0);
  });

  it("counts console output by level", () => {
    const summary = summarizeProbe("console", {
      messages: [
        { type: "info", text: "a" },
        { type: "warning", text: "b" },
        { type: "error", text: "c" },
        { type: "error", text: "d" },
      ],
    });
    expect(summary.counts).toMatchObject({ info: 1, warning: 1, error: 2 });
  });

  it("caps a long list and says how much it dropped", () => {
    // Measured: a page open for minutes answered `network requests` with 699
    // entries carrying full request and response headers.
    const requests = Array.from({ length: 699 }, (_, index) => ({
      method: "GET",
      url: `http://localhost:8787/${index}`,
      status: 200,
      headers: { cookie: "session=secret" },
      responseHeaders: { "set-cookie": "x" },
    }));
    const summary = summarizeProbe("network_requests", { requests }) as {
      count: number;
      truncated: number;
      requests: Record<string, unknown>[];
    };

    expect(summary.count).toBe(699);
    expect(summary.requests).toHaveLength(50);
    expect(summary.truncated).toBe(649);
    // Headers are the bulk of the payload, and carry the app's own cookies.
    expect(summary.requests[0]).not.toHaveProperty("headers");
    expect(summary.requests[0]).not.toHaveProperty("responseHeaders");
  });

  it("keeps the newest console lines, not the oldest", () => {
    const messages = Array.from({ length: 60 }, (_, index) => ({ type: "log", text: `${index}` }));
    const summary = summarizeProbe("console", { messages }) as {
      messages: { text: string }[];
    };
    expect(summary.messages[summary.messages.length - 1].text).toBe("59");
  });

  it("passes a preformatted report through as text", () => {
    expect(summarizeProbe("react_renders_stop", { report: "# Render Profile" })).toEqual({
      text: "# Render Profile",
    });
    expect(summarizeProbe("react_tree", { tree: "0 1 - Root" })).toEqual({ text: "0 1 - Root" });
    expect(summarizeProbe("react_suspense", { report: "# Suspense" })).toEqual({ text: "# Suspense" });
  });

  it("keeps three selectors per accessibility violation, not fifty", () => {
    const summary = summarizeProbe("a11y", {
      counts: { violations: 1 },
      violations: [
        {
          id: "color-contrast",
          impact: "serious",
          help: "Elements must meet minimum color contrast",
          nodes: Array.from({ length: 12 }, (_, index) => ({ target: [`#n${index}`] })),
        },
      ],
    }) as { violations: { targets: string[]; nodeCount: number }[] };

    expect(summary.violations[0].targets).toEqual(["#n0", "#n1", "#n2"]);
    expect(summary.violations[0].nodeCount).toBe(12);
  });
});

describe("saved flows", () => {
  const flow = {
    name: "checkout",
    description: "renders on the pay button",
    steps: [{ step: "navigate", path: "/checkout" }, { step: "vitals" }],
  };

  it("validates by compiling: what cannot become argv cannot be saved", () => {
    expect(normalizeFlow(flow, CONTEXT).name).toBe("checkout");
    expect(() => normalizeFlow({ ...flow, steps: [{ step: "click", selector: "-x" }] }, CONTEXT)).toThrow(
      /must not begin with "-"/,
    );
  });

  it("bounds the name", () => {
    expect(() => normalizeFlow({ ...flow, name: "" }, CONTEXT)).toThrow(/1–60 characters/);
    expect(() => normalizeFlow({ ...flow, name: "../../etc/passwd" }, CONTEXT)).toThrow(/1–60 characters/);
    expect(() => normalizeFlow({ ...flow, name: "a".repeat(61) }, CONTEXT)).toThrow(/1–60 characters/);
  });

  it("drops a stale entry rather than failing the whole file", () => {
    // Re-validated on the way in, so loading is as safe as saving — a file
    // written by an older vocabulary costs one flow, not the feature.
    const raw = JSON.stringify([flow, { name: "old", steps: [{ step: "screenshot" }] }]);
    const flows = parseFlowsFile(raw, CONTEXT);
    expect(flows.map((entry) => entry.name)).toEqual(["checkout"]);
  });

  it("survives a corrupt file", () => {
    expect(parseFlowsFile("not json", CONTEXT)).toEqual([]);
    expect(parseFlowsFile('{"not":"an array"}', CONTEXT)).toEqual([]);
  });

  it("upserts by name and keeps the list bounded", () => {
    const first = normalizeFlow(flow, CONTEXT);
    const renamed = normalizeFlow({ ...flow, description: "changed" }, CONTEXT);
    expect(upsertFlow([first], renamed)).toEqual([renamed]);

    const many = Array.from({ length: 25 }, (_, index) =>
      normalizeFlow({ ...flow, name: `flow${index}` }, CONTEXT),
    );
    expect(many.reduce((list, entry) => upsertFlow(list, entry), [] as Flow[])).toHaveLength(20);
  });
});
