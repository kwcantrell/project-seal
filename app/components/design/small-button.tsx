"use client";

/**
 * The bordered small control used across the design surface's header and
 * dev-server controls — as a button, or as a link when `href` is given.
 *
 * One definition on purpose: this style had been written out three times
 * across two files (the dev-server buttons, the reload icon, the open-in-new-
 * tab link), so a hover or dark-mode tweak meant finding all three.
 */
export function SmallButton({
  href,
  onClick,
  disabled,
  label,
  children,
}: {
  href?: string;
  onClick?: () => void;
  disabled?: boolean;
  /** Accessible name, for controls whose visible content is an icon. */
  label?: string;
  children: React.ReactNode;
}) {
  const className =
    "rounded-md border border-black/15 px-2 py-1 text-xs text-foreground/70 transition-colors hover:bg-black/5 disabled:opacity-50 dark:border-white/20 dark:hover:bg-white/5";

  if (href) {
    return (
      <a
        href={href}
        target="_blank"
        rel="noreferrer"
        aria-label={label}
        title={label}
        className={className}
      >
        {children}
      </a>
    );
  }

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-label={label}
      title={label}
      className={className}
    >
      {children}
    </button>
  );
}
