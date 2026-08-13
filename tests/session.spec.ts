import { describe, expect, it } from "vitest";

import { deriveSessionId } from "@/lib/claude/session";

/**
 * Session ids are derived from the user rather than accepted from them.
 *
 * The hole this closes: the route used to take a client-supplied `sessionId` and
 * pass it straight to `--resume`, so any allowlisted user who learned another's
 * id could replay that whole conversation — including whatever files and secrets
 * the earlier turn had read. There is no persistence layer to record ownership
 * in, so ownership is made structural instead: you cannot name a session that is
 * not yours, because your own id is an input to the name.
 */

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";

describe("deriveSessionId", () => {
  it("is stable for the same user and conversation", () => {
    expect(deriveSessionId(ALICE, "chat-1")).toBe(deriveSessionId(ALICE, "chat-1"));
  });

  it("gives different users different sessions for the same conversation id", () => {
    // The whole point: Bob replaying Alice's conversation id reaches his own
    // session, not hers.
    expect(deriveSessionId(BOB, "chat-1")).not.toBe(deriveSessionId(ALICE, "chat-1"));
  });

  it("separates conversations for one user", () => {
    expect(deriveSessionId(ALICE, "chat-1")).not.toBe(deriveSessionId(ALICE, "chat-2"));
  });

  it("cannot be confused by shifting the boundary between the two inputs", () => {
    // Without a separator, ("ab","c") and ("a","bc") would hash identically and
    // one user could land in another's session by choosing their id carefully.
    expect(deriveSessionId("ab", "c")).not.toBe(deriveSessionId("a", "bc"));
  });

  it("produces a well-formed uuid, because it becomes argv and a path segment", () => {
    const id = deriveSessionId(ALICE, "chat-1");
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it("never echoes its inputs", () => {
    // It lands in `~/.claude/projects/<id>` inside the container; a user id in
    // that path would leak one user's identity to anything reading the volume.
    const id = deriveSessionId(ALICE, "chat-1");
    expect(id).not.toContain(ALICE.slice(0, 8));
    expect(id).not.toContain("chat-1");
  });
});
