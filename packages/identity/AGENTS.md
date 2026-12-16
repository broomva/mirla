# Identity and enrollment

Check the [authentication contract](README.md) and [identity tables](migrations/001_identity.sql) together with [verification](index.ts). Preserve issuer, audience and freshness checks when linking channels. Keep caller-provided identifiers separate from authenticated identity.

In the [identity tests](index.test.ts), compare a valid grant with an expired or revoked one. Replay the old execution after the revision changes. Include [broker integration](../capabilities/broker/identity.test.ts) for execution changes.

From the [repository root](../../AGENTS.md) run `bun run check packages/identity`.
