import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

/**
 * Properties of the container itself: what the agent can reach, what syscall
 * filter it runs under, and what of this repo is visible to it.
 *
 * Unlike the bridge probes, these assert on facts established at image build and
 * container create time, so they only reflect a change after
 * `npm run sandbox:up` has rebuilt and recreated the container.
 */

const CONTAINER = "seal-claude";
const BRIDGE_PORT = 4870;

function inContainer(script, { user = "agent" } = {}) {
  return execFileSync(
    "docker",
    ["exec", "-u", user, CONTAINER, "sh", "-c", script],
    { encoding: "utf8" },
  );
}

/**
 * Reads a mode flag from the RUNNING container, so the suites below skip
 * against the posture that is actually up rather than whatever the local
 * environment happens to say. Returns "" when the container is unreachable,
 * which reads as "flag not set" and skips.
 */
function containerEnvFlag(name) {
  try {
    return inContainer(`printenv ${name} || true`).trim();
  } catch {
    return "";
  }
}

/**
 * The bridge token, read from .env.local exactly as bridge.test.mjs does.
 * Never passed into the container as an environment variable.
 */
function bridgeToken() {
  const token = readFileSync(new URL("../../.env.local", import.meta.url), "utf8")
    .split("\n")
    .find((line) => line.startsWith("CLAUDE_BRIDGE_TOKEN="))
    ?.slice("CLAUDE_BRIDGE_TOKEN=".length)
    .trim()
    .replace(/^["']|["']$/g, "");
  assert.ok(token, "CLAUDE_BRIDGE_TOKEN must be set in .env.local");
  return token;
}

/**
 * Attempts a TCP connection from inside the container and reports the outcome.
 *
 * The distinction that matters: a DROP rule produces a timeout, while an
 * *allowed* connection to a closed port is refused immediately. Asserting
 * "refused" would therefore pass against a container with no filter at all.
 */
function connectFrom(host, port, { user = "agent" } = {}) {
  const probe = `
    const net = require('node:net');
    const s = net.connect(${port}, ${JSON.stringify(host)});
    const done = (r) => { console.log(r); process.exit(0); };
    s.on('connect', () => done('CONNECTED'));
    s.on('error', (e) => done('ERROR ' + e.code));
    setTimeout(() => done('TIMEOUT'), 2500);
  `;
  // argv directly, never through `sh -c`: the probe is full of quotes and a
  // shell mangles it into something that reports failure for the wrong reason.
  return execFileSync(
    "docker",
    ["exec", "-u", user, CONTAINER, "node", "-e", probe],
    { encoding: "utf8" },
  ).trim();
}

describe("#5 egress filter", () => {
  it("blocks the CGNAT range", () => {
    // 100.64.0.0/10 is where Tailscale lives, and is a very common way a host
    // reaches internal services. It was missing from the original list.
    assert.equal(connectFrom("100.64.0.1", 80), "TIMEOUT");
  });

  it("still blocks link-local metadata", () => {
    assert.equal(connectFrom("169.254.169.254", 80), "TIMEOUT");
  });

  it("stops the agent from reaching the bridge over loopback", () => {
    // Defence in depth behind the token digest: even holding a credential, the
    // agent should not be able to start turns that bypass the host's mutex,
    // allowlist and route checks.
    assert.equal(connectFrom("127.0.0.1", BRIDGE_PORT), "TIMEOUT");
  });

  it("stops the agent from reaching the bridge on the container's own address", () => {
    // Blocking only loopback would miss this path entirely.
    const own = execFileSync(
      "docker",
      ["exec", "-u", "agent", CONTAINER, "node", "-e",
       "const o=require('node:os').networkInterfaces();" +
       "console.log(Object.values(o).flat().filter(i=>i.family==='IPv4'&&!i.internal)[0].address)"],
      { encoding: "utf8" },
    ).trim();
    assert.match(own, /^\d+\.\d+\.\d+\.\d+$/);
    assert.equal(connectFrom(own, BRIDGE_PORT), "TIMEOUT");
  });

  it("leaves the bridge reachable from the host", () => {
    // The ESTABLISHED,RELATED accept is what makes this work; a filter that
    // broke it would hang every turn with no explanation.
    const status = execFileSync(
      "curl",
      ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5",
       `http://127.0.0.1:4871/health`],
      { encoding: "utf8" },
    ).trim();
    assert.equal(status, "200");
  });

  it("filters IPv6 as well as IPv4", () => {
    // Latent today — the container has no global v6 address — but a v6-enabled
    // host would otherwise route straight past an IPv4-only filter.
    const rules = inContainer("ip6tables -S OUTPUT 2>/dev/null || true", {
      user: "root",
    });
    assert.match(rules, /fc00::\/7/, "no IPv6 private-range rule");
    assert.match(rules, /fe80::\/10/, "no IPv6 link-local rule");
  });
});

describe("#6 seccomp", () => {
  // `seccomp=unconfined` is the deliberate browser-mode trade (see
  // compose.browser.yml), so the "confined" assertion only holds when the
  // running container was started WITHOUT that overlay.
  const browserMode = containerEnvFlag("ENABLE_BROWSER_MCP") === "1";

  it("runs confined by default", { skip: browserMode }, () => {
    // `seccomp=unconfined` buys Chrome its own namespace sandbox, which is only
    // a trade worth making when Chrome is actually running. It is off by
    // default, so the default container should keep Docker's filter.
    const mode = inContainer(
      "grep '^Seccomp:' /proc/self/status | awk '{print $2}'",
    ).trim();
    assert.equal(mode, "2", "container is running without a seccomp filter");
  });
});

describe("#7 the repo mount exposes no secrets", () => {
  it("shows no non-empty .env file of any name", () => {
    // The masks are enumerated per filename in compose.repo.yml, while
    // .gitignore ignores the whole `.env*` family — so this is the assertion
    // that the two have not drifted apart.
    const offenders = inContainer(
      "for f in /workspace/.env*; do [ -s \"$f\" ] && echo \"$f\"; done 2>/dev/null || true",
    ).trim();
    assert.equal(offenders, "", `readable env files inside the container: ${offenders}`);
  });

  it("shows no build output that could carry inlined secrets", () => {
    // turbopack's cache was found holding CLAUDE_BRIDGE_TOKEN. The mask is an
    // empty committed directory, so .gitkeep is the one expected entry.
    const entries = inContainer(
      "ls -A /workspace/.next 2>/dev/null | grep -v '^.gitkeep$' || true",
    ).trim();
    assert.equal(entries, "", `.next is not masked: ${entries}`);
  });
});

/**
 * Design mode (compose.design.yml). Skipped when the running container is in
 * chat mode — these assert the *other* posture: a writable clone volume, no
 * project-seal code anywhere, and the two published forwarder ports behaving.
 */
const designMode = containerEnvFlag("ENABLE_DESIGN") === "1";

describe("#9 design mode", { skip: !designMode }, () => {
  it("lets the agent write the clone volume", () => {
    inContainer("touch /workspace/app/.seal-probe && rm /workspace/app/.seal-probe");
  });

  it("contains no project-seal code", () => {
    // The whole point of the compose split: /workspace is an empty parent
    // holding only the clone volume. Seeing anything else means someone
    // layered compose.repo.yml into design mode.
    const entries = inContainer("ls -A /workspace").trim();
    assert.equal(entries, "app", `unexpected content in /workspace: ${entries}`);
  });

  it("publishes the dev forwarder (reachable, not timing out)", () => {
    // The forwarder accepts regardless of dev-server state — a refused
    // upstream surfaces to the client after accept — so CONNECTED is the
    // assertion, from the HOST side this time.
    const probe = `
      const net = require('node:net');
      const s = net.connect(4873, '127.0.0.1');
      const done = (r) => { console.log(r); process.exit(0); };
      s.on('connect', () => done('CONNECTED'));
      s.on('error', (e) => done('ERROR ' + e.code));
      setTimeout(() => done('TIMEOUT'), 2500);
    `;
    const result = execFileSync("node", ["-e", probe], { encoding: "utf8" }).trim();
    assert.equal(result, "CONNECTED");
  });

  it("blocks /api/exec through the dashboard proxy", () => {
    // The dashboard itself is tokenless and CAN exec. The L7 proxy exists to
    // make that unreachable from the host; everything else passes through.
    const status = execFileSync(
      "curl",
      ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5",
       "-X", "POST", "http://127.0.0.1:4849/api/exec"],
      { encoding: "utf8" },
    ).trim();
    assert.equal(status, "403");
  });

  // Every spelling below reached the upstream during review at some point.
  // --path-as-is throughout: curl would otherwise resolve the dot segments
  // itself and test nothing.
  for (const path of [
    "/%61pi//exec",        // percent-encoded first letter, doubled slash
    "/%2561pi/exec",       // double-encoded
    "/x/../api/exec",      // dot segments — the one that actually got through
    "/a/b/../../api/exec",
    "/./api/exec",
  ]) {
    it(`blocks /api/exec spelled as ${path}`, () => {
      const status = execFileSync(
        "curl",
        ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "5",
         "-X", "POST", "--path-as-is", `http://127.0.0.1:4849${path}`],
        { encoding: "utf8" },
      ).trim();
      assert.equal(status, "403", `${path} was not blocked`);
    });
  }

  /**
   * The agent's profiling channel.
   *
   * Every assertion here started as a live failure: a turn's `inspect_*` tools
   * connected and then answered `fetch failed` on every call, because
   * entrypoint.sh drops agent-uid TCP to the bridge port on purpose. The fix
   * was a unix socket, and these pin BOTH halves of it — the socket works, and
   * the rule that made it necessary is still in force.
   */
  describe("profiling socket", () => {
    const fromAgent = (script) => inContainer(script).trim();

    it("exists, owned by the agent and not world-readable", () => {
      const line = fromAgent("ls -l /tmp/seal-inspect.sock");
      assert.match(line, /^srw-------/, `unexpected mode on the profiling socket: ${line}`);
    });

    it("refuses a caller without the inspect token", () => {
      const status = fromAgent(
        "curl -s -o /dev/null -w '%{http_code}' --max-time 5 " +
          "--unix-socket /tmp/seal-inspect.sock http://localhost/design/inspect",
      );
      assert.equal(status, "401");
    });

    it("serves nothing but the profiling endpoints", () => {
      // The narrow credential would be worth little if this socket also
      // reached /turn or /repo/clone. Refused before dispatch, so a route
      // added to handleDesign later cannot quietly become reachable.
      for (const path of ["/turn", "/repo/status", "/code/status", "/design/status"]) {
        const status = fromAgent(
          "curl -s -o /dev/null -w '%{http_code}' --max-time 5 -X POST " +
            `--unix-socket /tmp/seal-inspect.sock http://localhost${path}`,
        );
        assert.equal(status, "401", `${path} answered ${status} instead of refusing`);
      }
    });

    it("still cannot reach the bridge's TCP port from the agent uid", () => {
      // The reason the socket exists. If this ever connects, the egress rule
      // has been lost and the agent can talk to /turn directly.
      const result = fromAgent(
        "curl -s -o /dev/null -w '%{http_code}' --max-time 4 " +
          "http://127.0.0.1:4870/health || echo BLOCKED",
      );
      assert.match(result, /BLOCKED|^000$/, `the agent reached the bridge port: ${result}`);
    });
  });

  it("still proxies the dashboard's own API", () => {
    // Two things at once. The filter is aggressive on purpose, so this guards
    // against it becoming aggressive enough to break the live view it exists
    // to serve — and it only passes if the dashboard daemon is actually up,
    // which is the regression that matters here: agent-browser records its
    // pid on the /home/agent volume, so after a container recreate
    // `dashboard start` used to report "already running" and exit 0 while
    // nothing listened, leaving the Browser tab permanently 502.
    const status = execFileSync(
      "curl",
      ["-s", "-o", "/dev/null", "-w", "%{http_code}", "--max-time", "10",
       "http://127.0.0.1:4849/api/sessions"],
      { encoding: "utf8" },
    ).trim();
    assert.equal(status, "200", "the dashboard daemon is not answering through the proxy");
  });

  /**
   * code-server (Stage 4). Skipped unless the running container has it turned
   * on, because the binary lives in the agent-home volume and is installed
   * separately (`npm run sandbox:code-install`).
   *
   * Everything here is about ONE property: the editor's integrated terminal is
   * an unrestricted shell in the sandbox, on a host port, so it must never be
   * reachable without authenticating.
   */
  describe("code-server", { skip: containerEnvFlag("ENABLE_CODE_SERVER") !== "1" }, () => {
    const curl = (args) =>
      execFileSync("curl", ["-s", "--max-time", "10", ...args], { encoding: "utf8" }).trim();

    const status = (path) =>
      curl(["-o", "/dev/null", "-w", "%{http_code}", `http://127.0.0.1:4874${path}`]);

    it("sends an anonymous caller to the login page instead of the editor", () => {
      // 302 → ./login is code-server's own answer for "not authenticated".
      // A 200 here would mean the workbench — and its terminal — is open.
      assert.equal(status("/"), "302");
    });

    it("serves the login page, so the redirect leads somewhere", () => {
      assert.equal(status("/login"), "200");
    });

    it("refuses an anonymous websocket, which is where the terminal actually lives", () => {
      // The workbench opens a websocket for its remote-agent connection; the
      // terminal rides that, not the HTML. An HTTP-only check would pass
      // against a build that authenticated pages and not sockets.
      const code = curl([
        "-o", "/dev/null", "-w", "%{http_code}",
        "-H", "Connection: Upgrade", "-H", "Upgrade: websocket",
        "-H", "Sec-WebSocket-Version: 13", "-H", "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==",
        "http://127.0.0.1:4874/",
      ]);
      assert.notEqual(code, "101", "an unauthenticated websocket was upgraded");
    });

    it("is running with password auth and no open-access flag", () => {
      const cmdline = inContainer(
        "for p in $(ls /proc | grep -E '^[0-9]+$'); do " +
          "c=$(tr '\\0' ' ' 2>/dev/null < /proc/$p/cmdline); " +
          "case \"$c\" in *code-server*--bind-addr*) echo \"$c\";; esac; done",
      ).trim();

      assert.ok(cmdline, "code-server is not running inside the container");
      assert.match(cmdline, /--auth password/, "code-server is not using password auth");
      assert.doesNotMatch(cmdline, /--auth\s+none/, "code-server is running with auth disabled");
      assert.match(cmdline, /--bind-addr 0\.0\.0\.0:4874/);
    });

    it("keeps the real password out of argv", async () => {
      // /proc/<pid>/cmdline is world-readable and every process in this
      // container shares a uid, so a password on the command line is a
      // password the agent — and the repo's own dev server — can read.
      //
      // The password is read back from the bridge rather than from the
      // container's environment: the supported default is a GENERATED one,
      // which is never an environment variable at all, and a version of this
      // check that only ran when CODE_SERVER_PASSWORD was set would silently
      // do nothing in exactly the configuration most people run.
      const response = await fetch("http://127.0.0.1:4871/code/status", {
        headers: { "X-Bridge-Token": bridgeToken() },
      });
      assert.equal(response.status, 200);
      const { password } = await response.json();
      assert.ok(password, "code-server reported no password while running");

      // Command substitution, so a pid that exits mid-loop is a silent miss
      // rather than a shell redirection error on stderr.
      const cmdline = inContainer(
        "for p in $(ls /proc | grep -E '^[0-9]+$'); do " +
          "c=$(tr '\\0' ' ' 2>/dev/null < /proc/$p/cmdline); echo \"$c\"; done",
      );
      assert.ok(
        !cmdline.includes(password),
        "the code-server password is readable from /proc/<pid>/cmdline",
      );
    });

    it("opens the cloned repo and not the container's filesystem root", () => {
      const cmdline = inContainer(
        "for p in $(ls /proc | grep -E '^[0-9]+$'); do " +
          "c=$(tr '\\0' ' ' 2>/dev/null < /proc/$p/cmdline); " +
          "case \"$c\" in *code-server*--bind-addr*) echo \"$c\";; esac; done",
      ).trim();
      assert.match(cmdline, /\/workspace\/app/);
    });
  });

  it("offers the git PAT to its own host and no other", () => {
    // An unscoped credential.helper answers ANY https auth challenge, so a
    // typo'd or hostile clone URL would collect DESIGN_GIT_TOKEN without the
    // agent reading it. Probed with a dummy token: what matters is which host
    // git is willing to hand it to.
    const fill = (host) =>
      execFileSync(
        "docker",
        ["exec", "-u", "agent", "-e", "DESIGN_GIT_TOKEN=probe-token-value",
         "-e", "GIT_TERMINAL_PROMPT=0", CONTAINER,
         "sh", "-c", `printf 'protocol=https\\nhost=${host}\\n\\n' | git credential fill 2>&1 || true`],
        { encoding: "utf8" },
      );

    const configured = containerEnvFlag("DESIGN_GIT_HOST") || "github.com";
    if (!containerEnvFlag("DESIGN_GIT_TOKEN")) return; // no PAT configured

    assert.match(fill(configured), /password=probe-token-value/, "the PAT is not offered to its own host");
    assert.doesNotMatch(
      fill("evil.example"),
      /probe-token-value/,
      "the PAT was offered to an unrelated host",
    );
  });
});

