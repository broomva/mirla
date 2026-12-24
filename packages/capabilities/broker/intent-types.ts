import { createHash } from "node:crypto";
import type { createIdentity, Execution } from "../../identity";

export type AuthorityChecker = Pick<
	ReturnType<typeof createIdentity>,
	"recheck"
>;

export type IntentOperation =
	"connector.read" | "package.fetch" | (string & {});

export interface OperationScope {
	readonly personId: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly agentId: string | null;
	readonly sourceId: string;
}

export interface RevisionBinding {
	readonly grantRevision: string;
	readonly mandateRevision: string;
	readonly policyRevision: string;
}

export type ProofOutcome = "completed" | "failed";

export interface OperationProof extends RevisionBinding {
	readonly authoritative: true;
	readonly outcome: ProofOutcome;
	readonly actualCost: number;
	readonly operationId: string;
	readonly destination: string;
	readonly scopeKey: string;
	readonly requestDigest: string;
	readonly externalReceiptId: string;
	readonly proofDigest: string;
}

export interface NotCommittedProof extends RevisionBinding {
	readonly authoritative: true;
	readonly sealedAbsent: true;
	readonly operationId: string;
	readonly destination: string;
	readonly scopeKey: string;
	readonly proofDigest: string;
}

export interface ProofVerifier {
	verifyCommitted(
		proof: OperationProof,
		intent: IntentRecordedEvent,
		scopeKey: string,
		operationId: string,
	): boolean;
	verifyNotCommitted(
		proof: NotCommittedProof,
		intent: IntentRecordedEvent,
		scopeKey: string,
		operationId: string,
	): boolean;
}

export interface IntentRecordedEvent extends RevisionBinding {
	readonly kind: "intent";
	readonly attemptId: string;
	readonly workerId: string;
	readonly executionId: string;
	readonly agentRevision: string | null;
	readonly operation: IntentOperation;
	readonly destination: string;
	readonly requestDigest: string;
	readonly maximumCost: number;
	readonly expiresAt: number;
	readonly reservationId: string;
}

export interface DeniedBeforeDispatchEvent extends RevisionBinding {
	readonly kind: "denied_before_dispatch";
	readonly workerId: string;
	readonly executionId: string;
	readonly agentRevision: string | null;
	readonly operation: IntentOperation;
	readonly destination: string;
	readonly requestDigest: string;
	readonly maximumCost: number;
	readonly reason:
		| "invalid_input"
		| "scope_mismatch"
		| "authority_denied"
		| "authority_expired"
		| "cancelled"
		| "budget_denied"
		| "budget_frozen"
		| "budget_invalid";
}

export interface AbortedBeforeInvokeEvent {
	readonly kind: "aborted_before_invoke";
	readonly attemptId: string;
	readonly workerId: string;
	readonly reservationId: string;
	readonly reason: "authority_revoked" | "authority_expired" | "cancelled";
}

export interface UnknownHoldEvent {
	readonly kind: "unknown_hold";
	readonly attemptId: string;
	readonly workerId: string;
	readonly reservationId: string;
	readonly source: "dispatch" | "lookup";
	readonly reason:
		| "adapter_error"
		| "adapter_ambiguous"
		| "unverified_acceptance"
		| "invalid_proof"
		| "revoked_during_dispatch"
		| "expired_during_dispatch"
		| "cancelled_during_dispatch"
		| "invalid_usage"
		| "lookup_unknown"
		| "lookup_error"
		| "missing_proof"
		| "settlement_failed"
		| "result_persistence_failed";
	readonly reportedCost: number | null;
}

export interface SettledEvent {
	readonly kind: "settled";
	readonly attemptId: string;
	readonly workerId: string;
	readonly reservationId: string;
	readonly resolution: "completed" | "not_committed" | "failed";
	readonly source: "dispatch" | "lookup";
	readonly externalReceiptId: string | null;
	readonly proofDigest: string;
	readonly actualCost: number;
	readonly releasedCost: number;
	readonly reason: string | null;
}

