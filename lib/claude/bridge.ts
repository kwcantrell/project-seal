import "server-only";

import { BRIDGE_TOKEN, BRIDGE_URL } from "@/lib/claude/config";

/**
 * Authenticated calls to the in-container bridge, and the one place that
 * decides what its answers mean.
 *
 * The mapping below exists as a single function because two hand-written
 * copies of it disagreed: one route read a 404 as "the sandbox is down", the
 * other as "the sandbox is up but in chat mode", so two components polled
 * together rendered contradictory states, and a transient 5xx claimed design
 * mode was available when nothing had said so. The three states are:
 *
 *   running=false                 nothing answered — the container is not up
 *   running=true, design=false    the bridge answered, but has no design
 *                                 runtime (chat mode) or could not serve it
 *   running=true, design=true     a design payload came back
 *
 * `error` is set only for the middle case when the bridge answered with a
 * status rather than a design payload, so the UI can distinguish "start it in
 * design mode" from "something is broken in there".
 */

/** Long enough for the bridge's own work, short enough to fail a dead socket fast. */
const DEFAULT_TIMEOUT_MS = 10_000;

export function bridgeFetch(
  path: string,
  { method = "GET", body, timeoutMs = DEFAULT_TIMEOUT_MS }: {
    method?: string;
    body?: unknown;
    timeoutMs?: number;
  } = {},
): Promise<Response> {
  return fetch(`${BRIDGE_URL}${path}`, {
    method,
    headers: {
      "X-Bridge-Token": BRIDGE_TOKEN,
      ...(method === "GET" ? {} : { "Content-Type": "application/json" }),
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
    signal: AbortSignal.timeout(timeoutMs),
    cache: "no-store",
  });
}

export type BridgeStatus = {
  running: boolean;
  designMode: boolean;
  error?: string;
} & Record<string, unknown>;

/** GETs a bridge status endpoint and normalises it into the shape above. */
export async function bridgeStatus(path: string): Promise<BridgeStatus> {
  let response: Response;
  try {
    response = await bridgeFetch(path);
  } catch {
    // "Not running" is a normal state with a known fix, not a server error.
    return { running: false, designMode: false };
  }

  if (response.status === 404) {
    // The bridge is up and answering; this route simply does not exist there,
    // which is exactly what chat mode looks like.
    return { running: true, designMode: false };
  }

  if (!response.ok) {
    return {
      running: true,
      designMode: false,
      error: `The sandbox returned ${response.status}.`,
    };
  }

  try {
    return { running: true, designMode: true, ...(await response.json()) };
  } catch {
    return { running: true, designMode: false, error: "The sandbox sent a malformed response." };
  }
}
