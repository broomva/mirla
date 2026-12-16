# Persistent teammates

For PA-24 and PA-25 apply [011_agents.sql](migrations/011_agents.sql) in one transaction after [identity](../identity/AGENTS.md). Replaying the migration preserves the original mapping and current primary. Resolve legacy ownership through `agent_roster.original_id` and new unaddressed work through `primary_id`. A home ID reserves a namespace. Storage, routing and existing records still need integration.

Keep [the service](index.ts) on the server. Pass original headers to owner methods. Use the roster revision from `agents.discover` for edits and requests. Owners can `inspect`, `create`, `configure`, `pause`, `resume`, `retire` and `setPrimary`. Transfer the primary role before pause or retirement. The initial eight slots include the primary and paused teammates. Retired rows retain identity and receipts.

Only the trusted dispatcher may assign a freshly admitted execution to an observed active agent revision. Keep execution references and assignment choices out of model input. Use `forAgent(execution)` to expose self-scoped `discover` and `inspect`, plus `propose` and `create`. Proposals must disclose tools, data, contact rules, duration and a cost ceiling. They allocate nothing. Creation provisions an identity with initiative off and no additional rights. Retry the exact request with its original revision and key. Only the originating execution can replay an agent receipt. An owner grant applies to one assignment and exact responsibility with a count and expiry. Zero revokes it.

Current assignments allow self-inspection, proposals and owner grant management even with initiative off. Creating a teammate autonomously requires both agent and mandate initiative in addition to a current grant. Missing owner inspection IDs return null.

Use `pinAgent` inside autonomous write transactions. It requires current work and initiative and fences stale assignments after configuration or lifecycle changes. Other packages still need to adopt the fence and reconcile dependent work, costs, credentials and timers. This package does not dispatch tools or grant access to a home.

From the [repository root](../../AGENTS.md) run `bun run check packages/agents`. The [PostgreSQL tests](index.test.ts) cover the roster portions of A40–A42 and A47. Replay a consumed request and try a new one with the exhausted grant. Only the replay should return the existing ID. A synthetic session resolver stands in for Better Auth.
