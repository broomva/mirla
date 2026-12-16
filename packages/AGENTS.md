# Package boundaries

Use the [root commands](../AGENTS.md). Follow imports from a changed contract to callers, migrations and colocated tests. Declare direct workspace edges in the consuming manifest. Keep domain adapters outside the runtime.

| Invariant                  | Owner and useful failure case                                                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authority is current       | [Identity](identity/README.md) and [broker](capabilities/broker/README.md). Revoke during a read and check that no stale data escapes.                                                        |
| Work resumes once          | [Runtime](runtime/README.md), [goals](commitments/goals/index.ts) and [events](commitments/events/index.ts). Replace a lease and verify event order, no stale commit and no duplicate effect. |
| Charges reconcile          | [Billing](billing/README.md) and [usage](observability/README.md). Lose a receipt after dispatch and retain the hold until reconciliation. Keep raw capture off by default.                   |
| Private state stays scoped | [Workspace](workspace/README.md) and [memory](memory/README.md). Check version conflicts, revocation and stale retrieval after erasure.                                                       |
| Execution stays isolated   | [Sandbox](sandbox/README.md). Use a preloaded immutable image. Test staged exports and rebuild without network access.                                                                        |

From the root run `bun run check packages/commitments` or substitute the affected path. Include [API consumers](../apps/AGENTS.md) when changing shared contracts. Exercise migrations on a disposable database. Use controlled clocks and synthetic identities for retries and deadlines.
