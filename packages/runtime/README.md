# Leased model loop

The server calls `run` once per fresh Goals claim. It supplies the authenticated execution, a trusted trigger, an abort signal, policy and adapters. Filter noise before claiming. A change uses an initiative-enabled standing mandate. On steering, commit the new goal revision, abort the old turn and claim the new revision. A waiting checkpoint needs an authenticated wake or steering event.

The Eve model adapter maps provider streaming to private deltas and one decision with measured usage. Only the delivery adapter can send an answer. The model sees available names and can load a procedure through a tool. Tool factories, policy, diagnostics and independent checks must be local and side-effect free. Bind each effect to its own capability. Provision broker handles server-side and connect revocation to their abort signals.

Each named effort level bounds one inference in the goal's resource. The default level must exist. Goals checks the lease and reserves the maximum against the task and shared billing ceilings. A larger request uses the same atomic reservation. Denial yields with progress intact. The adapter must enforce its bound and report actual usage.

Use an approved compatibility profile covering data policy, residency, required capabilities and cost. Supply only adapters authorized for that profile. Store references suitable for the entire grant lifetime in evidence and artifacts. Grant changes require fresh context. The checkpoint keeps the pending proposal, recent feedback, event IDs and verified references. The current assignment and lease come from Goals.

Effect adapters must honor cancellation, call the dispatch guard immediately before committing, enforce destination version fences and deduplicate by operation ID. Model adapters using a guard must call it before contacting the provider. Perform no chargeable work before the first adapter guard and propagate its rejection unchanged. A rejected first guard releases the reservation. Once that guard succeeds, any later failure requires reconciliation. A guard alone cannot make a remote write atomic. On unknown outcomes the runtime retains the reservation and yields. Trusted lookup returns measured usage plus the original result or a confirmed failure. Return null while uncertain. Never resubmit from lookup.

The broker adapter charges its configured fixed cost on completion and zero for an explicit denial. A failed, expired or revoked receipt requires trusted lookup because a request may already have reached the destination. A cancelled independent check can run again against the settled receipt without invoking the tool again.

The colocated tests exercise PA-02, PA-13, PA-16 and PA-21 through PA-23 with synthetic adapters and the CI PostgreSQL socket. They cover scoped A11–A13, A27, A31, A32 and A38. Live SDK wiring, channel delivery, event admission and destination guarantees belong to the host.

With the roster installed, pass the complete server admission to Goals and the runtime. Bind source executions to the same agent and revision. The dispatch checkpoint rechecks the task and sender before an adapter can commit. After a roster change obtain a fresh root admission. A cancelled child cannot resume. Use trusted goal recovery for outstanding child receipts and never dispatch a replacement while a receipt is uncertain.

A host may supply finishCall for a bounded worker. It runs after settlement and independent checks on a current tool observation, including replay. Return null to continue. Return complete or declined only after durably closing the lease. Authenticate the original operation and destination event before closing. This hook never handles a model decision or a user-facing answer.

After waiting for locks, local delivery samples `dispatch.commitWindow()` inside the transaction. The runtime combines process and host time and retains the earliest claim and worker cutoff in epoch milliseconds. This synchronous check avoids calling the asynchronous guard while holding locks it needs. The adapter still checks live authority and database time before accepting.

On a source-bound root the worker adds `deliverySource` only to the delivery dispatch. Forward this trusted execution to the adapter so it can lock and recheck the file grant and session in the receipt transaction.

Before reserving an answer, the host can return true from `deferAnswer` to wait for pending work. The runtime discards the proposed text and releases the lease. If circumstances change during dispatch, a delivery adapter may return `deferred: true` with evidence of non-delivery. Its lookup must reproduce that result. The runtime settles the operation and waits for a wake. If recovery already claimed an event, it continues with the new evidence. Any subsequent answer needs a fresh decision and current permission.
