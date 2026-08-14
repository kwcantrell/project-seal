import { EventEmitter } from "node:events";
import net from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import {
  canEmbedCodeServer,
  codeServerUrl,
  hostnameOf,
} from "@/lib/design/config";
// Relative, not the `@` alias: this is a plain Node module that runs inside
// the container, not part of the Next module graph.
import {
  codeServerPlan as planRaw,
  createCodeServer as createRaw,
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

type Supervisor = {
  start: () => { state: string };
  stop: () => Promise<{ state: string }>;
  status: () => { state: string; reason: string | null };
};

const createCodeServer = createRaw as (input: unknown) => Supervisor;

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

/**
 * The supervising half. These use a fake child process and REAL sockets: every
 * property under test is about timing between a process and a listening port,
 * and a fake port would only assert that the fake agrees with the code.
 *
 * Each case below is a failure mode found in review, not a hypothetical.
 */
describe("createCodeServer", () => {
  const openSockets: net.Server[] = [];
  const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

  afterEach(() => {
    for (const server of openSockets.splice(0)) server.close();
  });

  /** Occupies a port for real, so the port-free wait has something to wait for. */
  function occupy(port: number) {
    const server = net.createServer();
    openSockets.push(server);
    return new Promise<net.Server>((resolve) => {
      server.listen(port, "127.0.0.1", () => resolve(server));
    });
  }

  function fakeChild() {
    const child = new EventEmitter() as EventEmitter & {
      pid: number;
      exitCode: number | null;
      signalCode: string | null;
      stdout: EventEmitter;
      stderr: EventEmitter;
    };
    child.pid = 4242;
    child.exitCode = null;
    child.signalCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    return child;
  }

  function harness(overrides: Record<string, unknown> = {}) {
    const spawned: string[][] = [];
    const child = (overrides.child as ReturnType<typeof fakeChild>) ?? fakeChild();
    const server = createCodeServer({
      enabled: true,
      appDir: "/tmp",
      port: 45871,
      password: "a-real-password",
      trustedOrigins: [],
      // Any executable path that exists: resolveBinary only checks presence.
      binary: "/bin/true",
      pushLog: () => {},
      childEnv: () => ({}),
      killGroup: (target: { exitCode: number | null } & EventEmitter) => {
        target.exitCode = 0;
        target.emit("close", 0);
      },
      spawn: (command: string, args: string[]) => {
        spawned.push([command, ...args]);
        return child;
      },
      healthTimeoutMs: 400,
      portFreeTimeoutMs: 400,
      ...overrides,
    });
    return { server, spawned, child };
  }

  it("waits for the port to be free before spawning, instead of racing EADDRINUSE", async () => {
    // The failure this prevents: stop() sends SIGTERM and returns, the caller
    // immediately starts again, and the new process cannot bind because the
    // old one has not finished exiting. Its sibling in dev-runner.mjs already
    // had waitForDevPortFree for exactly this; this one did not.
    const port = 45872;
    const listener = await occupy(port);
    const { server, spawned } = harness({ port, portFreeTimeoutMs: 4_000 });

    server.start();
    await delay(300);
    expect(spawned, "spawned while the port was still held").toHaveLength(0);

    listener.close();
    const deadline = Date.now() + 3_000;
    while (spawned.length === 0 && Date.now() < deadline) await delay(50);
    expect(spawned).toHaveLength(1);
  });

  it("reaches a terminal state when it never binds, rather than `starting` forever", async () => {
    // The health poll used to just stop and return on its deadline, leaving
    // the state machine in `starting` — where the UI hides Start and offers no
    // Stop, so the tab was unrecoverable without restarting the container.
    const { server } = harness({ port: 45873 });
    server.start();

    const deadline = Date.now() + 4_000;
    while (server.status().state === "starting" && Date.now() < deadline) {
      await delay(50);
    }
    expect(server.status().state).toBe("exited");
    expect(server.status().reason).toBe("timeout");
  });

  it("does not call a foreign listener its own, when its process is already dead", async () => {
    // The health probe only asks "is something accepting on this port?". During
    // a restart that something can be the DYING previous instance — or, here,
    // anything else on the port. Reporting `running` for a process that has
    // exited puts an iframe in front of a port that is about to refuse.
    const port = 45874;
    await occupy(port);
    const child = fakeChild();
    child.exitCode = 0; // died; its `close` event has not been delivered yet

    const { server } = harness({ port, child, healthTimeoutMs: 5_000 });
    server.start();
    await delay(1_200);

    expect(server.status().state).not.toBe("running");
  });

  it("stop() resolves only once the process is actually gone", async () => {
    const child = fakeChild();
    const { server } = harness({
      port: 45875,
      child,
      killGroup: (target: { exitCode: number | null } & EventEmitter) => {
        // A process that takes a moment to honour SIGTERM — the whole reason
        // the caller needs something to await.
        setTimeout(() => {
          target.exitCode = 0;
          target.emit("close", 0);
        }, 200);
      },
    });

    server.start();
    await delay(100);
    const before = Date.now();
    await server.stop();
    expect(Date.now() - before).toBeGreaterThanOrEqual(150);
    expect(child.exitCode).toBe(0);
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

describe("hostnameOf", () => {
  /**
   * Exists because the fallback card needs the editor's hostname to explain
   * itself, and it is reached PRECISELY when the URL may be unparseable. The
   * card used to build that sentence with a bare `new URL(url)`, so the one
   * input that guarantees the card is shown — a malformed
   * NEXT_PUBLIC_CODE_SERVER_URL — also threw during render and replaced the
   * whole tab with an error boundary.
   */
  it("reads the hostname out of a real URL", () => {
    expect(hostnameOf("http://localhost:4874")).toBe("localhost");
    expect(hostnameOf("https://box.example:4874")).toBe("box.example");
  });

  it("returns null instead of throwing on the inputs that reach it", () => {
    // `127.0.0.1:4874` is the likely mistake: it is the bare host:port form the
    // neighbouring CODE_SERVER_TRUSTED_ORIGINS setting actually wants.
    expect(hostnameOf("127.0.0.1:4874")).toBeNull();
    expect(hostnameOf("not a url")).toBeNull();
    expect(hostnameOf("")).toBeNull();
  });

  it("rejects a scheme-less host:port even when it parses", () => {
    // The nastier half of the same mistake, and the reason "does new URL()
    // throw?" is the wrong question: a host starting with a LETTER makes a
    // valid scheme, so `localhost:4874` parses happily as protocol
    // "localhost:" with an EMPTY hostname. Only the digit-leading spelling
    // throws — which is the only one the first version of this test covered,
    // so the empty string sailed through as if it were a hostname and the
    // card rendered "the editor is on ." with a dead link.
    expect(hostnameOf("localhost:4874")).toBeNull();
    expect(hostnameOf("box.example:4874")).toBeNull();
  });
});
