#!/usr/bin/env bash
#
# Checks the things that make `docker compose up sandbox` fail confusingly.
#
# Mostly this is about the token: compose does not read .env.local on its own,
# so a bare `docker compose up` fails on an unset BRIDGE_TOKEN with an
# interpolation error that says nothing about where the value should come from.
# The npm scripts pass --env-file; this checks the file has what they need.
set -euo pipefail

IMAGE="seal-claude:local"
fail=0

say() { printf '%s %s\n' "$1" "$2"; }

if ! command -v docker >/dev/null 2>&1; then
  say "FAIL" "docker is not installed."
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  say "FAIL" "cannot reach the Docker daemon (is it running, are you in the docker group?)"
  exit 1
fi
say "ok  " "docker daemon reachable"

# The image is built from docker/Dockerfile in this repo. `sandbox:up` builds it
# when missing, so this is informational rather than fatal.
if docker image inspect "$IMAGE" >/dev/null 2>&1; then
  claude_v=$(docker image inspect "$IMAGE" --format '{{index .Config.Labels "claude.version"}}' 2>/dev/null || true)
  say "ok  " "image $IMAGE present${claude_v:+ (claude $claude_v)}"
else
  say "warn" "image $IMAGE not built yet — sandbox:up will build it (a few minutes)"
fi

# Compose does not read .env.local by itself; the npm scripts pass --env-file.
# Checking here catches the case where someone runs docker compose by hand.
if [ -f .env.local ]; then
  token=$(grep -E '^CLAUDE_BRIDGE_TOKEN=' .env.local | cut -d= -f2- || true)
  if [ -z "${token}" ]; then
    say "FAIL" "CLAUDE_BRIDGE_TOKEN is empty in .env.local (generate: openssl rand -hex 32)"
    fail=1
  elif [ "${#token}" -lt 16 ]; then
    say "FAIL" "CLAUDE_BRIDGE_TOKEN is shorter than 16 characters"
    fail=1
  else
    say "ok  " "CLAUDE_BRIDGE_TOKEN set (${#token} chars)"
  fi

  ids=$(grep -E '^CHAT_ALLOWED_USER_IDS=' .env.local | cut -d= -f2- || true)
  if [ -z "${ids}" ]; then
    say "warn" "CHAT_ALLOWED_USER_IDS is empty — the chat will 403 for everyone (fails closed by design)"
  else
    say "ok  " "CHAT_ALLOWED_USER_IDS set"
  fi

  # Design mode (npm run design:up). The token is optional — public repos
  # clone without one — so only obvious breakage is worth flagging.
  design_token=$(grep -E '^DESIGN_GIT_TOKEN=' .env.local | cut -d= -f2- || true)
  if [ -n "${design_token}" ]; then
    if printf '%s' "${design_token}" | grep -q '[[:space:]]'; then
      say "FAIL" "DESIGN_GIT_TOKEN contains whitespace — that is not a token"
      fail=1
    else
      say "ok  " "DESIGN_GIT_TOKEN set (${#design_token} chars) — remember: the agent can read it, scope the PAT"
    fi
  fi
else
  say "FAIL" ".env.local not found (copy .env.example)"
  fail=1
fi

exit "$fail"
