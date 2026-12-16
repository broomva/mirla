# PA-11 and PA-12 usage and evaluation replay

Apply billing migration 002 and then migration 006. Import from this directory in trusted server code. Keep SQL clients, replay keys, grants and audit access outside worker contexts.

## Receipts

Use Billing to reserve each resource before dispatch. Keep the same operation ID for retries of one charge and dispatch only when Billing.start succeeds. Attach one immutable observation per receipt with Usage.attach. Use distinct reservations for independently chargeable attempts. An identical attachment is idempotent. A conflicting observation or principal is rejected. Observation failure never authorizes a retry of an effect. Settle and reconcile through Billing.

Usage.report reads the current ledger for an authorized person, workspace and goal across revisions, optionally filtered by workerId and slice. The unfiltered report includes receipts missing traces. Each row gives the requested and originally reserved maximum, current held, allocated, spent and released units. Started and pending charges remain unknown until verified. Keep resources separate and count current holds and spend once, excluding allocations to children. Remaining wall time comes from the supplied deadline and database clock. Runtime consumption is a separate resource.

Supply opaque identifiers and version labels from trusted registries. Never use user content, secrets or URLs as labels or billing keys. Use a shared triggerId for correlated resources. On the input token receipt, record disjoint uncached, cache read and cache written token counts. All three occupy the window. Compare version, evidence and cost rows per evaluation slice. A null evidenceId signals missing proof. Independent graders determine outcomes and promotion eligibility.

## Protected storage

Give ordinary telemetry readers no access to the protected_replay schema. Use a dedicated service role, protect audit history from modification and supply an external random 32-byte key. The application must authenticate actors and implement the authorization callback using current grants for the exact action, actor, scope, operation and evaluation purpose. Return false for denial. Use the transaction to lock grants against concurrent revocation. Enforce consent and the permitted retention deadline on capture using the fourth callback argument. Capture also requires enabling the store and explicitly passing true for consent on that call. Exclude credentials before capture.

Store one ordered conversation on a traced operation. Replay and export return sensitive plaintext only after access auditing commits. Do not log their results. Access decisions, including denied reads, are recorded in protected_replay.audit. Unsupported purposes are denied and recorded as `invalid_purpose` without retaining the submitted label. Database or policy exceptions abort access. Deletion clears ciphertext and nonce, retaining the audit and a tombstone. Expired records are unreadable immediately. Schedule purgeExpired to clear them. Backups, key lifecycle and already exported copies require separate retention controls.

Run bun test packages/observability with MIRLA_TEST_SOCKET pointing to the disposable PostgreSQL socket used by CI. Fixtures exercise accounting and replay boundaries only. They do not run models, dispatch tools, validate retrieval freshness, recover a live goal or establish sealed transfer quality.
