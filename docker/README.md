# The chat agent's sandbox

`/dashboard/chat` runs the Claude CLI **in this container**, not on the host.

It used to run on the host as the Next server's own uid, and that was verified
to be no boundary at all: the agent was asked to read
`../project-seal/.env.local` and quoted the Supabase URL back. With
`--permission-mode bypassPermissions` and a shared uid, `cwd` bought blast
radius, not containment.

## First run

```bash
npm run sandbox:up        # builds the image, starts the container
npm run dev
```

Then **sign in from the chat page itself** — `/dashboard/chat` shows a sign-in
panel whenever the sandbox is running but signed out. Click *Sign in*, open the
Anthropic link, paste the code it gives you. No terminal needed, which is what
makes this usable by someone who is not sitting at this machine.

The terminal path still exists and is equivalent:

```bash
npm run sandbox:login     # claude auth login --claudeai
npm run sandbox:status    # expect {"loggedIn": true, ...}
```

`--claudeai` is explicit rather than relying on the default: `--console`
switches the whole feature to per-token API billing, which produces identical
output and shows up only on a bill.

### Why the browser flow is possible at all

Checked, not assumed — and it is the reason no port has to be published:

- The CLI's headless login uses a **hosted** callback
  (`platform.claude.com/oauth/code/callback`), not a loopback port, so
  Anthropic shows the user a code to copy rather than redirecting to something
  inside the container.
- It reads that code from **plain stdin**. No TTY, so no pty dependency.
- A bad code does not end the flow: the CLI prints `Invalid code` and
  re-prompts, so retry works against the same running process. It does *not*
  reliably print a fresh link, so `bridge.mjs` detects rejection from the
  message. An earlier version waited for a new url and hung for 30s on every
  bad paste.

Signing in is gated exactly like running a turn — same session check, same
allowlist, same origin check. It is not a lesser operation: whoever does it
decides whose subscription every future turn spends.

## Why HTTP and not `docker exec`

`docker exec` was the obvious approach and is deliberately not used:

1. It requires the Next server to hold `/var/run/docker.sock`, which is
   **root-equivalent on the host**. Containerising the agent to contain it,
   while handing its caller host root, is close to a net loss.
2. Killing a `docker exec` client does not signal the process inside the
   container. The disconnect kill — verified on the host by waiting for an
   agent's own `sleep 240` to exist and confirming both it and the CLI died —
   would have had to be re-implemented as `docker exec <c> kill -TERM -<pgid>`.

Inside the container it is plain `spawn(2)` again, so `killGroup()` ported over
unchanged, with `docker kill` as a hard backstop `docker exec` never had.

```
host                                    container
────                                    ─────────
/api/chat                               bridge.mjs :4870
  auth / allowlist / CSRF / mutex          token check
  fetch(bridge, {signal})  ──POST──▶       spawn claude (detached)
  ◀───── raw CLI NDJSON, verbatim ─────    killGroup on socket close
  splitLines → normalize → ChatEvent
```

The bridge is deliberately dumb: it pipes the CLI's stdout through untouched.
All interpretation stays host-side in `lib/claude/normalize.ts`, which is
verified against real transcripts by a replay harness. Two interpretations
would be two things that can disagree about what a turn means.

## What the agent can and cannot reach

| | |
|---|---|
| `/work` | scratch, writable, the CLI's cwd |
| `/workspace` | this repo, **read-only** — enforced by the mount, not by permissions |
| `/workspace/.env.local` | **masked** to an empty file |
| `/workspace/.next` | **masked** to an empty directory |
| `/home/agent` | named volume: the container's own login and session transcripts |
| network | outbound allowed, **except** private, link-local and CGNAT ranges, and the bridge's own port (IPv4 + IPv6) |
| host filesystem | nothing else |

The two masks are not belt-and-braces, they close a hole the repo mount would
otherwise reopen — read-only stops writes, not reads:

- `.env.local` is gitignored but very much on disk. Without the mask,
  `grep -c . /workspace/.env.local` inside the container returned 16. That file
  is the *exact* thing the agent read on the host, which is why this whole
  change exists.
- `.next` is worse because it is not obvious. Next inlines every
  `NEXT_PUBLIC_` value into build output, and turbopack's cache was found
  holding `CLAUDE_BRIDGE_TOKEN` — a server-only secret — in
  `.next/cache/turbopack/*.sst`.

