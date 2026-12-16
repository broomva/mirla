# Budget ledger

Read the [ledger contract](README.md) and [schema](migrations/002_billing.sql) before changing [reservations](index.ts). Keep person and workspace ceilings atomic. An uncertain dispatch can still incur a charge.

In the [ledger tests](index.test.ts), race reservations against the same ceiling and replay a settlement. Verify the final balance and outstanding holds, including after a lost receipt.

From the [repository root](../../AGENTS.md) run `bun run check packages/billing`.

For PA-27 run `bun run check packages/agents packages/commitments packages/billing`. The [integration races](../agents/index.test.ts) must leave one hold when separate goals compete for the same agent allowance. A lower limit cannot displace a pending charge.
