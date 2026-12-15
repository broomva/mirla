# PA-11 billing

Apply `migrations/002_billing.sql` once and construct `Billing` with a Bun PostgreSQL client. Keep the client and all ledger methods behind trusted server code. The caller verifies identity, current grants, limits, resource bounds and reconciliation evidence. Only authorized administrators should call `setLimit`. Inspection returns aggregate balances for both accounts and receipts for the specified goal across revisions.

Use nonblank identifiers of at most 768 UTF-8 bytes each. This keeps the combined person, workspace and goal key indexable for cancellation on standard PostgreSQL pages.

Each reservation covers one resource. Configure both ceilings in the same integer units, using one accounting currency for monetary amounts. For work with several costs, obtain every required reservation before dispatch. The ledger provides atomicity per reservation. It has no automatic period reset.

1. Supply a globally unique stable operation ID per resource. The requested maximum is reserved in full or denied. A replay returns the current receipt.
2. Call `start` and dispatch only on `true`. Enforce the maximum at execution. After a lost acknowledgement check the destination by operation ID. A started operation remains fully held.
3. Pass exactly `{ resource, actual }` to `settle`. Use `null` for an unknown actual. Use `reconcile` with verified integer usage to clear a pending charge or invalid report. A conflicting report on a settled receipt blocks spending until its recorded amount is confirmed. There is no automatic correction of finalized spend.
4. Use `pool: true` for a non-executable parent allocation. Children use its ID as `parentId` with the same principal and resource. Unused shares return to the open pool. Closing it releases unallocated units and preserves existing child commitments. Cancellation closes pools, releases queued work and retains in-flight holds for reconciliation.

`maximum` is the original request and reservation. Current units split into `held`, `allocated` to children, `spent` and `released`. Account totals count child spend and holds once. An invalid report freezes new reservations and dispatch across both affected accounts, including other resources.

## Local evidence

Use a disposable PostgreSQL cluster bound to loopback with the synthetic role `billing` allowed to create databases. Set `BILLING_TEST_PORT` to its port and run `bun test packages/billing`. Tests create and drop a unique database. Without the port the suite skips.

A7 covers worker loss, retries, concurrent ceilings and invalid usage. A21 covers competing children. A26 covers inspection, cancellation and restored capacity. Goal recovery, delivery, lease enforcement, connector revocation and autonomous scheduling require separate runtime tests.