export interface BudgetConfiguredEvent {
	readonly kind: "budget_configured";
	readonly personId: string;
	readonly workspaceId: string;
	readonly ceiling: number;
	readonly unfreeze: boolean;
	readonly unfrozenReports: number;
}

export type IntentEvent =
	| BudgetConfiguredEvent
	| IntentRecordedEvent
	| DeniedBeforeDispatchEvent
	| AbortedBeforeInvokeEvent
	| UnknownHoldEvent
	| SettledEvent;

export interface IntentRecordEnvelope {
	readonly version: 1;
	readonly seq: number;
	readonly prevHash: string;
	readonly recordHash: string;
	readonly recordedAt: number;
	readonly scopeKey: string;
	readonly scope: OperationScope;
	readonly operationId: string;
	readonly event: IntentEvent;
}

export type ReplayedOperationStatus =
	| "denied_before_dispatch"
	| "aborted_before_invoke"
	| "intent_recorded"
	| "unknown_hold"
	| "settled_completed"
	| "settled_not_committed"
	| "settled_failed";

export interface ReplayedOperationState extends RevisionBinding {
	readonly status: ReplayedOperationStatus;
	readonly scope: OperationScope;
	readonly scopeKey: string;
	readonly operationId: string;
	readonly operation: IntentOperation;
	readonly destination: string;
	readonly requestDigest: string;
	readonly maximumCost: number;
	readonly expiresAt: number | null;
	readonly reservationId: string | null;
	readonly attemptId: string | null;
	readonly workerId: string;
	readonly executionId: string;
	readonly agentRevision: string | null;
	readonly intent: IntentRecordedEvent | null;
	readonly dispatched: boolean;
	readonly requiresReconciliation: boolean;
	readonly holdRetained: boolean;
	readonly settled: boolean;
	readonly externalReceiptId: string | null;
	readonly proofDigest: string | null;
	readonly actualCost: number | null;
	readonly releasedCost: number | null;
	readonly holdReason: string | null;
	readonly lookupAttempts: number;
	readonly firstSeq: number;
	readonly lastSeq: number;
	readonly recordCount: number;
}

export interface ReplaySummary {
	readonly totalRecords: number;
	readonly lastSeq: number;
	readonly lastHash: string;
	readonly operations: ReadonlyMap<string, ReplayedOperationState>;
	readonly pendingReconciliation: readonly ReplayedOperationState[];
	readonly unknownHolds: readonly ReplayedOperationState[];
	readonly settled: readonly ReplayedOperationState[];
}

export type IntentStoreErrorCode =
	| "storage_unavailable"
	| "corrupted_log"
	| "lock_timeout"
	| "invalid_record"
	| "conflict";

export class IntentStoreError extends Error {
	readonly code: IntentStoreErrorCode;

	constructor(code: IntentStoreErrorCode, message: string, cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "IntentStoreError";
		this.code = code;
	}
}

export interface BudgetEntry {
	readonly reservationId: string;
	readonly scopeKey: string;
	readonly operationId: string;
	readonly maximumCost: number;
	readonly state:
		| "reserved"
		| "unknown_hold"
		| "settled"
		| "released"
		| "invalid";
	readonly actualCost: number | null;
	readonly releasedCost: number;
	readonly externalReceiptId: string | null;
	readonly reason: string | null;
}

export interface BudgetSnapshot {
	readonly personId: string;
	readonly workspaceId: string;
	readonly ceiling: number;
	readonly spent: number;
	readonly held: number;
	readonly released: number;
	readonly available: number;
	readonly frozen: boolean;
	readonly invalidReports: number;
	readonly entries: Readonly<Record<string, BudgetEntry>>;
}

export interface ConfigureBudgetInput {
	readonly personId: string;
	readonly workspaceId: string;
	readonly ceiling: number;
	readonly unfreeze?: boolean;
}

export interface AdmitIntentInput extends RevisionBinding {
	readonly scope: OperationScope;
	readonly operationId: string;
	readonly attemptId: string;
	readonly workerId: string;
	readonly executionId: string;
	readonly agentRevision: string | null;
	readonly operation: IntentOperation;
	readonly destination: string;
	readonly requestDigest: string;
	readonly maximumCost: number;
	readonly expiresAt: number;
}

