import "server-only";

/**
 * Who may make this server execute something on their behalf.
 *
 * Deliberately its own module rather than living in `lib/claude/config.ts`:
 * that module validates the sandbox bridge settings and **throws at import**
 * when they are missing. The host-side script action has nothing to do with the
 * bridge, and importing the allowlist should not be able to take the dashboard
 * down over an unrelated missing variable.
 *
 * One list for every execution path — the chat turn, the sandbox sign-in, and
 * the script action — because the thing being granted is identical in all three
 * cases. A second list would eventually disagree with this one, and the
 * direction it disagrees in is "someone still has access after being removed".
 */

/**
 * Fails closed. An unset or empty allowlist denies everyone rather than allowing
 * everyone — the failure mode of the inverse is "a deploy without this variable
 * hands a shell to every registered user", which nothing downstream would catch.
 */
const ALLOWED_USER_IDS: ReadonlySet<string> = new Set(
  (process.env.CHAT_ALLOWED_USER_IDS ?? "")
    .split(",")
    // Supabase ids are lowercase uuids; normalising means a copy-pasted
    // uppercase entry grants access rather than silently never matching.
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean),
);

export function isAgentAllowed(userId: string): boolean {
  return ALLOWED_USER_IDS.has(userId.toLowerCase());
}
