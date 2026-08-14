import { afterEach, describe, expect, it } from "vitest";

// Relative, not the `@` alias: a plain Node module that runs inside the
// container, not part of the Next module graph.
import {
  agentDefinitions as agentDefinitionsRaw,
  AGENT_NAMES,
  NEXTJS_DOCTOR,
  PLUGIN_DIR,
} from "../docker/agents.mjs";
import { CHAT_AGENTS, DEFAULT_AGENT, NEXTJS_DOCTOR as HOST_DOCTOR } from "@/lib/claude/agents";

type Definition = { description: string; prompt: string; tools?: unknown };

const agentDefinitions = agentDefinitionsRaw as (
  options?: { nextMcpUrl?: string | null },
) => Record<string, Definition>;

/**
 * The module reads process.env at call time, like mcp/servers.mjs does, so each
 * test sets what it needs and this puts it back.
 */
const original = process.env.ENABLE_DESIGN;
afterEach(() => {
  if (original === undefined) delete process.env.ENABLE_DESIGN;
  else process.env.ENABLE_DESIGN = original;
});

function designMode() {
  process.env.ENABLE_DESIGN = "1";
}

describe("registration", () => {
  it("is absent outside design mode", () => {
    delete process.env.ENABLE_DESIGN;
    expect(agentDefinitions()).toEqual({});

    // Not just "falsy": chat mode sets it to something else, not nothing.
    process.env.ENABLE_DESIGN = "0";
    expect(agentDefinitions()).toEqual({});
  });

  it("defines exactly one agent in design mode", () => {
    designMode();
    expect(Object.keys(agentDefinitions())).toEqual([NEXTJS_DOCTOR]);
  });

  it("carries only the two fields the CLI's own --agents example uses", () => {
    designMode();
    const definition = agentDefinitions()[NEXTJS_DOCTOR];
    expect(Object.keys(definition).sort()).toEqual(["description", "prompt"]);
  });

  it("does not narrow tools, so it inherits the MCP servers and skills", () => {
    designMode();
    // A `tools` key would break the drawer's Ask-Claude prompts, which all end
    // in "fix it", and would strip the inspect_* tools from a delegated run.
    expect(agentDefinitions()[NEXTJS_DOCTOR].tools).toBeUndefined();
  });

  it("describes itself by symptom, which is what delegation is decided on", () => {
    designMode();
    const { description } = agentDefinitions()[NEXTJS_DOCTOR];
    for (const symptom of ["slow", "re-rendering", "throwing"]) {
      expect(description).toContain(symptom);
    }
  });
});

describe("the prompt follows what is actually available", () => {
  it("says Next's own MCP tools are there when the bridge probed them", () => {
    designMode();
    const { prompt } = agentDefinitions({
      nextMcpUrl: "http://127.0.0.1:4873/_next/mcp",
    })[NEXTJS_DOCTOR];
    expect(prompt).toContain("DOES expose");
    expect(prompt).toContain("get_compilation_issues");
    expect(prompt).not.toContain("does NOT expose");
  });

  it("says they are absent otherwise, rather than leaving it to be discovered", () => {
    designMode();
    const { prompt } = agentDefinitions({ nextMcpUrl: null })[NEXTJS_DOCTOR];
    expect(prompt).toContain("does NOT expose");
    expect(prompt).not.toContain("DOES expose");
  });

  it("sends the agent to the skills before anything else", () => {
    designMode();
    const { prompt } = agentDefinitions()[NEXTJS_DOCTOR];
    expect(prompt).toContain("seal:nextjs-core");
    expect(prompt).toContain("inspect_status");
  });

  it("keeps the discipline the skills cannot carry", () => {
    designMode();
    const { prompt } = agentDefinitions()[NEXTJS_DOCTOR];
    // The two claims most likely to be dropped if this is ever rewritten.
    expect(prompt).toMatch(/re-measure/i);
    expect(prompt).toMatch(/node_modules\/next\/dist\/docs/);
  });
});

describe("argv", () => {
  /**
   * The whole object becomes ONE argv entry, and Linux caps a single argument
   * at 128 KiB (MAX_ARG_STRLEN) — see the note above cliArgs in bridge.mjs.
   * Anything approaching this means depth has crept out of plugin/skills/ and
   * back into the prompt, which is the failure this ceiling exists to catch.
   */
  it("serializes well under the single-argument limit", () => {
    designMode();
    const serialized = JSON.stringify(agentDefinitions({ nextMcpUrl: "http://x/_next/mcp" }));
    expect(Buffer.byteLength(serialized)).toBeLessThan(16 * 1024);
  });

  it("round-trips as JSON, which is how the CLI receives it", () => {
    designMode();
    const definitions = agentDefinitions();
    expect(JSON.parse(JSON.stringify(definitions))).toEqual(definitions);
  });

  it("points at a plugin directory the image owns, not the working copy", () => {
    // /work is the user's repo and is emptied by every clone; discovering
    // skills from there would make the agent's knowledge depend on what
    // happens to be checked out.
    expect(PLUGIN_DIR.startsWith("/usr/local/")).toBe(true);
  });
});

describe("the two lists that must agree", () => {
  /**
   * Not tidiness. The CLI errors on an unresolvable `--agent` only outside
   * `stream-json` and outside `--resume`, and the bridge is always both — so a
   * name that drifted would be silently ignored and the turn would run as the
   * ordinary agent while the toggle, the chip and the composer all said
   * otherwise. The bridge's 400 catches it at runtime; this catches it here.
   */
  it("host and container name the specialist identically", () => {
    expect(HOST_DOCTOR).toBe(NEXTJS_DOCTOR);
  });

  it("every host enum value except the default is one the bridge will accept", () => {
    for (const agent of CHAT_AGENTS) {
      if (agent === DEFAULT_AGENT) continue;
      expect(AGENT_NAMES).toContain(agent);
    }
  });

  it("AGENT_NAMES covers everything agentDefinitions can produce", () => {
    designMode();
    for (const name of Object.keys(agentDefinitions())) {
      expect(AGENT_NAMES).toContain(name);
    }
  });

  it("keeps 'default' out of the container's list — it means no --agent at all", () => {
    expect(AGENT_NAMES).not.toContain(DEFAULT_AGENT);
  });
});
