# Database controls

The [controls service](index.ts) binds a Better Auth session to current enrollment inside a transaction. Keep manual inspection available while initiative is paused. Recheck session expiry, verification and role under the same transaction as a protected change.

Exercise this through the [web API tests](../../apps/web/api/index.test.ts). Include a viewer attempting a write and check the stored revision remains unchanged. This package has no standalone test script.

From the [repository root](../../AGENTS.md) run `bun run check apps/web/api`.
