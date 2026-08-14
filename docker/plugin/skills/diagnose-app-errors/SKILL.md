---
name: diagnose-app-errors
description: Procedure for an app that throws, blanks, 500s, fails to compile, or logs something alarming — which error surface sees what, how to reach a source-mapped file:line, and how to reproduce before claiming a fix. Use for runtime errors, build errors, hydration mismatches and console noise.
---

# Diagnosing a broken app

Assumes you have loaded `seal:nextjs-core` and run `inspect_status`.

## Which surface sees which error

This is the part that costs people time. They are not interchangeable.

| Surface | Sees | Cannot see |
| --- | --- | --- |
| `get_errors` (next-devtools) | Build errors, runtime errors **with source-mapped stacks**, type errors, and Next's own global errors such as an invalid `next.config` | Anything on a page no browser session has opened |
| `inspect_errors` | Uncaught errors and unhandled rejections the browser actually hit, with stacks as the page reported them | Server-side failures the browser only saw as a 500; routes not visited |
| `inspect_console` | Everything logged, by level — including React's own warnings, which are often the real message | Errors that killed the page before any logging |
| `get_compilation_issues` (next-devtools) | Resolve errors, missing modules and transform errors for **every route**, visited or not. Turbopack only | Anything that only fails at runtime |
| Dev server log via `get_logs` | The server's own output — request lines, server-side stack traces, forwarded browser logs if the app enables it | Client-only failures, unless forwarding is on |

If `next-devtools` is absent (`inspect_status` says so, and the tools are missing
from your list), you have the middle three. Say which surfaces you actually used
rather than implying full coverage.

## The order that works

1. **`get_errors` first when it exists.** Source-mapped stacks point at the
   user's file, not at compiled output, and it covers server and client together.
2. **`inspect_errors` and `inspect_console`.** The console is not an afterthought:
   React reports hydration mismatches, key warnings and act warnings there, and
   the mismatch message names the offending element.
3. **`get_compilation_issues`** when the symptom is "this route 500s" or "this
   page is blank" and nothing has been thrown at a browser — a route that never
   compiled produces no runtime error to find.
4. **The dev log** for anything the server did quietly. `get_logs` returns a
   *path*; read it with `Read`, and look near the timestamp of the failure rather
   than reading the whole file.

## Reaching a file:line

A stack from `get_errors` is already source-mapped — use it directly. A stack
from `inspect_errors` may point into bundled output; take the frame's function
name and grep for it in the working copy instead of trusting the path.

For a Server Action id in a stack, `get_server_action_by_id` turns it into a file
and export name. That mapping is not guessable any other way.

## Hydration mismatches, specifically

They show up in the **console**, not in `inspect_errors`, and the message names
what differed. The usual causes: rendering a date, a random value or
`window`/`localStorage` during the server pass; a `<p>` wrapping a `<div>` so the
browser silently restructures the DOM; a client-only branch that renders
different markup on the first pass. `01-getting-started/10-error-handling.md` in
the app's own docs is the version-accurate reference for the error surfaces Next
provides around this.

## Reproduce before you claim

An error you found in a buffer may be minutes old and already fixed. Clear and
reproduce so you know it is live:

```
inspect_flow(steps: [
  {"step": "errors", "clear": true},
  {"step": "navigate", "path": "/checkout"},
  {"step": "reload"},
  {"step": "wait", "ms": 2000},
  {"step": "errors"},
  {"step": "console"}
])
```

Clearing throws away output the user may not have read — do it when you are about
to reproduce, and say that you did.

## Fix, then reproduce again

Run the same flow after the change and report that the error is gone, quoting the
before and the after. "Should be fixed" is not a result. If the error changed
rather than disappeared, that is progress, not completion — say which it is.

Save the reproduction as a flow so the user can re-press it:

```
inspect_flow(steps: [...], save: "checkout error repro",
             description: "Reload /checkout and collect errors + console")
```
