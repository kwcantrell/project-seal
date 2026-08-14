import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

// Relative, not the `@` alias: this is a plain Node module that runs inside
// the container, not part of the Next module graph.
import {
  createNextAppArgs,
  devCommandPlan as devCommandPlanRaw,
  findNextApp as findNextAppRaw,
  nextAppInfo as nextAppInfoRaw,
  readPackageJson as readPackageJsonRaw,
  SCAFFOLD_DIR as SCAFFOLD_DIR_RAW,
  scriptTakesNextArgs as scriptTakesNextArgsRaw,
  workspaceDirs as workspaceDirsRaw,
} from "../docker/next-app.mjs";

/**
 * The design surface is Next-only, and these functions are where that is
 * decided: a clone that fails nextAppInfo is discarded, a Start that fails it is
 * refused, and devCommandPlan is what puts the dev server on a port the
 * forwarder and the health poll are actually watching.
 *
 * Pure by construction — no filesystem except readPackageJson, no spawning —
 * so all of it is assertable here in milliseconds. The runtime that consumes
 * these is exercised by scripts/verify/* with a real container.
 */

type Pkg = Record<string, unknown>;
type Found = { isNext: boolean; version: string | null; dir: string | null };
type DevPlan = {
  via: "script" | "root-script" | "binary" | null;
  reason?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  portOnArgv?: boolean;
};

const nextAppInfo = nextAppInfoRaw as (
  pkg: unknown,
) => { isNext: boolean; version: string | null };
const scriptTakesNextArgs = scriptTakesNextArgsRaw as (
  script: unknown,
) => boolean;
const devCommandPlan = devCommandPlanRaw as (input: {
  found: Found | null;
  pkg: Pkg | null;
  port: number;
  nextBinaryDirs?: string[];
}) => DevPlan;
const readPackageJson = readPackageJsonRaw as (dir: string) => Pkg | null;
const workspaceDirs = workspaceDirsRaw as (
  appDir: string,
  pkg: Pkg | null,
) => string[];
const findNextApp = findNextAppRaw as (
  appDir: string,
  readPkg?: (dir: string) => Pkg | null,
  looksLikeApp?: (dir: string) => boolean,
) => Found;

const AT_ROOT: Found = { isNext: true, version: "16.3.0", dir: "" };
const SCAFFOLD_DIR = SCAFFOLD_DIR_RAW as string;

const NEXT_PKG: Pkg = {
  name: "app",
  scripts: { dev: "next dev" },
  dependencies: { next: "16.3.0", react: "19.2.8" },
};

describe("nextAppInfo", () => {
  it("recognises next as a dependency", () => {
    expect(nextAppInfo(NEXT_PKG)).toEqual({ isNext: true, version: "16.3.0" });
  });

  it("recognises next as a devDependency", () => {
    // Wrong place for it, but it runs identically under `next dev`, and
    // refusing such a repo would be a lie about what the surface can build.
    const info = nextAppInfo({ devDependencies: { next: "^15.0.0" } });
    expect(info).toEqual({ isNext: true, version: "^15.0.0" });
  });

  it("rejects a node package that merely depends on other things", () => {
    const info = nextAppInfo({
      name: "is-odd",
      dependencies: { "is-number": "^6.0.0" },
    });
    expect(info.isNext).toBe(false);
    expect(info.version).toBeNull();
  });

  it("rejects a package with no dependencies at all, and a missing one", () => {
    expect(nextAppInfo({ name: "empty" }).isNext).toBe(false);
    expect(nextAppInfo(null).isNext).toBe(false);
  });

  it("does not treat a non-string version as a dependency", () => {
    // `{"next": true}` is not a semver range; treating it as one would report a
    // version of `true` in the repo card and start a dev server that cannot run.
    expect(nextAppInfo({ dependencies: { next: true } }).isNext).toBe(false);
    expect(nextAppInfo({ dependencies: { next: "  " } }).isNext).toBe(false);
  });
});