### The bridge token, and why stripping it was not enough

This section previously claimed the leak was closed by removing `BRIDGE_TOKEN`
from the agent's environment. That was wrong, and a probe found it: the agent
runs as the **same uid** as the bridge, so it could simply read the bridge's own
`/proc/<pid>/environ` and recover the token — then reach the bridge over
loopback and start turns of its own, bypassing the host's mutex, its allowlist,
and every check in the route. Verified end to end before it was fixed.

Deleting the variable from inside Node does not help either, which is the
non-obvious part: `/proc/<pid>/environ` reports the environment block as it was
at `execve`, and `unsetenv` never rewrites that region.

Three things close it, and the first is the one that matters:

1. **The container never receives the plaintext.** `entrypoint.sh` hashes
   `BRIDGE_TOKEN` and `unset`s it *before* exec'ing the bridge, so only
   `BRIDGE_TOKEN_SHA256` is ever in an environment the agent can read. The
   digest is not a bearer credential — what arrives on the wire is hashed before
   it is compared, so holding the digest does not let anyone authenticate.
2. **The egress filter blocks the bridge port** for the agent's uid, so even a
   valid credential could not be used from inside. Scoped by uid so the
   healthcheck, which runs as root, still works; and matched by port rather than
   by loopback address, because the agent can also reach the bridge on the
   container's own address.
3. `BRIDGE_TOKEN` remains in `PRIVATE_VARS` so a child never inherits it.

`scripts/verify/bridge.test.mjs` asserts all of this, including that a digest
recovered from the bridge's memory is refused with a 401.

Runs as uid 1001, which is not the uid that owns this checkout — so the repo is
protected twice over, by the read-only mount and by ownership.

The `claude login` here is the container's own and is independently revocable.
The host's `~/.claude` is never mounted: it holds a live session plus every
other plugin's OAuth secret, and none of that belongs in a container running an
agent with full tool access.

## MCP servers

`mcp/servers.mjs` is the only place that decides what the agent can reach beyond
its filesystem. Passed as `--mcp-config` with `--strict-mcp-config`, which stops
the CLI merging any user- or project-level config it finds inside the container.

Two rules for anything added there:

1. **Never print to stdout** — it *is* the JSON-RPC channel, and one stray line
   kills the server at handshake.
2. **Absent, not degraded** — a server with missing credentials is omitted
   entirely. A tool that exists and always errors costs context every turn.

**Browser** is a separate compose layer, because Chrome needs
`seccomp=unconfined` and nothing else does:

```bash
docker compose -f compose.yml -f compose.repo.yml -f compose.browser.yml up -d sandbox
npm run sandbox:browser-install   # fetches Chrome for Testing into the volume
```

`compose.repo.yml` is not optional in chat mode: it carries this repo's
`/workspace` mount and the `.env*` masks over it. Leave it out and the agent
boots with no repo at all — and the drift check in
`scripts/verify/container.test.mjs` #7 passes vacuously, because its
`/workspace/.env*` glob then matches nothing.

The install step is separate because the `/home/agent` volume masks the image
layer that would otherwise carry it.

This is a *headless* browser. The sibling project (`project-seal-automate`)
carries an X/VNC stack so a human can watch and sign in to things by hand, then
let the agent attach over CDP; that flow is not reproduced here, and anything
behind an interactive login or a Cloudflare challenge is out of reach.

**Supabase** is wired but off. The credential is the security decision, not the
wiring — read the header of `mcp/supabase.mjs` before setting one. Never a
service-role key.

Be clear-eyed about what `SUPABASE_MCP_TABLES` is: it constrains the *model's*
tool use, not the agent's reach. An MCP server runs as the same user as the
agent, and its credential is passed to it in the clear, so an agent that wants
the key can have it and call PostgREST directly. Scope the credential itself —
a role with SELECT on exactly the intended tables — and treat the allowlist as
ergonomics rather than as a boundary.

## Design mode