export type AdmitIntentResult =
	| {
			readonly kind: "admitted";
			readonly envelope: IntentRecordEnvelope;
			readonly reservationId: string;
			readonly state: ReplayedOperationState;
	  }
	| {
			readonly kind: "existing";
			readonly conflict: boolean;
			readonly existing: ReplayedOperationState;
	  }
	| {
			readonly kind: "cross_scope_conflict";
	  }
	| {
			readonly kind: "budget_denied";
			readonly reason:
				| "insufficient_budget"
				| "frozen"
				| "invalid_amount"
				| "account_missing";
	  };

export interface AbortBeforeInvokeInput {
	readonly scope: OperationScope;
	readonly operationId: string;
	readonly attemptId: string;
	readonly workerId: string;
	readonly reservationId: string;
	readonly reason: AbortedBeforeInvokeEvent["reason"];
}

export interface RecordUnknownHoldInput {
	readonly scope: OperationScope;
	readonly operationId: string;
	readonly attemptId: string;
	readonly workerId: string;
	readonly reservationId: string;
	readonly source: "dispatch" | "lookup";
	readonly reason: UnknownHoldEvent["reason"];
	readonly reportedCost?: number | null;
	readonly freezeAccount?: boolean;
}

export interface SettleOperationInput {
	readonly scope: OperationScope;
	readonly operationId: string;
	readonly attemptId: string;
	readonly workerId: string;
	readonly reservationId: string;
	readonly resolution: SettledEvent["resolution"];
	readonly source: "dispatch" | "lookup";
	readonly externalReceiptId: string | null;
	readonly proofDigest: string;
	readonly actualCost: number;
	readonly reason: string | null;
}

export type SettleOperationResult =
	| {
			readonly kind: "settled";
			readonly envelope: IntentRecordEnvelope;
			readonly state: ReplayedOperationState;
	  }
	| {
			readonly kind: "already_settled";
			readonly state: ReplayedOperationState;
	  };

export interface VerifyDispatchActiveInput {
	readonly scope: OperationScope;
	readonly operationId: string;
	readonly attemptId: string;
	readonly reservationId: string;
}

export type VerifyDispatchActiveResult =
	| { readonly active: true }
	| {
			readonly active: false;
			readonly reason: "already_settled" | "lease_expired" | "not_active";
			readonly state: ReplayedOperationState | null;
	  };

export type ClaimReconciliationResult =
	| { readonly kind: "not_found" }
	| {
			readonly kind: "already_settled";
			readonly state: ReplayedOperationState;
	  }
	| {
			readonly kind: "no_dispatch";
			readonly state: ReplayedOperationState;
	  }
	| {
			readonly kind: "in_flight";
			readonly state: ReplayedOperationState;
	  }
	| {
			readonly kind: "ready";
			readonly state: ReplayedOperationState;
	  };

export type AbortBeforeInvokeResult =
	| {
			readonly kind: "aborted";
			readonly state: ReplayedOperationState;
	  }
	| {
			readonly kind: "already_settled";
			readonly state: ReplayedOperationState;
	  };

export type RecordUnknownHoldResult =
	| {
			readonly kind: "held";
			readonly state: ReplayedOperationState;
	  }
	| {
			readonly kind: "already_settled";
			readonly state: ReplayedOperationState;
	  };

export interface IntentStore {
	configureBudget(input: ConfigureBudgetInput): Promise<BudgetSnapshot>;
	budgetSnapshot(
		personId: string,
		workspaceId: string,
	): Promise<BudgetSnapshot | null>;
	replay(): Promise<ReplaySummary>;
	verifyCoherence(): Promise<ReplaySummary>;
	exportNdjson(): Promise<string>;
	get(
		scope: OperationScope,
		operationId: string,
	): Promise<ReplayedOperationState | null>;
	admitIntent(input: AdmitIntentInput): Promise<AdmitIntentResult>;
	verifyDispatchActive(
		input: VerifyDispatchActiveInput,
	): Promise<VerifyDispatchActiveResult>;
	claimReconciliation(
		scope: OperationScope,
		operationId: string,
	): Promise<ClaimReconciliationResult>;
	releaseDispatchLease(input: {
		readonly scope: OperationScope;
		readonly operationId: string;
		readonly attemptId: string;
	}): Promise<void>;
	abortBeforeInvoke(
		input: AbortBeforeInvokeInput,
	): Promise<AbortBeforeInvokeResult>;
	recordUnknownHold(
		input: RecordUnknownHoldInput,
	): Promise<RecordUnknownHoldResult>;
	settleOperation(input: SettleOperationInput): Promise<SettleOperationResult>;
	close(): void;
}