describe("scriptTakesNextArgs", () => {
  it("accepts a plain next dev, with or without flags", () => {
    expect(scriptTakesNextArgs("next dev")).toBe(true);
    expect(scriptTakesNextArgs("next dev --turbopack")).toBe(true);
    expect(scriptTakesNextArgs("  next dev  ")).toBe(true);
    expect(scriptTakesNextArgs("npx next dev")).toBe(true);
    expect(scriptTakesNextArgs("pnpm exec next dev")).toBe(true);
  });

  it("refuses anything that would not hand the appended args to next dev", () => {
    // Each of these swallows `-- --port 8787` or applies it to the wrong
    // command, which is the failure this whole change exists to remove: a dev
    // server on a port nothing is watching.
    for (const script of [
      "node server.js",
      "concurrently \"next dev\" \"npm run api\"",
      "next build && next start",
      "next start",
      "NODE_OPTIONS=--inspect next dev",
      "next dev > dev.log",
      "",
      undefined,
      null,
      42,
    ]) {
      expect(scriptTakesNextArgs(script), `accepted ${JSON.stringify(script)}`).toBe(
        false,
      );
    }
  });
});

describe("workspaceDirs", () => {
  const dirs: string[] = [];

  function repo(pkg: Pkg, subdirs: string[] = []): [string, Pkg] {
    const dir = mkdtempSync(join(tmpdir(), "seal-ws-"));
    dirs.push(dir);
    for (const sub of subdirs) mkdirSync(join(dir, sub), { recursive: true });
    return [dir, pkg];
  }

  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("reads plain workspace names", () => {
    const [dir, pkg] = repo({ workspaces: ["server", "web"] });
    expect(workspaceDirs(dir, pkg)).toEqual(["server", "web"]);
  });

  it("expands a trailing /* against the filesystem", () => {
    const [dir, pkg] = repo({ workspaces: ["packages/*"] }, [
      "packages/domain",
      "packages/storage",
    ]);
    expect(workspaceDirs(dir, pkg).sort()).toEqual([
      "packages/domain",
      "packages/storage",
    ]);
  });

  it("expands /** and tolerates a trailing slash", () => {
    const [dir, pkg] = repo({ workspaces: ["packages/**", "apps/*/"] }, [
      "packages/domain",
      "apps/web",
    ]);
    const dirs = workspaceDirs(dir, pkg);
    expect(dirs).toContain("packages/domain");
    expect(dirs).toContain("apps/web");
  });

  it("accepts the { packages: [...] } spelling", () => {
    const [dir, pkg] = repo({ workspaces: { packages: ["web"] } });
    expect(workspaceDirs(dir, pkg)).toEqual(["web"]);
  });

  it("reads pnpm-workspace.yaml, which package.json never points at", () => {
    // A pnpm monorepo declares nothing in package.json. Missing this does not
    // mean a worse guess — findNextApp would report "not a Next app" and the
    // clone would be DELETED.
    const [dir, pkg] = repo({}, ["apps/web", "libs/ui"]);
    writeFileSync(
      join(dir, "pnpm-workspace.yaml"),
      "packages:\n  - 'apps/*'\n  - \"libs/*\"\n",
    );
    const dirs = workspaceDirs(dir, pkg);
    expect(dirs).toContain("apps/web");
    expect(dirs).toContain("libs/ui");
  });

  it("reads the inline-array spelling of pnpm-workspace.yaml", () => {
    const [dir, pkg] = repo({}, ["libs/ui"]);
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages: ['libs/*']\n");
    expect(workspaceDirs(dir, pkg)).toContain("libs/ui");
  });

  it("stops at the end of the pnpm packages list", () => {
    const [dir, pkg] = repo({}, ["libs/ui"]);
    writeFileSync(
      join(dir, "pnpm-workspace.yaml"),
      "packages:\n  - 'libs/*'\n\nonlyBuiltDependencies:\n  - esbuild\n",
    );
    expect(workspaceDirs(dir, pkg)).toEqual(["libs/ui"]);
  });

  it("looks in apps/ and packages/ even when nothing declares them", () => {
    // A repo using a workspace tool this does not know, or none at all, is
    // still an ordinary Next monorepo — and refusing it deletes it.
    const [dir, pkg] = repo({}, ["apps/web"]);
    expect(workspaceDirs(dir, pkg)).toEqual(["apps/web"]);
  });

  it("ignores a declared workspace directory that is not there", () => {
    // A glob whose parent does not exist must not throw on a status poll.
    const [dir, pkg] = repo({ workspaces: ["packages/*"] });
    expect(workspaceDirs(dir, pkg)).toEqual([]);
  });

  it("refuses to walk out of the working copy", () => {
    const [dir, pkg] = repo({ workspaces: ["../../etc", "web"] });
    expect(workspaceDirs(dir, pkg)).toEqual(["web"]);
  });

  it("reports a directory declared twice only once", () => {
    const [dir, pkg] = repo({ workspaces: ["apps/*"] }, ["apps/web"]);
    writeFileSync(join(dir, "pnpm-workspace.yaml"), "packages:\n  - 'apps/*'\n");
    expect(workspaceDirs(dir, pkg)).toEqual(["apps/web"]);
  });

  it("answers empty for a repo with no workspaces and no conventional dirs", () => {
    const [dir] = repo({});
    expect(workspaceDirs(dir, NEXT_PKG)).toEqual([]);
    expect(workspaceDirs(dir, null)).toEqual([]);
  });
});

