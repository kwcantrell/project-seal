import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The allowlist is enforced where execution happens — `/api/chat` and
 * `/api/design/*` via `guard()`. Those checks are the security boundary and
 * none of them move here.
 *
 * What these tests defend is the layer above: a signed-in user who is not on
 * the allowlist used to see "Open design surface" on the dashboard, click
 * through to a fully rendered surface, type a message, and only then learn —
 * from a 403 — that none of it was ever for them. The UI advertised a
 * capability the server would refuse.
 *
 * These pages are async Server Components, which Vitest cannot render (see
 * `next/dist/docs/01-app/02-guides/testing/vitest.md`). It does not need to:
 * they are async functions returning an element tree, so the tests call them
 * and read the tree. Child components are never invoked, but their elements
 * still carry the props and string children that the assertions look at.
 *
 * `@/lib/dal` is mocked because it reaches for `next/headers`, which only
 * exists inside a request scope. `next/navigation` is mocked so `redirect()`
 * can be observed; the fake throws like the real one, which is also what stops
 * the rest of the render.
 */

const getCurrentUser = vi.fn();
const redirect = vi.fn((path: string) => {
  throw new Error(`NEXT_REDIRECT:${path}`);
});

// A hidden section and a bounced url are both silent, so the log is the only
// place a misconfigured allowlist can announce itself. Silenced here, asserted
// below.
const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

vi.mock("@/lib/dal", () => ({ getCurrentUser }));
vi.mock("next/navigation", () => ({ redirect }));

// `next/link` calls `createContext` at import time, which React's react-server
// build — the resolve condition that makes `server-only` modules importable at
// all — does not provide. Swapping it for a plain "a" keeps the element type
// valid and leaves `href` and the children exactly where the walkers look.
vi.mock("next/link", () => ({ default: "a" }));

// `@ai-sdk/react` needs `createContext` for the same reason and hits the same
// wall. These pages only mount the chat panel — nothing here streams a turn —
// so the hook is stubbed with its documented return shape rather than the
// package being made resolvable, which would mean giving up the `react-server`
// condition that makes every `server-only` module in `lib/` importable at all.
vi.mock("@ai-sdk/react", () => ({
  useChat: () => ({
    id: "test-chat",
    messages: [],
    status: "ready",
    error: undefined,
    sendMessage: vi.fn(),
    regenerate: vi.fn(),
    stop: vi.fn(),
    clearError: vi.fn(),
    resumeStream: vi.fn(),
    addToolOutput: vi.fn(),
    setMessages: vi.fn(),
  }),
}));

// The logout action pulls in the Supabase client, which validates the public
// Supabase variables at import and throws without them. Nothing here signs out.
vi.mock("@/app/actions/auth", () => ({ logout: vi.fn() }));

// The chat store reaches the same client the same way, and these pages now load
// a chat before rendering the panel. Stubbed rather than given fake Supabase
// variables, because what is being asserted here is who may *see* each page —
// a test that also opened a socket to a bogus URL would be slower and no more
// convincing.
vi.mock("@/lib/chat/store", () => ({
  resolveOrCreateChat: vi.fn(async () => ({
    id: "00000000-0000-4000-8000-000000000000",
    messages: [],
  })),
}));

// Matches CHAT_ALLOWED_USER_IDS in vitest.config.mts.
const ALLOWED = "11111111-1111-4111-8111-111111111111";
const STRANGER = "22222222-2222-4222-8222-222222222222";

const { default: DashboardPage } = await import("@/app/dashboard/page");
const { default: ChatPage } = await import("@/app/dashboard/chat/page");
const { default: DesignPage } = await import("@/app/dashboard/design/page");

function signedInAs(id: string) {
  getCurrentUser.mockResolvedValue({
    id,
    email: "user@example.com",
    name: null,
    image: null,
  });
}

/**
 * Duck-typed rather than `isValidElement`, so the walkers do not depend on what
 * React's `react-server` build happens to export.
 */
function isElement(node: unknown): node is { props: Record<string, unknown> } {
  return typeof node === "object" && node !== null && "props" in node;
}

/**
 * The parts of an element that hold more tree: its children, plus any
 * element-valued prop.
 *
 * A component can take its content through named slots rather than children —
 * `DesignShell` takes `chat` and `preview`, because they are two peers and
 * neither is "the" content. Walking `children` alone would report the design
 * page as empty. Props that are plain strings are deliberately not followed, or
 * every `className` and `title` would land in the text.
 */
