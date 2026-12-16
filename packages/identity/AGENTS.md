# Identity and enrollment

Check the [authentication contract](README.md) and [identity tables](migrations/001_identity.sql) together with [verification](index.ts). Preserve issuer, audience and freshness checks when linking channels. Keep caller-provided identifiers separate from authenticated identity.

In the [identity tests](index.test.ts), compare a valid grant with an expired or revoked one. Replay the old execution after the revision changes. Include [broker integration](../capabilities/broker/identity.test.ts) for execution changes.

From the [repository root](../../AGENTS.md) run `bun run check packages/identity`.

PA-26 uses [011](../agents/migrations/011_agents.sql) and [013](../workspace/migrations/013_agent_isolation.sql). Keep admission targets on the trusted server. For A43 and A47 try an omitted, substituted and pre-pause agent revision. Only a fresh assignment to an active agent should pass. If rollback fails during an owner operation, discard the connection and preserve the original error.

For A43 recheck the verified owner session before commit. Expiry during the callback must roll back the write.

Use ExecutionDenied to distinguish a missing or stale execution assignment from database failures.

For A46 `matchesFileSource` checks that the file execution extends the direct grant within the same person, workspace, goal and agent assignment. Recheck both executions under lock. Run `bun run check packages/identity packages/delivery` and verify a valid source from another goal cannot authorize delivery.

For PA-01/02, run `bun run check packages/identity/verification.test.ts` from the root. The [verification tests](verification.test.ts) capture Better Auth links in memory. Verify that an expired link leaves admission denied, a fresh link enables only the provisioned scope, and a revoked session remains denied after rebuilding the services. Check both transaction orderings. Removing a session inside an owner operation rolls back its writes. A competing revocation waits for the owner lock and prevents the next operation. Keep the sender test-only. Never print links, tokens or cookies.
