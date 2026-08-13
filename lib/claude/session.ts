import "server-only";

import { createHmac } from "node:crypto";

import { BRIDGE_TOKEN } from "@/lib/claude/config";

/**
 * Turns a user plus an opaque conversation key into the session id the CLI uses.
 *
 * **This is an authorization control, not an id generator.** The route used to
 * accept a `sessionId` from the client and hand it to `--resume` unchanged, so
 * any allowlisted user who learned or guessed another's id could replay that
 * conversation — transcripts include whatever the earlier turn read. Binding the
 * id to the user makes that unaddressable: the caller's own id is an input, so
 * naming someone else's conversation key still lands in your own session.
 *
 * Derived rather than stored because there is nowhere to store it. The app has
 * no tables, and the only turn state — `lib/claude/registry.ts` — is in-memory,
 * per-worker and gone on restart. A remembered mapping would therefore have to
 * fail open after every deploy, which is precisely when it would be trusted.
 */

/**
 * Domain-separated from the bridge token rather than requiring new config.
 *
 * The token is already mandatory and secret, but reusing a key across two
 * purposes is how one protocol's output becomes another's forgery. Hashing it
 * behind a fixed label means holding session ids tells you nothing about the
 * token, and the operator has one less thing to set. `CHAT_SESSION_SECRET`
 * overrides it for anyone who would rather rotate the two independently.
 */
const SECRET: string | Buffer =
  process.env.CHAT_SESSION_SECRET?.trim() ||
  createHmac("sha256", BRIDGE_TOKEN).update("project-seal.session-id.v1").digest();

/**
 * Formats 16 bytes as a uuid, with the version and variant bits set.
 *
 * The shape is not cosmetic: the value becomes an argv token and a path segment
 * under `~/.claude/projects/` inside the container, and the bridge rejects
 * anything that is not uuid-shaped.
 */
function uuidFromBytes(digest: Buffer): string {
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50; // version 5 — name-based, which this is
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // RFC 4122 variant
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function deriveSessionId(userId: string, conversationId: string): string {
  // NUL-separated so the boundary between the two inputs cannot be shifted:
  // concatenating them plainly would make ("ab","c") and ("a","bc") the same
  // session, which a user could exploit by choosing a conversation id that
  // completes someone else's user id.
  const digest = createHmac("sha256", SECRET)
    .update(`${userId}\0${conversationId}`)
    .digest();

  return uuidFromBytes(digest);
}
