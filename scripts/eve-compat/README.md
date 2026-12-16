# Local Eve comparison

Run from the repository root with Node 26, npm 11.19, Bun 1.4.5 and the [PostgreSQL tools](../../README.md#development). The second install is isolated from Bun workspaces. Use the registry age policy even when refreshing the lock.

```sh
bun install --frozen-lockfile
(cd scripts/eve-compat && npm ci --ignore-scripts --no-audit --no-fund)
bash scripts/check.sh eve
```

The last command runs ten uncached tests. The standard Bun checks and CI omit this optional comparison. A different Node major must fail before PostgreSQL starts. The runner creates temporary data, ephemeral signing keys and loopback listeners. No account, user configuration, paid inference, delivery or schedule is required.

## What to inspect

- [The client tests](test/compat.mjs) build the local agent and run the generated Node server directly so the test can kill the listener and verify port release. Each crash test gets its own working directory and worker keys. The replacement process reopens that directory. An unexpected exit or forced shutdown during normal teardown fails the suite. Check a no-effect request, denial for a second principal, cursor continuity, cancellation and history after restart between turns. The pinned client lacks creation and follow-up idempotency options, so those two calls use the local HTTP API directly.
- [The model double](agent/agent.mjs) has built-in tools disabled. Its only tool takes no arguments. The host supplies the session and authenticated principal. [The protocol](protocol.mjs) signs requests. The tool and test administrator use different ephemeral keys. Missing protocol, unsigned requests, wrong keys, changed bodies and reused nonces must fail.
- [The Bun process](worker-control-server.mjs) runs the current worker on a separate synthetic workspace with the same request as a control. On the candidate workspace the host binds one session to one leased goal, one operation attempt and one wake source. Check that the original delivery completed with the admitted receipt before crediting a replay. Repeated input and a new call for the same operation must leave one settled citation receipt.
- For an in-flight restart, use a separate workspace. The first Node process emits a barrier after the citation settles and waits indefinitely before finishing its reply. Kill it there, confirm port release and restart on the same workflow data with the barrier disabled. Read the original delivery without sending another message. Require the same session, delivery and receipt, one settled tool call, one execution before and after restart, and no additional spend or holds.
- For rollback to Bun, stop Eve during a later streaming turn. The surviving Bun process fences the candidate, reconciles the receipt, checkpoints the evidence and wakes a fresh worker once. Check the printed ledger for one execution, one resume, two synthetic units spent and zero pending or held balances. Late calls must fail and the next dispatch must be idle.

The local host retains the session binding in memory. This exercise does not cover loss of both processes, production identity mapping, arbitrary effects, token-by-token continuation of a partial response, framework retry accounting or live model quality. Only the synthetic operation and Bun resume are metered. Keep [adoption](../../docs/specs/execution-frameworks.md) pending.

## Reproduction pins

On 16 December 2026 at 21:30 UTC the registry timestamps and integrity values of all 44 locked packages passed the seven-day age and integrity checks. Eve 1.10.0 was published on 7 December at 23:23 UTC, AI SDK 7.1.4 on 9 December at 19:01 UTC and Zod 4.6.7 on 12 October at 16:29 UTC. Eve 1.11.0 through 1.16.0 were too recent. The comparison used Node 26.15.0. The [npm lock](package-lock.json) SHA-256 was `5179e9860d9eb07044c07ffbf96a2113b05ab3d1c1e3e6a40d20ac1d45678764`.

Changing the root Biome config, TypeScript config, package manifest, Bun lock or runtime source individually changed both Turbo lint and typecheck hashes in a disposable checkout. Service tests remain uncached.
