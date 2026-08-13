#!/bin/bash
#
# Adapted from /home/kalen/project-seal-automate/docker/entrypoint.sh. The
# reasoning in the comments is theirs and worth keeping intact — both of these
# behaviours are easy to "simplify" into uselessness.
set -euo pipefail

# Optional egress hardening: blocks NEW outbound connections to private and
# link-local ranges, so a page that tricks the agent into requesting an internal
# URL (SSRF) cannot reach the host LAN, other containers, or a cloud metadata
# endpoint (169.254.169.254).
#
# Off unless asked, because it needs privileges the image does not otherwise
# request. compose.yml turns it on and grants NET_ADMIN + NET_RAW; drop either
# cap and this logs a warning and continues rather than failing the boot.
#
# Prefer host-level filtering (rules on the host's DOCKER-USER iptables chain)
# where you can: those cannot be undone from inside the container, whereas these
# exist only as long as nothing in here with NET_ADMIN removes them.
if [ "${ENABLE_EGRESS_FILTER:-0}" = "1" ]; then
    if iptables -L >/dev/null 2>&1; then
        # This rule is why the bridge stays reachable. A published port is
        # DNATed in from the Docker bridge gateway, which lives inside
        # 172.16.0.0/12 — so without accepting replies on already-established
        # connections first, every response the bridge writes would be dropped
        # by the rules below and the chat would hang with no explanation.
        # SSRF protection is unaffected: only NEW outbound connections to
        # private ranges are blocked, never answers to inbound ones.
        iptables -A OUTPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
        for cidr in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16; do
            iptables -A OUTPUT -d "$cidr" -j DROP
        done
        echo "[entrypoint] egress filter active: blocked private + link-local ranges" >&2
    else
        echo "[entrypoint] ENABLE_EGRESS_FILTER=1 but iptables unavailable (missing --cap-add=NET_ADMIN/NET_RAW?) — skipping" >&2
    fi
fi

SANDBOX_USER="${SANDBOX_USER:-agent}"

# gosu can only drop privileges from root. If the container was started with
# --user already set, we are where we wanted to end up — just run the command.
if [ "$(id -u)" = "0" ]; then
    if ! home="$(getent passwd "$SANDBOX_USER" | cut -d: -f6)" || [ -z "$home" ]; then
        echo "[entrypoint] no such user: $SANDBOX_USER" >&2
        exit 1
    fi

    # A named volume mounted at /home/agent arrives owned by root, because
    # Docker only copies image ownership into an EMPTY volume and the mount
    # point itself is created by the daemon. Without this the container's
    # `claude login` cannot write, which surfaces much later as an auth failure
    # rather than a permissions one.
    chown "$SANDBOX_USER" "$home" 2>/dev/null || true

    # gosu does not set HOME, and the image deliberately doesn't either, so a
    # process started here would inherit root's. Everything that persists — the
    # claude login, session transcripts — is addressed relative to HOME.
    export HOME="$home"
    exec gosu "$SANDBOX_USER" "$@"
fi

exec "$@"
