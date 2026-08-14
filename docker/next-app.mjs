/**
 * What makes a working copy a Next.js app, and how to start it.
 *
 * WHY THIS IS ITS OWN MODULE, and why every decision in it is a pure function:
 * the design surface is Next-only, and "is this a Next app?" is now an
 * invariant the rest of dev-runner.mjs relies on — a clone that fails it is
 * discarded, and a Start that fails it is refused. An invariant enforced by
 * code buried in a spawn path is one nobody can check, so the deciding is
 * expressed as functions that take values and return answers, asserted on in
 * tests/next-app.spec.ts without a container in the loop. Same shape, and for
 * the same reason, as codeServerPlan in code-server.mjs.
 *
 * The signal is a `next` entry in a package.json's dependencies or
 * devDependencies. Not `next.config.*` (a Next app is valid without one, and a
 * non-Next repo can carry one in an example directory), not an `app/` directory
 * (every second repo has one).
 *
 * WORKSPACES ARE SEARCHED, not just the root, and that is not a nicety: the
 * repo this surface was built for keeps its Next app in `web/` behind a root
 * `dev` script, and root-only detection would have refused it on the first
 * click. A repo this fails to find is not merely mis-previewed, it is DELETED
 * (see requireNextApp), so the search covers npm/yarn/bun `workspaces`, pnpm's
 * own file, and the conventional `apps/*` and `packages/*` besides. It is still
 * bounded to one level under each of those — it never walks an arbitrary tree.
 *
 * Checked against the Next 16.3.0 docs shipped in node_modules/next/dist/docs
 * (01-app/03-api-reference/06-cli), not from memory:
 *
 *   - `next dev` takes `-p, --port <port>` (env PORT) and `-H, --hostname
 *     <hostname>`, whose default is already 0.0.0.0.
 *   - `create-next-app` takes `--yes`, and `--yes` means "use previous
 *     preferences or defaults" — which is why the flags below are explicit.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The hostname the dev server must bind: a published port arrives on eth0. */
const DEV_HOSTNAME = "0.0.0.0";

/**
 * How many workspace directories the search will open. A `packages/*` glob in a
 * large monorepo can expand to hundreds, and this runs on a status poll.
 */
const MAX_WORKSPACES_SCANNED = 64;

/**
 * The root package.json of a working copy, or null if there is not a usable
 * one. A malformed file is null rather than a throw: it arrives from a clone or
 * from the agent's own editing, so it is untrusted input on a path that must
 * answer "not a Next app" instead of taking the bridge down.
 */
