# Goals and events

Follow [event scheduling](events/index.ts) into [goal claims](goals/index.ts). Keep event order durable across lease changes. Check the [authority boundary](goals/authority.ts) before changing cancellation or renewal.

Use `InvalidCommitment` for rejected booking and edit inputs so callers can distinguish them from infrastructure failures. Use controlled clocks in the [event tests](events/index.test.ts). Replace a lease in the [goal tests](goals/index.test.ts), retry the previous worker and verify it cannot commit or duplicate a delivery.

From the [repository root](../../AGENTS.md) run `bun run check packages/commitments`.

For PA-27 install [014](../agents/migrations/014_agent_limits.sql) with the roster. Pass a trusted recipient execution as the fifth argument of `Goals.delegate` for a persistent teammate. Omitting it assigns a temporary worker under the sender. Both use the parent deadline and a subset of its versioned inputs and capabilities. Only a root delegates, with eight lifetime branches. Migration 014 also enforces eight claims per branch. After eight claims, the next eligible claim cancels the branch, signals the parent once and returns null. A live lease still runs to its deadline. Pre-roster installations have no claim counter and reject agent-tagged creation before reading roster tables. The [task fence](goals/agents.ts) rechecks both credentials independently of the sender's lease.

Owner retirement cancels active and paused root goals, scheduled subscriptions and billing reservations in the same transaction. Started charges stay pending for recovery. A receiver can decline with `cancelBranch` on its own lease. The root can withdraw an open child. Call `recover` for unsettled operations even after cancellation. Run `bun run check packages/agents packages/commitments packages/billing` and confirm a revoked sender prevents a receiver with a live credential from spending.

A44 checks that a new claim and a live allowance read both report the smaller of the task share and remaining agent ceilings. Only a successful start permits dispatch.

A migrated root claim carries the original agent ID separately from its four checkpoint fields. Inspection exposes only the four checkpoint fields. The next checkpoint removes the stored marker. Check direct execution and root ownership before reporting revision conflicts during steering. Lock the roster for shared access before creating a root so retirement cannot miss a concurrent insertion. Run `bun run check packages/runtime packages/commitments` to verify recovery after a lost delivery receipt.

Keep DelegationDenied for branch scope and capacity limits separate from ExecutionDenied for lost authority. Include the pinned session expiry in worker receipt cutoffs. For a delegated task, pinTask returns the earlier session expiry of sender and receiver. A link without a session does not extend the other credential. CredentialExpired identifies a lost session or link, including a sender execution removed by sign-out. Other execution denials remain distinct.
