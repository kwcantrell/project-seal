---
name: profile-react-renders
description: Procedure for "it re-renders too much", jank, dropped frames, slow hydration, or a poor INP — record a React render profile on the running app, read it, find the cause, fix it, re-record. Covers the DevTools hook and when to reopen the page for it.
---

# Profiling React renders

Assumes you have loaded `seal:nextjs-core` and run `inspect_status`.

## 0. The hook, first

Every `react_*` probe needs the React DevTools hook, and the hook can only be
installed **before the page's JavaScript runs**. A page that is already loaded
cannot be upgraded — the probe fails with "No React renderer attached".

`inspect_status` reports `reactHook`. If it is false, call `inspect_reopen`
**once**: it reloads the page with the hook injected. It costs a page reload and
it clears any open recording, so do it before you start, not in the middle. If it
still fails after a reopen, the problem is the app (no React on the page, or a
production build), not the hook — say so instead of reopening again.

## 1. Pick the right recording

**A cold load — "why is the first paint so busy?"**

```
inspect_react_renders(durationMs: 6000, reload: true)
```

Starts recording, reloads, records the window, returns the profile. This is what
you want for hydration cost and mount storms.

**An interaction — "why does typing lag?"** Bracket it in one flow so the
recording and the clicks are guaranteed to hit the same page:

```
inspect_flow(steps: [
  {"step": "react_renders_start"},
  {"step": "fill", "selector": "#search", "text": "hello"},
  {"step": "wait", "ms": 1500},
  {"step": "react_renders_stop"}
])
```

Do not use `action:"start"` and `action:"stop"` as separate calls with the user's
interaction in between unless you actually mean to — the browser session is
shared, and an open recording is visible in their drawer.

## 2. Read the profile

The report gives you, per component: **mounts vs re-renders**, render count, total
and self time, DOM mutations, and the **top reason it re-rendered**. Plus FPS and
dropped frames for the window.

A useful reading order:

1. **Mounts vs re-renders in the headline.** Mostly mounts on a cold load is
   normal. Mostly *re*-renders on a cold load means something is changing state
   during mount — an effect that sets state, a provider computing on every pass.
2. **Sort by render count, not by time.** A component rendering 88 times is a
   structural bug; a component rendering twice for 40 ms is a slow component, and
   they need opposite fixes.
3. **Read the change reason.** "props changed" on a component whose props should
   be stable is the whole diagnosis. "parent rendered" up and down a subtree
   points at the provider or the parent, not at the leaves.
4. **Self time vs total time.** High total and low self means the cost is in
   children.
5. **Dropped frames** tell you whether any of this was actually visible.

## 3. The usual causes, in this stack

- **A context provider high in the tree** whose value is a new object every
  render — every consumer re-renders on every parent render.
- **New object, array or inline-function props** passed to a memoized child,
  which defeats the memo entirely.
- **`'use client'` pushed too high.** A client boundary at the layout drags the
  whole subtree into client rendering and hydration. The fix is usually to move
  the boundary down to the interactive leaf, not to memoize around it — read
  `01-getting-started/05-server-and-client-components.md` in the app's own docs.
- **State in a parent that only one child uses**, so every keystroke re-renders
  siblings.
- **An effect that sets state on mount**, giving every load a second render pass.
- **Unstable `key`s** in a list, turning updates into unmount/mount pairs — these
  show as mounts where you expected re-renders.

## 4. Suspense, while you are here

`inspect_react_suspense` walks the boundaries and classifies each as dynamic
(something actually suspended) or static. A boundary that is always static is
paying for a fallback nobody sees; a subtree with no boundary at all is why the
whole page waits. Cheap, and often the better fix than memoizing anything.

`inspect_react_tree` gives the component hierarchy with ids when you need to know
what is nested in what. For a component's actual props and hooks, read its
source — and **do not shell out to `agent-browser` from Bash**. Every probe goes
through one queue so it cannot collide with the user's drawer; a raw CLI call
bypasses that and can interleave commands into the same browser session.

## 5. Fix, then record again

**No fix is reported as working without the second profile.** Quote both:

> `CartProvider` re-rendered 88 times in 6 s, reason "props changed" — its value
> object was rebuilt every render (`app/cart-provider.tsx:31`). Wrapped in
> `useMemo`. Now 3 renders, and dropped frames went from 14 to 0.

If the count did not move, the cause was somewhere else. Say so and keep going.

## 6. Save the recording as a flow

```
inspect_flow(
  steps: [...],
  save: "search typing renders",
  description: "Record renders while typing in the search box"
)
```

It becomes a button in the user's Inspect drawer, so they can re-check it
themselves after their next change.
