# Usage and replay

Follow the [receipt contract](README.md) from [usage recording](index.ts) to [billing](../billing/AGENTS.md). Keep replay keys server-side and raw capture off by default. Keep audit access separate from worker access.

For opt-in local worker wide events, follow [evlog wide events](README.md#opt-in-evlog-wide-events) in [evlog.ts](evlog.ts). Emit allowlisted metadata only, keep network drains disallowed, mark unobserved cache/usage/evidence as unknown and ensure sink failures never alter worker outcomes or billing charges.

Use synthetic receipts in the [replay tests](index.test.ts) and [evlog tests](evlog.test.ts). Deliver a receipt twice, then change its usage under the same identifier. Check both the recorded charge and the conflict outcome. Inject a failing sink, hostile credential strings and missing evidence to verify zero leakage and unchanged billing. Reconfigure the host logger between writes and verify neither sink sees the other’s events. A stalled write retains its slot in the [bounded telemetry limit](trace-limit.ts) until settlement.

From the [repository root](../../AGENTS.md) run `bun run check packages/observability`.

For the [offline web telemetry contract](README.md#offline-web-telemetry), run `bun run check:fast packages/observability/web-telemetry.test.ts`. Verify that a synthetic invite token disappears from serialized output and that disabled undeclared fields, decoded control characters and image paths such as `/api/t.gif/1` are rejected. Keep `pixels: []` valid on a first-party policy. Keep browser collection disabled.

For [private owner audits](README.md#private-owner-audits), run `bun run check packages/observability/owner-audit*.test.ts`. Change the actor on a delivery claim while retaining its operation ID. The reopened destination stays authoritative and the conflicting summary must lose complete status. Wire live decision provenance into `readOwnerAudit` via `createDecisionProvenanceAdapter` in [owner-audit-provenance.ts](owner-audit-provenance.ts), and verify end-to-end provenance mapping, conflict quarantine, redaction and mid-read revocation with `bun run check packages/observability/owner-audit-provenance.test.ts`.

Follow [decision provenance](README.md#decision-provenance) for host policy and broker receipts. Run `bun run check packages/observability/decision-provenance.test.ts packages/observability/decision-evidence.test.ts`. Reverse completion order, revoke a grant after approval and remove corroboration. Check operation attribution, scope isolation and pending evidence in the reopened report.
