import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

/**
 * Unit tests only. The container probes live in `scripts/verify/` and run under
 * `npm run test:integration`, because they need a real sandbox and take seconds
 * rather than milliseconds — mixing them in here would cost the fast loop its
 * speed and make a green run depend on Docker being up.
 *
 * Two settings are load-bearing:
 *
 * `resolve.conditions: ["react-server"]` — `server-only` is imported by six
 * modules under `lib/`, and its own package.json maps the `react-server`
 * condition to an empty file while every other condition resolves to a module
 * whose entire body is `throw new Error(...)`. Asking for that condition is what
 * makes those modules importable outside Next, with no stub of our own to keep
 * in sync.
 *
 * The `@` alias — Node does not read tsconfig `paths`, so without this every
 * value import of `@/lib/...` fails with ERR_MODULE_NOT_FOUND. Type-only imports
 * survive without it (stripping erases them), which is why `normalize.ts` loads
 * bare and `turn.ts` does not.
 */
export default defineConfig({
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./", import.meta.url)),
    },
    conditions: ["react-server"],
  },
  ssr: {
    resolve: {
      conditions: ["react-server"],
    },
  },
  test: {
    environment: "node",
    include: ["tests/**/*.spec.ts"],
    // `lib/claude/config.ts` validates and throws at *import* time, so anything
    // importing it transitively needs these present before the module graph is
    // evaluated. Deliberately fake values: no test may reach a real bridge.
    env: {
      CLAUDE_BRIDGE_TOKEN: "test-token-not-a-real-secret",
      CLAUDE_BRIDGE_URL: "http://127.0.0.1:59999",
      CHAT_ALLOWED_USER_IDS: "11111111-1111-4111-8111-111111111111",
    },
  },
});
