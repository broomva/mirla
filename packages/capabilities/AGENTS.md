# Capability broker

Follow the [broker contract](broker/README.md) into [dispatch](broker/index.ts). Keep routes and credentials on the server. Redirects and retries require a new authority decision.

Pair [broker tests](broker/index.test.ts) with [identity integration](broker/identity.test.ts). Revoke access during a read and verify no stale bytes escape. Count adapter calls to expose unintended retries.

From the [repository root](../../AGENTS.md) run `bun run check packages/capabilities`.