export interface AdapterInvokeContext extends RevisionBinding {
	readonly scope: OperationScope;
	readonly scopeKey: string;
	readonly operationId: string;
	readonly attemptId: string;
	readonly operation: IntentOperation;
	readonly destination: string;
	readonly requestDigest: string;
	readonly maximumCost: number;
	readonly signal: AbortSignal;
}

export interface AdapterOutcome {
	readonly status: "completed" | "accepted_unverified" | "failed" | "ambiguous";
	readonly externalReceiptId?: string;
	readonly actualCost?: number;
	readonly proof?: OperationProof;
	readonly reason?: string;
}

export interface OperationAdapter {
	invoke(context: AdapterInvokeContext): Promise<AdapterOutcome>;
}

export type AuthoritativeLookupResult =
	| {
			readonly status: "committed";
			readonly actualCost: number;
			readonly proof: OperationProof;
	  }
	| {
			readonly status: "not_committed";
			readonly actualCost: 0;
			readonly proof: NotCommittedProof;
	  }
	| {
			readonly status: "failed";
			readonly actualCost: number;
			readonly proof: OperationProof;
			readonly reason: string;
	  }
	| {
			readonly status: "unknown";
			readonly reason: string;
	  }
	| null;

export interface AuthoritativeLookup {
	lookup(
		input: RevisionBinding & {
			readonly scope: OperationScope;
			readonly scopeKey: string;
			readonly operationId: string;
			readonly operation: IntentOperation;
			readonly destination: string;
			readonly requestDigest: string;
			readonly signal: AbortSignal;
		},
	): Promise<AuthoritativeLookupResult>;
}

export interface IntentTraceEvent {
	readonly stage:
		| "dispatch_denied"
		| "intent_recorded"
		| "aborted_before_invoke"
		| "unknown_hold"
		| "settled"
		| "duplicate_blocked"
		| "storage_failed";
	readonly scopeKey: string;
	readonly operationId: string;
	readonly status: string;
	readonly recordedAt: number;
}

export interface IntentTracingOptions {
	readonly enabled: boolean;
	readonly emit?: (event: Readonly<IntentTraceEvent>) => void;
}

export interface DispatchInput {
	readonly execution: Execution;
	readonly scope: OperationScope;
	readonly operationId: string;
	readonly workerId: string;
	readonly mandateRevision: string;
	readonly policyRevision: string;
	readonly operation: IntentOperation;
	readonly destination: string;
	readonly requestDigest: string;
	readonly maximumCost: number;
	readonly expiresAt: number;
	readonly signal?: AbortSignal;
	readonly adapter: OperationAdapter;
}

export interface DispatchResult {
	readonly status:
		| "completed"
		| "denied"
		| "conflict"
		| "duplicate_blocked"
		| "already_settled"
		| "unknown_hold"
		| "settled_failed"
		| "storage_failed";
	readonly scopeKey: string;
	readonly operationId: string;
	readonly invoked: boolean;
	readonly holdRetained: boolean;
	readonly externalReceiptId: string | null;
	readonly actualCost: number | null;
	readonly reason: string | null;
	readonly state: ReplayedOperationState | null;
}

export interface ReconcileInput {
	readonly scope: OperationScope;
	readonly operationId: string;
	readonly workerId: string;
	readonly signal?: AbortSignal;
}

