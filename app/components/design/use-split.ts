"use client";

import { useCallback, useState, useSyncExternalStore } from "react";

/**
 * A draggable, remembered pane size — used twice: the chat/preview split, and
 * the dock's height.
 *
 * This is the most direct answer to "make it more open": rather than guessing a
 * size that suits every screen and every task, the surface lets the user set it
 * and then remembers. The old layout hard-coded `w-[28rem]` and a
 * `max-h-[26rem]` drawer, which on a wide monitor left the chat cramped and the
 * preview short at the same time.
 *
 * The stored size comes through `useSyncExternalStore` rather than an effect,
 * because localStorage IS an external store and this subtree renders on the
 * server. That is what `getServerSnapshot` is for: the server and the hydrating
 * render both use the default, and React re-renders with the stored value
 * immediately after — no mismatch, and no state written from an effect.
 *
 * The container is passed in rather than returned. The hook needs it only in
 * pointer handlers (to clamp against the space actually available), and owning
 * it here would mean handing a ref back out to be read during render.
 */

type Axis = "x" | "y";

/**
 * Everything to the other side of the handle keeps at least this much.
 *
 * A default, because "the other side" is not the same size as the container:
 * the dock's container is the whole right pane, which also holds the header
 * and the session panel, so the preview's share is what is left after those.
 * Callers whose container carries more than the two panes raise it.
 */
const DEFAULT_RESERVE = 160;

export type Split = {
  size: number;
  /** True while a drag is in flight — callers disable transitions with it. */
  dragging: boolean;
  /** Spread onto the drag handle. Carries the separator role and keyboard support. */
  separatorProps: React.ComponentProps<"div">;
};

export function useSplit({
  containerRef,
  storageKey,
  initial,
  min,
  max,
  axis,
  label,
  reserve = DEFAULT_RESERVE,
}: {
  /** The element the size is measured inside. */
  containerRef: React.RefObject<HTMLDivElement | null>;
  storageKey: string;
  initial: number;
  min: number;
  max: number;
  /** How much of the container this pane may never take. */
  reserve?: number;
  /**
   * "x" measures from the container's LEFT edge (a pane on the left), "y" from
   * its BOTTOM edge (a dock at the bottom). Those are the two this surface has.
   */
  axis: Axis;
  label: string;
}): Split {
  const stored = useSyncExternalStore(
    subscribe,
    useCallback(() => read(storageKey), [storageKey]),
    // Nothing is stored as far as the server is concerned.
    () => null,
  );

  // Set the moment the user touches the handle, and authoritative from then on.
  // `stored` is the starting point, not a live channel: re-reading it mid-drag
  // would let another tab yank the handle out of someone's hand.
  const [local, setLocal] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);

  // Clamped against the fixed stops only. The container-relative stop needs the
  // ref, which belongs in the handlers below rather than in a render path.
  const size = Math.max(min, Math.min(max, local ?? stored ?? initial));

  const clamp = useCallback(
    (value: number) => {
      const container = containerRef.current;
      const available = container
        ? (axis === "x" ? container.clientWidth : container.clientHeight) -
          reserve
        : max;
      const ceiling = Math.max(min, Math.min(max, available));
      return Math.max(min, Math.min(ceiling, value));
    },
    [axis, containerRef, max, min, reserve],
  );

  const commit = useCallback(
    (value: number) => {
      const next = clamp(value);
      setLocal(next);
      try {
        window.localStorage.setItem(storageKey, String(Math.round(next)));
      } catch {
        // Private mode, quota, a blocked origin — a size that is not remembered
        // is not worth an error boundary.
      }
    },
    [clamp, storageKey],
  );

  const fromPointer = useCallback(
    (event: { clientX: number; clientY: number }) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return null;
      return axis === "x"
        ? event.clientX - rect.left
        : rect.bottom - event.clientY;
    },
    [axis, containerRef],
  );

  const separatorProps: React.ComponentProps<"div"> = {
    role: "separator",
    // The orientation of the SEPARATOR, not of the axis it moves along: a
    // handle between left and right panes is a vertical separator.
    "aria-orientation": axis === "x" ? "vertical" : "horizontal",
    "aria-label": label,
    "aria-valuenow": Math.round(size),
    "aria-valuemin": min,
    "aria-valuemax": max,
    tabIndex: 0,
    onPointerDown: (event) => {
      // Primary button only. Without this a right- or middle-click on the
      // handle starts a drag, and the release commits a new size.
      if (event.button !== 0) return;
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    },
    onPointerMove: (event) => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      const next = fromPointer(event);
      // Not committed on every frame: this fires at pointer rate, and writing
      // localStorage that often is the one thing here that would actually cost
      // something.
      if (next !== null) setLocal(clamp(next));
    },
    onPointerUp: (event) => {
      if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
      event.currentTarget.releasePointerCapture(event.pointerId);
      setDragging(false);
      commit(fromPointer(event) ?? size);
    },
    /**
     * The drag that never gets a pointerup.
     *
     * A touch or pen gesture the browser takes over, or an OS interruption,
     * fires `pointercancel` and drops the capture — so `onPointerUp` returns at
     * its capture check and `dragging` stays true forever. Callers gate on it:
     * the dock keeps `pointer-events-none` on its panel, and nothing inside is
     * clickable again until a fresh drag completes. Keep the size reached, drop
     * the flag.
     */
    onPointerCancel: () => {
      setDragging(false);
      commit(size);
    },
    onLostPointerCapture: () => setDragging(false),
    onKeyDown: (event) => {
      // A splitter that can only be dragged is a splitter half the users cannot
      // reach. Arrows nudge, shift coarsens, Home/End go to the stops.
      const step = event.shiftKey ? 64 : 16;
      const grow = axis === "x" ? "ArrowRight" : "ArrowUp";
      const shrink = axis === "x" ? "ArrowLeft" : "ArrowDown";

      if (event.key === grow) commit(size + step);
      else if (event.key === shrink) commit(size - step);
      else if (event.key === "Home") commit(min);
      else if (event.key === "End") commit(max);
      else return;

      event.preventDefault();
    },
  };

  return { size, dragging, separatorProps };
}

/** Cross-tab only: a size changed in another tab lands on the next render. */
function subscribe(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  return () => window.removeEventListener("storage", onChange);
}

function read(key: string): number | null {
  try {
    const value = Number(window.localStorage.getItem(key));
    return Number.isFinite(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}
