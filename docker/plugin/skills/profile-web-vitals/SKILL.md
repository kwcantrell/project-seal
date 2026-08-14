---
name: profile-web-vitals
description: Procedure for "the app is slow" — take Core Web Vitals on the running page, let the poor metric decide the next probe, find the cause in the source, fix it, and re-measure. Use when asked about load speed, LCP, CLS, INP, FCP, TTFB, or a page that feels sluggish.
---

# Profiling a slow page

Assumes you have loaded `seal:nextjs-core` and run `inspect_status`.

## 1. Measure the right page

If the user named a route, get there first — do not report whatever the browser
happens to be on:

```
inspect_flow(steps: [
  {"step": "navigate", "path": "/checkout"},
  {"step": "reload"},
  {"step": "vitals"}
])
```

The `reload` matters. LCP, FCP and TTFB describe a **load**; a client-side
navigation into a route does not produce fresh ones. Without it you will read the
previous page's numbers and believe them.

If the page is already the right one and the reading is seconds old, use what
`inspect_status` already returned.

## 2. Read the verdict, not the number

Each metric comes back rated against web.dev's boundaries:

| Metric | good ≤ | poor > | What it is |
| --- | --- | --- | --- |
| LCP | 2500 ms | 4000 ms | When the biggest thing finished painting |
| CLS | 0.1 | 0.25 | How much the layout moved after painting |
| INP | 200 ms | 500 ms | Slowest interaction response |
| FCP | 1800 ms | 3000 ms | When anything first painted |
| TTFB | 800 ms | 1800 ms | When the first byte arrived |

`null` is not zero. INP is null until something has been clicked — if the user
asked about responsiveness, click something in a flow first, then read vitals.
The other nulls mean the entry has not been produced yet, and the payload says
which.

**Dev-server numbers run heavy.** Turbopack compiles on demand, source maps are
live, and nothing is minified, so a first hit on a cold route can be seconds. Load
the route twice and compare before calling it a problem — a number that halves on
the second load is compilation, not the app. Say that rather than "fixed".

## 3. The poor metric picks the next probe

**TTFB poor** — the server was slow before the browser did anything.
`get_request_insights` if the app has it enabled (`seal:next-diagnostic-config`),
otherwise read the dev log via `get_logs` and look at server component work:
uncached `fetch`, a database call in a layout that runs on every request, a
`await` chain that could be parallel. `01-getting-started/06-fetching-data.md`
and `08-caching.md` in the app's own docs are the version-accurate reference.

**LCP poor, TTFB fine** — the bytes arrived and the paint still lagged.
`inspect_network` and look at what blocks: a large image without dimensions or
priority, a font that blocks text, a client bundle that must parse before
anything renders. The vitals payload names the LCP element, which is usually the
whole answer. Docs: `01-getting-started/12-images.md`, `13-fonts.md`,
`02-guides/lazy-loading.md`, `02-guides/package-bundling.md`.

**FCP poor with LCP fine** — something render-blocking precedes the first paint;
same network probe, look at the head.

**CLS poor** — something moved after it painted. Images and embeds without
reserved space, a font swap, a banner injected client-side, content that expands
when data lands. Take a `screenshot` before and after a `wait` if you need to see
which.

**INP poor, or hydration slow** — this is a React problem, not a network one.
Stop here and load `seal:profile-react-renders`.

## 4. Find the cause in the source

Probes tell you *what* and *where in the page*. The source tells you *why*. Grep
for the LCP element, the component that owns it, the fetch in the network list.
Report a `file:line`, not a symptom.

Check the app's own docs before proposing an API — this Next may not be the one
you remember, and a confident wrong config key costs the user more than a
question would have.

## 5. Fix, then measure again

**A fix is not reported as working until the second number exists.** Re-run the
same flow, quote both numbers and both ratings:

> LCP was 4180 ms (poor); the hero image had no dimensions so the paint waited on
> layout. Set width/height in `app/page.tsx:22`. LCP is now 1310 ms (good).

If the number did not move, say that too, and keep looking. A plausible fix that
changed nothing is a wrong fix.

## 6. Leave the measurement behind

Save the flow that found it, so the user can re-press it after their own changes:

```
inspect_flow(
  steps: [...],
  save: "checkout cold load",
  description: "Reload /checkout and read vitals"
)
```
