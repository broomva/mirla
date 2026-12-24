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

## Opt-in evlog wide events

[evlog.ts](evlog.ts) uses `evlog` 2.40.1 for local worker events (`mirla.worker.trace.v1`). At integration, 2.41.0 was younger than the seven-day release threshold. Set `enabled: true` on `Host.observability` to opt in. The default emits nothing.

Read `model.usage.status` before using the reported amount. A known zero is a measurement. Unknown usage remains unresolved and a missing event provides no measurement. Mirla constructs the event from allowlisted fields with a fixed local environment. Run `bun run check packages/observability apps/worker/observability.test.ts` to check emitted usage, child output on sink failures and ledger parity.

### Bun and direct Gateway usage

Create an isolated local sink in Bun with `createLocalTraceSink` and pass it on `Host.observability` for `createWorker` or `runBranch`:

```ts
import { createLocalTraceSink } from "@mirla/observability";

const gatewayTelemetry = new Map<
	string,
	{
		provider: string;
		modelVersion: string;
		cache?: { uncached: number; read: number; written: number };
	}
>();

const observability = createLocalTraceSink({
	enabled: true,
	service: "mirla-worker",
	provider: "synthetic-gateway",
	sink: { kind: "fs", dir: "/tmp/mirla-traces", maxFiles: 7 },
	readModelTelemetry: (operationId) => gatewayTelemetry.get(operationId),
});
```

- Mirla calls `evlog/fs` directly for local reads and writes. It never initializes or emits through the process-wide logger. Other host drains and configuration stay separate. `createLocalTraceSink` and `readLocalTraces` reject URL-like directory paths (`http:`, `https:`, `://`, etc.).
- Direct Gateway model wrappers keep `EveModel.stream` returning only `{ decision, actual }`. Record optional allowlisted metadata (`provider`, `modelVersion`, and disjoint non-negative integer `cache: { uncached, read, written }` counts) per opaque `dispatch.id` and expose it through `readModelTelemetry(operationId)`. Never attach prompts, responses, headers, gateway URLs or API keys. Unsupplied or invalid telemetry stays marked `"unknown"`.
- Operational wide events supplement but never replace `Billing` ledger receipts or `Usage.attach`.

### Allowlisted fields

Every emitted wide event is rebuilt through `sanitizeWorkerTrace`, discarding unknown keys, free-form strings, URLs, paths containing `..` or `//`, and common credential prefixes (`sk-`, `ghp_`, `eyJ`, etc.).

| Field           | Contents                                                                                                                                                                                                                                                         | Unknown / missing marker                              |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `schema`        | `"mirla.worker.trace.v1"`                                                                                                                                                                                                                                        | Fixed constant                                        |
| `operation`     | Opaque turn ID (`turn-<uuid>`)                                                                                                                                                                                                                                   | `"unknown"`                                           |
| `trigger`       | `mode` (`request`/`wake`/`defer`/`branch`), `turnTrigger`, allowlisted `claimReason`, `gapsCount`                                                                                                                                                                | `"unknown"` / `0`                                     |
| `lineage`       | Opaque `turnId`, `taskId`, `parentTaskId`, `executionId`, `sourceId`, `agentId`, `agentRevision`, `personId`, `workspaceId`, `goalId`, `grantRevision`, `revision`, `fence`, `operationIds`, `parentOperations`, `childTaskIds`                                  | `null` / `"unknown"` / `[]`                           |
| `context`       | `status` (`observed`/`unknown`), counts (`eventsCount`, `evidenceCount`, `artifactsCount`, `questionsCount`, `recentCount`, `capabilitiesCount`, `effortLevelsCount`), `resource`, `spent`, `held`, `unknown`, `remaining`                                       | `status: "unknown"`, `null` counts                    |
| `decision`      | `status` (`call`/`answer`/`yield`/`effort`/`malformed`/`error`/`aborted`/`none`/`unknown`), `outcome`, `malformedCount`, per-step allowlisted `steps`, `policy` counts and verdicts                                                                              | `"unknown"` / `"none"`                                |
| `model`         | Opaque `profile`, `provider`, `effortLevel`, `inferences`, `chunks` (count only), `usage` (`status`, `reportedActual`, `maximum`, `unknownOperations`)                                                                                                           | `"unknown"`, `reportedActual: null`                   |
| `timing`        | `startedAt` (ISO), `durationMs`, `firstTokenMs`, `modelDurationMs`, `toolDurationMs`, `lookupDurationMs`, `deadlineRemainingMs`, `leaseRemainingMs`                                                                                                              | `null` when unobserved                                |
| `cache`         | `status` (`known`/`unknown`), disjoint integer `uncached`, `read`, `written`                                                                                                                                                                                     | `status: "unknown"`, `null` counts                    |
| `retries`       | `attemptCount`, `modelRetries`, `recovery`, `pendingOperationId`, `lookupCount`, `retryReason`, `lookups` (`verified`/`missing_evidence`/`error`)                                                                                                                | `"none"`, `null`                                      |
| `tools`         | `callCount`, `deliveryCount`, bounded `calls` (`operationId`, allowlisted `name`, `kind`, `status`, `durationMs`, `maximum`, `actual`, `guardPassed`, `evidencePresent`, `artifactPresent`, `checkDiscrepancy`)                                                  | `actual: null`, `guardPassed: "unknown"`              |
| `effects`       | `ledgerReadStatus` (`verified`/`skipped`/`unavailable`), counts (`attempted`, `verified`, `undispatched`, `deferred`, `pendingUnknown`, `cancelled`, `invalid`, `unreconciled`, `missingEvidence`), per-operation `operations` comparing attempt vs ledger state | `effectStatus: "pending_unknown"` or `"unreconciled"` |
| `errorCategory` | Allowlisted failure class (`none`, `credential_expired`, `execution_denied`, `delegation_denied`, `roster_denied`, `invalid_commitment`, `aborted`, `stale_lease`, `unknown_error`)                                                                              | `"none"`                                              |