describe("findNextApp", () => {
  /** Fakes, so the search is testable without laying out a tree. */
  const reader = (tree: Record<string, Pkg>) => (dir: string) =>
    tree[dir] ?? null;
  const appDirs = (dirs: string[]) => (dir: string) => dirs.includes(dir);
  const noAppDirs = () => false;

  it("finds next at the root and looks no further", () => {
    const found = findNextApp("/app", reader({ "/app": NEXT_PKG }), noAppDirs);
    expect(found).toEqual({ isNext: true, version: "16.3.0", dir: "" });
  });

  it("finds next in a declared workspace", () => {
    // The shape of the repo this surface was built for: a workspaces root with
    // no next of its own, and the Next app one level down. Root-only detection
    // would refuse it.
    const found = findNextApp(
      "/app",
      reader({
        "/app": {
          workspaces: ["server", "web"],
          scripts: { dev: "npm run dev -w server" },
        },
        "/app/web": { dependencies: { next: "^15.5.23" } },
      }),
      appDirs(["/app/web"]),
    );
    expect(found).toEqual({ isNext: true, version: "^15.5.23", dir: "web" });
  });

  it("prefers the workspace holding the app over one that merely depends on next", () => {
    // Measured on autologger-2: the Hono server serves Next in-process, so it
    // depends on next AND is declared first, while the app lives in web/.
    // Taking the first match would preview the wrong directory.
    const found = findNextApp(
      "/app",
      reader({
        "/app": { workspaces: ["server", "web"] },
        "/app/server": { dependencies: { next: "^15.5.23", hono: "^4" } },
        "/app/web": { dependencies: { next: "^15.5.23" } },
      }),
      appDirs(["/app/web"]),
    );
    expect(found.dir).toBe("web");
  });

  it("still answers when nothing looks like an app, so the repo is not refused", () => {
    // The tiebreak must never become a second gate: a Next app is valid with no
    // next.config and no app/ directory on disk yet.
    const found = findNextApp(
      "/app",
      reader({
        "/app": { workspaces: ["server"] },
        "/app/server": { dependencies: { next: "^15.5.23" } },
      }),
      noAppDirs,
    );
    expect(found).toEqual({ isNext: true, version: "^15.5.23", dir: "server" });
  });

  it("reports no app when neither the root nor any workspace has next", () => {
    const found = findNextApp(
      "/app",
      reader({
        "/app": { workspaces: ["server"] },
        "/app/server": { dependencies: { hono: "^4" } },
      }),
      noAppDirs,
    );
    expect(found).toEqual({ isNext: false, version: null, dir: null });
  });
});