function slotsOf(node: { props: Record<string, unknown> }): unknown[] {
  return Object.entries(node.props)
    .filter(
      ([key, value]) =>
        key === "children" || Array.isArray(value) || isElement(value),
    )
    .map(([, value]) => value);
}

/** Every string leaf of the tree, in order. */
function textOf(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (isElement(node)) return slotsOf(node).map(textOf).join("");
  return "";
}

/** Every `href` prop in the tree — what the user can actually navigate to. */
function hrefsOf(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(hrefsOf);
  if (!isElement(node)) return [];
  const nested = slotsOf(node).flatMap(hrefsOf);
  return typeof node.props.href === "string"
    ? [node.props.href, ...nested]
    : nested;
}

beforeEach(() => {
  getCurrentUser.mockReset();
  redirect.mockClear();
  warn.mockClear();
});

describe("dashboard agent links", () => {
  it("offers the design surface to an allowlisted user", async () => {
    signedInAs(ALLOWED);

    const tree = await DashboardPage();

    expect(textOf(tree)).toContain("Open design surface");
    expect(hrefsOf(tree)).toContain("/dashboard/design");
  });

  it("does not advertise the chat surface to anyone", async () => {
    // The chat surface still exists and still enforces the allowlist itself —
    // it is just no longer something the dashboard points at.
    signedInAs(ALLOWED);

    const tree = await DashboardPage();

    expect(textOf(tree)).not.toContain("Open agent chat");
    expect(hrefsOf(tree)).not.toContain("/dashboard/chat");
  });

  it("shows a user who is not on the allowlist nothing to click", async () => {
    signedInAs(STRANGER);

    const tree = await DashboardPage();
    const text = textOf(tree);

    expect(text).not.toContain("Open design surface");
    // The whole section goes, heading and copy included. A section whose only
    // remaining content explains why it is empty is worse than no section.
    expect(text).not.toContain("Restricted to allowlisted accounts");
    expect(hrefsOf(tree)).not.toContain("/dashboard/design");

    // The rest of the dashboard is untouched — otherwise this suite would pass
    // just as happily against a page that failed to render at all.
    expect(text).toContain("Sign out");
    expect(text).toContain("Change password");
  });

  it("names the user and the variable in the log when it hides the section", async () => {
    // The failure this exists for is a deploy with CHAT_ALLOWED_USER_IDS unset
    // or mistyped. The page cannot tell that apart from a stranger visiting, so
    // it says who was refused and which variable decided it, and the operator
    // compares that id against the one on their own dashboard.
    signedInAs(STRANGER);

    await DashboardPage();

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("CHAT_ALLOWED_USER_IDS"),
    );
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(STRANGER));
  });

  it("says nothing about a user who is allowed", async () => {
    signedInAs(ALLOWED);

    await DashboardPage();

    expect(warn).not.toHaveBeenCalled();
  });

  it("is case-insensitive about the allowlisted id", async () => {
    // Supabase ids are lowercase, but a hand-copied allowlist entry may not be.
    // The allowlist itself normalises; this proves the caller does not undo it.
    signedInAs(ALLOWED.toUpperCase());

    expect(textOf(await DashboardPage())).toContain("Open design surface");
  });
});

describe("agent pages reached by url", () => {
  it("sends a user who is not on the allowlist back to the dashboard", async () => {
    signedInAs(STRANGER);

    // The point of the check: the surface must not render for them at all,
    // hidden link or not.
    await expect(ChatPage()).rejects.toThrow(/NEXT_REDIRECT/);
    expect(redirect).toHaveBeenCalledWith("/dashboard");

    redirect.mockClear();

    await expect(DesignPage()).rejects.toThrow(/NEXT_REDIRECT/);
    expect(redirect).toHaveBeenCalledWith("/dashboard");
  });

  it("logs each bounce, naming the surface that refused", async () => {
    // Landing back on a dashboard with no Agent section explains nothing on its
    // own, and this is the path someone takes when a link they had bookmarked
    // stops working — the moment an operator most needs a log line.
    signedInAs(STRANGER);

    await expect(ChatPage()).rejects.toThrow(/NEXT_REDIRECT/);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("dashboard/chat"));

    warn.mockClear();

    await expect(DesignPage()).rejects.toThrow(/NEXT_REDIRECT/);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("dashboard/design"),
    );
  });

  it("renders both surfaces for an allowlisted user", async () => {
    signedInAs(ALLOWED);

    expect(textOf(await ChatPage())).toContain("Agent");
    expect(textOf(await DesignPage())).toContain("Design");
    expect(redirect).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
