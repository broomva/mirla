#!/usr/bin/env bash
set -euo pipefail

phase=prerequisites
fail() {
  echo "check: $phase failed. $*" >&2
  exit 1
}
trap 'fail "See the error above and rerun the same command."' ERR
mode=${1:?Expected fast or full}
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
unset MIRLA_TEST_SOCKET BILLING_TEST_PORT DATABASE_URL
if [[ $mode == fast ]]; then
  phase="service-free tests"
  echo "Running service-free tests (PostgreSQL suites skipped)"
  bun --no-env-file test "$@"
  exit 0
fi

phase="PostgreSQL setup"
if command -v pg_config >/dev/null; then
  PATH="$(pg_config --bindir):$PATH"
fi
for tool in initdb pg_ctl postgres createuser; do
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
  exit "$status"
}
socket=$(mktemp -d /tmp/mirla.XXXXXXXX)
data=$socket/data
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

echo "Starting disposable PostgreSQL"
initdb -D "$data" -U synthetic --auth-local=trust --auth-host=reject --encoding=UTF8 --locale=C >/dev/null
# Only billing needs TCP. Identity and broker use the private socket.
printf '%s\n' 'local all all trust' 'host all billing 127.0.0.1/32 trust' > "$data/pg_hba.conf"
PGPORT=$(bun --no-env-file -e '
  const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  console.log(listener.port);
  listener.stop();
')
export PGPORT MIRLA_TEST_SOCKET="$socket" BILLING_TEST_PORT="$PGPORT"
pg_ctl -D "$data" -l "$socket/server.log" -o "-k $socket -h 127.0.0.1 -p $PGPORT" -w start || fail "Check loopback availability and retry."
createuser -h "$socket" -U synthetic --createdb billing

phase="tests with PostgreSQL"
echo "Running tests with disposable PostgreSQL"
bun --no-env-file test "$@"
