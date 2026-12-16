# Private learning

Start with the [reflection contract](README.md) and [private skill service](index.ts). Keep evidence scoped to the owner and check the current lease, initiative grant and budget before reflection. Keep sealed tasks and grader answers out of drafts.

In the [tests](index.test.ts), replay a rejected suggestion and a malicious instruction. Verify that rollback restores the previous eligible version and that deleting a source removes dependent advice. A promoted skill cannot grant permission to publish.

From the [repository root](../../AGENTS.md), run `bun test packages/skills` with the disposable PostgreSQL socket configured. Check that the suite ran without skips.