export interface ReconcileResult {
	readonly status:
		| "not_found"
		| "already_settled"
		| "in_flight"
		| "settled_completed"
		| "settled_not_committed"
		| "settled_failed"
		| "unknown_hold"
		| "no_dispatch"
		| "storage_failed";
	readonly scopeKey: string;
	readonly operationId: string;
	readonly holdRetained: boolean;
	readonly externalReceiptId: string | null;
	readonly actualCost: number | null;
	readonly reason: string | null;
	readonly state: ReplayedOperationState | null;
}

export interface IntentBrokerOptions {
	readonly store: IntentStore;
	readonly identity: AuthorityChecker;
	readonly lookup: AuthoritativeLookup;
	readonly proofVerifier?: ProofVerifier;
	readonly tracing?: IntentTracingOptions;
	readonly now?: () => number;
}

export interface IntentBroker {
	dispatch(input: DispatchInput): Promise<DispatchResult>;
	reconcile(input: ReconcileInput): Promise<ReconcileResult>;
	reconcilePending(input: {
		readonly scope: OperationScope;
		readonly workerId: string;
		readonly signal?: AbortSignal;
	}): Promise<readonly ReconcileResult[]>;
	inspect(
		scope: OperationScope,
		operationId: string,
	): Promise<ReplayedOperationState | null>;
	replay(): Promise<ReplaySummary>;
	budgetSnapshot(
		personId: string,
		workspaceId: string,
	): Promise<BudgetSnapshot | null>;
}

export function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

export function validateScope(scope: OperationScope): boolean {
	if (scope === null || typeof scope !== "object" || Array.isArray(scope)) {
		return false;
	}
	return (
		isNonEmptyString(scope.personId) &&
		isNonEmptyString(scope.workspaceId) &&
		isNonEmptyString(scope.goalId) &&
		isNonEmptyString(scope.sourceId) &&
		(scope.agentId === null || isNonEmptyString(scope.agentId))
	);
}

export function operationScopeFromExecution(
	execution: Execution,
): OperationScope | null {
	if (
		execution === null ||
		typeof execution !== "object" ||
		Array.isArray(execution)
	) {
		return null;
	}
	if (!isNonEmptyString(execution.sourceId)) return null;
	const scope: OperationScope = Object.freeze({
		personId: execution.personId,
		workspaceId: execution.workspaceId,
		goalId: execution.goalId,
		agentId: execution.agentId ?? null,
		sourceId: execution.sourceId,
	});
	return validateScope(scope) ? scope : null;
}

export function executionMatchesScope(
	execution: Execution,
	scope: OperationScope,
): boolean {
	if (
		!validateScope(scope) ||
		execution === null ||
		typeof execution !== "object" ||
		Array.isArray(execution)
	) {
		return false;
	}
	const executionAgentId = execution.agentId ?? null;
	return (
		isNonEmptyString(execution.executionId) &&
		isNonEmptyString(execution.grantRevision) &&
		execution.personId === scope.personId &&
		execution.workspaceId === scope.workspaceId &&
		execution.goalId === scope.goalId &&
		execution.sourceId === scope.sourceId &&
		executionAgentId === scope.agentId
	);
}

export function scopeKeyFor(scope: OperationScope): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				scope.personId,
				scope.workspaceId,
				scope.goalId,
				scope.agentId,
				scope.sourceId,
			]),
		)
		.digest("hex");
}

export function accountKeyFor(personId: string, workspaceId: string): string {
	return JSON.stringify([personId, workspaceId]);
}

// Identity survives changes to executor, source and mandate within an owner
// workspace. The narrower scopeKey still gates visibility and later events.
export function durableKeyFor(
	scope: OperationScope,
	operationId: string,
): string {
	return JSON.stringify([scope.personId, scope.workspaceId, operationId]);
}

export function operationKeyFor(scopeKey: string, operationId: string): string {
	return `${scopeKey}:${operationId}`;
}

export function computeRequestDigest(input: {
	readonly operation: IntentOperation;
	readonly destination: string;
	readonly payloadDigest?: string;
}): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				input.operation,
				input.destination,
				input.payloadDigest ?? "",
			]),
		)
		.digest("hex");
}
