import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
