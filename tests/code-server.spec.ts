import { describe, expect, it } from "vitest";

import { canEmbedCodeServer, codeServerUrl } from "@/lib/design/config";
// Relative, not the `@` alias: this is a plain Node module that runs inside
// the container, not part of the Next module graph.
import {
  codeServerPlan as planRaw,
  randomPassword,
} from "../docker/code-server.mjs";

/**
 * The plan's two shapes, flattened into one for the assertions below. Inferred
 * from plain JS it is a union, so every `plan.args` would need narrowing that
 * says nothing about the behaviour under test.
 */
type Plan = {
  run: boolean;
  reason?: string;
  command?: string;
  args: string[];
  env: Record<string, string | undefined>;
};

const codeServerPlan = planRaw as (input: unknown) => Plan;

/**
 * code-server puts a full VS Code — including an integrated terminal — on a
 * host port. That terminal is unrestricted shell access to the sandbox as the
 * agent uid, which makes the authentication decision the whole security story
 * of this feature, not a detail of it.
 *
 * So the planning half is deliberately a pure function: what it refuses is
 * assertable here, in milliseconds, without a container. The supervisor that
 * consumes the plan is exercised by scripts/verify/container.test.mjs.
 */

const BASE = {
  enabled: true,
  password: "a-real-password",
  port: 4874,
  appDir: "/workspace/app",
  binary: "/home/agent/.local/bin/code-server",
  env: { PATH: "/usr/bin" },
};

describe("codeServerPlan", () => {
  it("does not plan to run when the feature is off", () => {
    const plan = codeServerPlan({ ...BASE, enabled: false });
    expect(plan.run).toBe(false);
    expect(plan.reason).toBe("disabled");
  });

  it("refuses to run without a password rather than falling back to open access", () => {
    // The failure mode this exists to prevent: a missing CODE_SERVER_PASSWORD
    // quietly becoming `--auth none`, which is an unauthenticated root shell
    // on a host port. Not running is the correct answer.
    for (const password of [undefined, null, "", "   "]) {
      const plan = codeServerPlan({ ...BASE, password });
      expect(plan.run, `password ${JSON.stringify(password)} produced a plan`).toBe(false);
      expect(plan.reason).toBe("no-password");
    }
  });

  it("refuses to run when it does not know where the binary is", () => {
    const plan = codeServerPlan({ ...BASE, binary: "" });
    expect(plan.run).toBe(false);
    expect(plan.reason).toBe("no-binary");
  });

  it("always authenticates, and never with --auth none", () => {
    const plan = codeServerPlan(BASE);
    expect(plan.run).toBe(true);

    const authIndex = plan.args.indexOf("--auth");
    expect(authIndex).toBeGreaterThanOrEqual(0);
    expect(plan.args[authIndex + 1]).toBe("password");
    expect(plan.args).not.toContain("none");
    expect(plan.args).not.toContain("--auth-none");
  });

  it("binds every interface, because a published port arrives DNATed on eth0", () => {
    // Same constraint the bridge itself lives under: a container-loopback
    // listener is unreachable through a published port. code-server takes a
    // bind address, which is why this one needs no forwarder.
    const plan = codeServerPlan(BASE);
    const index = plan.args.indexOf("--bind-addr");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(plan.args[index + 1]).toBe("0.0.0.0:4874");
  });

  it("opens the cloned repo, passed last", () => {
    const plan = codeServerPlan(BASE);
    expect(plan.args.at(-1)).toBe("/workspace/app");
  });

  it("trusts each dashboard origin as its own flag, in the host form it accepts", () => {
    // Measured against 4.132.0: the full-URL form still 403s the websocket,
    // the host form upgrades it. Both loopback spellings of the dashboard are
    // trusted because either is a hostname someone might have typed.
    const plan = codeServerPlan({
      ...BASE,
      trustedOrigins: ["localhost:3000", "127.0.0.1:3000"],
    });
    const flags = plan.args.filter((a: string) => a === "--trusted-origins");
    expect(flags).toHaveLength(2);
    expect(plan.args).toContain("localhost:3000");
    expect(plan.args).toContain("127.0.0.1:3000");
    expect(plan.args).not.toContain("http://localhost:3000");
  });

  it("never leaves an array flag adjacent to the directory positional", () => {
    // --trusted-origins is variadic in code-server's parser, so a positional
    // directly after it is swallowed as another origin — the editor would then
    // open on an empty window and trust a path as an origin.
    const plan = codeServerPlan({ ...BASE, trustedOrigins: ["localhost:3000"] });
    const beforeDir = plan.args[plan.args.length - 2];
    expect(beforeDir).not.toBe("--trusted-origins");
    expect(beforeDir).not.toBe("localhost:3000");
  });

  it("runs without trusted origins rather than refusing", () => {
    // No origins is a legitimate posture: the editor still works in its own
    // tab, which is the fallback the UI offers anyway.
    const plan = codeServerPlan({ ...BASE, trustedOrigins: [] });
    expect(plan.run).toBe(true);
    expect(plan.args).not.toContain("--trusted-origins");
  });

  it("hands the password to the process through the environment, not argv", () => {
    // argv is world-readable through /proc/<pid>/cmdline, and every process in
    // this container runs as the same uid.
    const plan = codeServerPlan(BASE);
    expect(plan.env.PASSWORD).toBe("a-real-password");
    expect(plan.args.join(" ")).not.toContain("a-real-password");
  });

  it("clears the credentials that would silently override the one it just set", () => {
    // HASHED_PASSWORD takes precedence over PASSWORD in code-server, so a
    // stale one in the environment means the password the UI shows is not the
    // password the login accepts. CODE_SERVER_PASSWORD is our own input name
    // and has no business reaching the child.
    const plan = codeServerPlan({
      ...BASE,
      env: {
        PATH: "/usr/bin",
        HASHED_PASSWORD: "$argon2i$leftover",
        CODE_SERVER_PASSWORD: "the-input-variable",
      },
    });
    expect(plan.env.HASHED_PASSWORD).toBeUndefined();
    expect(plan.env.CODE_SERVER_PASSWORD).toBeUndefined();
    expect(plan.env.PASSWORD).toBe("a-real-password");
    expect(plan.env.PATH).toBe("/usr/bin");
  });

  it("does not mutate the environment it was handed", () => {
    const env: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      CODE_SERVER_PASSWORD: "x",
    };
    codeServerPlan({ ...BASE, env });
    expect(env.CODE_SERVER_PASSWORD).toBe("x");
    expect(env.PASSWORD).toBeUndefined();
  });
});