describe("#10 the specialist agent and its skills", { skip: !designMode }, () => {
  /**
   * These are image-build facts, and every failure mode here is silent.
   *
   * A missing plugin directory, frontmatter the CLI rejects, or an inherited
   * CLAUDE_CODE_SAFE_MODE all produce the same symptom: an agent that behaves
   * exactly like the general one while the toggle, the label and the composer
   * still say "specialist". Nothing errors. That is why these assert on the
   * container rather than on the source, which the unit tests already cover.
   */

  it("ships the skills the prompt tells the agent to load", () => {
    const listing = inContainer("ls /usr/local/lib/seal-plugin/skills");
    for (const skill of [
      "nextjs-core",
      "profile-web-vitals",
      "profile-react-renders",
      "diagnose-app-errors",
      "next-diagnostic-config",
    ]) {
      assert.match(listing, new RegExp(`(^|\\n)${skill}(\\n|$)`), `${skill} is not in the image`);
    }
  });

  it("ships a plugin manifest, without which none of them load", () => {
    const manifest = JSON.parse(
      inContainer("cat /usr/local/lib/seal-plugin/.claude-plugin/plugin.json"),
    );
    // The name is the namespace: skills are invoked as `<name>:<skill>`, and
    // docker/agents.mjs writes those names into the prompt.
    assert.equal(manifest.name, "seal");
  });

  it("defines the specialist for a design-mode turn", () => {
    const names = inContainer(
      "ENABLE_DESIGN=1 node -e \"import('/usr/local/lib/agents.mjs')" +
        ".then(m => console.log(Object.keys(m.agentDefinitions()).join(',')))\"",
    ).trim();
    assert.equal(names, "nextjs-doctor");
  });

  it("defines nothing outside design mode", () => {
    const names = inContainer(
      "ENABLE_DESIGN= node -e \"import('/usr/local/lib/agents.mjs')" +
        ".then(m => console.log(Object.keys(m.agentDefinitions()).length))\"",
    ).trim();
    assert.equal(names, "0");
  });

  it("points PLUGIN_DIR at the directory that actually exists", () => {
    // Two places name this path — agents.mjs and the Dockerfile COPY. Drift
    // between them is an agent describing procedures it cannot load.
    const dir = inContainer(
      "node -e \"import('/usr/local/lib/agents.mjs').then(m => console.log(m.PLUGIN_DIR))\"",
    ).trim();
    inContainer(`test -f ${dir}/.claude-plugin/plugin.json`);
  });

  it("does not inherit safe mode, which would disable both silently", () => {
    // `--safe-mode` turns off plugins AND user-supplied agents. The bridge
    // strips it in childEnv(); this asserts it is not set on the container in
    // the first place, so the strip never has to be the only line of defence.
    assert.equal(containerEnvFlag("CLAUDE_CODE_SAFE_MODE"), "");
  });
});
