"use client";

import { Empty, Instrument } from "@/app/components/design/instruments/shell";
import { ago, type Inspect } from "@/app/components/design/use-inspect";
import { toneBox, Value } from "@/app/components/design/ui";
import type { VitalMetric } from "@/lib/design/types";

/** The order the strip reads in: what the user waited for, in order. */
const VITAL_KEYS = ["ttfb", "fcp", "lcp", "cls", "inp"] as const;

const VITAL_LABELS: Record<string, string> = {
  ttfb: "TTFB",
  fcp: "FCP",
  lcp: "LCP",
  cls: "CLS",
  inp: "INP",
};

/**
 * The five metrics, rated. The rating comes from the bridge (docker/probes.mjs)
 * rather than being computed here, so the number the agent calls "poor" is the
 * one shown in red.
 *
 * This is the dock's landing tab, so it also carries the two facts that are
 * true of the whole surface rather than of any one probe: when anything was
 * last measured, and whether Next's own dev tools are available to the agent.
 */
export function VitalsPanel({
  id,
  inspect,
}: {
  id: string;
  inspect: Inspect;
}) {
  const { results, state } = inspect;
  const vitals = results.vitals?.data?.vitals ?? null;
  const ranAt = Math.max(
    0,
    ...Object.values(results).map((result) => result.ranAt ?? 0),
  );

  return (
    <Instrument
      id={id}
      title="Core Web Vitals"
      hint="Measured in Claude’s browser — the App tab’s iframe is cross-origin, so nothing on this page can read it."
    >
      {!vitals ? (
        <Empty>{results.vitals?.error ?? "Nothing measured yet. Press Measure."}</Empty>
      ) : (
        <>
          {/* Flex, not a grid: `auto-fill` invents tracks for cards that do not
              exist, so five metrics in a wide dock sat bunched at the left with
              sixty per cent of the row empty. These share the row and stop
              growing before a three-character reading gets its own postcode. */}
          <div className="flex flex-wrap gap-2">
            {VITAL_KEYS.map((key) => {
              const metric = vitals.metrics[key];
              if (!metric) return null;
              return (
                <div
                  key={key}
                  title={
                    metric.absent ??
                    `good ≤ ${format(key, metric.good)}, poor > ${format(key, metric.poor)}`
                  }
                  className={`min-w-32 max-w-52 flex-1 basis-32 rounded-md border px-3 py-2 ${toneBox(metric.rating)}`}
                >
                  <div className="flex items-baseline justify-between gap-2">
                    <span className="text-xs font-medium tracking-wide uppercase opacity-80">
                      {VITAL_LABELS[key]}
                    </span>
                    <Value className="text-xs">
                      {metric.value === null ? "—" : format(key, metric.value)}
                    </Value>
                  </div>
                  <div className="mt-2 h-1 w-full overflow-hidden rounded-full bg-current/15">
                    <div
                      className="h-full rounded-full bg-current"
                      style={{ width: `${barWidth(metric)}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          {vitals.lcpElement && (
            <p className="mt-3 text-xs text-faint">
              Largest paint:{" "}
              <Value className="text-foreground">{vitals.lcpElement}</Value>
            </p>
          )}
        </>
      )}

      {/* `nextMcp?`, not just `state?`: useInspect stores whatever body came
          back regardless of status, and the route's own 502 envelope carries
          `results` and `flows` but no `nextMcp`. One timed-out poll would
          otherwise unmount the tree. */}
      <p className="mt-4 border-t border-line pt-3 text-xs text-faint">
        {ranAt > 0 ? `Last measured ${ago(ranAt)}. ` : ""}
        {state?.nextMcp?.available
          ? "Next.js dev tools are available to the agent — build, type and runtime errors straight from the dev server."
          : "This repo’s dev server does not expose Next’s /_next/mcp, so the agent profiles through the browser only."}
      </p>
    </Instrument>
  );
}

/** How full the bar reads. Capped so a catastrophic value still renders as full. */
function barWidth(metric: VitalMetric): number {
  if (metric.value === null) return 0;
  return Math.max(3, Math.min(100, (metric.value / (metric.poor * 1.25)) * 100));
}

function format(key: string, value: number): string {
  if (key === "cls") return value.toFixed(3);
  return value >= 1_000
    ? `${(value / 1_000).toFixed(2)}s`
    : `${Math.round(value)}ms`;
}