export function readPackageJson(appDir) {
  const path = join(appDir, "package.json");
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    // JSON.parse happily returns a string, a number or null. Only an object
    // has `dependencies`, and everything downstream indexes into it.
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * Whether a parsed package.json describes a Next app, and which version it
 * asks for. The version is the RANGE as declared ("^16.3.0"), not what is
 * installed — it is for showing in the repo card, never for comparing.
 *
 * devDependencies counts: `next` belongs in dependencies, but plenty of
 * repos put it in devDependencies and they run identically under `next dev`.
 */
export function nextAppInfo(pkg) {
  if (!pkg) return { isNext: false, version: null };
  const version =
    pkg.dependencies?.next ?? pkg.devDependencies?.next ?? null;
  return {
    isNext: typeof version === "string" && version.trim() !== "",
    version: typeof version === "string" ? version : null,
  };
}

/**
 * The workspace directories a root package.json declares, relative to it.
 *
 * THE COST OF MISSING ONE IS NOT A WORSE GUESS, IT IS DELETION: a Next app this
 * does not find is reported as "not a Next.js app" and its working copy is
 * emptied. So the sources are three, widest first, and the last one exists
 * precisely because the first two can be wrong:
 *
 *   1. `workspaces` in package.json — an array, or `{ packages: [...] }` for
 *      the yarn-classic spelling. Covers npm, yarn and bun.
 *   2. `pnpm-workspace.yaml`, which is where pnpm and most Turborepos declare
 *      them instead. Nothing in package.json points at it.
 *   3. `apps/*` and `packages/*` unconditionally, because a repo can use a
 *      workspace tool this does not know about — or none at all — and still be
 *      a perfectly ordinary Next monorepo.
 *
 * Deduplicated, so a directory declared twice is opened once.
 */
export function workspaceDirs(appDir, pkg) {
  const patterns = [
    ...(Array.isArray(pkg?.workspaces)
      ? pkg.workspaces
      : Array.isArray(pkg?.workspaces?.packages)
        ? pkg.workspaces.packages
        : []),
    ...pnpmWorkspacePatterns(appDir),
    // Not a guess at what the repo declared — a place to look when it declared
    // nothing this understands.
    "apps/*",
    "packages/*",
  ];

  const dirs = [];
  for (const raw of patterns) {
    if (typeof raw !== "string") continue;
    // A trailing slash is legal in these files and would otherwise turn
    // `packages/*/` into an unmatched glob.
    const pattern = raw.trim().replace(/\/+$/, "");
    if (!pattern || pattern.includes("..")) continue;

    // `**` is treated as one level. Deeper nesting exists but is rare, and the
    // alternative is walking an arbitrary tree on a status poll.
    const glob = pattern.match(/^(.*)\/\*\*?$/);
    if (glob) {
      let entries;
      try {
        entries = readdirSync(join(appDir, glob[1]), { withFileTypes: true });
      } catch {
        continue; // Declared but not present — nothing to report about it.
      }
      for (const entry of entries) {
        if (entry.isDirectory()) dirs.push(`${glob[1]}/${entry.name}`);
      }
    } else if (!pattern.includes("*")) {
      dirs.push(pattern);
    }
  }
  return [...new Set(dirs)];
}

/**
 * The `packages:` list out of pnpm-workspace.yaml.
 *
 * A deliberately minimal parse of the two shapes that file ever has in
 * practice — a block list, or an inline array — rather than a YAML dependency
 * in a container that has none. It is allowed to miss: `workspaceDirs` also
 * looks in the conventional directories, so a file this cannot read costs a
 * more precise answer, not a deleted repo.
 */
export function pnpmWorkspacePatterns(appDir) {
  let text;
  try {
    text = readFileSync(join(appDir, "pnpm-workspace.yaml"), "utf8");
  } catch {
    try {
      text = readFileSync(join(appDir, "pnpm-workspace.yml"), "utf8");
    } catch {
      return [];
    }
  }

  const inline = text.match(/^packages:\s*\[(.*)\]\s*$/m);
  if (inline) {
    return inline[1]
      .split(",")
      .map((item) => item.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  }

  const out = [];
  let inList = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^packages:\s*$/.test(line)) {
      inList = true;
      continue;
    }
    if (!inList) continue;
    const item = line.match(/^\s+-\s+(.*?)\s*$/);
    // Any line that is not an indented list item ends the list — the next
    // top-level key, or a blank line before one.
    if (!item) {
      if (line.trim() === "") continue;
      break;
    }
    out.push(item[1].replace(/^["']|["']$/g, ""));
  }
  return out;
}

/**
 * Whether a directory looks like it CONTAINS a Next app rather than merely
 * depending on Next.
 *
 * Deliberately not part of the is-this-a-Next-repo gate — a Next app is valid
 * with no config file, and `app/` proves nothing on its own. It is only a
 * tiebreak between workspaces that all declare `next`, where guessing wrong
 * means previewing the wrong directory.
 */
export function looksLikeNextAppDir(dir) {
  return (
    existsSync(join(dir, "next.config.ts")) ||
    existsSync(join(dir, "next.config.js")) ||
    existsSync(join(dir, "next.config.mjs")) ||
    existsSync(join(dir, "app")) ||
    existsSync(join(dir, "pages")) ||
    existsSync(join(dir, "src", "app")) ||
    existsSync(join(dir, "src", "pages"))
  );
}

/**
 * Where the Next app is: `{ isNext, version, dir }`, `dir` relative to the
 * working copy and "" for the root.
 *
 * Root first, so a plain app never pays for the search and a monorepo that also
 * declares next at the root is read the way its author meant it.
 *
 * Then the declared workspaces — but NOT simply the first one that declares
 * `next`, because in a repo that serves Next from its own server that is the
 * server package, not the app. Measured on `autologger-2`: `server/` and `web/`
 * both depend on next, `server/` is declared first, and only `web/` holds the
 * app. So a workspace that also looks like an app wins over one that just
 * depends on Next, and declaration order only breaks a remaining tie.
 */
export function findNextApp(
  appDir,
  readPkg = readPackageJson,
  looksLikeApp = looksLikeNextAppDir,
) {
  const root = readPkg(appDir);
  const rootInfo = nextAppInfo(root);
  if (rootInfo.isNext) return { ...rootInfo, dir: "" };

  let fallback = null;
  let scanned = 0;
  for (const dir of workspaceDirs(appDir, root)) {
    if (++scanned > MAX_WORKSPACES_SCANNED) break;
    const info = nextAppInfo(readPkg(join(appDir, dir)));
    if (!info.isNext) continue;
    if (looksLikeApp(join(appDir, dir))) return { ...info, dir };
    fallback ??= { ...info, dir };
  }
  if (fallback) return fallback;

  return { isNext: false, version: null, dir: null };
}

/**
 * Does this `dev` script hand its arguments to `next dev`?
 *
 * The question is narrow on purpose: `npm run dev -- --port 8787` appends to
 * whatever the script is, so the append is only safe when `next dev` is what
 * ends up parsing it. A script that pipes, chains or wraps (`concurrently`,
 * `node server.js`) would either swallow the flags or choke on them, and the
 * failure mode is the one this whole change exists to kill — a dev server
 * silently on the wrong port.
 *
 * So: the script must BE `next dev` (with or without its own flags), possibly
 * behind a package runner. Anything with a shell operator in it is out.
 */
export function scriptTakesNextArgs(script) {
  if (typeof script !== "string") return false;
  const trimmed = script.trim();
  if (trimmed === "") return false;
  // A trailing flag value or redirect would eat the appended args; a chain
  // would apply them to the wrong command.
  if (/[|&;<>()]/.test(trimmed)) return false;
  return /^(?:(?:npx|pnpm|yarn|bun)\s+(?:exec\s+|run\s+|dlx\s+)?)?next\s+dev(?:\s|$)/.test(
    trimmed,
  );
}

/**
 * How to start the dev server: `{ via, command, args, cwd, portOnArgv }`, or a
 * `via: null` with a reason it cannot be started.
 *
 * `found` is findNextApp's answer and `nextBinaryDirs` the relative directories
 * that actually have `node_modules/.bin/next`, both passed in rather than
 * probed here so this stays pure — dev-runner.mjs does the filesystem work.
 *
 * THE ORDER IS THE WHOLE DESIGN, cheapest assumption first:
 *
 *  1. `dev` is a plain `next dev` → append the port to it. The port stops being
 *     a convention and becomes argv, which is the point of specializing: a
 *     script carrying a hardcoded `-p 3000` used to leave the health poll and
 *     the L4 forwarder watching a port nothing would ever bind, while the logs
 *     cheerfully said "ready on 3000".
 *  2. `dev` is something else → run it UNTOUCHED, with PORT in the environment.
 *     Reached by every repo that serves Next from its own process — a Hono or
 *     Express bridge, a workspace runner. Appending `--port` to those is not a
 *     safe operation and running `next dev` instead of them is not the same
 *     application. The port goes back to being a hope here, and the log warning
 *     says so.
 *  3. No usable `dev` script → Next's own binary, in the directory that has the
 *     app. The port is argv again.
 */
export function devCommandPlan({
  found,
  pkg,
  port,
  nextBinaryDirs = [],
}) {
  if (!found?.isNext) {
    return {
      via: null,
      reason:
        "no `next` dependency in package.json — this surface only runs Next.js apps",
    };
  }

  const portArgs = ["--port", String(port), "--hostname", DEV_HOSTNAME];
  const devScript = pkg?.scripts?.dev;

  if (scriptTakesNextArgs(devScript)) {
    return {
      via: "script",
      command: "npm",
      args: ["run", "dev", "--", ...portArgs],
      cwd: "",
      portOnArgv: true,
    };
  }

  if (typeof devScript === "string" && devScript.trim() !== "") {
    return {
      via: "root-script",
      command: "npm",
      args: ["run", "dev"],
      cwd: "",
      portOnArgv: false,
    };
  }

  // The app's own directory first: in a workspace repo `next` is usually
  // hoisted to the root, but a nested node_modules wins when there is one.
  const cwd = [found.dir, ""].find(
    (dir) => typeof dir === "string" && nextBinaryDirs.includes(dir),
  );
  if (cwd !== undefined) {
    return {
      via: "binary",
      command: nextBinaryPath(cwd, found.dir),
      args: ["dev", ...portArgs],
      cwd: found.dir,
      portOnArgv: true,
    };
  }

  return {
    via: null,
    reason:
      "`next` is not installed in node_modules and there is no dev script to run — try Restart to reinstall",
  };
}

/**
 * The binary path as seen FROM the app directory, since that is the cwd it will
 * be spawned in. A root-hoisted binary therefore has to climb back out, one
 * level per path segment of the app's own directory.
 */
function nextBinaryPath(binaryDir, appSubdir) {
  const bin = "node_modules/.bin/next";
  if (binaryDir === appSubdir) return `./${bin}`;
  const up = appSubdir.split("/").filter(Boolean).map(() => "..");
  return [...up, bin].join("/");
}

/**
 * The subdirectory a scaffold is built in before its contents are moved up into
 * the working copy.
 *
 * WHY NOT SCAFFOLD IN PLACE, which is what `create-next-app .` is for:
 * create-next-app checks that the **parent** of the target is writable, and in
 * design mode the working copy's parent is `/workspace` — a bare root-owned
 * directory on the container rootfs that exists only to hold the volume. So
 * `create-next-app .` fails with "The application path is not writable, please
 * check folder permissions", naming a path the user has no way to connect to
 * the button they pressed. Measured, not guessed; it is why this indirection
 * exists at all. The alternative — chowning `/workspace` to the agent — widens
 * a permission to work around a check, which is the wrong direction.
 *
 * The name matters twice: it becomes the scaffolded package's `name`, and it
 * must not collide with anything create-next-app puts INSIDE the project, or
 * moving the contents up would overwrite the staging directory mid-move. `app`
 * is exactly that collision (`--app --no-src-dir` writes an `app/` directory),
 * which is why this is not called that.
 */
export const SCAFFOLD_DIR = "next-app";

/**
 * argv for scaffolding a new app, run as `npx <these>` in the EMPTY working
 * copy.
 *
 * Every option is named explicitly even though `--yes` is passed too, because
 * `--yes` means "previous preferences or defaults" — create-next-app persists
 * answers, so leaning on it alone makes the second scaffold in a container
 * differ from the first for reasons nobody can see. `--yes` stays to answer
 * anything this list does not cover, including options added by a later
 * version.
 *
 * Not passed, deliberately:
 *   --disable-git   the scaffold should arrive as a repo with an initial
 *                   commit, so the agent can branch and push it like any clone.
 *   --skip-install  the first Start would then have to install, and
 *                   create-next-app's own install is the one that matches its
 *                   lockfile.
 *
 * `create-next-app@latest` is unpinned on purpose — a design surface that
 * scaffolds last year's Next is worse than useless — and that means it is
 * third-party code fetched from the registry at run time. It is spawned with
 * the repo's environment (no DESIGN_GIT_TOKEN) for exactly that reason.
 */
export function createNextAppArgs(dir = SCAFFOLD_DIR) {
  return [
    "--yes", // npx's own: install create-next-app without prompting
    "create-next-app@latest",
    dir,
    "--yes", // create-next-app's own: no interactive questions
    "--ts",
    "--app",
    "--tailwind",
    "--eslint",
    "--no-src-dir",
    "--import-alias",
    "@/*",
    "--use-npm",
  ];
}
