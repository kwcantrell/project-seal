import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import net from "node:net";
import { after, describe, it } from "node:test";

/**
 * Integration probes against the running sandbox.
 *
 * These are not unit tests and cannot be: uid ownership, `/proc` visibility and
 * a race between two real sockets are facts about a container, and a mock of any
 * of them would assert only that the mock was written to agree with the code.
 * Every check here began as an ad-hoc probe that found a real defect during
 * review; they live here now so the defect cannot return quietly.
 *
 * Requires `npm run sandbox:up`. Run with `npm run test:integration`.
 */

const BRIDGE = { host: "127.0.0.1", port: 4871 };
const CONTAINER = "seal-claude";

/** Never logged, never passed into the container as an environment variable. */
const TOKEN = readFileSync(new URL("../../.env.local", import.meta.url), "utf8")
  .split("\n")
  .find((line) => line.startsWith("CLAUDE_BRIDGE_TOKEN="))
  ?.slice("CLAUDE_BRIDGE_TOKEN=".length)
  .trim()
  .replace(/^["']|["']$/g, "");

assert.ok(TOKEN, "CLAUDE_BRIDGE_TOKEN must be set in .env.local to run these");

function inContainer(script, { user = "agent" } = {}) {
  return execFileSync(
    "docker",
    ["exec", "-u", user, CONTAINER, "sh", "-c", script],
    { encoding: "utf8" },
  );
}

async function request(path, { method = "GET", token, body } = {}) {
  const response = await fetch(`http://${BRIDGE.host}:${BRIDGE.port}${path}`, {
    method,
    headers: {
      ...(token ? { "X-Bridge-Token": token } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not every response is JSON */
  }
  return { status: response.status, json };
}

/** The pid of the bridge itself — not tini, whose cmdline also mentions it. */
function bridgePid() {
  const listing = inContainer(
    `for p in $(ls /proc | grep -E '^[0-9]+$'); do ` +
      `c=$(tr '\\0' ' ' < /proc/$p/cmdline 2>/dev/null); ` +
      `case "$c" in node*bridge.mjs*) echo "$p";; esac; done`,
  );
  const pid = listing.trim().split("\n")[0];
  assert.ok(pid, "could not find the bridge process inside the container");
  return pid;
}

describe("#2 the bridge token is not recoverable by the agent", () => {
  it("is absent from the bridge process's own environment", () => {
    // The agent runs as the same uid as the bridge, so /proc/<pid>/environ is
    // readable. Stripping the variable from the *child* was not enough — that
    // was the demonstrated leak, and this is the assertion that it is gone.
    const environ = inContainer(
      `tr '\\0' '\\n' < /proc/${bridgePid()}/environ | grep -c '^BRIDGE_TOKEN=' || true`,
    );
    assert.equal(environ.trim(), "0", "BRIDGE_TOKEN is still readable from /proc");
  });

  it("keeps only a digest, which is not itself a usable credential", async () => {
    // The agent shares a uid with the bridge and can read its memory, so what
    // matters is that what lives there cannot be replayed as a bearer token.
    const digest = createHash("sha256").update(TOKEN).digest("hex");
    const { status } = await request("/turn", {
      method: "POST",
      token: digest,
      body: "not json",
    });
    assert.equal(status, 401, "a digest recovered from memory authenticated");
  });

  it("still accepts the real token", async () => {
    // Regression guard: it would be easy to close the leak by breaking auth.
    // 400 means the request got past the token check to body parsing.
    const { status } = await request("/turn", {
      method: "POST",
      token: TOKEN,
      body: "not json",
    });
    assert.equal(status, 400);
  });
});

describe("#3 concurrency is claimed without a race", () => {
  /**
   * Sends headers, then withholds the body so the handler parks inside
   * `await readBody(req)` — the exact window between the `live !== null` check
   * and the assignment that used to follow it.
   */
  function raceOne(label, sessionId) {
    const body = JSON.stringify({ prompt: "say hi", sessionId, resume: false });
    return new Promise((resolve) => {
      const socket = net.connect(BRIDGE.port, BRIDGE.host);
      let out = "";
      socket.on("data", (chunk) => (out += chunk));
      socket.on("close", () => resolve({ label, status: out.split("\r\n")[0] ?? "" }));
      socket.on("error", (error) => resolve({ label, status: `ERR ${error.message}` }));
      socket.on("connect", () => {
        socket.write(
          `POST /turn HTTP/1.1\r\nHost: ${BRIDGE.host}\r\n` +
            `X-Bridge-Token: ${TOKEN}\r\nContent-Type: application/json\r\n` +
            `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n`,
        );
        setTimeout(() => socket.write(body.slice(0, 10)), 60);
        setTimeout(() => socket.write(body.slice(10)), 250);
        setTimeout(() => socket.destroy(), 2500);
      });
    });
  }

  after(() => {
    // Leave nothing running behind us regardless of the outcome.
    try {
      inContainer("pkill -f 'claude --print' || true");
    } catch {
      /* nothing to kill */
    }
  });

  it("admits exactly one of two simultaneous turns", async () => {
    const results = await Promise.all([
      raceOne("A", randomUUID()),
      raceOne("B", randomUUID()),
    ]);

    const accepted = results.filter((r) => r.status.includes(" 200 "));
    const refused = results.filter((r) => r.status.includes(" 409 "));

    assert.equal(
      accepted.length,
      1,
      `expected one turn to be accepted, got ${accepted.length}: ${JSON.stringify(results)}`,
    );
    assert.equal(refused.length, 1, "the loser should be told the bridge is busy");
  });
});

describe("a real turn", () => {
  /** Runs a turn to completion and returns its raw frames. */
  async function runTurn(prompt, sessionId, { abortWhen } = {}) {
    const controller = new AbortController();
    const response = await fetch(`http://${BRIDGE.host}:${BRIDGE.port}/turn`, {
      method: "POST",
      headers: { "X-Bridge-Token": TOKEN, "Content-Type": "application/json" },
      body: JSON.stringify({ prompt, sessionId, resume: false }),
      signal: controller.signal,
    });
    assert.equal(response.status, 200);

    const frames = [];
    let carry = "";
    try {
      for await (const chunk of response.body) {
        carry += Buffer.from(chunk).toString("utf8");
        const lines = carry.split("\n");
        carry = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            frames.push(JSON.parse(line));
          } catch {
            /* partial or non-JSON */
          }
        }
        if (abortWhen && (await abortWhen(frames))) {
          controller.abort();
          break;
        }
      }
    } catch (error) {
      if (error.name !== "AbortError") throw error;
    }
    return frames;
  }

  it("uses the session id it was given, and subscription auth", async () => {
    // Both halves matter. `apiKeySource` is the most expensive silent failure
    // available — everything works and is billed per token against the API
    // instead of the sandbox's own subscription.
    //
    // The session id is now derived host-side from the user, and the client no
    // longer adopts whatever the init frame reports, so a CLI that ignored
    // --session-id would silently break every resume.
    // Fresh every run: `--session-id` refuses an id whose transcript already
    // exists, and the transcripts live in a named volume that outlives the test.
    const sessionId = randomUUID();
    const frames = await runTurn("Reply with the single word: ok", sessionId);

    const init = frames.find((f) => f.type === "system" && f.subtype === "init");
    assert.ok(init, "no init frame in the turn");
    assert.equal(init.apiKeySource, "none", "not running on subscription auth");
    assert.equal(init.session_id, sessionId, "the CLI ignored --session-id");
  });

  it("kills the agent and its children when the caller disconnects", async () => {
    // The single most important behaviour in the whole design: a closed tab
    // must not leave an agent running tools with full permissions against a
    // workspace nobody is watching. An earlier version of this test aborted
    // before the tool had started and proved nothing, so it waits for the
    // process to genuinely exist first.
    const sessionId = randomUUID();

    const running = () =>
      inContainer("ps -eo args | grep -c '[s]leep 240' || true").trim() !== "0";

    await runTurn(
      "Run this bash command and nothing else: sleep 240",
      sessionId,
      { abortWhen: async () => running() },
    );

    // killGroup sends SIGTERM and only escalates to SIGKILL after a grace
    // period, deliberately — SIGKILL mid-write truncates the session JSONL. So
    // this waits for death rather than demanding it instantly; asserting
    // immediately made the test fail while the code was working correctly.
    const gone = async () => {
      const cli = inContainer("ps -eo args | grep -c '[c]laude --print' || true").trim();
      return !running() && cli === "0";
    };

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline && !(await gone())) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    assert.equal(running(), false, "the agent's own subprocess outlived the client");
    const cli = inContainer("ps -eo args | grep -c '[c]laude --print' || true").trim();
    assert.equal(cli, "0", "the CLI outlived the client");
  });
});

describe("#10 design endpoints refuse anonymous callers", () => {
  // These hold in BOTH modes: the token check runs before the design routes
  // are even consulted, so chat mode answers 401 too — which is itself the
  // property under test (no new route weakened the front door).
  for (const path of [
    "/repo/status",
    "/dev/status",
    "/dev/logs",
    "/design/status",
    // Answers with the code-server password when one has been generated, so
    // this one is not merely consistent — it is the response that matters most.
    "/code/status",
  ]) {
    it(`refuses ${path} without a token`, async () => {
      const { status } = await request(path);
      assert.equal(status, 401);
    });
  }

  it("refuses /repo/clone without a token", async () => {
    const { status } = await request("/repo/clone", {
      method: "POST",
      body: JSON.stringify({ url: "https://example.com/repo.git" }),
    });
    assert.equal(status, 401);
  });

  it("rejects non-https clone URLs (design mode only)", async () => {
    // In chat mode the design routes do not exist at all — 404 is the
    // correct answer there and asserting it keeps the absence deliberate.
    const { status, json } = await request("/repo/clone", {
      method: "POST",
      token: TOKEN,
      body: JSON.stringify({ url: "file:///etc" }),
    });
    if (status === 404) return; // chat mode: no design runtime, as designed
    assert.equal(status, 400, JSON.stringify(json));
  });
});

describe("#8 /health does not do work for anonymous callers", () => {
  it("says only that it is alive when unauthenticated", async () => {
    const { status, json } = await request("/health");
    assert.equal(status, 200);
    assert.equal(json.ok, true);
    // `loggedIn` costs a `claude auth status` subprocess. Anything that can
    // reach the port could otherwise force one every few seconds.
    assert.equal("loggedIn" in json, false, "/health leaks loggedIn to anyone");
    assert.equal("busy" in json, false, "/health leaks busy to anyone");
  });

  it("reports state to an authenticated caller", async () => {
    const { status, json } = await request("/health", { token: TOKEN });
    assert.equal(status, 200);
    assert.equal(typeof json.loggedIn, "boolean");
    assert.equal(typeof json.busy, "boolean");
  });
});
