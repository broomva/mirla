# Leased model loop

Follow a [fresh claim](../commitments/goals/index.ts) through the [runtime loop](index.ts) and its [adapter contract](README.md). Keep streamed deltas private. Only the delivery adapter can send an answer.

In the [runtime tests](index.test.ts), interrupt after acceptance but before receipt persistence. Resume under a new lease and check delivery count, usage reconciliation and stale-worker rejection. Preserve corrected instructions across recovery.

From the [repository root](../../AGENTS.md) run `bun run check packages/runtime`.
