"use client";

/**
 * The frame every instrument panel shares: a title, one line saying what you
 * are looking at, and this panel's own actions on the right.
 *
 * The consistency is the point. Six sections used to stack inside one scrolling
 * drawer, each with its own idea of where its heading and buttons went, and the
 * probe buttons for all six sat together in a row at the top — so the control
 * that produced a reading was never next to the reading. Here, the button that
 * fills a panel is in that panel's header, in the same place every time.
 */
export function Instrument({
  id,
  title,
  hint,
  actions,
  children,
}: {
  id: string;
  title: string;
  hint?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section
      id={id}
      role="tabpanel"
      aria-label={title}
      // Focusable because it scrolls: a keyboard user leaving the tab strip has
      // to be able to reach the content it just revealed.
      tabIndex={0}
      className="h-full overflow-y-auto px-5 py-4 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-foreground"
    >
      <header className="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0">
          <h3 className="text-xs font-medium text-foreground">{title}</h3>
          {hint && <p className="mt-0.5 text-xs text-faint">{hint}</p>}
        </div>
        {actions && (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            {actions}
          </div>
        )}
      </header>

      {children}
    </section>
  );
}

/** Where a panel says it has nothing yet, and which button would change that. */
export function Empty({ children }: { children: React.ReactNode }) {
  return (
    <p className="rounded-md border border-dashed border-line px-3 py-6 text-center text-xs text-faint">
      {children}
    </p>
  );
}
