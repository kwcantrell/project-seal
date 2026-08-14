# The chat agent's sandbox.
#
# /dashboard/chat used to spawn the Claude CLI on the host as the Next server's
# own uid. That was verified to be no boundary at all — the agent was asked to
# read ../project-seal/.env.local and quoted the Supabase URL back. This image
# is what makes the containment real.
#
# Adapted from /home/kalen/project-seal-automate/docker/Dockerfile, which worked
# out most of this over many commits. Deliberately LEANER: that image also
# carries a human-viewable Chrome on a virtual X display (xvfb, x11vnc, fluxbox,
# websockify, ttyd, real google-chrome) because its app renders a Browser panel
# and a terminal panel. This chat has neither, so none of that is here — the
# browser is used headlessly through MCP or not at all.
#
# What that costs: the "log in by hand, then let the agent attach over CDP" flow
# needs a Chrome a human can see and drive. That flow lives in the automate
# project and is not reproduced here. Adding it back means the whole X stack,
# not a flag.
FROM node:22-bookworm-slim

# Runtime deps for headless Chrome on bookworm, plus:
#   gosu     — drop root -> agent before anything network-facing runs
#   iptables — the optional egress filter in entrypoint.sh
#   git, ripgrep, jq, less, procps — what a coding agent reaches for
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        git \
        gosu \
        iptables \
        jq \
        less \
        procps \
        ripgrep \
        libasound2 \
        libatk-bridge2.0-0 \
        libatk1.0-0 \
        libcairo2 \
        libcups2 \
        libdrm2 \
        libgbm1 \
        libnspr4 \
        libnss3 \
        libpango-1.0-0 \
        libvulkan1 \
        libxcomposite1 \
        libxdamage1 \
        libxfixes3 \
        libxkbcommon0 \
        libxrandr2 \
        fonts-liberation \
        fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/*

# BOTH pinned, and the CLI pin is a deliberate fix rather than a copy: the
# upstream image installs @anthropic-ai/claude-code unpinned, which means two
# rebuilds of the same commit can ship different CLI versions to a chat box
# running with --permission-mode bypassPermissions.
#
# 2.1.231 specifically, because that is the version whose stream-json output
# lib/claude/normalize.ts was characterised against — the per-message SSE index,
# the aggregated `assistant` frame arriving before content_block_stop, the empty
# thinking deltas. Bumping this without re-running the replay harness is how the
# parser silently starts mis-rendering.
#
# agent-browser pinned for the same reason it is upstream: its MCP server only
# exists from 0.32, so an unpinned install silently decides whether the browser
# tools work at all.
ARG CLAUDE_CODE_VERSION=2.1.231
ARG AGENT_BROWSER_VERSION=0.33.2
RUN npm install -g \
        "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
        "agent-browser@${AGENT_BROWSER_VERSION}" \
    && npm cache clean --force

# Read by scripts/sandbox-preflight.sh so `npm run sandbox:preflight` can report
# which CLI is baked in without starting a container.
LABEL claude.version="${CLAUDE_CODE_VERSION}"

# uid 1001, deliberately NOT 1000. The host account that owns this checkout is
# uid 1000, so a container process at 1000 would own the bind-mounted files;
# 1001 cannot write them even if the read-only mount were ever removed. Two
# independent reasons the workspace stays intact rather than one.
#
# Everything the agent runs — the CLI, its tools, Chrome — executes as this
# user, never as root.
RUN useradd --create-home --shell /bin/bash --uid 1001 agent

# Chrome for Testing, downloaded as the user that will actually run it so the
# binary and its config land under /home/agent with the right ownership.
#
# NOTE this lives in the image layer, but /home/agent is a named volume at
# runtime, which MASKS it. The browser is therefore fetched again on first use
# into the volume. Keeping the layer step anyway would be a 389MB lie, so it is
# deliberately absent — `npm run sandbox:browser-install` does it once into the
# volume instead, and ENABLE_BROWSER_MCP stays 0 until then.

# Scratch, and the CLI's cwd. A real directory in the image with the right
# owner, so an empty named volume mounted here inherits that ownership — an
# empty named volume is initialised from the image directory, mode included.
# A bind mount would mask it and the host uid would win instead.
RUN mkdir -p /work && chown agent:agent /work

# The bridge and its MCP servers. Bind-mounted read-only at runtime so editing
# them costs no rebuild; copied here too so the image is runnable on its own and
# `docker run` behaves the same as compose.
COPY bridge.mjs /usr/local/lib/bridge.mjs
COPY dev-runner.mjs /usr/local/lib/dev-runner.mjs
COPY code-server.mjs /usr/local/lib/code-server.mjs
COPY next-app.mjs /usr/local/lib/next-app.mjs
COPY probes.mjs /usr/local/lib/probes.mjs
COPY agents.mjs /usr/local/lib/agents.mjs
COPY mcp /usr/local/lib/mcp
# The specialist's skills, loaded with --plugin-dir for the session only. The
# path is PLUGIN_DIR in agents.mjs; changing one without the other leaves the
# agent describing procedures it cannot load.
COPY plugin /usr/local/lib/seal-plugin
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh

# HOME is set by compose rather than here. Everything that persists — the
# container's own `claude login`, session transcripts, the Chrome profile — is
# addressed relative to it, and `docker compose exec` inherits the service's
# environment so an interactive shell lands in the same home.
WORKDIR /work

# Starts as root only to apply the optional iptables egress rules, then drops to
# SANDBOX_USER before running anything. Not compose's `user:`, which would start
# unprivileged and make the egress step impossible.
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["node", "/usr/local/lib/bridge.mjs"]
