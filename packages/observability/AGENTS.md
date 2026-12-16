# Usage and replay

Follow the [receipt contract](README.md) from [usage recording](index.ts) to [billing](../billing/AGENTS.md). Keep replay keys server-side and raw capture off by default. Keep audit access separate from worker access.

Use synthetic receipts in the [replay tests](index.test.ts). Deliver a receipt twice, then change its usage under the same identifier. Check both the recorded charge and the conflict outcome.

From the [repository root](../../AGENTS.md) run `bun run check packages/observability`.
