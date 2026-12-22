#!/usr/bin/env bash
set -Eeuo pipefail

phase=prerequisites
fail() {
  echo "check: $phase failed. $*" >&2
  exit 1
}
trap 'fail "See the error above and rerun the same command."' ERR
mode=${1:-}
diagnostics=1
silence=false
if [[ $mode == silence || $mode == offer-silence ]]; then
  observer=$mode
  [[ $# == 2 && ( $2 == --short || $2 == --24h ) ]] || fail "Use $mode --short or $mode --24h."
  silence=true
  diagnostics=2
  mode=full
fi
terminal=false
dialogue=false
if [[ $mode == terminal || $mode == dialogue ]]; then
  [[ $# == 1 || ( $# == 2 && $2 == --interactive ) ]] || fail "Use $mode with optional --interactive."
  # Reserve standard output for verified client replies, including during cleanup.
  diagnostics=2
  if [[ $mode == dialogue ]]; then dialogue=true; else terminal=true; fi
  mode=full
fi
eve_terminal=false
terminal_suite=terminal
if [[ $mode == eve-reconnect || $mode == eve-terminal || $mode == eve-read || $mode == eve-free || $mode == eve-dogfood ]]; then
  usage="$mode [--interactive]"
  if [[ $mode == eve-reconnect ]]; then
    terminal_suite=reconnect
    if [[ ${2:-} == --portable ]]; then
      terminal_suite=portable-reconnect
      shift
    fi
    usage="eve-reconnect [--portable] [--interactive]"
  fi
  if [[ $mode == eve-read ]]; then terminal_suite=read; fi
  if [[ $mode == eve-free ]]; then terminal_suite=free; fi
  if [[ $mode == eve-dogfood ]]; then terminal_suite=dogfood; fi
  [[ $# == 1 || ( $# == 2 && $2 == --interactive ) ]] || fail "Use $usage."
  eve_terminal=true
  diagnostics=2
  mode=eve
fi
initiative=false
if [[ $mode == eve-initiative ]]; then initiative=true; mode=eve; fi
private=false
if [[ $mode == eve-private ]]; then
  private=true
  mode=eve
  [[ -S ${MIRLA_DOCKER_SOCKET:-} && ${MIRLA_TEST_IMAGE:-} =~ ^sha256:[0-9a-f]{64}$ ]] || fail "Set the local Docker socket and pinned test image."
fi
[[ $mode == fast || $mode == full || $mode == eve ]] || fail "Expected fast, full, silence, offer-silence, dialogue, terminal, eve, eve-terminal, eve-reconnect, eve-free, eve-read, eve-dogfood, eve-initiative or eve-private. Run bun run check or bun run check:fast."
shift
for tool in biome tsc turbo; do
  [[ -x node_modules/.bin/$tool ]] || fail "Missing $tool. Run bun install --frozen-lockfile."
done

if [[ $mode == eve ]]; then
  [[ $# == 0 || $eve_terminal == true ]] || fail "The Eve comparison takes no arguments."
  node_major=$(node -p 'process.versions.node.split(".")[0]') || fail "Could not determine the Node version. Use Node 26 for the Eve comparison."
  [[ $node_major == 26 ]] || fail "Use Node 26 for the Eve comparison."
  [[ -x scripts/eve-compat/node_modules/.bin/eve ]] || fail "Run npm ci in scripts/eve-compat."
fi

phase="static checks"
node_modules/.bin/turbo run lint typecheck --cache=local:rw >&"$diagnostics"

run_tests() {
  if $silence; then
    env -i PATH="$PATH" MIRLA_TEST_SOCKET="$MIRLA_TEST_SOCKET" bun --no-env-file "evals/personal/integration/$observer.ts" "$@"
    return
  fi
  if $dialogue; then
    env -i PATH="$PATH" MIRLA_TEST_SOCKET="$MIRLA_TEST_SOCKET" bun --no-env-file evals/personal/integration/dialogue.ts "$@"
    return
  fi
  if $terminal; then
    env -i PATH="$PATH" MIRLA_TEST_SOCKET="$MIRLA_TEST_SOCKET" python3 -I -B evals/personal/integration/terminal.py "$@"
    return
  fi
  if [[ $mode == eve ]]; then
    if $eve_terminal; then
      env -i PATH="$PATH" MIRLA_TEST_SOCKET="$MIRLA_TEST_SOCKET" MIRLA_INTERACTIVE="${1:-}" \
        node --test --test-isolation=none --test-timeout=180000 "scripts/eve-compat/test/$terminal_suite.mjs" 3>&1 >&2
      return
    fi
    if $initiative; then
      local -a local_only=(env -i PATH="$PATH" MIRLA_TEST_SOCKET="$MIRLA_TEST_SOCKET")
      "${local_only[@]}" node --test --test-timeout=60000 scripts/eve-compat/test/initiative.mjs
      "${local_only[@]}" bun --no-env-file test apps/worker/index.test.ts apps/worker/handoff.test.ts apps/worker/journey.test.ts
      return
    fi
    if $private; then
      local -a isolated=(env -i PATH="$PATH" MIRLA_TEST_SOCKET="$MIRLA_TEST_SOCKET" MIRLA_DOCKER_SOCKET="$MIRLA_DOCKER_SOCKET" MIRLA_TEST_IMAGE="$MIRLA_TEST_IMAGE")
      "${isolated[@]}" bun --no-env-file test scripts/eve-compat/artifact.test.ts scripts/eve-compat/catalog.test.ts scripts/eve-compat/cancellation.test.mjs
      "${isolated[@]}" node --test --test-timeout=60000 scripts/eve-compat/test/compat.mjs
      return
    fi
    env -i PATH="$PATH" MIRLA_TEST_SOCKET="$MIRLA_TEST_SOCKET" node --test --test-timeout=30000 scripts/eve-compat/test/compat.mjs
  elif (( $# )); then
    bun --no-env-file test "$@"
  elif [[ $mode == full ]]; then
    # The workspace pools share one disposable PostgreSQL connection limit.
    node_modules/.bin/turbo run test --cache=local:rw --concurrency=2
  else
    node_modules/.bin/turbo run test --cache=local:rw
  fi
}

# Never inherit a developer's database target, service file or credentials.
for key in ${!PG@}; do unset "$key"; done
unset MIRLA_TEST_SOCKET DATABASE_URL
if [[ $mode == fast ]]; then
  unset MIRLA_DOCKER_SOCKET MIRLA_TEST_IMAGE
  phase="service-free tests"
  echo "Running service-free tests (PostgreSQL and Docker suites skipped)"
  run_tests "$@"
  exit 0
fi

phase="PostgreSQL setup"
server_tools_available() {
  command -v initdb >/dev/null && command -v pg_ctl >/dev/null && command -v postgres >/dev/null
}
if ! server_tools_available && command -v pg_config >/dev/null; then
  pg_bin=$(pg_config --bindir) || fail "Cannot locate PostgreSQL server tools. Add their bin directory to PATH."
  [[ $pg_bin == /* && $pg_bin != *:* && -d $pg_bin ]] || fail "Invalid pg_config output. Check your PostgreSQL installation."
  PATH="$pg_bin:$PATH"
fi
for tool in initdb pg_ctl postgres; do
  command -v "$tool" >/dev/null || fail "Missing $tool. Install PostgreSQL server tools and add their bin directory to PATH."
done
[[ $EUID != 0 ]] || fail "Run as an unprivileged user."

cleanup() {
  local status=$?
  phase="PostgreSQL cleanup"
  trap - ERR EXIT
  trap '' INT TERM HUP
  if [[ -f $data/postmaster.pid ]]; then
    pg_ctl -D "$data" -m fast -w stop >&"$diagnostics" || fail "Could not stop disposable PostgreSQL. Data retained."
  fi
  rm -rf -- "${socket:?}" || fail "Could not remove disposable PostgreSQL data."
  exit "$status"
}
# Create the directory ourselves. A collision must fail before cleanup is armed.
suffix=$(bun --no-env-file -e 'console.log(crypto.randomUUID().replaceAll("-", ""))')
[[ $suffix =~ ^[a-f0-9]{32}$ ]] || fail "Invalid temporary name. Check your Bun installation."
socket=/tmp/mirla.$suffix
mkdir -m 700 "$socket" || fail "Could not create a private cluster directory. Check /tmp permissions and retry."
data=$socket/data
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

echo "Starting disposable PostgreSQL" >&"$diagnostics"
initdb -D "$data" -U synthetic --auth-local=trust --auth-host=reject --encoding=UTF8 --locale=C >/dev/null
export MIRLA_TEST_SOCKET="$socket" PGPORT=5432
pg_ctl -D "$data" -l "$socket/server.log" -o "-k $socket -c track_commit_timestamp=on -c listen_addresses='' -p $PGPORT" -w start >&"$diagnostics" || {
  if [[ -r $socket/server.log ]]; then
    tail -n 12 "$socket/server.log" | sed "s|$socket|<temporary directory>|g" >&2
  fi
  fail "Check PostgreSQL server tools and retry."
}

phase="tests with PostgreSQL"
echo "Running tests with disposable PostgreSQL" >&"$diagnostics"
run_tests "$@"
