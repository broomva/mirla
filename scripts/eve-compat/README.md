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
- [The model double](agent/agent.mjs) has built-in tools disabled. In the session suite its only tool takes no arguments. The host supplies the session and authenticated principal. [The protocol](protocol.mjs) signs requests. The tool and test administrator use different ephemeral keys. Missing protocol, unsigned requests, wrong keys, changed bodies and reused nonces must fail.
- [The Bun process](worker-control-server.mjs) runs the current worker on a separate synthetic workspace with the same request as a control. On the candidate workspace the host binds one session to one leased goal, one operation attempt and one wake source. Check that the original delivery completed with the admitted receipt before crediting a replay. Repeated input and a new call for the same operation must leave one settled citation receipt.
- For an in-flight restart, use a separate workspace. The first Node process emits a barrier after the citation settles and waits indefinitely before finishing its reply. Kill it there, confirm port release and restart on the same workflow data with the barrier disabled. Read the original delivery without sending another message. Require the same session, delivery and receipt, one settled tool call, one execution before and after restart, and no additional spend or holds.
- For rollback to Bun, stop Eve during a later streaming turn. The surviving Bun process fences the candidate, reconciles the receipt, checkpoints the evidence and wakes a fresh worker once. Check the printed ledger for one execution, one resume, two synthetic units spent and zero pending or held balances. Late calls must fail and the next dispatch must be idle.

The local host retains the session binding in memory. This exercise does not cover loss of both processes, production identity mapping, arbitrary effects, token-by-token continuation of a partial response, framework retry accounting or live model quality. Only the synthetic operation and Bun resume are metered. Keep [adoption](../../docs/specs/execution-frameworks.md) pending.

## Private tools

Use the same frozen installs and set the [local Docker socket and pinned image](../../packages/sandbox/README.md#local-tests). Run `bash scripts/check.sh eve-private` from the root. An absent socket or unpinned image must fail before the cluster starts. The Node test harness receives the Docker settings and passes them to the Bun fixture. The generated Eve listener runs without them. The optional Node suite runs separately from CI.

- The [control and candidate](private.ts) use separate disposable databases. The portable worker and the local Eve client request the same computation on matching input digests. Each path publishes and reopens its own version. The host selects the program, input revision and output destination. When a computer input is unavailable, the fixture rechecks authority to distinguish withdrawal from a storage failure.
- The disposable build replaces the citation tool with [dynamic tools](private-tools.mjs). Discovery requires a boolean success flag and a valid catalog. A session memo holds public names. Fresh authorization controls which entries reach the model and whether each handle can run. [Scoped recall](private-recall.mjs) projects a synthetic confirmation into temporary system instructions. The model sees verification flags instead of private bodies. The [test](test/compat.mjs) inspects the actual tool names and prompt at the model boundary, including after a deterministic Eve checkpoint, another read, source withdrawal and a fresh session. Each explicit read must produce one matching broker receipt. Automatic recall requires its own completed memory search and the expected memory revision. The model checks exact descriptions and rejects handles in tool definitions and temporary system instructions. The saved session must omit the recall confirmation. Both hooks require a single boolean verification field. The short workspace preview must reproduce the pinned digest without truncation. Skill advice must match the synthetic procedure. Provisioning and withdrawal target the file grant for one person, workspace and goal. Completed receipts expose the tool name from their first visible snapshot. The warm session must detect it before any refresh, and the new binding must attempt fresh issuance. Both sessions must reach the host with authenticated list and recall requests and receive denials. A remaining private tool or recall marker fails the check. Run `bash scripts/check.sh full scripts/eve-compat` for the independent stale-handle test against PostgreSQL.
- The Node listener stops after output publication while the charge is pending. Check for one execution, zero settlements and one held unit. Reattach to the original delivery and reconcile from the published revision twice. Bun SQL and pg must agree on one execution, one settlement and zero held units. Check person and workspace token balances before dispatch, through restart and after each recovery to catch extra charges under other operation IDs.

This exercises a fixed local request with synthetic projections. The Bun process retains its operation binding. Joint process loss, native hosted storage, general memory capture, free-form procedure selection and paid model behavior remain unverified.

## Reproduction pins

On 16 December 2026 at 21:30 UTC the registry timestamps and integrity values of all 44 locked packages passed the seven-day age and integrity checks. Eve 1.10.0 was published on 7 December at 23:23 UTC, AI SDK 7.1.4 on 9 December at 19:01 UTC and Zod 4.6.7 on 12 October at 16:29 UTC. Eve 1.11.0 through 1.16.0 were too recent. The comparison used Node 26.15.0. The [npm lock](package-lock.json) SHA-256 was `2f3c7cc3eb8a94bdeb3a9146d4298d23c3c36dd7c7e3bfee746404e463d0aba7`.

Changing the root Biome config, TypeScript config, package manifest, Bun lock or runtime source individually changed both Turbo lint and typecheck hashes in a disposable checkout. Service tests remain uncached.
