# Context recovery

- From the [repository root](../../AGENTS.md), run `bun run check packages/context` for the [recovery tests](index.test.ts) with disposable PostgreSQL. Run `bun run check` for the full graph.
- Keep one context per lease. Refresh authorized state and apply events after the cursor on each hook. Keep resolution repeatable because model requests refresh again after retrieval to obtain live limits. After steering under the same grant, reconcile uncertain effects and use the resolver’s superseded checkpoint only to revalidate earlier handles. Reopen evidence through Memory. Keep summaries, excerpts, secrets and provider state out of checkpoints.
- Select model and worker fields explicitly in [context assembly](index.ts). Add a host-only field to a test snapshot and verify it stays out of requests, deltas and worker evidence. Preserve the root mandate’s audience and success criteria.
- Count the complete request including cached input and tool descriptions. Reserve output and observation space. Replace changed sections and discard provider history on reset. Call the returned `acknowledge()` only after the provider accepts that request. An unacknowledged request forces a full reset on retry.
- Force two compactions, a smaller window, failed and competing writes, and a cold restart. Check steering, paired results, approvals, uncertain effects, verified artifacts and live limits. Confirm revoked or forgotten text disappears from both model and worker input. Reconcile through Goals before retry.

For PA-26 apply [013](../workspace/migrations/013_agent_isolation.sql) after checkpoints and the roster. A43 reopens shared evidence through a warm and reconstructed worker context. Both must lose access on revocation. Discard the lease when its agent assignment becomes stale. A replacement agent with a current lease starts without the prior body and can replace it at the observed generation. Verify the previous lease cannot write.

For roster-backed goals apply [014](../agents/migrations/014_agent_limits.sql) before claiming a task. A43 verifies that lease expiry alone cannot transfer ownership. The checkpoint test simulates a separate trusted reassignment.
