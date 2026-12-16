# Workspace revisions

Check the [revision contract](README.md), [storage schema](migrations/003_workspace.sql) and [commit path](index.ts) together. Revalidate the active grant at commit. Keep staged bytes private until verification succeeds.

In the [workspace tests](index.test.ts), race writes from the same base revision. Check the losing write leaves no visible revision. Include [sandbox exports](../sandbox/workspace.test.ts) when changing artifact admission.

From the [repository root](../../AGENTS.md) run `bun run check packages/workspace`.