describe("randomPassword", () => {
  it("is long enough to be worth generating", () => {
    // Only ever used when no password was configured, so it is never typed
    // from memory — there is no reason for it to be short.
    expect(randomPassword().length).toBeGreaterThanOrEqual(32);
  });

  it("is different every time", () => {
    const seen = new Set(Array.from({ length: 20 }, () => randomPassword()));
    expect(seen.size).toBe(20);
  });

  it("survives a shell and a URL without escaping", () => {
    for (let i = 0; i < 20; i += 1) {
      expect(randomPassword()).toMatch(/^[A-Za-z0-9]+$/);
    }
  });
});

/**
 * Two measured facts about code-server 4.132.0 shape everything below. It sends
 * no X-Frame-Options and no `frame-ancestors`, so nothing forbids the iframe
 * outright — but:
 *
 *   1. Its session cookie is `SameSite=Lax` with no `Secure` attribute, so the
 *      browser withholds it from a CROSS-SITE iframe. SameSite ignores the
 *      port, so what decides this is whether the page and code-server share a
 *      HOSTNAME — `localhost` and `127.0.0.1` are different sites.
 *   2. It refuses a websocket whose `Origin` does not match its own host:port
 *      (measured: 403, versus 101 for a matching origin). The editor's remote
 *      connection — and therefore the whole workbench — rides that websocket.
 *      `--trusted-origins <host:port>` is what admits the dashboard, and it
 *      wants the HOST form; the full URL form was measured to still 403.
 *
 * (1) is why the URL is derived from the page rather than hardcoded, and (2) is
 * handled in the container by codeServerPlan.
 */
describe("codeServerUrl", () => {
  it("follows the page's own hostname, so the session cookie is never third-party", () => {
    // The trap this avoids: `next dev` prints localhost:3000 while the sibling
    // preview URLs default to 127.0.0.1. Hardcoding either one breaks whichever
    // spelling the user actually typed, and it breaks it as an unexplained
    // login loop rather than an error.
    expect(codeServerUrl({ protocol: "http:", hostname: "localhost" })).toBe(
      "http://localhost:4874",
    );
    expect(codeServerUrl({ protocol: "http:", hostname: "127.0.0.1" })).toBe(
      "http://127.0.0.1:4874",
    );
  });

  it("keeps the page's scheme", () => {
    expect(codeServerUrl({ protocol: "https:", hostname: "box.example" })).toBe(
      "https://box.example:4874",
    );
  });
});

describe("canEmbedCodeServer", () => {
  it("embeds when the page and code-server share a hostname", () => {
    expect(canEmbedCodeServer("localhost", "http://localhost:4874")).toBe(true);
    expect(canEmbedCodeServer("127.0.0.1", "http://127.0.0.1:4874")).toBe(true);
  });

  it("refuses to embed across hostnames, port differences aside", () => {
    expect(canEmbedCodeServer("localhost", "http://127.0.0.1:4874")).toBe(false);
    expect(canEmbedCodeServer("127.0.0.1", "http://localhost:4874")).toBe(false);
  });

  it("refuses to embed when it cannot tell", () => {
    // Only reachable when someone sets NEXT_PUBLIC_CODE_SERVER_URL by hand.
    // A card with a working link beats an iframe that silently loops.
    expect(canEmbedCodeServer("localhost", "not a url")).toBe(false);
    expect(canEmbedCodeServer("", "http://localhost:4874")).toBe(false);
  });
});
