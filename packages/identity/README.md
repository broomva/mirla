# PA-01 and PA-02

Apply `migrations/001_identity.sql` once to an empty PostgreSQL schema. It includes the core Better Auth tables. Use the same pool for `createAuth` and `createIdentity`. Supply a stable server secret and trusted base URL. A trusted provisioning service owns verified account enrollment, workspace policy, membership, initial goal grants and source associations. Consent defaults to off. Never expose database access or these constructors to a worker.

- Pass the original request headers or a channel envelope to the server. The injected verifier must authenticate the envelope, bind the audience and subject, and enforce freshness. Linking additionally requires a verified web session and a unique proof bound to that person. The database consumes successful link proofs even across unlinking. Transport event deduplication is separate.
- Use `personal` and `inspect` for settings. Changes require the observed revision. Goal inspection returns stored goal settings in `settings` and the intersection with personal policy, workspace policy and role in `effective`. Use `settings` for edits and `recheck` for authorization. Revocation is terminal. Editors and owners may change their own goal settings. Viewers may inspect but receive no work, notification or initiative permission.
- `admit` issues a server-side execution reference. Its presence alone authorizes no effect. Call `recheck` before execution, publication and delivery. Deny on error or null, and require the relevant decision to be true. Autonomous work requires both initiative and work. Source reads require work and the exact requested source ID on the execution. Keep references out of model input. Session loss or unlinking invalidates dependent executions.
- Rechecks are point-in-time decisions. The effect owner must coordinate final authorization with commit, handle cancellation and deduplicate effects. This package does not deliver messages, run jobs or store provider credentials.

## Local evidence

Use a disposable PostgreSQL cluster with a private Unix socket, database `postgres` and synthetic role `synthetic` able to create schemas. Set `MIRLA_TEST_SOCKET` to the absolute socket directory and run `bun test packages/identity`. Without that variable the integration suite skips. Each case creates and drops its own schema.

A1 covers account and tenant isolation, reconstructed services, role changes and proof replay. A6 covers consent and stale executions. A20 covers source isolation. A22 covers deadline changes and cancellation across two origins. Tests mark synthetic emails verified in SQL and use a synthetic channel verifier. They do not exercise live verification, file visibility, worker isolation, scheduling or delivery.
