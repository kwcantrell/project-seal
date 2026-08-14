"use client";

import { useRef, useState } from "react";

import { useSplit } from "@/app/components/design/use-split";
import { Tab, TabList } from "@/app/components/design/ui";

/**
 * The page's two halves, and the handle between them.
 *
 * The split used to be a hard `w-[28rem]`, which on a wide monitor left the
 * chat cramped and the preview merely large — one number serving two jobs it
 * could not both do. Now it is the user's to set, and it is remembered.
 *
 * Below `lg` the two halves stop trying to share a screen and become a pair of
 * tabs. Both stay MOUNTED either way — the chat holds a live stream and the
 * preview holds three iframes, and none of that survives being unmounted to
 * save a few pixels.
 *
 * A client component with server-rendered children: the page stays a server
 * component doing its auth, and passes the two halves in as props.
 */
export function DesignShell({
  chat,
  preview,
}: {
  chat: React.ReactNode;
  preview: React.ReactNode;
}) {
  const [narrowTab, setNarrowTab] = useState<"chat" | "preview">("chat");
  const containerRef = useRef<HTMLDivElement>(null);

  const split = useSplit({
    containerRef,
    storageKey: "seal.design.split",
    initial: 480,
    min: 320,
    max: 960,
    axis: "x",
    label: "Chat pane width",
  });

  return (
    <main ref={containerRef} className="flex h-dvh w-full flex-col lg:flex-row">
      <TabList
        label="Pane"
        className="shrink-0 gap-1 border-b border-line px-4 py-2 lg:hidden"
      >
        <Tab selected={narrowTab === "chat"} onClick={() => setNarrowTab("chat")}>
          Chat
        </Tab>
        <Tab
          selected={narrowTab === "preview"}
          onClick={() => setNarrowTab("preview")}
        >
          App
        </Tab>
      </TabList>

      <div
        // The width is a variable so it can apply at `lg` and above only —
        // an inline width would also apply to the stacked layout, where the
        // pane should simply be the screen.
        style={{ "--pane-width": `${split.size}px` } as React.CSSProperties}
        // `lg:flex-none` because the stacked layout needs flex-1 to fill the
        // screen and the split layout must not — there, the width is the point.
        className={`min-h-0 w-full shrink-0 flex-col px-5 py-5 lg:flex lg:w-[var(--pane-width)] lg:flex-none ${
          narrowTab === "chat" ? "flex flex-1" : "hidden"
        }`}
      >
        {chat}
      </div>

      <div
        {...split.separatorProps}
        className="group relative hidden w-1.5 shrink-0 cursor-col-resize bg-line transition-colors hover:bg-line-strong focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-foreground lg:block"
      >
        <span
          aria-hidden
          className="absolute inset-y-0 left-1/2 my-auto h-8 w-px -translate-x-1/2 rounded-full bg-faint/50 transition-colors group-hover:bg-faint"
        />
      </div>

      <div
        className={`min-h-0 min-w-0 flex-1 flex-col lg:flex ${
          narrowTab === "preview" ? "flex" : "hidden"
        }`}
      >
        {preview}
      </div>
    </main>
  );
}
