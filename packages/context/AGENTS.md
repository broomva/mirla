# Context recovery

- Run `bun install --frozen-lockfile` with Bun 1.4.5. Set `MIRLA_TEST_SOCKET` to a disposable local PostgreSQL socket as in CI. Run `bun test packages/context` and `bun run check`. An unset socket skips integration coverage.
- Keep one context per lease. Refresh authorized state and apply events after the cursor on each hook. After steering under the same grant, reconcile uncertain effects and use the resolver’s superseded checkpoint only to revalidate earlier handles. Reopen evidence through Memory. Keep summaries, excerpts, secrets and provider state out of checkpoints.
- Count the complete request including cached input and tool descriptions. Reserve output and observation space. Replace changed sections and discard provider history on reset.
- Force two compactions, a smaller window, failed and competing writes, and a cold restart. Check steering, paired results, approvals, uncertain effects, verified artifacts and live limits. Confirm revoked or forgotten text disappears from both model and worker input. Reconcile through Goals before retry.
