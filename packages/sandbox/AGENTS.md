# Disposable computers

Read the [local prerequisites](README.md#local-tests) before running the [worker tests](index.test.ts). Supply an approved immutable image and local socket explicitly. Keep the socket outside the guest and the [worker](index.ts) offline.

Use the [workspace tests](workspace.test.ts) to check staged exports. Reopen the exported artifact independently and reject paths outside the allowed tree. Report Docker skips separately.

From the [repository root](../../AGENTS.md) run `bun run check packages/sandbox`.
