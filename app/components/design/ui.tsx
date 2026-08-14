"use client";

import type { Rating } from "@/lib/design/types";

/**
 * The design surface's shared vocabulary.
 *
 * Five laws live here rather than in a doc, because a law nobody can import is
 * a law that drifts:
 *
 *  1. MONO IS THE MACHINE, SANS IS THE INTERFACE. Anything the system reports —
 *     a repo url, a route, a timing, a log line — is set in mono. Labels,
 *     buttons and prose are sans. See `Value`.
 *  2. TWO SIZES. `chrome` is 12px on a 28px control; `content` is 14px on 36px.
 *     There is no third. Everything that used to be text-[10px] or text-[11px]
 *     is chrome now: with every size at the floor, size could not carry
 *     hierarchy, so nothing did.
 *  3. THREE TEXT TONES. foreground / muted / faint, from globals.css. The old
 *     six-step opacity ramp was drift, not design.
 *  4. ONE FILLED CONTROL PER REGION. `primary` is reserved for the single
 *     most-likely action in view. Everything else is `quiet` or `ghost`.
 *  5. GROUPED SPACING. gap-1.5 within a group, gap-4 between groups. This is
 *     what makes a toolbar legible without removing anything from it.
 */

type Size = "chrome" | "content";
type Variant = "primary" | "quiet" | "ghost" | "danger";

/**
 * Applied to every control here. There was no visible focus state anywhere on
 * this surface before, which made it unusable from the keyboard: an outline
 * (not a ring) so it clears the filled and bordered variants alike.
 */
const FOCUS =
  "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-foreground";

const SIZES: Record<Size, string> = {
  chrome: "h-7 gap-1.5 rounded-md px-2.5 text-xs",
  content: "h-9 gap-2 rounded-md px-4 text-sm",
};

// `enabled:` on the hovers rather than `disabled:pointer-events-none`: half the
// controls on this surface spend most of their life disabled, and their `title`
// is the only thing that explains why. Killing pointer events kills the tooltip.
const VARIANTS: Record<Variant, string> = {
  primary: "bg-foreground text-background enabled:hover:opacity-90",
  quiet:
    "border border-line-strong text-muted enabled:hover:bg-surface enabled:hover:text-foreground",
  ghost: "text-muted enabled:hover:bg-surface enabled:hover:text-foreground",
  danger:
    "border border-bad-line text-bad enabled:hover:bg-bad-soft",
};

function buttonClass(variant: Variant, size: Size, className: string): string {
  return [
    "inline-flex shrink-0 items-center justify-center font-medium whitespace-nowrap transition-colors",
    "disabled:cursor-not-allowed disabled:opacity-45",
    SIZES[size],
    VARIANTS[variant],
    FOCUS,
    className,
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Every button and button-shaped link on the surface. Renders an `<a>` when
 * given `href`, which is what the "Open in a new tab" controls need.
 *
 * Replaces `SmallButton` plus the primary-button, confirm-button and
 * ghost-button class strings that had been written out at eleven sites across
 * five files.
 */
export function Button({
  href,
  onClick,
  type = "button",
  disabled,
  variant = "quiet",
  size = "chrome",
  label,
  title,
  className = "",
  children,
}: {
  href?: string;
  onClick?: () => void;
  type?: "button" | "submit";
  disabled?: boolean;
  variant?: Variant;
  size?: Size;
  /** Accessible name, for controls whose visible content is an icon. */
  label?: string;
  title?: string;
  className?: string;
  children: React.ReactNode;
}) {
  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        aria-label={label}
        title={title ?? label}
        className={buttonClass(variant, size, className)}
      >
        {children}
      </a>
    );
  }

  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={title ?? label}
      className={buttonClass(variant, size, className)}
    >
      {children}
    </button>
  );
}

/** The shared input treatment, as a string — textareas need it too. */
export function fieldClass(size: Size = "chrome", className = ""): string {
  return [
    "min-w-0 rounded-md border border-line-strong bg-transparent",
    "placeholder:text-faint",
    "focus:border-foreground/40 focus-visible:outline-2 focus-visible:outline-offset-[-1px] focus-visible:outline-foreground",
    size === "chrome" ? "h-7 px-2 font-mono text-xs" : "px-3 py-2 text-sm",
    className,
  ]
    .filter(Boolean)
    .join(" ");
}

/** A single-line text input. Mono by default — what goes in one is machine input. */
export function Field({
  value,
  onChange,
  onKeyDown,
  placeholder,
  label,
  type = "text",
  className = "",
}: {
  value: string;
  onChange: (value: string) => void;
  onKeyDown?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  placeholder?: string;
  label: string;
  type?: "text" | "url";
  className?: string;
}) {
  return (
    <input
      type={type}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      onKeyDown={onKeyDown}
      placeholder={placeholder}
      aria-label={label}
      className={fieldClass("chrome", className)}
    />
  );
}

/* --------------------------------------------------------------- tab strip */

/**
 * A keyboard-navigable tab strip. Arrow keys move and activate, Home/End jump —
 * the WAI-ARIA automatic-activation pattern, which fits both strips here
 * because switching a tab is free and reversible.
 *
 * Both tab strips on this surface (the viewport's and the dock's) were
 * previously plain rows of buttons with no roles and no arrow keys.
 */