describe("devCommandPlan", () => {
  it("puts the port on argv when the repo's dev script can take it", () => {
    const plan = devCommandPlan({ found: AT_ROOT, pkg: NEXT_PKG, port: 8787 });
    expect(plan.via).toBe("script");
    expect(plan.command).toBe("npm");
    expect(plan.portOnArgv).toBe(true);
    // The `--` is what makes the rest arguments to the script rather than to
    // npm; without it npm eats --port and the dev server keeps its default.
    expect(plan.args).toEqual([
      "run",
      "dev",
      "--",
      "--port",
      "8787",
      "--hostname",
      "0.0.0.0",
    ]);
  });

  it("keeps the repo's own dev flags rather than running a different server", () => {
    const plan = devCommandPlan({
      found: AT_ROOT,
      pkg: { ...NEXT_PKG, scripts: { dev: "next dev --webpack" } },
      port: 8787,
    });
    expect(plan.via).toBe("script");
    expect(plan.command).toBe("npm");
  });

  it("runs a custom dev script untouched rather than appending to it", () => {
    // The repo serves Next from its own process (a Hono bridge, a workspace
    // runner). Appending `--port` here would hand flags to the wrong command,
    // and running `next dev` instead would not be the same application. So the
    // script runs as written and the port goes back to being PORT.
    const plan = devCommandPlan({
      found: { isNext: true, version: "^15.5.23", dir: "web" },
      pkg: { workspaces: ["web"], scripts: { dev: "npm run dev -w server" } },
      port: 8787,
      nextBinaryDirs: ["", "web"],
    });
    expect(plan.via).toBe("root-script");
    expect(plan.args).toEqual(["run", "dev"]);
    expect(plan.portOnArgv).toBe(false);
    expect(plan.cwd).toBe("");
  });

  it("falls back to Next's own binary when there is no dev script", () => {
    const plan = devCommandPlan({
      found: AT_ROOT,
      pkg: { dependencies: { next: "16.3.0" } },
      port: 8787,
      nextBinaryDirs: [""],
    });
    expect(plan.via).toBe("binary");
    expect(plan.command).toBe("./node_modules/.bin/next");
    expect(plan.cwd).toBe("");
    expect(plan.args).toEqual([
      "dev",
      "--port",
      "8787",
      "--hostname",
      "0.0.0.0",
    ]);
  });

  it("runs the binary in the workspace that has the app", () => {
    const plan = devCommandPlan({
      found: { isNext: true, version: "^15.5.23", dir: "apps/web" },
      pkg: { workspaces: ["apps/*"] },
      port: 8787,
      nextBinaryDirs: ["apps/web"],
    });
    expect(plan.via).toBe("binary");
    expect(plan.cwd).toBe("apps/web");
    expect(plan.command).toBe("./node_modules/.bin/next");
  });

  it("climbs back to a hoisted binary when the workspace has none", () => {
    // The common monorepo layout: one node_modules at the root, and the app
    // two directories down. The command is spawned with cwd = the app dir, so
    // the path has to be relative to THAT.
    const plan = devCommandPlan({
      found: { isNext: true, version: "^15.5.23", dir: "apps/web" },
      pkg: { workspaces: ["apps/*"] },
      port: 8787,
      nextBinaryDirs: [""],
    });
    expect(plan.via).toBe("binary");
    expect(plan.cwd).toBe("apps/web");
    expect(plan.command).toBe("../../node_modules/.bin/next");
  });

  it("refuses, with a reason, when the working copy is not a Next app", () => {
    const plan = devCommandPlan({
      found: { isNext: false, version: null, dir: null },
      pkg: { dependencies: { express: "^4" } },
      port: 8787,
      nextBinaryDirs: [""],
    });
    expect(plan.via).toBeNull();
    expect(plan.reason).toMatch(/next/i);
  });

  it("refuses when nothing can supply a dev server", () => {
    // next declared but not installed, and no dev script to fall back on.
    // Reporting this beats spawning something that cannot work and then
    // blaming the repo in the logs.
    const plan = devCommandPlan({
      found: AT_ROOT,
      pkg: { dependencies: { next: "16.3.0" } },
      port: 8787,
      nextBinaryDirs: [],
    });
    expect(plan.via).toBeNull();
    expect(plan.reason).toBeTruthy();
  });
});

