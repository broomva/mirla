# Workspace revisions

Check the [revision contract](README.md), [storage schema](migrations/003_workspace.sql) and [commit path](index.ts) together. Revalidate the active grant at commit. Keep staged bytes private until verification succeeds.

In the [workspace tests](index.test.ts), race writes from the same base revision. Check the losing write leaves no visible revision. Include [sandbox exports](../sandbox/workspace.test.ts) when changing artifact admission.

From the [repository root](../../AGENTS.md) run `bun run check packages/workspace`.

For PA-26 apply [013](migrations/013_agent_isolation.sql) after [011](../agents/migrations/011_agents.sql) and the installed storage tables. In A43 replay after primary transfer and verify that only the original agent sees legacy projects. Check the [memory tests](../memory/index.test.ts) for warm share revocation and owner access after retirement. Replay 013 after installing memory, skills or checkpoints later. Verify each new store gets its agent columns without changing existing bindings.

For A40 stop storage traffic before upgrading. Apply 011 and 013 before starting the new storage services. Reuse the authenticated session for fresh admission. Verify that the old execution is denied and the new one reopens the original project.

Keep the exact share IDs for the final expiry check after assignment locks. Run `bun run check packages/memory` for A43. Hold the reader assignment across expiry and verify that neither file bytes nor shared annotations are returned.

Pass a finite Date to shareWithAgent. In the A43 memory test, verify that strings such as `infinity` leave the sibling without access before granting a dated share.

Replay 013 with an empty schema ahead of storage, then drop that schema alone. Verify implicit source assignment and renewal of expired shares still work.
