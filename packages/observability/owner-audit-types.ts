import type { SQL, TransactionSQL } from "bun";
import type { Resource } from "../billing";

export const OWNER_AUDIT_SCHEMA = "mirla.owner.audit.v1" as const;

export type OwnerAuditCredential =
	| { readonly kind: "session"; readonly sessionId: string }
	| { readonly kind: "link"; readonly linkId: string };

export interface OwnerAuditReader {
	readonly personId: string;
	readonly credential: OwnerAuditCredential;
}

export interface OwnerAuditScope {
	readonly personId: string;
	readonly workspaceId?: string;
	readonly goalId?: string;
}

export interface OwnerAuditRangeInput {
	readonly start: Date | string;
	readonly end: Date | string;
}

export interface NormalizedTimeRange {
	readonly start: string;
	readonly end: string;
	readonly startMs: number;
	readonly endMs: number;
	readonly boundary: "half_open";
}

export type DecisionReceiptKind =
	| "quiet_check"
	| "change"
	| "action_denied"
	| "action_waiting"
	| "delivery"
	| "charge"
	| "hold"
	| "delegation"
	| "unknown";

export type DecisionReceiptStatus =
	| "accepted"
	| "attempted"
	| "denied"
	| "waiting"
	| "pending"
	| "silent"
	| "withheld"
	| "failed"
	| "unknown";

