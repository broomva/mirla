# Leased model loop

Follow a [fresh claim](../commitments/goals/index.ts) through the [runtime loop](index.ts) and its [adapter contract](README.md). Keep streamed deltas private. Only the delivery adapter can send an answer.

In the [runtime tests](index.test.ts), interrupt after acceptance but before receipt persistence. Resume under a new lease and check delivery count, usage reconciliation and stale-worker rejection. Preserve corrected instructions across recovery.

From the [repository root](../../AGENTS.md) run `bun run check packages/runtime`.

For A7/A15/A31 a recovered answer from an earlier mandate revision settles only its original operation. Keep the receipt and artifact out of the corrected planner input. Run `bun run check packages/runtime evals/personal/integration/corrected-turn.test.ts` and check that unavailable proof still blocks inference. See the [explicit owner turn](../../evals/personal/AGENTS.md#explicit-owner-turn-after-historical-settlement).

For PA-27 keep the admitted agent ID and revision on the execution and broker sources. A changed agent revision discards old decisions while retaining pending receipt lookup. Run `bun run check packages/runtime packages/agents` and verify a mismatched source cannot reach the adapter.

For A47, migration 014 marks existing root checkpoints with the original agent ID. Only a matching claim may adopt a fieldless runtime state. Reconcile a dispatched answer before continuing. A confirmed answer on the same mandate must finish without another dispatch, including after pause and resume. The next checkpoint replaces the migration marker.

For A45 run `bun run check packages/runtime apps/worker/handoff.test.ts`. Interrupt the receiver after settlement and resume under a new lease. The [worker](../../apps/worker/index.ts) must close once without another model call. A stale result cannot close the new revision.

For A46 run `bun run check packages/runtime packages/delivery`. Advance the host clock after the adapter guard and check that dispatch exposes the new time without extending the original claim.

For source-bound A46 delivery, preserve the worker-supplied deliverySource when forwarding dispatch. Run `bun run check apps/worker packages/delivery` and verify expiry during a roster wait leaves the reply available.

For A46 run `bun run check packages/runtime packages/delivery`. Lose the worker after settling a deferred answer. Supply a new event before recovery and verify one fresh decision with the receipt in evidence. Without a wake the task must wait.