`npm run design:up` starts the same container in a second posture, for
`/dashboard/design`: layered as `compose.yml` + `compose.browser.yml` +
`compose.design.yml` (browser mode is required — the point is watching
Claude's Chrome drive the app).

**This surface builds Next.js apps and nothing else.** That is a deliberate
narrowing of what used to be "clone any node repo", and it is what lets the
runner stop guessing: it knows the dev command, so the port is passed on argv
rather than hoped for through `PORT`, and the failure that used to dominate this
feature — the pill stuck on `starting` while the logs said "ready on 3000" —
cannot happen. `docker/next-app.mjs` holds every decision that follows from
knowing it is Next, as pure functions, asserted in `tests/next-app.spec.ts`
without a container.

What changes, and the reasoning:

- **No project-seal code in the container.** This repo's `/workspace` mount and
  its env masks live in `compose.repo.yml`, which chat mode layers and design
  mode does not. In design mode `/workspace` holds exactly one thing: the
  `seal-claude-design-app` volume at `/workspace/app`.
- **The app is cloned or scaffolded, never mounted.** Two entry points, both
  driven from the design page and both replacing the working copy behind the
  same explicit second click:
  - `POST /repo/clone` clones an https URL into the volume.
  - `POST /repo/create` runs `npx create-next-app@latest next-app` in it and
    moves the result up. Not `.` — `create-next-app` tests the writability of
    the target's **parent**, which here is the root-owned `/workspace`, so
    scaffolding in place fails with "The application path is not writable"
    naming a path nobody can connect to the button they pressed.

  The agent's cwd moves to `/workspace/app`, which it can write without any
  host-uid gymnastics. Work leaves via `git push` (with `DESIGN_GIT_TOKEN` wired
  as a credential helper that reads the environment) or `docker cp`. Removing
  the volume discards unpushed work, which is why it has an explicit name.
  A scaffold arrives as a git repo with an initial commit and **no remote** —
  `create-next-app` runs `git init` itself and is deliberately not passed
  `--disable-git`.
- **A non-Next repo is refused, and discarded.** After a clone (and after a
  scaffold, for the same reason a belt has braces) the runner looks for `next`
  in `dependencies` or `devDependencies` — first at the root, then in each
  workspace it can find (see the limits below for exactly where it looks). If it
  is nowhere, the working copy is **emptied** and the page shows why. Keeping the tree would mean every later
  caller — `devStart`, the repo card, the agent's own cwd — carrying an "unless
  it isn't really a Next app" branch, which is exactly the genericity being
  removed. Nothing is lost: the tree was fetched seconds earlier from a URL
  still sitting in the input box.

  Workspaces are searched rather than the root alone because the repo this was
  built for (`autologger-2`) keeps its Next app in `web/` behind a root `dev`
  script — root-only detection would have refused it on the first click.
- **The dev server is bridge-managed, and knows it is starting Next.**
  `POST /dev/start` installs dependencies when needed, then picks one of three
  shapes — the log line names which, as `via <shape>`:
  1. `via script` — the `dev` script is a plain `next dev`, so the port is
     **appended to it**: `npm run dev -- --port $DEV_APP_PORT --hostname
     0.0.0.0`. The repo's own flags (`--turbopack`, `--webpack`) survive, and a
     hardcoded `-p 3000` in that script no longer wins.
  2. `via root-script` — the `dev` script is something else: a Hono or Express
     bridge that serves Next itself, a workspace runner like `npm run dev -w
     server`. It runs **untouched**, because appending flags to it would hand
     them to the wrong command and running `next dev` instead would not be the
     same application. Here the port is only `PORT` in the environment, the repo
     has to honor it, and the logs say so up front.
  3. `via binary` — no usable `dev` script, so `next dev --port …` runs directly
     in whichever directory has the app, resolving `node_modules/.bin/next`
     there or at the hoisted root.

  State, exit codes and a shared log buffer come back over `GET /dev/status` and
  `GET /dev/logs`. The published port `127.0.0.1:4873` is an L4 splice inside the
  bridge, so a repo whose custom server binds loopback is still reachable
  (published ports are DNATed to eth0 — container-loopback listeners cannot
  answer them directly).
- **The agent-browser dashboard is proxied, never published.** The bundled
  dashboard (`agent-browser dashboard start`, port 4848 in-container) streams
  the live viewport of the session Claude drives — and also exposes an
  unauthenticated `/api/exec`. `127.0.0.1:4849` is therefore an L7 proxy in
  the bridge that forwards everything, WebSockets included, except paths
  reaching `/api/exec`, which get a 403 before any bytes reach the dashboard.
- **code-server is optional, and always authenticated.** `ENABLE_CODE_SERVER=1`
  plus `npm run sandbox:code-install` puts VS Code on `127.0.0.1:4874`, opened
  on the cloned repo. Unlike the two surfaces above it needs no forwarder — it
  takes `--bind-addr` and binds `0.0.0.0` itself. It is the one thing here with
  a real auth knob, and it uses it: `docker/code-server.mjs` has **no code path
  that produces `--auth none`**. No password means no process. Leave
  `CODE_SERVER_PASSWORD` empty and one is generated at boot and reported
  through the authenticated `GET /code/status`; the Code tab's "Show password"
  button is that endpoint.

### Embedding code-server (three measured facts)

All against 4.132.0, none of them documented upstream, each found by probing a
running instance:

1. It sends **no** `X-Frame-Options` and **no** `frame-ancestors`, so the iframe
   itself is permitted.
2. Its session cookie is `SameSite=Lax` with no `Secure` attribute, so a browser
   withholds it from a **cross-site** frame. SameSite ignores the port, so what
   matters is the hostname: a dashboard on `localhost:3000` can frame
   `localhost:4874`, but framing `127.0.0.1:4874` gets a login form that accepts
   the password and returns to the login form, with nothing in any log. The page
   therefore derives the editor's URL from `window.location` rather than from a
   fixed default (`lib/design/config.ts`), and `canEmbedCodeServer` falls back
   to an open-in-a-new-tab card when someone overrides that with a mismatched
   `NEXT_PUBLIC_CODE_SERVER_URL`.
3. It **403s a WebSocket whose `Origin` does not match its own host:port** —
   and the workbench is carried by that WebSocket, so without handling this the
   tab renders an editor shell that never connects. `CODE_SERVER_TRUSTED_ORIGINS`
   (default `localhost:3000,127.0.0.1:3000`) names the dashboard. It wants the
   bare `host:port` form; the full-URL form was measured to still 403.

Design-mode honest limits, on top of the standing ones below:

- **Port 4849 is tokenless.** The exec filter holds, but any local process can
  still *watch and drive* Claude's browser session through the dashboard UI.
  That is weaker than the bridge's token posture, accepted for a single-user
  host. The upgrade path if this ever serves more than one person: the bridge
  mints a short-lived HMAC the design page passes as a query param, the proxy
  swaps it for a cookie, and everything without the cookie is refused.
- **Cloning a repo and pressing Start runs that repo's code**, and there is no
  version of this feature where it does not: `next dev` runs the repo's own
  config, middleware and server components, and an install lifecycle script is
  no different in kind. That code runs as the agent uid, so it can read
  `/home/agent` — which holds the container's own Claude OAuth login and every
  chat transcript — and the egress filter permits the public internet. **Treat
  "clone this URL" as "run this code", because it is.** What the runner does do
  is deny that code the git PAT (`DESIGN_GIT_TOKEN` is stripped from the
  install and dev-server environment; `git clone` and the agent's own git keep
  it). The real fix, if this ever needs to be safe rather than merely honest,
  is to run the dev server as a second uid that cannot read `/home/agent`; not
  built.
- **Scaffolding runs unpinned third-party code, one step earlier.**
  `create-next-app@latest` is fetched from the registry at press time, on
  purpose — a design surface that scaffolds last year's Next is worse than
  useless — so "New Next.js app" is also "run whatever npm serves under that
  name today", as the agent uid. It is spawned with the same reduced environment
  as the repo's own code, so it never sees `DESIGN_GIT_TOKEN`. Pin the version
  in `createNextAppArgs()` if that trade is not one you want.
- **A monorepo gets ONE preview, and the search picks it.** Among workspaces
  that declare `next`, one that also *looks* like an app (a `next.config.*`, an
  `app/` or `pages/`, with or without `src/`) wins; declaration order only
  breaks a remaining tie. That ordering is not cosmetic — in `autologger-2`
  both `server/` and `web/` depend on Next and `server/` is declared first, so
  taking the first match would preview the wrong directory. A repo with two
  real Next apps still previews whichever the search reaches first, with no way
  to say otherwise: one dev server, one published port.
- **Where the search looks, and what it therefore deletes.** `workspaces` in
  `package.json` (npm/yarn/bun), `pnpm-workspace.yaml` (pnpm, most Turborepos),
  and `apps/*` + `packages/*` regardless — one level under each, never an
  arbitrary walk. A Next app outside all of those reads as "not a Next.js app"
  and **its clone is discarded**, which is a harsher failure than a wrong
  preview and the reason the list is as wide as it is. The pnpm file is parsed
  by hand rather than with a YAML dependency the container does not have; when
  that parse misses, the conventional directories are what still catch the repo.
- **The install step is still root-only.** `npm ci`/`npm install` run at the top
  of the working copy, which is right for npm workspaces and wrong for a
  monorepo whose packages install independently. Nothing detects the latter.
- **The scaffolder writes its own `AGENTS.md` and `CLAUDE.md`** into the new app
  (create-next-app's `--agents-md` default). Nothing here adds, edits or
  removes agent guidance — the working copy's instructions are whatever its
  authors put there.
- **The working copy is fully agent-visible and agent-writable**, its `.env*`
  files included — the agent has to run its dev server. Do not point this at a
  repo whose secrets you would not hand to the agent. The boot-time env check
  deliberately scans only `/workspace` top-level for the same reason
  (see the comment in `entrypoint.sh`).
- **`DESIGN_GIT_TOKEN` is agent-readable by design** — the agent is the one
  pushing. It is offered to exactly one host (`DESIGN_GIT_HOST`, default
  `github.com`): an unscoped credential helper hands the token to any https
  server that issues an auth challenge, so a typo'd or hostile clone URL would
  have collected it. Scope the PAT to the repos being designed on as well,
  never a broad account token.
- **Clones must come from public hosts.** The egress filter drops new
  connections to private ranges, so a git host on the LAN is unreachable.
- **The editor's terminal is a shell in the sandbox.** That is the whole point
  of having it, and it is also the largest surface in design mode — larger than
  everything else here combined, because it needs no agent and no turn. It is
  why `ENABLE_CODE_SERVER` is off by default and why the password has no
  bypass. The password protects against *other local processes*, not against
  the agent: the agent shares a uid with the bridge and already has a shell by
  other means. `CODE_SERVER_PASSWORD` is stripped from the agent's and the
  cloned repo's environments (`PRIVATE_VARS` in `bridge.mjs`), which is
  blast-radius reduction, not a boundary — `/proc/<pid>/environ` is readable at
  the same uid.
- **The editor's terminal gets `DESIGN_GIT_TOKEN`,** unlike the dev server and
  the install step, which are denied it. That asymmetry is deliberate: those
  two are the *repo's* code running unattended and have no reason to push,
  while the editor's terminal is a **human's** shell — the direct equivalent of
  the agent's own, which keeps the token for the same reason. Anyone who can
  open that terminal can push anywhere the PAT allows, which is one more reason
  to scope it to the repos being designed on.
- **Mode switches break `--resume`.** CLI transcripts are cwd-scoped, so
  conversations started in `/work` (chat mode) cannot resume from
  `/workspace/app`, and conversations survive repo *switches* while
  remembering the old repo. Start new conversations after switching either.

## Tests

```bash
npm test              # fast, no container: parser replay, slot lifecycle, session derivation, code-server argv, Next detection + dev argv
npm run test:integration   # needs the sandbox up
```

The integration suite asserts the things that only exist in a real container —
uid ownership, `/proc` visibility, iptables behaviour, and a genuine race
between two sockets. Every check in it began as an ad-hoc probe that found a
real defect; they live there now so the defect cannot come back quietly.

Some of them only reflect a change after `npm run sandbox:up` has **rebuilt and
recreated** the container, because they assert on facts fixed at build and
create time. A stale container is the most likely reason for a surprising
failure.

## Honest limits

- **The bridge is an RCE endpoint on loopback.** `CLAUDE_BRIDGE_TOKEN` is what
  stands in front of it; anything local holding that token gets a shell in here.
- **`seccomp=unconfined` applies only in browser mode.** It is a real trade —
  the container loses Docker's syscall filter, while the renderer, the process
  that parses hostile pages, gains Chrome's own namespace sandbox and a stricter
  seccomp policy. It used to be unconditional, which meant the default
  container paid the cost while Chrome, off by default, delivered none of the
  benefit. It now lives in `compose.browser.yml`.
- **The egress filter lives only as long as nothing inside removes it.**
  Host-level rules on `DOCKER-USER` cannot be undone from in here and are
  stronger; not built.
- **Bumping `CLAUDE_CODE_VERSION`** in the Dockerfile without re-running the
  parser replay harness is how `normalize.ts` silently starts mis-rendering.
  The pin is 2.1.231 because that is the version its behaviour was
  characterised against.
