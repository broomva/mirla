# Capability broker

Follow the [broker contract](broker/README.md) into [dispatch](broker/index.ts). Keep routes and credentials on the server. Redirects and retries require a new authority decision.

Pair [broker tests](broker/index.test.ts) with [identity integration](broker/identity.test.ts). Revoke access during a read and verify no stale bytes escape. Count adapter calls to expose unintended retries.

From the [repository root](../../AGENTS.md) run `bun run check packages/capabilities`.

A43 binds a credential to one source and agent revision. Try the same handle with a substituted agent and check that the adapter call count remains zero. The authorized control should still run.

For PA-15/16 durable intent admission and reconciliation follow [intent broker](broker/intent.ts) and [SQLite intent store](broker/intent-store.ts). Run `bun run check packages/capabilities tests/architecture.test.ts`. Check in [intent tests](broker/intent.test.ts) that process loss before admission commit leaves zero held budget and zero orphaned intent, while post-commit loss reconciles to a single submission and single coherent charge with tracing disabled.

For PA-15/20 follow the [destination guard](broker/destination.ts) into the [provider reader](../../integrations/providers/index.ts). Run `bun run check packages/capabilities integrations/providers tests/architecture.test.ts`. Check that [denied routes](broker/destination.test.ts) produce no payload or transport call and that the approved HTTP and MCP reads still agree.
