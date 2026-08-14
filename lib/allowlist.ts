import "server-only";

/**
 * Who may make this server execute something on their behalf.
 *
 * Deliberately its own module rather than living in `lib/claude/config.ts`:
 * that module validates the sandbox bridge settings and **throws at import**
 * when they are missing. `app/dashboard/page.tsx` imports this to decide
 * whether to offer the agent links at all, and drawing the dashboard has
 * nothing to do with the bridge — importing the allowlist should not be able to
 * take the page down over an unrelated missing variable.
 *
 * One list for every path — the chat turn, the design surface, the sandbox
 * sign-in, and the links that lead to them — because the thing being granted is
 * identical in each case. A second list would eventually disagree with this
 * one, and the direction it disagrees in is "someone still has access after
 * being removed".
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

/**
 * One format for every refusal, wherever it happens.
 *
 * The page-level checks are silent by construction: a section that is not drawn
 * and a redirect to /dashboard look exactly like a correct render. So the
 * misconfiguration this list is most likely to suffer — a deploy with the
 * variable unset, or one id mistyped — has no symptom an operator can search
 * for, and presents as "the agent links vanished for no reason". Naming the
 * variable makes the line findable from the cause; naming the user makes it
 * comparable against the id printed on /dashboard, which is the fix.
 *
 * @param surface Where the refusal happened, e.g. "dashboard/chat".
 */
export function warnAgentDenied(surface: string, userId: string): void {
  console.warn(
    `[${surface}] denied user ${userId} (not in CHAT_ALLOWED_USER_IDS)`,
  );
}
