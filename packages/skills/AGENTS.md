# Private learning

Start with the [reflection contract](README.md) and [private skill service](index.ts). Keep evidence scoped to the owner and check the current lease, initiative grant and budget before reflection. Keep sealed tasks and grader answers out of drafts.

In the [tests](index.test.ts), replay a rejected suggestion and a malicious instruction. Verify that rollback restores the previous eligible version and that deleting a source removes dependent advice. A promoted skill cannot grant permission to publish.

From the [repository root](../../AGENTS.md), run `bun test packages/skills` with the disposable PostgreSQL socket configured. Check that the suite ran without skips.

Apply [013](../workspace/migrations/013_agent_isolation.sql) after skills and the roster. Run `bun run check packages/skills` from the root. A43 checks sibling discovery and withdrawal against an authorized load, then exercises owner erasure while work is disabled. For owner erasure, pass a hyphenated UUID from inspection. A malformed ID must leave the advice intact.

Install [014](../agents/migrations/014_agent_limits.sql) before creating roster-backed goals. A43 verifies that a live goal cannot override disabled agent initiative.
