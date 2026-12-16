# Scoped memory

Trace [memory operations](index.ts) through the [storage contract](README.md) and [migration](migrations/004_memory.sql). Bind recall to the current execution. Keep source scope and deletion state intact when materializing derived records.

Warm retrieval before erasure in the [memory tests](index.test.ts). Verify the erased item stays absent and an authorized control remains retrievable, so an outage cannot mimic forgetting.

From the [repository root](../../AGENTS.md) run `bun run check packages/memory`.