### Local inspection

Cache totals are known only when every inference supplied complete counts. An interrupted stream or a missing measurement leaves the turn’s cache totals unknown. Cancellation before dispatch needs no usage proof.

Reopen persisted local NDJSON files with `readLocalTraces` and compare every traced operation against PostgreSQL `billing_usage` and `commitment_effect` (or `usage_traces` in standalone observability databases) with `reconcileTracesWithLedger`:

```ts
import {
	readLocalTraces,
	reconcileTracesWithLedger,
} from "@mirla/observability";

const traces = await readLocalTraces({ dir: "/tmp/mirla-traces" });
const report = await reconcileTracesWithLedger(db, principal, traces);
```

Reconciliation filters a shared directory by person, workspace and goal before matching operation IDs. `report` separates `matched` operations, `missingInLedger`, `missingInTraces`, `unknownUsage` (started, pending, null spend or missing evidence), and `mismatches` without mutating billing state.

### Opt-in failure and retention

A local write waits up to 100 ms. A worker waits up to 200 ms for the whole trace, including ledger inspection. [Each stage](trace-limit.ts) admits up to 16 outstanding operations per process, including timed-out work. The same cap applies separately to failure hooks. Excess work drops without queuing or retrying. A late write may still land. Rejections are handled even after timeout. Local write failures, timeouts and capacity drops count once in `sink.failures()`. A skipped worker trace may leave no sink record. Use the billing ledger for actual charges and holds.

Recovery supersedes incomplete observations regardless of file order. Conflicting charges or terminal results remain mismatches. Verified, deferred and undispatched operations require settled evidence. Undispatched operations also require zero spend. Invalid traces and cancelled reservations with claimed usage always flag a mismatch. Missing evidence stays unknown.

Use trusted, nonblocking local callbacks only. A timer cannot preempt synchronous code or cancel arbitrary in-process work. Run the coexistence and saturation tests in [evlog.test.ts](evlog.test.ts) to check both logger directions and late rejection.

- **Retention:** Local `fs` sinks write compact NDJSON (`.jsonl`) files with rotation controlled by `maxFiles` (default `7`) and `maxSizePerFile` (default `10 MiB`), and `memory` sinks enforce a FIFO `maxEvents` cap (default `500`). Explicit file rotation limits must be positive integers. Invalid limits count as a sink failure and write nothing. Point `dir` at an ignored or disposable local directory. Operational traces store allowlisted metadata only and remain separate from `protected_replay` encrypted conversation retention.

## Offline web telemetry

[The projector](web-telemetry.ts) is a pure PA-12 contract for synthetic tests. Pass reviewed route templates and event kinds to `createWebTelemetryProjector`. Only static application routes and placeholders belong in that allowlist. A literal user handle or token in the policy would become part of the output. Use `firstPartyOrigin` to restrict absolute URLs. Unknown policy fields and route options fail validation.

Call `project` before any recording. Discard a null result. A recognized route contributes only the template, never its parameter values, query or fragment. A valid referrer contributes its origin, which still identifies a site. The event may also contain a validated UTC timestamp. Omit unrecognized fields and never fall back to the raw input. Omit `pixels` or set it to an empty array. Undeclared fields such as `pixelUrl` and `scripts` fail validation even when disabled or empty. Endpoints and target URLs must be first-party. Decoded path segments cannot contain control characters or end in a recognized image extension, even before another segment.

Run `bun run check:fast packages/observability/web-telemetry.test.ts` to replay synthetic handles, invites, forwarding tokens and malformed URLs, inspect serialized output and verify zero network calls. This module installs no browser instrumentation or transport. Browser integration and collection remain pending.

## Private owner audits

Use [readOwnerAudit](owner-audit.ts) with the current reader, owner scope and a half-open time range. The reader must retain access at inspection time. Use a trusted local trace directory and a scoped decision adapter. Treat the resulting summary and JSON as private. Use `exportOwnerAuditJson` for deterministic serialization and `verifyOwnerAuditExport` to compare with reopened records. A digest alone cannot verify the claims.

Keep solo and team results separate. Inspect missing intervals, deleted sources, unsettled costs and discrepancies before interpreting quiet periods. An accepted operation needs matching destination evidence. A receipt cannot establish human attention. The [synthetic tests](owner-audit.test.ts) exercise the read-only interface with disposable PostgreSQL and fixture decision records. They leave live collection and product integration pending.
