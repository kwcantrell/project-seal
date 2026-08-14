---
name: next-diagnostic-config
description: The diagnostics that are off by default in a Next app — browser console forwarding, request insights, fetch URL logging — what each one unlocks, how to turn it on, and the obligation to revert it. Use when a probe cannot see something and the missing piece is a next.config option.
---

# Turning on a diagnostic that is off by default

These are **edits to the user's application**, not to the sandbox. Say what you
are changing and why before you change it, and revert anything you enabled purely
to investigate. A config key left behind is a bug you introduced.

Every option here is version-sensitive. Check the app's own docs — the exact file
is `node_modules/next/dist/docs/01-app/03-api-reference/05-config/01-next-config-js/`
— before writing the key. What follows is the map, not the syntax.

## `logging.browserToTerminal` — the app's console in the dev log

Forwards `console.log` / `warn` / `error` from the browser into the dev server's
output, with the source file and line appended.

```js
// next.config.js
module.exports = { logging: { browserToTerminal: 'warn' } }
```

Values: `'error'`, `'warn'` (warnings and errors), `true` (everything), `false`.
Stable since Next **16.2.0**, where it moved out of
`experimental.browserDebugInfoInTerminal`. On an older Next, use the experimental
name or skip it.

**What it buys you here.** You can already read the browser console with
`inspect_console`, so this is not how *you* see it — it is how the **user** sees
it, in the log drawer they already have open, and how it reaches the dev log file
that `get_logs` points at. Worth enabling when the user is chasing something
intermittent and wants to watch, not when you just need one reading.

## `experimental.requestInsights` — the `get_request_insights` tool

`get_request_insights` returns App Router request timelines: server fetches,
cache behaviour, where a render actually spent its time. Its own description says
it requires `experimental.requestInsights`, and without the flag the tool either
will not appear or returns nothing.

This is the best answer to a **poor TTFB** when there is no external tracing set
up. Enable it, reproduce the slow request, read the insight, then decide whether
to leave it on.

## `logging.fetches.fullUrl` — see what the server actually fetched

```js
module.exports = { logging: { fetches: { fullUrl: true } } }
```

Turns the dev log's fetch lines into full URLs. Cheap, and often enough on its own
to find the uncached call that is costing you TTFB. `fetches.hmrRefreshes: true`
additionally logs fetches served from the Server Components HMR cache, which are
hidden by default — useful when a fetch you expect to see is missing from the log.

## After editing next.config

The dev server has to pick the change up, and **you cannot restart it** — the
profiling channel carries probes only, not dev-server control. The user has Stop
and Start on the design surface. So:

1. Make the edit.
2. Tell the user what you changed and ask them to restart the dev server.
3. Re-run `inspect_status` afterwards; `devState` and `nextMcp` are re-evaluated
   on the way back to running, so this is also where a newly available
   `next-devtools` would appear.

Do not repeatedly probe hoping the config took effect — say what you need and
wait.

## Reverting

Track what you turned on. When the investigation is done, remove the keys you
added unless the user said to keep them, and say which ones you removed. If you
are leaving something on deliberately — because the user wants the console
forwarding — say that too, so it is a decision rather than a leftover.

## What is not available here

- **`--inspect` / the Node debugger.** The dev server's command line is owned by
  the design surface, not by the app, so you cannot add the flag.
- **Production profiling.** Everything on this surface measures a dev build:
  unminified, source-mapped, compiled on demand. Numbers are directionally useful
  and absolutely not production figures. Say so whenever you quote one.
