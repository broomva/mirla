#!/usr/bin/env bash
set -euo pipefail

phase=prerequisites
fail() {
  echo "check: $phase failed. $*" >&2
  exit 1
}
trap 'fail "See the error above and rerun the same command."' ERR
mode=${1:-}
[[ $mode == fast || $mode == full ]] || fail "Expected fast or full. Run bun run check or bun run check:fast."
shift
for tool in biome tsc; do
  [[ -x node_modules/.bin/$tool ]] || fail "Missing $tool. Run bun install --frozen-lockfile."
done

phase=Biome
echo "Checking formatting and lint"
node_modules/.bin/biome check .
phase=TypeScript
echo "Checking types"
node_modules/.bin/tsc --noEmit

# Never inherit a developer's database target, service file or credentials.
for key in ${!PG@}; do unset "$key"; done
unset MIRLA_TEST_SOCKET DATABASE_URL
if [[ $mode == fast ]]; then
  phase="service-free tests"
  echo "Running service-free tests (PostgreSQL suites skipped)"
  bun --no-env-file test "$@"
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
    pg_ctl -D "$data" -m fast -w stop || fail "Could not stop disposable PostgreSQL. Data retained."
  fi
  rm -rf -- "${socket:?}" || fail "Could not remove disposable PostgreSQL data."
  rmdir "$root" || fail "Temporary directory contains unexpected files. Inspect it before retrying."
  exit "$status"
}
# Never recursively remove a path supplied by another command. Own only
# the private child that we create exclusively inside an empty directory.
root=$(mktemp -d /tmp/mirla.XXXXXXXX)
[[ $root =~ ^/tmp/mirla\.[a-zA-Z0-9]{8}$ && -d $root && -O $root && ! -L $root ]] ||
  fail "Invalid temporary directory. Check mktemp and /tmp permissions."
shopt -s nullglob dotglob
entries=("$root"/*)
shopt -u nullglob dotglob
[[ ${#entries[@]} == 0 ]] || fail "Temporary directory is not empty. Check mktemp."
socket=$root/cluster
mkdir -m 700 "$socket" || fail "Could not create a private cluster directory."
data=$socket/data
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

echo "Starting disposable PostgreSQL"
initdb -D "$data" -U synthetic --auth-local=trust --auth-host=reject --encoding=UTF8 --locale=C >/dev/null
export MIRLA_TEST_SOCKET="$socket" PGPORT=5432
pg_ctl -D "$data" -l "$socket/server.log" -o "-k $socket -c listen_addresses='' -p $PGPORT" -w start || {
  if [[ -r $socket/server.log ]]; then
    tail -n 12 "$socket/server.log" | sed "s|$socket|<temporary directory>|g" >&2
  fi
  fail "Check PostgreSQL server tools and retry."
}

phase="tests with PostgreSQL"
echo "Running tests with disposable PostgreSQL"
bun --no-env-file test "$@"
