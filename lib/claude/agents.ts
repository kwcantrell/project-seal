/**
 * Which agent a turn may ask to run as.
 *
 * The definitions themselves live in `docker/agents.mjs` — this side only names
 * them, because the bridge owns the CLI's argv and validates the name again on
 * arrival. Two lists that must agree, and `tests/agents.spec.ts` asserts they do.
 *
 * That test is not tidiness. The CLI errors on an unresolvable `--agent` only
 * outside `stream-json` and outside `--resume`, and the bridge is always both,
 * so a name that drifted apart from the container's would be *silently ignored*:
 * the turn would run as the ordinary agent while the toggle, the chip and the
 * composer all said otherwise. The bridge's 400 is what catches it, and this
 * pairing is what stops it happening in the first place.
 *
 * No `server-only` guard: the client picks the value, so this has to be
 * importable from a component. It carries no secret.
 */

/** The ordinary agent — the default, and what "Debug mode off" means. */
export const DEFAULT_AGENT = "default";

/** The Next.js debugging and profiling specialist. Design surface only. */
export const NEXTJS_DOCTOR = "nextjs-doctor";

export const CHAT_AGENTS = [DEFAULT_AGENT, NEXTJS_DOCTOR] as const;

export type ChatAgent = (typeof CHAT_AGENTS)[number];
