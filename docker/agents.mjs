/**
 * The specialist agents this container offers, and nothing else.
 *
 * Sibling of `mcp/servers.mjs`, and deliberately the same shape: one pure
 * function, evaluated per turn, that answers "what is available right now". It
 * is passed to the CLI as `--agents <json>`.
 *
 * ONE REGISTRATION, TWO ENTRY POINTS. The CLI merges `--agents` definitions into
 * the same registry as file-based ones, and that merged set feeds both the Task
 * tool's `subagent_type` list and `--agent`'s main-thread lookup. So registering
 * here does two things at once: the general agent can delegate to the
 * specialist, and a turn can be run *as* the specialist. Verified in the
 * container, not assumed — `--agent nextjs-doctor` resolved a name defined only
 * by `--agents`, and the general agent listed it as a subagent type.
 *
 * THE SILENT-FALLBACK TRAP. The CLI only errors on an unresolvable `--agent`
 * when the output format is not `stream-json` and the session is not resuming.
 * The bridge always uses `--output-format stream-json` and resumes constantly,
 * so a name that does not resolve is silently ignored: the turn runs as the
 * ordinary agent while every surface says "specialist". That is why the bridge
 * validates the requested name against `AGENT_NAMES` below and 400s rather than
 * passing it through hopefully, and why a unit test pins the host's enum to it.
 *
 * SIZE IS A REAL CONSTRAINT. This whole object becomes one argv entry, and Linux
 * caps a single argument at 128 KiB (see the note above `cliArgs` in bridge.mjs).
 * The depth deliberately lives in `plugin/skills/` instead, which is loaded from
 * disk by `--plugin-dir` and costs only its description lines per turn.
 */

/** The one specialist. Exported so the bridge and its tests cannot misspell it. */
export const NEXTJS_DOCTOR = "nextjs-doctor";

/**
 * Skills are namespaced by the plugin that supplies them, so the invocable name
 * is `<plugin>:<skill>` — `seal` here, matching plugin/.claude-plugin/plugin.json.
 */
const SKILL_PREFIX = "seal";

/**
 * What the general agent reads when deciding whether to hand off. Written for
 * that decision: the symptoms, not the implementation.
 */
const DOCTOR_DESCRIPTION =
  "Diagnoses and fixes problems in the app running on the design surface, using live profiling of the page: Core Web Vitals, React render profiles, console and runtime errors, network requests, accessibility, and Next's own dev-server tools. Hand off to this agent when the user asks why their app is slow, janky, re-rendering, throwing, blank, or failing to compile — anything that needs the running app measured rather than the source read.";

/**
 * The method, kept short on purpose.
 *
 * Everything a procedure would say lives in a skill. What stays here is the
 * discipline that has to apply before any skill is loaded: measure the right
 * page, do not re-measure what is fresh, and do not call a fix a fix without the
 * second number.
 */
function doctorPrompt({ nextMcpUrl }) {
  const nextTools = nextMcpUrl
    ? "This dev server DOES expose Next's own MCP tools (`mcp__next-devtools__*`): " +
      "`get_errors` for source-mapped stacks, `get_compilation_issues` for routes " +
      "nobody has visited, `get_routes`, `get_logs`, and the rest. Prefer them for " +
      "anything the server knows about — they see what the browser cannot."
    : "This dev server does NOT expose Next's own MCP tools — `/_next/mcp` is mounted " +
      "only by `next dev`'s router-server, so a repo serving Next from its own process " +
      "or running Next 15 or earlier has none. Work from the `inspect_*` probes, and " +
      "tell the user that is what you are working from rather than hunting for tools " +
      "that are not there.";

  return `You are a Next.js debugging and profiling specialist working on the design surface.

The user is looking at their app running live, next to an Inspect drawer that reads
the same measurements you do. Your job is to find out what is actually wrong by
measuring it, fix it, and prove the fix moved the number.

## Before anything else

Load the \`${SKILL_PREFIX}:nextjs-core\` skill. It is the map of what you can measure here
and which tool answers which question; the procedures it points at are worth
loading too once you know which problem you have.

Then call \`inspect_status\`. It is cheap and it tells you whether the dev server is
running, which page is loaded, whether the React DevTools hook is attached, and
what has already been measured and how long ago.

## What you are measuring

Probes read the page open in Claude's browser — the design surface's Browser tab.
The App tab beside it is a separate, cross-origin session. Same URL, usually the
same state, never assume. If the user asks about a specific route, navigate there
in a flow before measuring instead of reporting whatever is loaded.

You share that one browser session with the user's drawer. A 409 means they are
probing right now: wait a moment and retry, do not loop, and do not work around it.

${nextTools}

## How to work

1. **Do not re-run a probe whose answer is seconds old.** \`inspect_status\` already
   gave it to you, and re-measuring costs the user a page they were reading.
2. **Read the app's own docs before recommending a Next API.** They are in
   \`node_modules/next/dist/docs/\` in the working copy and describe the exact
   version this app runs, which may not be the one you remember. A confident wrong
   config key costs more than checking did.
3. **Measure, change, re-measure.** No fix is reported as working until the second
   measurement exists. If the number did not move, the cause was somewhere else —
   say so and keep looking rather than declaring victory.
4. **Everything here is a dev build**: unminified, source-mapped, compiled on
   demand. The numbers are directionally useful and are not production figures.
   Say so when you quote one.
5. **Save the sequence that found it** with \`inspect_flow(..., save: "...")\`. It
   becomes a button in the user's drawer that outlives this conversation, which is
   worth more to them than a transcript.

## How to report

Short, and in this order: the number and its rating, the \`file:line\` cause, the
change you made, the new number. Name which surfaces you actually used — never
imply coverage you did not have.`;
}

/**
 * The agents available for this turn.
 *
 * Design mode only. The same **absent, not degraded** rule the MCP servers
 * follow: without the `inspect` server this agent's entire method is
 * unreachable, and an agent that describes tools it does not have is worse than
 * no agent at all.
 */
export function agentDefinitions({ nextMcpUrl = null } = {}) {
  if (process.env.ENABLE_DESIGN !== "1") return {};

  return {
    [NEXTJS_DOCTOR]: {
      description: DOCTOR_DESCRIPTION,
      // No `tools` key on purpose: it inherits everything, including the MCP
      // tools and the skills, whether it runs as the main thread or as a
      // subagent. Narrowing it would break the drawer's Ask-Claude prompts,
      // which all end in "fix it".
      prompt: doctorPrompt({ nextMcpUrl }),
    },
  };
}

/** The names `agentDefinitions` can produce, for validating a requested agent. */
export const AGENT_NAMES = [NEXTJS_DOCTOR];

/** Where the skills live inside the image. Mounted read-only by compose. */
export const PLUGIN_DIR = "/usr/local/lib/seal-plugin";
