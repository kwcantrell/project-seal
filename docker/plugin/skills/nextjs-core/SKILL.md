---
name: nextjs-core
description: Map of the live diagnostic surfaces in this sandbox — the inspect_* probes, Next's own /_next/mcp tools, the browser session, and the app's bundled docs — and which one answers which question. Load this first when asked to debug, profile, or explain why a running app is slow, broken, janky, or wrong.
---

# What you can measure here, and with what

This sandbox runs the user's app under a dev server and gives you live access to
the running page. Four surfaces, and picking the right one is most of the job.

This skill is the map. For the actual procedure, load the matching skill at the
bottom.

## Always start with `inspect_status`

It is cheap and it answers the questions you would otherwise spend probes on:

| Field | Why you want it before anything else |
| --- | --- |
| `devState` | If the dev server is not `running`, nothing else will work. Say so instead of probing. |
| `appUrl` | The page probes actually address. |
| `results` + `ranAt` | The last result of every probe and its age. **Do not re-run a probe whose answer is seconds old** — the user may have just taken it in their drawer. |
| `reactHook` | Whether the React DevTools hook is attached. If false, every `react_*` probe will fail; see `seal:profile-react-renders`. |
| `recording` | Whether a render recording is already open. Stopping someone else's recording loses it. |
| `nextMcp` | Whether this dev server exposes Next's own MCP tools. |
| `flows` | Saved flows — a previous diagnosis may already be a one-press repro. |

## Surface 1 — `inspect_*`: the page, measured

Twelve tools over a fixed probe vocabulary. Grouped by the question they answer:

- **"Is it slow, and where?"** — `inspect_vitals` (LCP, CLS, INP, FCP, TTFB, each
  rated against web.dev's boundaries, plus hydration timing), `inspect_network`
  (every request with method, status and type).
- **"Is it broken?"** — `inspect_errors` (uncaught errors and unhandled
  rejections, with stacks), `inspect_console` (log/info/warning/error with counts
  by level).
- **"Why is React doing that?"** — `inspect_react_renders` (render counts, self
  time, DOM mutations, the top reason each component re-rendered, FPS and dropped
  frames), `inspect_react_tree`, `inspect_react_suspense`. All three need the
  DevTools hook; `inspect_reopen` is the fix when it is missing.
- **"Is it usable?"** — `inspect_a11y` (axe-core violations with selectors and fix
  guidance).
- **"Measure something that is not the page as it currently sits"** —
  `inspect_flow`, which runs navigation and probes as one ordered sequence in one
  browser session. This is the only honest way to measure a route the browser is
  not on, or a state that takes three clicks to reach.

Flow steps: `navigate(path)`, `click(selector)`, `fill(selector, text)`,
`wait(ms)`, `reload`, `react_renders_start`, `react_renders_stop`, `vitals`,
`console`, `errors`, `a11y`, `react_tree`, `react_suspense`, `network_requests`.
Up to 24 steps.

## Surface 2 — `next-devtools`: the dev server's own view, when it exists

**Check before relying on it.** Next 16 mounts an MCP endpoint at `/_next/mcp`,
but only from `next dev`'s router-server — a repo that serves Next from its own
process has none, and neither does anything before Next 16. `inspect_status`
reports `nextMcp`, and the other tell is whether `mcp__next-devtools__*` tools
appear in your tool list at all. If they are absent, say so plainly and work from
surface 1; do not go hunting.

When it is there, nine tools — and they see things the browser cannot:

- `get_errors` — build, runtime and type errors **with source-mapped stacks**,
  plus Next's own global errors (a `next.config` that fails validation). This is
  strictly better than `inspect_errors` for anything the server knows about.
- `get_compilation_issues` — resolve errors, missing modules, transform errors,
  for **every route**, including ones nobody has visited. Turbopack only.
- `compile_route` — compile one route on demand without requesting it.
- `get_logs` — returns the **path** to the dev log file. Read it with `Read`.
- `get_routes` — the route table, with `[param]` / `[...slug]` segments.
- `get_page_metadata` — what actually contributes to the current render.
- `get_project_metadata` — project path, dev server URL, configuration.
- `get_server_action_by_id` — turns a Server Action id from a stack trace into a
  file and export name.
- `get_request_insights` — App Router request timelines, server fetches, cache
  behaviour. Off unless the app sets `experimental.requestInsights`; see
  `seal:next-diagnostic-config`.

## Surface 3 — the browser (`mcp__browser__*`)

navigate / snapshot / click / fill / screenshot / eval / back / forward / tabs.
For driving and seeing the page. The diagnostics deliberately live in surface 1
instead, so reach here to *get somewhere* or to *look*, not to measure.

## Surface 4 — the app's own docs

`node_modules/next/dist/docs/` in the working copy is the documentation for the
exact Next version the app runs, which may differ from what you remember. Read it
before recommending an API, a config key, or a migration. `01-app/02-guides/` and
`01-app/03-api-reference/05-config/` are the useful roots.

## Five rules that bite

1. **You are not measuring the iframe.** Probes read the page open in Claude's
   browser — the design surface's Browser tab. The App tab is a separate,
   cross-origin session. Same URL, usually the same state, but never assume.
2. **One browser session, shared with the user.** A 409 means the user is probing
   from their drawer right now. Wait a moment and retry; do not re-issue in a
   loop, and do not work around it. Note that only `inspect_*` goes through that
   queue — `mcp__browser__*` drives the *same* session without it, so a navigate
   or a click from there can land in the middle of someone else's measurement.
   Prefer flow steps when the interaction is part of what you are measuring.
3. **Paths only.** `navigate` takes `/checkout`, not a URL. This profiles the app
   under design, not the internet.
4. **`inspect_a11y` is slow** — seconds, and an order of magnitude worse on a
   large page. Scope it with a `selector` when you can.
5. **Clearing a buffer is destructive.** `clear:true` on console/errors/network
   throws away what the user may not have read yet. Use it when you are about to
   reproduce something and want only the new output, and say that you did.

## Leave behind something re-runnable

When a sequence of steps found the problem, save it:
`inspect_flow(steps: [...], save: "checkout cold load", description: "...")`.
Saved flows appear as buttons in the user's Inspect drawer, survive container
restarts, and let them re-check the fix themselves later. A diagnosis nobody can
repeat is worth much less than one they can press.

Up to 20 saved flows; names are letters, digits, spaces, dots and dashes.

## Then load the procedure you need

- `seal:profile-web-vitals` — it is slow, or you have a poor vitals number.
- `seal:profile-react-renders` — it is janky, re-rendering, or hydration is slow.
- `seal:diagnose-app-errors` — it throws, blanks, or logs something alarming.
- `seal:next-diagnostic-config` — you need a diagnostic that is off by default.