export function TabList({
  label,
  className = "",
  children,
}: {
  label: string;
  className?: string;
  children: React.ReactNode;
}) {
  function handleKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;

    const tabs = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[role="tab"]:not(:disabled)',
      ),
    );
    const index = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (index === -1 || tabs.length === 0) return;

    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? tabs.length - 1
          : event.key === "ArrowLeft"
            ? (index - 1 + tabs.length) % tabs.length
            : (index + 1) % tabs.length;

    tabs[next].focus();
    tabs[next].click();
  }

  return (
    <div
      role="tablist"
      aria-label={label}
      onKeyDown={handleKeyDown}
      className={`flex items-center ${className}`}
    >
      {children}
    </div>
  );
}

/**
 * One tab. Filled is the inverted treatment — law 4's one filled control.
 *
 * `selected` and `filled` come apart in exactly one place, and it is worth the
 * extra prop: the dock's strip stays on screen while the dock is closed, and
 * there a tab is still the CURRENT one (so it owns the strip's single tab stop,
 * and screen readers have exactly one selected tab, as ARIA requires) without
 * being filled, because a filled tab over a closed panel reads as open.
 */
export function Tab({
  selected,
  filled = selected,
  onClick,
  controls,
  title,
  children,
}: {
  selected: boolean;
  filled?: boolean;
  onClick: () => void;
  /** id of the panel this tab shows. */
  controls?: string;
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      aria-controls={controls}
      // Roving tabindex: one stop for the whole strip, arrows move within it.
      // Keyed to `selected`, never to `filled` — a strip where nothing is
      // filled would otherwise have no tab stop at all and be unreachable.
      tabIndex={selected ? 0 : -1}
      onClick={onClick}
      title={title}
      className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap transition-colors ${FOCUS} ${
        filled
          ? "bg-foreground text-background"
          : selected
            ? "text-foreground hover:bg-surface"
            : "text-muted hover:bg-surface hover:text-foreground"
      }`}
    >
      {children}
    </button>
  );
}

/* ------------------------------------------------------------ tone helpers */

/** Text colour for a rating. Null is "not measured", which is not a verdict. */
export function toneText(rating: Rating | null | undefined): string {
  switch (rating) {
    case "good":
      return "text-good";
    case "needs-improvement":
      return "text-warn";
    case "poor":
      return "text-bad";
    default:
      return "text-faint";
  }
}

/** Bordered, filled box for a rating — vitals cards and count chips. */
export function toneBox(rating: Rating | null | undefined): string {
  switch (rating) {
    case "good":
      return "border-good-line bg-good-soft text-good";
    case "needs-improvement":
      return "border-warn-line bg-warn-soft text-warn";
    case "poor":
      return "border-bad-line bg-bad-soft text-bad";
    default:
      return "border-line bg-surface text-faint";
  }
}

/** The status dot. 6px, so it needs the solid tone rather than a soft one. */
export function Dot({
  tone,
  className = "",
}: {
  tone: Rating | null | undefined;
  className?: string;
}) {
  const color =
    tone === "good"
      ? "bg-good"
      : tone === "needs-improvement"
        ? "bg-warn"
        : tone === "poor"
          ? "bg-bad"
          : "bg-faint";
  return (
    <span aria-hidden className={`size-1.5 shrink-0 rounded-full ${color} ${className}`} />
  );
}

/**
 * A count riding on a dock tab. This is the signature element's working part:
 * the strip is readable as a health summary without opening anything.
 */
export function Badge({
  count,
  tone,
  active,
}: {
  count: number;
  tone: Rating | null;
  active: boolean;
}) {
  if (count <= 0) return null;
  // On the active (inverted) tab the soft fills vanish into the dark ground, so
  // it borrows the tab's own colours instead.
  const style = active
    ? "bg-background/20 text-background"
    : tone === "poor"
      ? "bg-bad-soft text-bad"
      : tone === "needs-improvement"
        ? "bg-warn-soft text-warn"
        : "bg-sunken text-muted";
  return (
    <span
      className={`inline-flex h-[1.125rem] min-w-[1.125rem] items-center justify-center rounded-full px-1 font-mono text-xs leading-none tabular-nums ${style}`}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

/* ----------------------------------------------------------------- content */

/** A machine value: mono, tabular, and never wrapped mid-number. */
export function Value({
  className = "",
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <span className={`font-mono tabular-nums ${className}`}>{children}</span>
  );
}

/** The heading above a group inside a panel. */
export function PanelHeading({ children }: { children: React.ReactNode }) {
  return <h3 className="text-xs font-medium text-foreground">{children}</h3>;
}

/** The quiet line that explains why a panel is empty. */
export function Note({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-faint">{children}</p>;
}

/** An error, wherever one needs saying inline. */
export function ErrorNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-md border border-bad-line bg-bad-soft px-3 py-2 text-xs text-bad">
      {children}
    </p>
  );
}

/**
 * A preformatted report — log tails, render profiles, console dumps. Mono, 12px
 * (up from 10), and sunken so it reads as a well rather than another band.
 */
export function Well({
  className = "",
  children,
  ...rest
}: React.ComponentProps<"pre">) {
  return (
    <pre
      {...rest}
      className={`overflow-auto rounded-md border border-line bg-sunken p-3 font-mono text-xs leading-5 whitespace-pre-wrap text-muted ${className}`}
    >
      {children}
    </pre>
  );
}