describe("createNextAppArgs", () => {
  it("is fully non-interactive and does not depend on stored preferences", () => {
    const args = createNextAppArgs();
    // Two --yes: npx's (install the package without asking) and
    // create-next-app's own (answer every prompt). Both are required.
    expect(args.filter((arg) => arg === "--yes")).toHaveLength(2);
    expect(args).toContain("create-next-app@latest");
    // Builds in a subdirectory, NOT in place: create-next-app tests the
    // writability of the target's parent, and the working copy's parent is a
    // root-owned directory. `.` here would fail every time.
    expect(args).toContain(SCAFFOLD_DIR);
    expect(args).not.toContain(".");
    // Explicit rather than left to --yes, which means "previous preferences or
    // defaults" and would drift between the first scaffold and the second.
    for (const flag of ["--ts", "--app", "--tailwind", "--eslint", "--use-npm"]) {
      expect(args, `missing ${flag}`).toContain(flag);
    }
  });

  it("does not stage in a directory the template itself creates", () => {
    // The contents are moved up afterwards, so a staging directory named `app`
    // would be overwritten by the template's own `app/` mid-move. A leading dot
    // is out for a different reason: it is not a valid npm package name, and
    // the directory name becomes one.
    expect(SCAFFOLD_DIR).not.toBe("app");
    expect(SCAFFOLD_DIR).not.toMatch(/^\./);
  });

  it("leaves git enabled and does not skip the install", () => {
    // The scaffold should arrive as a repo with an initial commit, so the agent
    // can branch and push it like any clone; and create-next-app's own install
    // is the one that matches the lockfile it just wrote.
    const args = createNextAppArgs();
    expect(args).not.toContain("--disable-git");
    expect(args).not.toContain("--skip-install");
  });
});

describe("readPackageJson", () => {
  const dirs: string[] = [];

  function fixture(contents?: string): string {
    const dir = mkdtempSync(join(tmpdir(), "seal-next-app-"));
    dirs.push(dir);
    if (contents !== undefined) {
      writeFileSync(join(dir, "package.json"), contents);
    }
    return dir;
  }

  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("reads a package.json", () => {
    const pkg = readPackageJson(fixture(JSON.stringify(NEXT_PKG)));
    expect(nextAppInfo(pkg).version).toBe("16.3.0");
  });

  it("answers null for a missing file rather than throwing", () => {
    expect(readPackageJson(fixture())).toBeNull();
  });

  it("answers null for malformed JSON rather than taking the bridge down", () => {
    // It arrives from a clone or from the agent's own editing — untrusted
    // input on a path whose job is to answer "not a Next app".
    expect(readPackageJson(fixture("{ not json"))).toBeNull();
  });

  it("answers null for JSON that is not an object", () => {
    // JSON.parse happily returns these, and everything downstream indexes into
    // the result.
    expect(readPackageJson(fixture('"a string"'))).toBeNull();
    expect(readPackageJson(fixture("null"))).toBeNull();
    expect(readPackageJson(fixture("[1, 2]"))).toBeNull();
  });
});
