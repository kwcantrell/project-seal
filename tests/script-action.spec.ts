import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `runScriptAction` executes a shell script **on the host**, as the Next
 * server's own uid — outside the container that exists to contain exactly this
 * kind of thing. That makes it the more dangerous of the two execution paths,
 * not the lesser one, so it gets the same allowlist as the chat route.
 *
 * `verifySession` is mocked because it reaches for `next/headers`, which only
 * exists inside a request scope; the interesting question here is what happens
 * *after* it returns a user, which is the part that was missing.
 */

const verifySession = vi.fn();
const runScript = vi.fn();

vi.mock("@/lib/dal", () => ({ verifySession }));

vi.mock("@/lib/scripts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/scripts")>()),
  runScript,
}));

// Matches CHAT_ALLOWED_USER_IDS in vitest.config.mts.
const ALLOWED = "11111111-1111-4111-8111-111111111111";
const STRANGER = "22222222-2222-4222-8222-222222222222";

const { runScriptAction } = await import("@/app/actions/scripts");

beforeEach(() => {
  verifySession.mockReset();
  runScript.mockReset();
  runScript.mockResolvedValue({
    ok: true,
    exitCode: 0,
    stdout: "hello",
    stderr: "",
    durationMs: 1,
  });
});

describe("runScriptAction authorization", () => {
  it("refuses an authenticated user who is not on the allowlist", async () => {
    verifySession.mockResolvedValue({ id: STRANGER, email: "stranger@example.com" });

    const result = await runScriptAction("hello");

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/not allowed/i);
    // The point of the check: the subprocess must never start.
    expect(runScript).not.toHaveBeenCalled();
  });

  it("allows a user on the allowlist", async () => {
    verifySession.mockResolvedValue({ id: ALLOWED, email: "kalen@example.com" });

    const result = await runScriptAction("hello");

    expect(result.ok).toBe(true);
    expect(runScript).toHaveBeenCalledWith("hello");
  });

  it("is case-insensitive about the allowlisted id", async () => {
    // Supabase ids are lowercase, but a hand-copied allowlist entry may not be.
    verifySession.mockResolvedValue({ id: ALLOWED.toUpperCase(), email: "k@example.com" });

    expect((await runScriptAction("hello")).ok).toBe(true);
  });

  it("rejects an unknown script id before running anything", async () => {
    verifySession.mockResolvedValue({ id: ALLOWED, email: "kalen@example.com" });

    const result = await runScriptAction("../../etc/passwd");

    expect(result.ok).toBe(false);
    expect(runScript).not.toHaveBeenCalled();
  });
});