export interface DecisionReceiptRecord {
	readonly receiptId: string;
	readonly personId: string;
	readonly workspaceId: string | null;
	readonly goalId: string | null;
	readonly agentId: string | null;
	readonly operationId: string | null;
	readonly batchId: string | null;
	readonly revisionId: string | null;
	readonly sourceId: string | null;
	readonly occurredAt: string | null;
	readonly kind: DecisionReceiptKind;
	readonly status: DecisionReceiptStatus;
	readonly capability: string | null;
	readonly reasonCode: string | null;
	readonly evidenceRef: string | null;
	readonly resource: Resource | null;
	readonly reportedUnits: number | null;
	readonly deliveryOutcome: string | null;
	readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface IntervalGapWindow {
	readonly start: string;
	readonly end: string;
	readonly reason: string;
}

export interface SourceIntervalCoverage {
	readonly sourceId: string;
	readonly coveredStart: string | null;
	readonly coveredEnd: string | null;
	readonly complete: boolean;
	readonly deleted?: boolean;
	readonly missingIntervals?: readonly IntervalGapWindow[];
	readonly retentionReason?: string;
}

export interface DecisionReceiptQuery {
	readonly personId: string;
	readonly workspaceId?: string;
	readonly goalId?: string;
	readonly start: Date;
	readonly end: Date;
}

export interface DecisionReceiptBatch {
	readonly receipts: readonly DecisionReceiptRecord[];
	readonly coverage: readonly SourceIntervalCoverage[];
}

export interface DecisionReceiptAdapter {
	readonly sourceId: string;
	read(query: Readonly<DecisionReceiptQuery>): Promise<DecisionReceiptBatch>;
}

export interface LocalTraceSourceConfig {
	readonly dir: string;
	readonly sourceId?: string;
	readonly coveredStart?: Date | string;
	readonly coveredEnd?: Date | string;
	readonly missingIntervals?: readonly IntervalGapWindow[];
}

export type ReaderAuthorizeHook = (
	tx: TransactionSQL,
	reader: Readonly<OwnerAuditReader>,
	scope: Readonly<OwnerAuditScope>,
) => Promise<boolean>;

export interface OwnerAuditOptions {
	readonly db: SQL;
	readonly reader: OwnerAuditReader;
	readonly scope: OwnerAuditScope;
	readonly range: OwnerAuditRangeInput;
	readonly traceSource?: LocalTraceSourceConfig;
	readonly decisionAdapter?: DecisionReceiptAdapter;
	readonly clock?: () => Date;
	readonly authorizeReader?: ReaderAuthorizeHook;
}

export type CountStatus =
	"verified_zero" | "verified_nonzero" | "partial_unknown" | "unknown";

export type ClaimVerification =
	| "verified"
	| "pending_proof"
	| "mismatched"
	| "conflicting"
	| "duplicate"
	| "missing_interval"
	| "deleted_source"
	| "unverified";

export type ProvenanceSourceKind =
	"postgres_table" | "local_trace_log" | "decision_adapter" | "replay_audit";

export interface ProvenanceRef {
	readonly sourceKind: ProvenanceSourceKind;
	readonly sourceId: string;
	readonly recordId: string;
	readonly digest: string | null;
	readonly observedAt: string | null;
	readonly verification: ClaimVerification;
}

export type RetentionGapKind =
	| "missing_interval"
	| "deleted_source"
	| "tombstoned_replay"
	| "unavailable_source"
	| "incomplete_history"
	| "untimestamped_records"
	| "corrupt_records"
	| "adapter_error";

export interface RetentionGap {
	readonly id: string;
	readonly kind: RetentionGapKind;
	readonly sourceKind: ProvenanceSourceKind;
	readonly sourceId: string;
	readonly start: string | null;
	readonly end: string | null;
	readonly affectedCount: number | null;
	readonly reason: string;
}

export type DiscrepancyKind =
	| "duplicate_collapsed"
	| "duplicate_conflict"
	| "cross_owner_rejected"
	| "claim_mismatch"
	| "missing_proof"
	| "unbacked_delivery"
	| "unbacked_charge"
	| "deleted_source_reference"
	| "missing_interval_record";

export interface AuditDiscrepancy {
	readonly id: string;
	readonly kind: DiscrepancyKind;
	readonly sourceId: string;
	readonly recordId: string;
	readonly expected: string | null;
	readonly observed: string | null;
	readonly detail: string;
}

export interface QuantifiedCount {
	readonly verified: number;
	readonly unknown: number;
	readonly status: CountStatus;
}

export interface QuietCheckEntry {
	readonly id: string;
	readonly kind:
		| "discovery_quiet"
		| "delivery_silent"
		| "trace_quiet"
		| "decision_quiet";
	readonly disposition: "silence" | "pending" | "unknown";
	readonly occurredAt: string | null;
	readonly workspaceId: string | null;
	readonly goalId: string | null;
	readonly agentId: string | null;
	readonly operationId: string | null;
	readonly sourceId: string | null;
	readonly reasonCode: string | null;
	readonly verification: ClaimVerification;
	readonly provenance: ProvenanceRef;
}

export interface ChangeEntry {
	readonly id: string;
	readonly kind:
		| "workspace_staged"
		| "workspace_published"
		| "source_change"
		| "memory_record"
		| "memory_disclosure"
		| "goal_revision"
		| "artifact_version"
		| "skill_version"
		| "decision_change";
	readonly status:
		| "attempted"
		| "accepted"
		| "withdrawn"
		| "conflicted"
		| "deleted";
	readonly occurredAt: string | null;
	readonly workspaceId: string | null;
	readonly goalId: string | null;
	readonly agentId: string | null;
	readonly targetId: string;
	readonly digest: string | null;
	readonly sourceDeleted: boolean;
	readonly verification: ClaimVerification;
	readonly provenance: ProvenanceRef;
}

export interface DeniedActionEntry {
	readonly id: string;
	readonly kind:
		| "delivery_denied"
		| "replay_denied"
		| "delegation_declined"
		| "policy_denied"
		| "decision_denied";
	readonly occurredAt: string | null;
	readonly workspaceId: string | null;
	readonly goalId: string | null;
	readonly agentId: string | null;
	readonly operationId: string | null;
	readonly capability: string | null;
	readonly reasonCode: string;
	readonly verification: ClaimVerification;
	readonly provenance: ProvenanceRef;
}

export interface WaitingActionEntry {
	readonly id: string;
	readonly kind:
		| "owner_decision"
		| "task_waiting"
		| "delivery_pending"
		| "discovery_pending"
		| "approval_requested"
		| "delegation_open"
		| "peer_question_open"
		| "decision_waiting";
	readonly disposition: "pending";
	readonly occurredAt: string | null;
	readonly dueAt: string | null;
	readonly workspaceId: string | null;
	readonly goalId: string | null;
	readonly agentId: string | null;
	readonly operationId: string | null;
	readonly reasonCode: string | null;
	readonly verification: ClaimVerification;
	readonly provenance: ProvenanceRef;
}

export interface AgentActivityEntry {
	readonly agentId: string;
	readonly name: string;
	readonly role: "primary" | "teammate" | "unknown";
	readonly state: "active" | "paused" | "retired" | "unknown";
	readonly initiative: boolean | null;
	readonly tasksCount: number;
	readonly delegationsSent: number;
	readonly delegationsReceived: number;
	readonly findingsPublished: number;
	readonly peerQuestionsOpen: number;
	readonly quietChecksCount: number;
	readonly acceptedDeliveriesCount: number;
	readonly deniedActionsCount: number;
	readonly settledChargesByResource: Readonly<
		Partial<Record<Resource, number>>
	>;
	readonly heldUnitsByResource: Readonly<Partial<Record<Resource, number>>>;
	readonly provenance: ProvenanceRef;
}

export interface ChargeEntry {
	readonly operationId: string;
	readonly parentOperationId: string | null;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly agentId: string | null;
	readonly resource: Resource;
	readonly state:
		| "pool"
		| "closed"
		| "reserved"
		| "started"
		| "pending"
		| "settled"
		| "cancelled";
	readonly classification:
		| "accepted_settled"
		| "attempted_cancelled"
		| "pending_hold"
		| "pool_closed"
		| "unknown_cost";
	readonly maximum: number;
	readonly spent: number | null;
	readonly held: number;
	readonly allocated: number;
	readonly released: number;
	readonly invalid: boolean;
	readonly evidencePresent: boolean | null;
	readonly recordedAt: string | null;
	readonly verification: ClaimVerification;
	readonly provenance: ProvenanceRef;
}

export interface ResourceChargeSummary {
	readonly resource: Resource;
	readonly attemptedCount: number;
	readonly acceptedSettledCount: number;
	readonly cancelledCount: number;
	readonly pendingHoldCount: number;
	readonly unknownCostCount: number;
	readonly invalidCount: number;
	readonly settledUnits: number;
	readonly heldUnits: number;
	readonly releasedUnits: number;
	readonly spendStatus: CountStatus;
}

export interface HoldEntry {
	readonly id: string;
	readonly kind:
		| "billing_hold"
		| "billing_invalid_block"
		| "goal_cancellation"
		| "task_lease"
		| "unresolved_effect";
	readonly workspaceId: string | null;
	readonly goalId: string | null;
	readonly agentId: string | null;
	readonly operationId: string | null;
	readonly resource: Resource | null;
	readonly heldUnits: number | null;
	readonly expiresAt: string | null;
	readonly recordedAt: string | null;
	readonly verification: ClaimVerification;
	readonly provenance: ProvenanceRef;
}

export interface DeliveryEntry {
	readonly id: string;
	readonly operationId: string;
	readonly workspaceId: string | null;
	readonly goalId: string | null;
	readonly agentId: string | null;
	readonly channel: string | null;
	readonly linkId: string | null;
	readonly outcome: string;
	readonly classification:
		| "accepted_delivery"
		| "attempted_blocked"
		| "pending"
		| "silence"
		| "unverified_claim";
	readonly recordedAt: string | null;
	readonly evidenceRef: string | null;
	readonly proofReopened: boolean;
	readonly replyReceivedAt: string | null;
	readonly verification: ClaimVerification;
	readonly provenance: ProvenanceRef;
}

export interface RedactionReport {
	readonly rawContentExcluded: true;
	readonly fieldsRedacted: number;
	readonly categories: readonly string[];
}

export interface OwnerAuditSummary {
	readonly topology: "solo" | "team" | "unknown";
	readonly readOnlyVerified: true;
	readonly noInferenceOrDelivery: true;
	readonly quietChecks: {
		readonly verifiedSilence: QuantifiedCount;
		readonly pendingChecks: number;
	};
	readonly changes: {
		readonly attempted: QuantifiedCount;
		readonly accepted: QuantifiedCount;
		readonly deletedOrWithdrawn: number;
	};
	readonly deniedActions: QuantifiedCount;
	readonly waitingActions: {
		readonly pending: QuantifiedCount;
		readonly silenceDistinctFromPending: true;
	};
	readonly agents: {
		readonly total: number;
		readonly primaryCount: number;
		readonly teammateCount: number;
	};
	readonly charges: {
		readonly status: CountStatus;
		readonly byResource: Readonly<
			Partial<Record<Resource, ResourceChargeSummary>>
		>;
		readonly unknownOperations: number;
		readonly invalidOperations: number;
	};
	readonly holds: {
		readonly activeCount: QuantifiedCount;
		readonly heldUnitsByResource: Readonly<Partial<Record<Resource, number>>>;
	};
	readonly deliveries: {
		readonly attempted: QuantifiedCount;
		readonly acceptedActual: QuantifiedCount;
		readonly blockedOrDenied: number;
		readonly pending: number;
		readonly explicitSilence: number;
		readonly unverifiedClaimsRejected: number;
	};
	readonly provenance: {
		readonly sourcesChecked: number;
		readonly sourcesUnavailable: number;
		readonly claimsVerified: number;
		readonly claimsPendingProof: number;
		readonly claimsUnverifiedOrMismatched: number;
		readonly duplicatesCollapsed: number;
		readonly discrepanciesCount: number;
	};
	readonly retentionGapsCount: number;
	readonly completeness: "complete" | "incomplete_with_gaps";
}

export interface OwnerAuditExport {
	readonly schema: typeof OWNER_AUDIT_SCHEMA;
	readonly auditId: string;
	readonly generatedAt: string;
	readonly owner: {
		readonly personId: string;
		readonly credentialKind: OwnerAuditCredential["kind"];
	};
	readonly scope: {
		readonly personId: string;
		readonly workspaceId: string | null;
		readonly goalId: string | null;
	};
	readonly range: NormalizedTimeRange;
	readonly summary: OwnerAuditSummary;
	readonly records: {
		readonly quietChecks: readonly QuietCheckEntry[];
		readonly changes: readonly ChangeEntry[];
		readonly deniedActions: readonly DeniedActionEntry[];
		readonly waitingActions: readonly WaitingActionEntry[];
		readonly agents: readonly AgentActivityEntry[];
		readonly charges: readonly ChargeEntry[];
		readonly holds: readonly HoldEntry[];
		readonly deliveries: readonly DeliveryEntry[];
	};
	readonly provenance: {
		readonly sources: readonly {
			readonly sourceKind: ProvenanceSourceKind;
			readonly sourceId: string;
			readonly status: "available" | "unavailable" | "deleted" | "partial";
			readonly recordCount: number;
		}[];
		readonly discrepancies: readonly AuditDiscrepancy[];
	};
	readonly retentionGaps: readonly RetentionGap[];
	readonly redaction: RedactionReport;
	readonly digest: string;
}

export type OwnerAuditResult =
	| { readonly ok: true; readonly audit: OwnerAuditExport }
	| {
			readonly ok: false;
			readonly status: "denied" | "invalid_request";
			readonly reason: string;
	  };

export interface VerificationDifference {
	readonly field: string;
	readonly exported: unknown;
	readonly recomputed: unknown;
}

export type OwnerAuditVerificationResult =
	| {
			readonly ok: true;
			readonly status: "verified" | "pending_gaps";
			readonly recomputedDigest: string;
			readonly retentionGapsCount: number;
			readonly discrepanciesCount: number;
	  }
	| {
			readonly ok: false;
			readonly status: "denied" | "mismatch" | "invalid_export";
			readonly reason: string;
			readonly differences: readonly VerificationDifference[];
	  };
