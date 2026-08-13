#!/usr/bin/env bash
#
# Demo target for the runScript Server Action. Replace the body with real work.
#
# Two things the runner relies on:
#   - Exit status is the contract. 0 renders as success in the UI, anything else
#     renders as a failure with the code shown. `set -e` makes that automatic
#     instead of depending on the last command in the file.
#   - stdout and stderr are captured separately, so diagnostics written to stderr
#     stay visually separated from the script's actual output.
set -euo pipefail

echo "Hello from $(basename "$0")"
echo "User:      $(id -un)"
echo "Directory: $(pwd)"
echo "Date:      $(date -Is)"

# Arguments arrive as "$@" when the action passes them. The demo takes none.
if [[ $# -gt 0 ]]; then
  echo "Arguments: $*"
fi

echo "warnings and progress belong on stderr" >&2
