# Persistent teammates

For PA-24 and PA-25 apply [011_agents.sql](migrations/011_agents.sql) in one transaction after [identity](../identity/AGENTS.md). Replaying the migration preserves the original mapping and current primary. Resolve legacy ownership through `agent_roster.original_id` and new unaddressed work through `primary_id`. A home ID reserves a namespace. For PA-27 apply [014_agent_limits.sql](migrations/014_agent_limits.sql) atomically after 011, [billing](../billing/AGENTS.md) and [goals](../commitments/AGENTS.md). It attributes old tasks to the original identity, fences old leases and cancels unverifiable workers. Replaying preserves current assignments and receipts.

Keep [the service](index.ts) on the server. Pass original headers to owner methods. Use the roster revision from `agents.discover` for edits and requests. Owners can `inspect`, `create`, `configure`, `pause`, `resume`, `retire` and `setPrimary`. Transfer the primary role before pause or retirement. The initial eight slots include the primary and paused teammates. Retired rows retain identity and receipts.

Pass the execution returned by roster-aware admission unchanged. Only a trusted dispatcher with a fresh unbound execution may call `assign` once and use the returned bound execution. Keep execution references and assignment choices out of model input. Use `forAgent(execution)` to expose self-scoped `discover` and `inspect`, plus `propose` and `create`. Proposals must disclose tools, data, contact rules, duration and a cost ceiling. They allocate nothing. Creation provisions an identity with initiative off and no additional rights. Retry the exact request with its original revision and key. Only the originating execution can replay an agent receipt. An owner grant applies to one assignment and exact responsibility with a count and expiry. Zero revokes it.

Current assignments allow self-inspection, proposals and owner grant management even with initiative off. Creating a teammate autonomously requires both agent and mandate initiative in addition to a current grant. Missing owner inspection IDs return null.

Use `pinAgent` inside autonomous write transactions. It requires current work and initiative and fences stale assignments after configuration or lifecycle changes. An existing commitment must still be active and within its deadline. Changing an agent revision clears dependent leases and cancels open branches. Keep unresolved charges until [goal recovery](../commitments/goals/index.ts) has destination evidence. This package does not dispatch tools or grant access to a home.

From the [repository root](../../AGENTS.md) run `bun run check packages/agents`. The [PostgreSQL tests](index.test.ts) cover the roster portions of A40–A42, A44 and A47. Replay a consumed request and try a new one with the exhausted grant. Only the replay should return the existing ID. A synthetic session resolver stands in for Better Auth.

For A47 verify that a cancelled branch signals its parent once without fabricating a result. Retirement cancels the retiring agent’s root goals and future wakes while preserving pending usage for recovery. An unrelated scheduled root keeps its original wake time and reason across configuration or pause. Fresh admission is still required after resume.

Migration 014 marks open root checkpoints for one-time adoption by the original agent. Run `bun run check packages/runtime packages/agents` and confirm an interrupted delivery survives migration replay without a second send.

Retirement locks affected goals before the agent identity, matching claim order. Migration 014 also cancels outstanding roots of agents retired before attribution. Replay it twice and verify a single cancellation revision and a recoverable pending charge.
