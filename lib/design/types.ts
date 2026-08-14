/**
 * The shapes /api/design/* answers with, shared by every component that renders
 * them.
 *
 * These used to live in whichever component happened to render them first, so
 * `repo-card` imported from `preview-pane` and the instrument panels imported
 * from the drawer that contained them. A type module has no such direction: the
 * dock, the session panel and the seven instruments all read the same status,
 * and none of them owns it.
 */

/* ---------------------------------------------------------------- repo/dev */

export type RepoStatus = {
  running: boolean;
  designMode?: boolean;
  /** Set when the bridge answered with a status instead of a design payload. */
  error?: string;
  cloned?: boolean;
  cloning?: boolean;
  /** Which kind of work is replacing the working copy, while `cloning`. */
  cloneKind?: RepoAction | null;
  cloneError?: string | null;
  url?: string | null;
  branch?: string | null;
  head?: string | null;
  dirty?: boolean | null;
  /**
   * The working copy's Next declaration, and which directory it is in ("" for
   * the root, a workspace path otherwise). The bridge refuses to leave a
   * non-Next tree here, so `isNext: false` means the agent changed package.json
   * after the fact — worth showing rather than hiding.
   */
  next?: { isNext: boolean; version: string | null; dir: string | null };
};

/** Clone an existing repo, or scaffold a new app. Both replace the working copy. */
export type RepoAction = "clone" | "create";

export type DevStatus = {
  running: boolean;
  designMode?: boolean;
  state?: "idle" | "installing" | "starting" | "running" | "exited";
  exitCode?: number | null;
  pid?: number | null;
  cloning?: boolean;
};

export type ClonePayload = {
  status: number;
  error?: string;
  requiresReplace?: boolean;
};

export type CodeStatus = {
  enabled?: boolean;
  state?: "idle" | "starting" | "running" | "exited" | "unavailable";
  reason?: string | null;
  port?: number;
  /** False when the sandbox is not reachable at all. */
  running?: boolean;
  designMode?: boolean;
  /** Set when the bridge answered with a status instead of a design payload. */
  error?: string;
};

/** The lifecycle actions both the dev server and the editor accept. */
export type Lifecycle = "start" | "stop" | "restart";

/* ------------------------------------------------------------------ probes */

export type Rating = "good" | "needs-improvement" | "poor";

export type VitalMetric = {
  value: number | null;
  unit: string;
  rating: Rating | null;
  /** Why it is missing, when it is — shown instead of a bare dash. */
  absent: string | null;
  good: number;
  poor: number;
};

export type Vitals = {
  metrics: Record<string, VitalMetric>;
  url: string | null;
  lcpElement: string | null;
  worst: Rating | null;
};

export type ProbeResult = {
  probe: string;
  ok: boolean;
  error: string | null;
  ranAt: number;
  ms: number | null;
  data: {
    vitals?: Vitals;
    text?: string;
    counts?: Record<string, number> | null;
    messages?: { type: string; text: string }[];
    errors?: { text: string; stack?: string | null; url?: string | null }[];
    count?: number;
    violations?: {
      id: string;
      impact: string | null;
      help: string;
      helpUrl: string | null;
      nodeCount: number;
      targets: string[];
    }[];
    requests?: { method: string; url: string; status: number | null }[];
    truncated?: number;
  } | null;
};

export type SavedFlow = {
  name: string;
  description: string;
  steps: { step: string; [key: string]: unknown }[];
};

export type Step = { step: string; [key: string]: unknown };

export type InspectState = {
  running: string | null;
  recording: boolean;
  reactHook: boolean | null;
  results: Record<string, ProbeResult>;
  flows: SavedFlow[];
  nextMcp: { available: boolean; checkedAt: number | null };
  appUrl: string;
  devState: string;
  error?: string;
};

/**
 * The small half of the profiling state — enough for the dock's tab badges and
 * nothing more. The instruments fetch the full results separately, because a
 * render profile is tens of kilobytes and this rides on the status everything
 * polls.
 */
export type InspectSummary = {
  running?: string | null;
  recording?: boolean;
  ranAt?: number | null;
  pageErrors?: number | null;
  consoleErrors?: number | null;
  a11yViolations?: number | null;
  worstVital?: Rating | null;
};

/** Every half, as /api/design/status returns them. */
export type DesignStatus = {
  repo: RepoStatus;
  dev: DevStatus;
  code?: CodeStatus;
  inspect?: InspectSummary;
};
