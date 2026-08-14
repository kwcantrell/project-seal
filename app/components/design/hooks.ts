"use client";

import { useEffect, useRef, useState } from "react";

/**
 * A self-pacing poll loop that is started once and never torn down.
 *
 * `tick` runs, then returns how long to wait before running again — so the
 * cadence comes from the data it just fetched rather than from the effect's
 * dependency list. That is the whole point: the obvious version lists the
 * state it reads for cadence as dependencies, which means every state
 * transition tears the timer down and restarts the loop, firing an immediate
 * extra request on top of the one that just reported the transition. A restart
 * cycles through three or four states and so bought three or four bonus round
 * trips, each with its own auth check on the server.
 *
 * `tick` is held in a ref, so a fresh closure every render costs nothing and
 * the caller never has to memoise it for correctness.
 */
export function usePoll(tick: () => Promise<number>): void {
  const tickRef = useRef(tick);

  useEffect(() => {
    tickRef.current = tick;
  });

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;

    const run = async () => {
      let delay: number;
      try {
        delay = await tickRef.current();
      } catch {
        // A throwing tick must not kill the loop; back off and try again.
        delay = 10_000;
      }
      if (cancelled) return;
      timer = setTimeout(run, delay);
    };

    void run();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, []);
}

/**
 * Latches on the first `true` and stays there.
 *
 * Both iframes need this — keep the app mounted once it has run, keep the
 * dashboard mounted once its tab has been opened — because unmounting either
 * one throws away real state: the app's, and the dashboard's live WebSocket.
 *
 * Guarded set-during-render is React's own "adjust state while rendering"
 * pattern: it re-renders immediately rather than committing, so unlike the
 * effect version there is no frame where the value is stale.
 */
export function useEverTrue(value: boolean): boolean {
  const [seen, setSeen] = useState(value);
  if (value && !seen) setSeen(true);
  return seen;
}
