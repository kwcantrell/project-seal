"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { usePoll } from "@/app/components/design/hooks";
import type {
  DevStatus,
  InspectState,
  ProbeResult,
  Step,
} from "@/lib/design/types";

/**
 * The profiling state, and the three ways to change it.
 *
 * WHAT IS BEING MEASURED, because it is the one thing that would otherwise
 * mislead: the page open in CLAUDE'S BROWSER — the session the "Claude's
 * browser" tab shows live — not the App-tab iframe two inches away. They are
 * the same URL and usually the same state, but they are different sessions.
 * The iframe is cross-origin, so nothing in this page can read its console or
 * its timings, and the alternative (proxying the app to inject an
 * instrumentation script) would mean rewriting the user's own HTML. So the
 * probes measure the session that CAN be read, and the dock says so.
 *
 * Every probe runs through the same bridge endpoint the agent's own tools use,
 * so a measurement Claude took shows up here, and these results are what Claude
 * reads back. That is the point of the feature: one set of numbers, two readers.
 *
 * Called ONCE, by the dock, and handed to the panel it is showing as a prop.
 * Seven instruments render what one drawer used to, but only one at a time and
 * only one level down, so a context would be ceremony — and a module-scope
 * `createContext` is not importable under the `react-server` condition the page
 * tests resolve with (see vitest.config.mts).
 */

/** Fast while a probe is in flight, slow otherwise — nothing changes on its own. */
const BUSY_POLL_MS = 1_000;
const IDLE_POLL_MS = 15_000;

export type Inspect = {
  state: InspectState | null;
  results: Record<string, ProbeResult>;
  /** The label of whatever this pane is waiting on, or null. */
  busy: string | null;
  error: string | null;
  /** True when nothing can be asked for right now. See below for why. */
  disabled: boolean;
  /** True when there is a dev server to measure at all. */
  measurable: boolean;
  probe: (name: string, input?: Record<string, unknown>) => void;
  flow: (steps: Step[], label: string) => void;
  post: (body: Record<string, unknown>, label: string) => void;
};

export function useInspect({
  dev,
  active,
}: {
  dev: DevStatus | null;
  /**
   * Whether anything is displaying these results. False stops the polling, so a
   * collapsed dock costs no traffic — the property the old drawer got by
   * unmounting. It cannot get it that way any more: the dock's Measure button
   * sits in the strip that stays visible while collapsed, so this hook has to
   * outlive the panels it feeds.
   */
  active: boolean;
}): Inspect {
  const [state, setState] = useState<InspectState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const lastText = useRef("");
  // The last parsed value, kept beside the raw text it came from. Returned by
  // refresh so the poll's cadence reads the tick it just did rather than the
  // state from the render it closed over.
  const lastValue = useRef<InspectState | null>(null);

  const refresh = useCallback(async (): Promise<InspectState | null> => {
    try {
      const response = await fetch("/api/design/inspect", { cache: "no-store" });
      const text = await response.text();
      // Same reason PreviewPane compares raw text: this polls while open, and a
      // freshly-parsed object re-renders a panel full of report text every tick
      // for no change.
      if (text !== lastText.current) {
        lastText.current = text;
        lastValue.current = JSON.parse(text) as InspectState;
        setState(lastValue.current);
      }
      return lastValue.current;
    } catch {
      return lastValue.current;
    }
  }, []);

  // Read through a ref so flipping `active` does not restart the loop — see
  // usePoll's header for why a restarting loop costs bonus round trips.
  const activeRef = useRef(active);
  useEffect(() => {
    activeRef.current = active;
  });

  usePoll(
    useCallback(async () => {
      if (!activeRef.current) return IDLE_POLL_MS;
      const status = await refresh();
      return status?.running || busy ? BUSY_POLL_MS : IDLE_POLL_MS;
    }, [refresh, busy]),
  );

  // Opening the dock should show current numbers, not whatever the last tick
  // before it closed had. The gated tick above would otherwise leave it up to
  // 15 seconds stale. A fetch, not a setState — this is the effect talking to
  // an external system, which is what effects are for.
  useEffect(() => {
    if (active) void refresh();
  }, [active, refresh]);

  const post = useCallback(
    async (body: Record<string, unknown>, label: string) => {
      setBusy(label);
      setError(null);
      try {
        const response = await fetch("/api/design/inspect", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        const payload = (await response.json()) as { error?: string };
        if (!response.ok) setError(payload.error ?? "The probe failed.");
      } catch {
        setError("Could not reach the server.");
      } finally {
        setBusy(null);
        lastText.current = "";
        void refresh();
      }
    },
    [refresh],
  );

  const measurable = dev?.state === "running";
  // `state.running` is the bridge's single slot: a probe the AGENT started
  // holds it too, and the buttons have to reflect that or they just collect
  // 409s.
  const disabled = !measurable || busy !== null || Boolean(state?.running);

  return {
    state,
    results: state?.results ?? {},
    busy,
    error,
    disabled,
    measurable,
    post: (body, label) => void post(body, label),
    probe: (name, input) =>
      void post({ action: "probe", probe: name, input: input ?? {} }, name),
    flow: (steps, label) => void post({ action: "flow", steps }, label),
  };
}

/** How long ago a reading was taken. */
export function ago(timestamp: number): string {
  const seconds = Math.round((Date.now() - timestamp) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3_600) return `${Math.round(seconds / 60)}m ago`;
  return `${Math.round(seconds / 3_600)}h ago`;
}
