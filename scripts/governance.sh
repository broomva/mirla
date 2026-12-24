#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bstack=${BSTACK_ROOT:-"$HOME/.agents/skills/bstack"}
correct=${BSTACK_CORRECT:-"$HOME/.agents/skills/correct/scripts/correct.py"}
test -s .control/rcs-parameters.toml || { echo "Restore .control/rcs-parameters.toml" >&2; exit 1; }
bash "$bstack/scripts/compute-lambda.sh" --strict --human --config=.control/rcs-parameters.toml
bun --no-env-file tests/credential-exits.ts
python3 -I scripts/workspace.py
python3 -I scripts/test_workspace.py
python3 -I -B "$correct" check
