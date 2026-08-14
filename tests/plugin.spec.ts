import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * The skills the specialist reads, checked as files.
 *
 * Worth having as a test rather than trusting: a SKILL.md whose frontmatter the
 * CLI rejects does not fail loudly — the skill is simply **not there**, and the
 * only symptom is an agent that never loads the procedure it was told to load.
 * The rules asserted below are the CLI's own, read out of its loader: `name` and
 * `description` are required, a name may not start with `-`, and a name may not
 * contain `:` because that is reserved for plugin namespacing.
 *
 * The plugin name matters for a second reason: skills are invoked as
 * `<plugin>:<skill>`, and `docker/agents.mjs` writes those names into the
 * prompt. If the manifest name changes, every cross-reference breaks silently.
 */

const PLUGIN_ROOT = join(import.meta.dirname, "..", "docker", "plugin");
const SKILLS_ROOT = join(PLUGIN_ROOT, "skills");

/** Matches the `seal:` prefix agents.mjs uses when pointing at these. */
const PLUGIN_NAME = "seal";

type Manifest = { name?: unknown; description?: unknown; version?: unknown };

function readManifest(): Manifest {
  return JSON.parse(
    readFileSync(join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"), "utf8"),
  ) as Manifest;
}

function skillDirs(): string[] {
  return readdirSync(SKILLS_ROOT).filter((entry) =>
    statSync(join(SKILLS_ROOT, entry)).isDirectory(),
  );
}

/** Minimal YAML: enough for `key: value` frontmatter, which is all these carry. */
function frontmatter(source: string): Record<string, string> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(source);
  if (!match) return {};
  const fields: Record<string, string> = {};
  for (const line of match[1].split("\n")) {
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    fields[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
  }
  return fields;
}

describe("the plugin manifest", () => {
  it("is valid JSON with the name the prompts reference", () => {
    expect(readManifest().name).toBe(PLUGIN_NAME);
  });
});

describe("every skill", () => {
  const dirs = skillDirs();

  it("there is at least the discovery skill and the procedures it points at", () => {
    expect(dirs).toContain("nextjs-core");
    expect(dirs.length).toBeGreaterThanOrEqual(4);
  });

  it.each(dirs)("%s has frontmatter the CLI will accept", (dir) => {
    const source = readFileSync(join(SKILLS_ROOT, dir, "SKILL.md"), "utf8");
    const fields = frontmatter(source);

    expect(fields.name, "missing required name").toBeTruthy();
    expect(fields.description, "missing required description").toBeTruthy();

    // The directory is how the skill is found; the name is how it is invoked.
    // They diverging is a skill nobody can call by the name they were told.
    expect(fields.name).toBe(dir);

    expect(fields.name.startsWith("-")).toBe(false);
    expect(fields.name).not.toContain(":");

    // The description is what the model matches against, and it is in context
    // every turn — long enough to be discriminating, short enough to be cheap.
    expect(fields.description.length).toBeGreaterThan(40);
    expect(fields.description.length).toBeLessThan(600);

    // Body, not just frontmatter.
    expect(source.replace(/^---\n[\s\S]*?\n---\n/, "").trim().length).toBeGreaterThan(200);
  });

  it("cross-references resolve to skills that exist", () => {
    const names = new Set(dirs);
    for (const dir of dirs) {
      const source = readFileSync(join(SKILLS_ROOT, dir, "SKILL.md"), "utf8");
      for (const [, referenced] of source.matchAll(
        new RegExp(`${PLUGIN_NAME}:([a-z0-9-]+)`, "g"),
      )) {
        expect(names, `${dir} points at ${PLUGIN_NAME}:${referenced}`).toContain(referenced);
      }
    }
  });

  it("the discovery skill routes to each procedure", () => {
    const core = readFileSync(join(SKILLS_ROOT, "nextjs-core", "SKILL.md"), "utf8");
    for (const dir of dirs) {
      if (dir === "nextjs-core") continue;
      expect(core, `nextjs-core never mentions ${dir}`).toContain(`${PLUGIN_NAME}:${dir}`);
    }
  });
});
