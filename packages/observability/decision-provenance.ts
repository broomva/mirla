import { createHash, randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { readFsLogs, writeToFs } from "evlog/fs";
import { isResource, type Receipt, type Resource } from "../billing";
import {
	brokerFact,
	brokerFacts,
	proofJoin,
	reconcileEvidence,
} from "./decision-evidence";
import {
	type ClaimReason,
	type PolicyVerdict,
	readLocalTraces,
	requireLocalDirectory,
	type TriggerMode,
	type TurnTrigger,
	type WorkerWideEvent,
} from "./evlog";
import { traceLimit } from "./trace-limit";

export const DECISION_PROVENANCE_SCHEMA =
	"mirla.decision.provenance.v1" as const;
export const DECISION_RECEIPT_SCHEMA = "mirla.decision.receipt.v1" as const;
export const DECISION_AUDIT_EXAMPLE_VERSION = "1.0.0" as const;

export type DecisionOutcome =
	| "allow"
	| "deny"
	| "pending_approval"
	| "refusal"
	| "stale_approval_after_revocation"
	| "unknown";

export type DecisionSurface =
	| "worker_policy"
	| "capability_broker"
	| "owner_decision"
	| "peer_delegation"
	| "delivery_gate"
	| "unknown";

export type DecisionReasonCode =
	| "policy_allowed"
	| "policy_denied"
	| "approval_required"
	| "approval_granted"
	| "approval_refused"
	| "approval_dismissed"
	| "approval_stale_grant_rotated"
	| "approval_stale_policy_rotated"
	| "approval_stale_revoked"
	| "approval_missing_binding"
	| "capability_not_granted"
	| "narrower_peer_scope_denied"
	| "narrower_peer_capability_allowed"
	| "narrower_peer_delegation_declined"
	| "authority_revoked"
	| "authority_paused"
	| "authority_expired"
	| "scope_mismatch"
	| "budget_unavailable"
	| "broker_completed"
	| "broker_denied"
	| "broker_expired"
	| "broker_revoked"
	| "broker_failed"
	| "delivery_accepted"
	| "delivery_denied"
	| "delivery_quiet"
	| "delivery_window"
	| "delivery_duplicate"
	| "delivery_stale"
	| "unknown_reason";

export type ApprovalStatus =
	| "not_required"
	| "pending"
	| "approved"
	| "refused"
	| "stale_after_revocation"
	| "unknown";

export type ApproverKind =
	"owner" | "workspace_admin" | "delegated_approver" | "unknown";

export type ActorRole =
	"primary" | "peer" | "temp_worker" | "owner" | "unknown";

export type BrokerReceiptOutcome =
	"completed" | "denied" | "expired" | "revoked" | "failed";

export type ObservedEffectStatus =
	"verified" | "none" | "pending" | "failed" | "unknown";

export type CostStatus = "known" | "held" | "unknown";

export type ProofStatus = "verified" | "pending" | "conflict";

export type DecisionUnknownField =
	| "trigger_unknown"
	| "actor_unknown"
	| "policy_revision_unknown"
	| "grant_revision_unknown"
	| "current_grant_revision_unknown"
	| "approver_unverified"
	| "approval_binding_missing"
	| "cost_unverified"
	| "effect_receipt_missing"
	| "worker_trace_missing"
	| "decision_receipt_missing"
	| "database_unconnected"
	| "broker_receipt_missing";

export interface DecisionScope {
	personId: string;
	workspaceId: string;
	goalId: string;
}

export interface DecisionTriggerRef {
	mode: TriggerMode;
	turnTrigger: TurnTrigger;
	claimReason: ClaimReason;
	triggerId: string | null;
	causeOperationId: string | null;
}

export interface DecisionActorRef {
	executionId: string | null;
	agentId: string | null;
	agentRevision: string | null;
	rootAgentId: string | null;
	role: ActorRole;
	narrowerThanRoot: boolean | null;
	taskId: string | null;
	parentTaskId: string | null;
	fence: string | null;
	sourceId: string | null;
}

export interface DecisionAuthorityVersions {
	policyId: string | null;
	policyRevision: string | null;
	grantRevision: string | null;
	goalRevision: number | null;
	taskRevision: number | null;
	rosterRevision: string | null;
	// Reserved in v1. A broker handle must never enter a receipt.
	brokerHandleId: null;
}

export interface DecisionApprovalRecord {
	// A pending explicit claim may be disproved on reopen, never promoted.
	reportedApproved?: true;
	// Preserve the rejection without retaining an unverified approver.
	bindingMissing?: true;
	required: boolean;
	status: ApprovalStatus;
	approvalId: string | null;
	approverId: string | null;
	approverKind: ApproverKind | null;
	approvedGrantRevision: string | null;
	approvedPolicyRevision: string | null;
	currentGrantRevision: string | null;
	revokedAfterApproval: boolean;
	// Approvals are never inferred from silence, retries or missing checks.
	inferred: false;
}

export interface DecisionCostRecord {
	status: CostStatus;
	resource: Resource | "unknown";
	operationId: string | null;
	reserved: number | null;
	spent: number | null;
	held: number | null;
	ledgerState: Receipt["state"] | "not_applicable" | "missing" | "unknown";
}

export interface DecisionEffectRecord {
	status: ObservedEffectStatus;
	capability: string;
	destinationRef: string | null;
	operationId: string | null;
	brokerReceiptId: string | null;
	brokerOutcome: BrokerReceiptOutcome | null;
	deliveryOutcome: string | null;
	commitmentEffectObserved: boolean | null;
	artifactRevision: string | null;
	sideEffectOccurred: boolean | null;
}

export interface DecisionReceipt {
	schema: typeof DECISION_RECEIPT_SCHEMA;
	decisionId: string;
	recordedAt: string;
	operationId: string | null;
	parentOperationId: string | null;
	surface: DecisionSurface;
	outcome: DecisionOutcome;
	reasonCode: DecisionReasonCode;
	scope: DecisionScope;
	trigger: DecisionTriggerRef;
	actor: DecisionActorRef;
	versions: DecisionAuthorityVersions;
	approval: DecisionApprovalRecord;
	cost: {
		resource: Resource | "unknown";
		metered: boolean;
		reportedSpent: number | null;
		reportedMaximum: number | null;
	};
	effect: {
		capability: string;
		destinationRef: string | null;
		brokerReceiptId: string | null;
		brokerOutcome: BrokerReceiptOutcome | null;
		deliveryOutcome: string | null;
		artifactRevision: string | null;
		adapterInvoked: boolean | null;
	};
}

export interface DecisionReceiptInput {
	decisionId?: string;
	recordedAt?: string;
	operationId?: string | null;
	parentOperationId?: string | null;
	surface?: DecisionSurface;
	outcome?: DecisionOutcome;
	reasonCode?: DecisionReasonCode;
	scope: Partial<DecisionScope>;
	trigger?: Partial<DecisionTriggerRef>;
	actor?: Partial<DecisionActorRef>;
	versions?: Partial<DecisionAuthorityVersions>;
	approval?: Partial<Omit<DecisionApprovalRecord, "inferred">> & {
		inferred?: boolean;
	};
	cost?: {
		resource?: Resource | "unknown";
		metered?: boolean;
		reportedSpent?: number | null;
		reportedMaximum?: number | null;
	};
	effect?: {
		capability?: string;
		destinationRef?: string | null;
		brokerReceiptId?: string | null;
		brokerOutcome?: BrokerReceiptOutcome | null;
		deliveryOutcome?: string | null;
		artifactRevision?: string | null;
		adapterInvoked?: boolean | null;
	};
}

export interface DecisionProvenanceRecord {
	schema: typeof DECISION_PROVENANCE_SCHEMA;
	decisionId: string;
	recordedAt: string | null;
	operationId: string | null;
	parentOperationId: string | null;
	surface: DecisionSurface;
	outcome: DecisionOutcome;
	reasonCode: DecisionReasonCode;
	scope: DecisionScope;
	trigger: DecisionTriggerRef;
	actor: DecisionActorRef;
	versions: DecisionAuthorityVersions;
	approval: DecisionApprovalRecord;
	cost: DecisionCostRecord;
	effect: DecisionEffectRecord;
	evidenceRefs: {
		workerTraceOperation: string | null;
		billingOperationId: string | null;
		usageTracePresent: boolean | null;
		brokerReceiptId: string | null;
		commitmentEffectId: string | null;
		workerReceiptId: string | null;
		deliveryReceiptId: string | null;
		ownerDecisionBatchId: string | null;
		peerQuestionId: string | null;
		agentEventId: string | null;
	};
	unknowns: DecisionUnknownField[];
	proofStatus: ProofStatus;
}

export interface DecisionProvenanceReport {
	schema: typeof DECISION_PROVENANCE_SCHEMA;
	scope: DecisionScope;
	reconstructedAt: string;
	records: DecisionProvenanceRecord[];
	summary: {
		total: number;
		byOutcome: Record<DecisionOutcome, number>;
		byProofStatus: Record<ProofStatus, number>;
		verifiedCount: number;
		pendingCount: number;
		conflictCount: number;
		unknownFieldsCount: number;
		totalSettledCost: number;
		totalHeldCost: number;
	};
	sourcesChecked: {
		decisionReceipts: number;
		workerTraces: number;
		databaseConnected: boolean;
		tablesQueried: string[];
	};
}

export interface DecisionReceiptFilter {
	scope?: DecisionScope;
	operationId?: string;
	decisionId?: string;
	agentId?: string;
	taskId?: string;
	outcome?: DecisionOutcome;
}

export type DecisionReceiptSinkTarget =
	| {
			kind: "fs";
			dir: string;
			maxFiles?: number;
			maxSizePerFile?: number;
	  }
	| {
			kind: "memory";
			maxEvents?: number;
	  }
	| {
			kind: "custom";
			write: (receipt: DecisionReceipt) => void | Promise<void>;
	  };

export interface DecisionReceiptSinkConfig {
	enabled: boolean;
	service?: string;
	sink: DecisionReceiptSinkTarget;
	onFailure?: () => void | Promise<void>;
}

export interface DecisionReceiptSink {
	readonly enabled: boolean;
	record(input: DecisionReceiptInput): Promise<DecisionReceipt | null>;
	read(filter?: DecisionReceiptFilter): Promise<DecisionReceipt[]>;
	failures(): number;
}

export interface DecisionProvenanceAuditExample {
	schema: typeof DECISION_PROVENANCE_SCHEMA;
	exampleVersion: typeof DECISION_AUDIT_EXAMPLE_VERSION;
	generatedFor: "audit_lane";
	synthetic: true;
	invariants: readonly string[];
	solo: {
		scope: DecisionScope;
		records: DecisionProvenanceRecord[];
	};
	team: {
		scope: DecisionScope;
		records: DecisionProvenanceRecord[];
	};
}

const SINGLE_OPAQUE_ID = /^(?=.{1,128}$)[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)?$/;
const GRANT_REVISION_CHAIN =
	/^(?=.{1,256}$)[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+){0,5}$/;
const SECRET_SEGMENT =
	/^(?:sk[-_]|pk_|rk_|whsec_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|aiza|akia|asia|xox[baprs]-|npm_|eyj|bearer$|token$|secret$|password$|apikey$|api_key$|-----begin)/i;
const SECRET_SUBSTRING =
	/(?:(?:^|[^a-z0-9])(?:sk[-_]|pk_|rk_|github_pat_|aiza|asia|xox[baprs]-|npm_)[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{8,}|whsec_[a-z0-9]{6,}|akia[0-9a-z]{8,}|eyj[a-z0-9_-]{8,}\.|bearer\s+|-----begin\s+|postgres(ql)?:\/\/|https?:\/\/|file:\/\/)/i;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const FORBIDDEN_PROVENANCE_KEYS = new Set([
	"brokerHandle",
	"broker_handle",
	"broker_handle_id",
	"reasoning",
	"chainOfThought",
	"chain_of_thought",
	"thoughts",
	"thought",
	"prompt",
	"systemPrompt",
	"rawInput",
	"raw_input",
	"toolInput",
	"tool_input",
	"messages",
	"secret",
	"token",
	"password",
	"authorization",
	"webhookKey",
	"webhook_key",
	"apiKey",
	"api_key",
	"questionText",
	"question_text",
	"rawEvidence",
	"raw_evidence",
	"artifactBody",
	"artifact_body",
]);

const decisionOutcomes = new Set<DecisionOutcome>([
	"allow",
	"deny",
	"pending_approval",
	"refusal",
	"stale_approval_after_revocation",
	"unknown",
]);

const decisionSurfaces = new Set<DecisionSurface>([
	"worker_policy",
	"capability_broker",
	"owner_decision",
	"peer_delegation",
	"delivery_gate",
	"unknown",
]);

const decisionReasonCodes = new Set<DecisionReasonCode>([
	"policy_allowed",
	"policy_denied",
	"approval_required",
	"approval_granted",
	"approval_refused",
	"approval_dismissed",
	"approval_stale_grant_rotated",
	"approval_stale_policy_rotated",
	"approval_stale_revoked",
	"approval_missing_binding",
	"capability_not_granted",
	"narrower_peer_scope_denied",
	"narrower_peer_capability_allowed",
	"narrower_peer_delegation_declined",
	"authority_revoked",
	"authority_paused",
	"authority_expired",
	"scope_mismatch",
	"budget_unavailable",
	"broker_completed",
	"broker_denied",
	"broker_expired",
	"broker_revoked",
	"broker_failed",
	"delivery_accepted",
	"delivery_denied",
	"delivery_quiet",
	"delivery_window",
	"delivery_duplicate",
	"delivery_stale",
	"unknown_reason",
]);

const approvalStatuses = new Set<ApprovalStatus>([
	"not_required",
	"pending",
	"approved",
	"refused",
	"stale_after_revocation",
	"unknown",
]);

const approverKinds = new Set<ApproverKind>([
	"owner",
	"workspace_admin",
	"delegated_approver",
	"unknown",
]);

const actorRoles = new Set<ActorRole>([
	"primary",
	"peer",
	"temp_worker",
	"owner",
	"unknown",
]);

const brokerOutcomes = new Set<BrokerReceiptOutcome>([
	"completed",
	"denied",
	"expired",
	"revoked",
	"failed",
]);

const triggerModes = new Set<TriggerMode>([
	"request",
	"wake",
	"defer",
	"branch",
	"unknown",
]);

const turnTriggers = new Set<TurnTrigger>([
	"request",
	"change",
	"idle",
	"none",
	"unknown",
]);

const claimReasons = new Set<ClaimReason>([
	"request",
	"change",
	"wake",
	"retry",
	"recovery",
	"branch",
	"deferred",
	"unknown",
]);

const deliveryOutcomeAllowlist = new Set([
	"accepted",
	"rejected",
	"silent",
	"duplicate",
	"stale",
	"denied",
	"window",
	"quiet",
	"abandoned",
	"attention_pending",
	"limited",
]);

function pickEnum<T extends string>(
	allowed: ReadonlySet<T>,
	value: unknown,
	fallback: T,
): T {
	return typeof value === "string" && allowed.has(value as T)
		? (value as T)
		: fallback;
}

function nonNegativeInt(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null;
}

function positiveInt(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0
		? value
		: null;
}

function hasSecretPattern(value: string): boolean {
	if (SECRET_SUBSTRING.test(value)) return true;
	return value.split(/[\s/]+/).some((part) => SECRET_SEGMENT.test(part));
}

export function sanitizeDecisionOpaqueId(value: unknown): string | null {
	if (typeof value !== "string" || value === "unknown") return null;
	if (!SINGLE_OPAQUE_ID.test(value)) return null;
	if (value.includes("//") || value.includes("..")) return null;
	if (hasSecretPattern(value)) return null;
	return value;
}

// Mirla identity grant revisions chain up to five slash-separated UUIDs:
// person/workspace/member/goal[/source]. Keep strict opaque syntax without
// truncating legitimate multi-segment revisions.
export function sanitizeGrantRevision(value: unknown): string | null {
	if (typeof value !== "string" || value === "unknown") return null;
	if (!GRANT_REVISION_CHAIN.test(value)) return null;
	if (value.includes("//") || value.includes("..")) return null;
	if (hasSecretPattern(value)) return null;
	return value;
}

function sanitizeCapabilityLabel(value: unknown): string {
	const cleaned = sanitizeDecisionOpaqueId(value);
	return cleaned ?? "unknown";
}

function sanitizeTimestamp(value: unknown): string {
	if (typeof value === "string" && ISO_TIMESTAMP.test(value)) {
		const parsed = Date.parse(value);
		if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
	}
	return new Date().toISOString();
}

export function opaqueReferenceHash(prefix: string, raw: string): string {
	const safePrefix = sanitizeDecisionOpaqueId(prefix) ?? "ref";
	const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
	return `${safePrefix}_${digest}`;
}

export interface ApprovalBindingInput {
	reportedApproved?: true;
	// Preserve the rejection without retaining an unverified approver.
	bindingMissing?: true;
	required: boolean;
	status?: ApprovalStatus;
	approvalId?: string | null;
	approverId?: string | null;
	approverKind?: ApproverKind | null;
	approvedGrantRevision?: string | null;
	approvedPolicyRevision?: string | null;
	currentGrantRevision?: string | null;
	currentPolicyRevision?: string | null;
	revokedAfterApproval?: boolean;
	inferred?: boolean;
}

export interface ApprovalBindingResult {
	approval: DecisionApprovalRecord;
	outcomeOverride: DecisionOutcome | null;
	reasonOverride: DecisionReasonCode | null;
	unknowns: DecisionUnknownField[];
}

function partialApproval(approval: Partial<ApprovalBindingInput> | undefined) {
	return (
		!hasApprovalEvidence(approval) &&
		(approval?.approvalId != null ||
			approval?.approverId != null ||
			approval?.approverKind != null ||
			approval?.approvedGrantRevision != null ||
			approval?.approvedPolicyRevision != null)
	);
}

// Explicit approval evidence takes precedence over a missing or false flag.
function hasApprovalEvidence(
	approval: Partial<ApprovalBindingInput> | undefined,
) {
	return (
		approval?.required === true ||
		approval?.inferred === true ||
		approval?.reportedApproved === true ||
		approval?.bindingMissing === true ||
		approval?.revokedAfterApproval === true ||
		(approval?.status !== undefined &&
			approval.status !== "not_required" &&
			approval.status !== "unknown")
	);
}

// Enforce the non-negotiable approval invariants:
// 1. Approvals are never inferred (inferred is always false).
// 2. An approved state requires an explicit approvalId, verified approverId,
//    non-unknown approverKind, and an approvedGrantRevision matching the
//    current grant revision (and matching policy revision when supplied).
// 3. Any grant/policy rotation or revocation after approval becomes
//    stale_after_revocation and blocks execution.
export function verifyApprovalBinding(
	input: ApprovalBindingInput,
): ApprovalBindingResult {
	const required = hasApprovalEvidence(input);
	const unbound = input.inferred === true || input.bindingMissing === true;
	const approvalId = sanitizeDecisionOpaqueId(input.approvalId);
	const approverId = sanitizeDecisionOpaqueId(input.approverId);
	const approverKind =
		input.approverKind !== undefined && input.approverKind !== null
			? pickEnum(approverKinds, input.approverKind, "unknown")
			: null;
	const approvedGrantRevision = sanitizeGrantRevision(
		input.approvedGrantRevision,
	);
	const approvedPolicyRevision = sanitizeGrantRevision(
		input.approvedPolicyRevision,
	);
	const currentGrantRevision = sanitizeGrantRevision(
		input.currentGrantRevision,
	);
	const currentPolicyRevision = sanitizeGrantRevision(
		input.currentPolicyRevision,
	);
	const revokedAfterApproval = input.revokedAfterApproval === true;
	const requestedStatus = partialApproval(input)
		? "unknown"
		: pickEnum(
				approvalStatuses,
				input.status,
				required ? "pending" : "not_required",
			);
	const unknowns: DecisionUnknownField[] = [];
	if (requestedStatus === "unknown") unknowns.push("approver_unverified");

	if (
		!required &&
		(requestedStatus === "not_required" || requestedStatus === "unknown")
	) {
		return {
			approval: {
				required: false,
				status: requestedStatus,
				approvalId,
				approverId: null,
				approverKind: null,
				approvedGrantRevision: null,
				approvedPolicyRevision: null,
				currentGrantRevision,
				revokedAfterApproval: false,
				inferred: false,
			},
			outcomeOverride: null,
			reasonOverride: null,
			unknowns,
		};
	}

	// Detect explicit refusal before checking staleness.
	if (requestedStatus === "refused" && !unbound) {
		return {
			approval: {
				required: true,
				status: "refused",
				approvalId,
				approverId,
				approverKind,
				approvedGrantRevision,
				approvedPolicyRevision,
				currentGrantRevision,
				revokedAfterApproval: false,
				inferred: false,
			},
			outcomeOverride: "refusal",
			reasonOverride: "approval_refused",
			unknowns:
				approverId && approverKind && approverKind !== "unknown"
					? unknowns
					: ["approver_unverified"],
		};
	}

	const deferredClaim = input.reportedApproved === true || revokedAfterApproval;
	// Detect staleness / revocation after approval.
	const grantRotated =
		approvedGrantRevision !== null &&
		currentGrantRevision !== null &&
		approvedGrantRevision !== currentGrantRevision;
	const policyRotated =
		approvedPolicyRevision !== null &&
		currentPolicyRevision !== null &&
		approvedPolicyRevision !== currentPolicyRevision;

	if (
		(requestedStatus === "stale_after_revocation" ||
			requestedStatus === "approved" ||
			deferredClaim) &&
		!unbound &&
		approvalId &&
		approverId &&
		approverKind &&
		approverKind !== "unknown" &&
		approvedGrantRevision &&
		(requestedStatus === "stale_after_revocation" ||
			revokedAfterApproval ||
			grantRotated ||
			policyRotated)
	) {
		const reasonOverride: DecisionReasonCode = grantRotated
			? "approval_stale_grant_rotated"
			: policyRotated
				? "approval_stale_policy_rotated"
				: "approval_stale_revoked";
		return {
			approval: {
				required: true,
				status: "stale_after_revocation",
				approvalId,
				approverId,
				approverKind,
				approvedGrantRevision,
				approvedPolicyRevision,
				currentGrantRevision,
				revokedAfterApproval: true,
				inferred: false,
			},
			outcomeOverride: "stale_approval_after_revocation",
			reasonOverride,
			unknowns,
		};
	}

	if (
		unbound ||
		requestedStatus === "approved" ||
		requestedStatus === "stale_after_revocation" ||
		deferredClaim
	) {
		// Reject any attempted inferred or unbound approval.
		if (
			unbound ||
			!approvalId ||
			!approverId ||
			!approverKind ||
			approverKind === "unknown" ||
			!approvedGrantRevision ||
			!approvedPolicyRevision
		) {
			unknowns.push("approver_unverified", "approval_binding_missing");
			return {
				approval: {
					required: true,
					status: "pending",
					bindingMissing: true,
					approvalId,
					approverId: null,
					approverKind: null,
					approvedGrantRevision,
					approvedPolicyRevision,
					currentGrantRevision,
					revokedAfterApproval: false,
					inferred: false,
				},
				outcomeOverride: "pending_approval",
				reasonOverride: "approval_missing_binding",
				unknowns,
			};
		}
		if (deferredClaim || !currentGrantRevision || !currentPolicyRevision) {
			unknowns.push("approval_binding_missing");
			if (!currentGrantRevision)
				unknowns.push("current_grant_revision_unknown");
			return {
				approval: {
					required: true,
					status: "pending",
					approvalId,
					approverId,
					approverKind,
					approvedGrantRevision,
					approvedPolicyRevision,
					reportedApproved: true,
					currentGrantRevision,
					revokedAfterApproval: false,
					inferred: false,
				},
				outcomeOverride: "pending_approval",
				reasonOverride: "approval_missing_binding",
				unknowns,
			};
		}
		return {
			approval: {
				required: true,
				status: "approved",
				approvalId,
				approverId,
				approverKind,
				approvedGrantRevision,
				approvedPolicyRevision,
				currentGrantRevision,
				revokedAfterApproval: false,
				inferred: false,
			},
			outcomeOverride: null,
			reasonOverride: null,
			unknowns,
		};
	}

	return {
		approval: {
			required: true,
			status: requestedStatus === "unknown" ? "unknown" : "pending",
			approvalId,
			approverId: null,
			approverKind: null,
			approvedGrantRevision,
			approvedPolicyRevision,
			currentGrantRevision,
			revokedAfterApproval: false,
			inferred: false,
		},
		outcomeOverride: "pending_approval",
		reasonOverride: "approval_required",
		unknowns,
	};
}

function requireDecisionScope(
	scope: DecisionReceiptInput["scope"],
): DecisionScope {
	const personId = sanitizeDecisionOpaqueId(scope?.personId);
	const workspaceId = sanitizeDecisionOpaqueId(scope?.workspaceId);
	const goalId = sanitizeDecisionOpaqueId(scope?.goalId);
	if (
		!personId ||
		!workspaceId ||
		!goalId ||
		[personId, workspaceId, goalId].includes("unknown")
	)
		throw new Error("Invalid decision scope");
	return { personId, workspaceId, goalId };
}

function reopenReceipt(value: DecisionReceipt): DecisionReceipt | null {
	if (
		value?.schema !== DECISION_RECEIPT_SCHEMA ||
		!sanitizeDecisionOpaqueId(value.decisionId) ||
		typeof value.recordedAt !== "string" ||
		!ISO_TIMESTAMP.test(value.recordedAt) ||
		!Number.isFinite(Date.parse(value.recordedAt))
	)
		return null;
	try {
		return sanitizeDecisionReceipt(value);
	} catch {
		return null;
	}
}

function refusalReason(reason: DecisionReasonCode | undefined) {
	return reason === "approval_dismissed" ||
		reason === "narrower_peer_delegation_declined"
		? reason
		: "approval_refused";
}

// Either recorded revision can demonstrate rotation. A copied approval
// cannot override a different grant bound to this operation.
function grantForApproval(
	approval: DecisionReceiptInput["approval"],
	operationGrant: string | null,
) {
	const approved = sanitizeGrantRevision(approval?.approvedGrantRevision);
	const bound = sanitizeGrantRevision(operationGrant);
	if (approved && bound && approved !== bound) return bound;
	return approval?.currentGrantRevision ?? bound;
}

export function sanitizeDecisionReceipt(
	input: DecisionReceiptInput,
): DecisionReceipt {
	const scope = requireDecisionScope(input.scope);
	const versions: DecisionAuthorityVersions = {
		policyId: sanitizeDecisionOpaqueId(input.versions?.policyId),
		policyRevision: sanitizeGrantRevision(input.versions?.policyRevision),
		grantRevision: sanitizeGrantRevision(input.versions?.grantRevision),
		goalRevision: positiveInt(input.versions?.goalRevision),
		taskRevision: positiveInt(input.versions?.taskRevision),
		rosterRevision: sanitizeDecisionOpaqueId(input.versions?.rosterRevision),
		brokerHandleId: null,
	};

	const partial = partialApproval(input.approval);
	const approvalCheck = verifyApprovalBinding({
		required:
			input.approval?.required === true ||
			(input.outcome === "allow" &&
				(partial || input.approval?.status === "unknown")) ||
			input.outcome === "refusal" ||
			input.outcome === "stale_approval_after_revocation" ||
			input.outcome === "pending_approval",
		reportedApproved: input.approval?.reportedApproved,
		bindingMissing: input.approval?.bindingMissing,
		status: partial
			? "unknown"
			: (input.approval?.status ??
				(input.outcome === "unknown" && !hasApprovalEvidence(input.approval)
					? "unknown"
					: undefined)),
		approvalId: input.approval?.approvalId,
		approverId: input.approval?.approverId,
		approverKind: input.approval?.approverKind,
		approvedGrantRevision: input.approval?.approvedGrantRevision,
		approvedPolicyRevision: input.approval?.approvedPolicyRevision,
		currentGrantRevision: grantForApproval(
			input.approval,
			versions.grantRevision,
		),
		currentPolicyRevision: versions.policyRevision,
		revokedAfterApproval: input.approval?.revokedAfterApproval === true,
		inferred: input.approval?.inferred === true,
	});

	let outcome = pickEnum(decisionOutcomes, input.outcome, "unknown");
	let reasonCode = pickEnum(
		decisionReasonCodes,
		input.reasonCode,
		"unknown_reason",
	);

	// Approval binding verification overrides unsafe/stale outcomes.
	if (
		approvalCheck.outcomeOverride !== null &&
		outcome !== "unknown" &&
		(outcome !== "deny" ||
			approvalCheck.outcomeOverride === "stale_approval_after_revocation")
	) {
		const changed = outcome !== approvalCheck.outcomeOverride;
		outcome = approvalCheck.outcomeOverride;
		if (
			changed ||
			reasonCode === "policy_allowed" ||
			reasonCode === "delivery_accepted" ||
			reasonCode === "broker_completed" ||
			reasonCode === "narrower_peer_capability_allowed" ||
			reasonCode === "approval_granted" ||
			reasonCode === "unknown_reason" ||
			approvalCheck.reasonOverride === "approval_missing_binding" ||
			approvalCheck.reasonOverride?.startsWith("approval_stale_")
		) {
			reasonCode =
				outcome === "refusal"
					? refusalReason(reasonCode)
					: (approvalCheck.reasonOverride ?? reasonCode);
		}
	}

	const rawDeliveryOutcome = input.effect?.deliveryOutcome;
	const deliveryOutcome =
		typeof rawDeliveryOutcome === "string" &&
		deliveryOutcomeAllowlist.has(rawDeliveryOutcome)
			? rawDeliveryOutcome
			: null;

	return {
		schema: DECISION_RECEIPT_SCHEMA,
		decisionId:
			sanitizeDecisionOpaqueId(input.decisionId) ?? `dec_${randomUUID()}`,
		recordedAt: sanitizeTimestamp(input.recordedAt),
		operationId: sanitizeDecisionOpaqueId(input.operationId),
		parentOperationId: sanitizeDecisionOpaqueId(input.parentOperationId),
		surface: pickEnum(decisionSurfaces, input.surface, "unknown"),
		outcome,
		reasonCode,
		scope,
		trigger: {
			mode: pickEnum(triggerModes, input.trigger?.mode, "unknown"),
			turnTrigger: pickEnum(
				turnTriggers,
				input.trigger?.turnTrigger,
				"unknown",
			),
			claimReason: pickEnum(
				claimReasons,
				input.trigger?.claimReason,
				"unknown",
			),
			triggerId: sanitizeDecisionOpaqueId(input.trigger?.triggerId),
			causeOperationId: sanitizeDecisionOpaqueId(
				input.trigger?.causeOperationId,
			),
		},
		actor: {
			executionId: sanitizeDecisionOpaqueId(input.actor?.executionId),
			agentId: sanitizeDecisionOpaqueId(input.actor?.agentId),
			agentRevision: sanitizeDecisionOpaqueId(input.actor?.agentRevision),
			rootAgentId: sanitizeDecisionOpaqueId(input.actor?.rootAgentId),
			role: pickEnum(actorRoles, input.actor?.role, "unknown"),
			narrowerThanRoot:
				typeof input.actor?.narrowerThanRoot === "boolean"
					? input.actor.narrowerThanRoot
					: null,
			taskId: sanitizeDecisionOpaqueId(input.actor?.taskId),
			parentTaskId: sanitizeDecisionOpaqueId(input.actor?.parentTaskId),
			fence: sanitizeDecisionOpaqueId(input.actor?.fence),
			sourceId: sanitizeDecisionOpaqueId(input.actor?.sourceId),
		},
		versions,
		approval: approvalCheck.approval,
		cost: {
			resource: isResource(input.cost?.resource)
				? input.cost.resource
				: "unknown",
			metered: input.cost?.metered !== false,
			reportedSpent: nonNegativeInt(input.cost?.reportedSpent),
			reportedMaximum: nonNegativeInt(input.cost?.reportedMaximum),
		},
		effect: {
			capability: sanitizeCapabilityLabel(input.effect?.capability),
			destinationRef: sanitizeDecisionOpaqueId(input.effect?.destinationRef),
			brokerReceiptId: sanitizeDecisionOpaqueId(input.effect?.brokerReceiptId),
			brokerOutcome:
				input.effect?.brokerOutcome &&
				brokerOutcomes.has(input.effect.brokerOutcome)
					? input.effect.brokerOutcome
					: null,
			deliveryOutcome,
			artifactRevision: sanitizeDecisionOpaqueId(
				input.effect?.artifactRevision,
			),
			adapterInvoked:
				typeof input.effect?.adapterInvoked === "boolean"
					? input.effect.adapterInvoked
					: null,
		},
	};
}

function matchesScope(a: DecisionScope, b: DecisionScope): boolean {
	return (
		a.personId === b.personId &&
		a.workspaceId === b.workspaceId &&
		a.goalId === b.goalId
	);
}

function matchesReceiptFilter(
	receipt: DecisionReceipt,
	filter?: DecisionReceiptFilter,
): boolean {
	if (!filter) return true;
	if (filter.scope && !matchesScope(receipt.scope, filter.scope)) return false;
	if (
		filter.operationId !== undefined &&
		receipt.operationId !== filter.operationId
	)
		return false;
	if (
		filter.decisionId !== undefined &&
		receipt.decisionId !== filter.decisionId
	)
		return false;
	if (filter.agentId !== undefined && receipt.actor.agentId !== filter.agentId)
		return false;
	if (filter.taskId !== undefined && receipt.actor.taskId !== filter.taskId)
		return false;
	if (filter.outcome !== undefined && receipt.outcome !== filter.outcome)
		return false;
	return true;
}

export function createDecisionReceiptSink(
	config: DecisionReceiptSinkConfig,
): DecisionReceiptSink {
	const enabled = config.enabled === true;
	const service =
		sanitizeDecisionOpaqueId(config.service) ?? "mirla-decision-provenance";
	const maxEvents =
		config.sink.kind === "memory" ? (config.sink.maxEvents ?? 500) : 500;
	if (!positiveInt(maxEvents))
		throw new Error("Invalid decision receipt limit");
	const memoryBuffer: DecisionReceipt[] = [];
	const writeReceipt = traceLimit(200);
	let failureCount = 0;

	function recordFailure() {
		failureCount++;
		try {
			void Promise.resolve(config.onFailure?.()).catch(() => {});
		} catch {
			/* Sink failure reporting never throws into authorized work. */
		}
	}

	return {
		enabled,
		async record(input: DecisionReceiptInput): Promise<DecisionReceipt | null> {
			if (!enabled) return null;
			const result = await writeReceipt(async () => {
				const sanitized = sanitizeDecisionReceipt(input);
				if (config.sink.kind === "fs") {
					const dir = requireLocalDirectory(config.sink.dir);
					const { maxFiles = 7, maxSizePerFile = 10 * 1024 * 1024 } =
						config.sink;
					if (!positiveInt(maxFiles) || !positiveInt(maxSizePerFile)) {
						throw new Error(
							"Receipt rotation requires positive integer limits",
						);
					}
					await writeToFs(
						{
							...sanitized,
							timestamp: sanitized.recordedAt,
							level: "info",
							service,
							environment: "local",
						},
						{ dir, maxFiles, maxSizePerFile, pretty: false },
					);
				} else if (config.sink.kind === "memory") {
					memoryBuffer.push(structuredClone(sanitized));
					while (memoryBuffer.length > maxEvents) memoryBuffer.shift();
				} else if (config.sink.kind === "custom") {
					await config.sink.write(structuredClone(sanitized));
				} else {
					throw new Error("Unsupported decision receipt sink");
				}
				return sanitized;
			});
			if (!result) recordFailure();
			return result;
		},
		async read(filter?: DecisionReceiptFilter): Promise<DecisionReceipt[]> {
			if (!enabled) return [];
			if (config.sink.kind === "memory") {
				return structuredClone(
					memoryBuffer.filter((receipt) =>
						matchesReceiptFilter(receipt, filter),
					),
				);
			}
			if (config.sink.kind === "fs") {
				return await readDecisionReceipts({
					dir: config.sink.dir,
					...filter,
				});
			}
			return [];
		},
		failures(): number {
			return failureCount;
		},
	};
}

export async function readDecisionReceipts(
	options: DecisionReceiptFilter & { dir: string },
): Promise<DecisionReceipt[]> {
	const dir = requireLocalDirectory(options.dir);
	const raw = readFsLogs({ dir });
	const results: DecisionReceipt[] = [];
	for await (const entry of raw) {
		if (!entry || typeof entry !== "object") continue;
		const record = entry as Record<string, unknown>;
		if (record.schema !== DECISION_RECEIPT_SCHEMA) continue;
		const sanitized = reopenReceipt(record as unknown as DecisionReceipt);
		if (!sanitized) continue;
		if (matchesReceiptFilter(sanitized, options)) {
			results.push(sanitized);
		}
	}
	return results;
}

// ---------------------------------------------------------------------------
// Opt-in host hooks for capabilities and worker policy
// ---------------------------------------------------------------------------

export interface BrokerReceiptLike {
	id: string;
	operation: string | null;
	outcome: BrokerReceiptOutcome;
}

export interface ExecutionLike {
	executionId: string;
	personId: string;
	workspaceId: string;
	goalId: string;
	grantRevision: string;
	sourceId: string | null;
	agentId?: string;
	agentRevision?: string;
}

export interface BrokerDecisionBinding {
	operationId: string;
	parentOperationId?: string | null;
	execution: ExecutionLike;
	rootAgentId?: string | null;
	role?: ActorRole;
	narrowerThanRoot?: boolean | null;
	taskId?: string | null;
	parentTaskId?: string | null;
	fence?: string | null;
	policyId?: string | null;
	policyRevision?: string | null;
	goalRevision?: number | null;
	taskRevision?: number | null;
	rosterRevision?: string | null;

	capability?: string;
	destinationRef?: string | null;
	trigger?: Partial<DecisionTriggerRef>;
	approval?: Partial<Omit<DecisionApprovalRecord, "inferred">>;
	resource?: Resource | "unknown";
	metered?: boolean;
	reportedMaximum?: number | null;
}

// Connects packages/capabilities/broker receipt callbacks to the decision
// provenance sink without modifying the broker contract.
function hookScope({
	role,
	narrowerThanRoot,
}: Pick<BrokerDecisionBinding, "role" | "narrowerThanRoot">) {
	return {
		role: role ?? (narrowerThanRoot === true ? "peer" : "unknown"),
		narrowerThanRoot:
			narrowerThanRoot === undefined
				? role === "peer"
					? true
					: role === "primary"
						? false
						: null
				: narrowerThanRoot,
	};
}

export function createBrokerDecisionHook(sink: DecisionReceiptSink) {
	function mapBrokerOutcome(
		receipt: BrokerReceiptLike,
		binding?: BrokerDecisionBinding,
	): { outcome: DecisionOutcome; reasonCode: DecisionReasonCode } {
		if (!brokerOutcomes.has(receipt.outcome))
			return { outcome: "unknown", reasonCode: "unknown_reason" };
		const approvalRequired = hasApprovalEvidence(binding?.approval);
		if (approvalRequired && binding?.approval?.status === "refused")
			return { outcome: "refusal", reasonCode: "approval_refused" };
		if (
			approvalRequired &&
			binding?.approval?.reportedApproved !== true &&
			binding?.approval?.status !== "approved" &&
			binding?.approval?.status !== "stale_after_revocation"
		)
			return { outcome: "pending_approval", reasonCode: "approval_required" };
		const approvedRev = sanitizeGrantRevision(
			binding?.approval?.approvedGrantRevision,
		);
		const currentRev = sanitizeGrantRevision(binding?.execution.grantRevision);
		const revokedAfterApproval =
			approvalRequired &&
			(binding?.approval?.revokedAfterApproval === true ||
				receipt.outcome === "revoked" ||
				(approvedRev !== null &&
					currentRev !== null &&
					approvedRev !== currentRev));

		if (
			revokedAfterApproval &&
			(receipt.outcome === "denied" ||
				receipt.outcome === "revoked" ||
				receipt.outcome === "expired")
		) {
			return {
				outcome: "stale_approval_after_revocation",
				reasonCode:
					receipt.outcome === "revoked"
						? "approval_stale_revoked"
						: "approval_stale_grant_rotated",
			};
		}
		if (binding?.narrowerThanRoot === true && receipt.outcome === "denied") {
			return {
				outcome: "deny",
				reasonCode: "narrower_peer_scope_denied",
			};
		}
		switch (receipt.outcome) {
			case "completed":
				return {
					outcome: "allow",
					reasonCode:
						binding?.narrowerThanRoot === true
							? "narrower_peer_capability_allowed"
							: "broker_completed",
				};
			case "denied":
				return { outcome: "deny", reasonCode: "broker_denied" };
			case "expired":
				return { outcome: "deny", reasonCode: "broker_expired" };
			case "revoked":
				return { outcome: "deny", reasonCode: "broker_revoked" };
			case "failed":
				return { outcome: "allow", reasonCode: "broker_failed" };
		}
	}

	return {
		// Bind before dispatch and complete with that call's returned receipt.
		bind(context: BrokerDecisionBinding) {
			const binding = { ...structuredClone(context), ...hookScope(context) };
			let used = false;
			return async (
				receipt: Readonly<BrokerReceiptLike>,
				observed?: { adapterInvoked: boolean },
			): Promise<DecisionReceipt | null> => {
				if (used) return null;
				used = true;
				const mapped = mapBrokerOutcome(receipt, binding);
				const receiptId = sanitizeDecisionOpaqueId(receipt.id);
				const validDenial = receiptId !== null && receipt.outcome === "denied";
				const approval = binding?.approval
					? {
							...binding.approval,
							currentGrantRevision: grantForApproval(
								binding.approval,
								binding.execution.grantRevision,
							),
							revokedAfterApproval:
								binding.approval.revokedAfterApproval === true ||
								mapped.outcome === "stale_approval_after_revocation",
						}
					: undefined;

				return await sink.record({
					operationId: binding.operationId,
					parentOperationId: binding?.parentOperationId ?? null,
					surface: "capability_broker",
					outcome: mapped.outcome,
					reasonCode: mapped.reasonCode,
					scope: {
						personId: binding?.execution.personId,
						workspaceId: binding?.execution.workspaceId,
						goalId: binding?.execution.goalId,
					},
					trigger: binding?.trigger,
					actor: {
						executionId: binding?.execution.executionId,
						agentId: binding?.execution.agentId,
						agentRevision: binding?.execution.agentRevision,
						rootAgentId: binding?.rootAgentId,
						role: binding.role,
						narrowerThanRoot: binding.narrowerThanRoot,
						taskId: binding?.taskId,
						parentTaskId: binding?.parentTaskId,
						fence: binding?.fence,
						sourceId: binding?.execution.sourceId,
					},
					versions: {
						policyId: binding?.policyId,
						policyRevision: binding?.policyRevision,
						grantRevision: binding?.execution.grantRevision,
						goalRevision: binding?.goalRevision,
						taskRevision: binding?.taskRevision,
						rosterRevision: binding?.rosterRevision,
					},
					approval,
					cost: {
						resource: binding?.resource ?? "toolCalls",
						metered: binding.metered ?? !validDenial,
						reportedSpent: validDenial ? 0 : null,
						reportedMaximum: binding?.reportedMaximum ?? null,
					},
					effect: {
						capability:
							receipt.operation ?? binding?.capability ?? "broker.unknown",
						destinationRef: binding?.destinationRef ?? null,
						brokerReceiptId: receiptId,
						brokerOutcome: receipt.outcome,
						adapterInvoked: !receiptId
							? null
							: receipt.outcome === "completed"
								? true
								: receipt.outcome === "denied"
									? false
									: (observed?.adapterInvoked ?? null),
					},
				});
			};
		},
	};
}

export interface WorkerDecisionHookContext {
	execution: ExecutionLike;

	rootAgentId?: string | null;
	role?: ActorRole;
	narrowerThanRoot?: boolean | null;
	taskId?: string | null;
	parentTaskId?: string | null;
	fence?: string | null;
	goalRevision?: number | null;
	taskRevision?: number | null;
	rosterRevision?: string | null;
	policyId?: string | null;
	policyRevision?: string | null;
	trigger?: Partial<DecisionTriggerRef>;
	resource?: Resource | "unknown";
}

export interface WorkerPolicyCheckInput {
	operationId?: string | null;
	parentOperationId?: string | null;
	capability: string;
	destinationRef?: string | null;
	verdict: PolicyVerdict;
	reasonCode?: DecisionReasonCode;
	policyRevision?: string | null;
	approval?: Partial<Omit<DecisionApprovalRecord, "inferred">> & {
		inferred?: boolean;
	};
	metered?: boolean;
	reportedMaximum?: number | null;
	reportedSpent?: number | null;
	adapterInvoked?: boolean | null;
	artifactRevision?: string | null;
	deliveryOutcome?: string | null;
	surface?: DecisionSurface;
}

export interface WorkerRefusalInput {
	operationId?: string | null;
	parentOperationId?: string | null;
	capability: string;
	surface?: DecisionSurface;
	approvalId?: string | null;
	approverId?: string | null;
	approverKind?: ApproverKind | null;
	reasonCode?:
		| "approval_refused"
		| "approval_dismissed"
		| "narrower_peer_delegation_declined";
	policyRevision?: string | null;
	destinationRef?: string | null;
}

// Connects apps/worker runtime policy gates, approvals, refusals, and narrower
// peer boundaries to the decision provenance sink.
export function createWorkerDecisionHook(
	sink: DecisionReceiptSink,
	ctx: WorkerDecisionHookContext,
) {
	ctx = { ...structuredClone(ctx), ...hookScope(ctx) };
	const baseGrantRevision = ctx.execution.grantRevision;

	function mapVerdict(input: WorkerPolicyCheckInput): {
		outcome: DecisionOutcome;
		reasonCode: DecisionReasonCode;
		approval: DecisionReceiptInput["approval"];
	} {
		const currentPolicyRevision =
			input.policyRevision ?? ctx.policyRevision ?? null;
		const currentGrantRevision = grantForApproval(
			input.approval,
			baseGrantRevision,
		);

		if (
			input.approval &&
			(hasApprovalEvidence(input.approval) ||
				(input.verdict === "allow" && input.approval.status === "unknown")) &&
			(input.verdict === "allow" || input.verdict === "approval")
		) {
			const checked = verifyApprovalBinding({
				required: true,
				reportedApproved: input.approval.reportedApproved,
				bindingMissing: input.approval.bindingMissing,
				status: input.approval.status,
				approvalId: input.approval.approvalId,
				approverId: input.approval.approverId,
				approverKind: input.approval.approverKind,
				approvedGrantRevision: input.approval.approvedGrantRevision,
				approvedPolicyRevision: input.approval.approvedPolicyRevision,
				currentGrantRevision,
				currentPolicyRevision,
				revokedAfterApproval: input.approval.revokedAfterApproval === true,
				inferred: input.approval.inferred === true,
			});
			if (checked.outcomeOverride === "stale_approval_after_revocation") {
				return {
					outcome: "stale_approval_after_revocation",
					reasonCode: checked.reasonOverride ?? "approval_stale_grant_rotated",
					approval: checked.approval,
				};
			}
			if (checked.outcomeOverride === "refusal") {
				return {
					outcome: "refusal",
					reasonCode: refusalReason(input.reasonCode),
					approval: checked.approval,
				};
			}
			if (checked.approval.status !== "approved") {
				return {
					outcome: "pending_approval",
					reasonCode:
						checked.reasonOverride ?? input.reasonCode ?? "approval_required",
					approval: checked.approval,
				};
			}
			if (input.verdict === "allow") {
				return {
					outcome: "allow",
					reasonCode: input.reasonCode ?? "approval_granted",
					approval: checked.approval,
				};
			}
			// A prior approval is independent of the current policy verdict.
			return {
				outcome: "pending_approval",
				reasonCode: input.reasonCode ?? "approval_required",
				approval: checked.approval,
			};
		}

		if (input.verdict === "approval") {
			return {
				outcome: "pending_approval",
				reasonCode: input.reasonCode ?? "approval_required",
				approval: {
					required: true,
					status: "pending",
					approvalId: input.approval?.approvalId ?? null,
					approverId: null,
					approverKind: null,
					approvedGrantRevision: null,
					approvedPolicyRevision: null,
					currentGrantRevision,
					revokedAfterApproval: false,
				},
			};
		}
		if (input.verdict === "deny") {
			return {
				outcome: "deny",
				reasonCode:
					input.reasonCode ??
					(ctx.narrowerThanRoot
						? "narrower_peer_scope_denied"
						: "policy_denied"),
				approval: input.approval ?? {
					required: false,
					status: "not_required",
					currentGrantRevision,
					revokedAfterApproval: false,
				},
			};
		}
		if (input.verdict === "allow") {
			return {
				outcome: "allow",
				reasonCode:
					input.reasonCode ??
					(ctx.narrowerThanRoot
						? "narrower_peer_capability_allowed"
						: "policy_allowed"),
				approval: input.approval ?? {
					required: false,
					status: "not_required",
					currentGrantRevision,
					revokedAfterApproval: false,
				},
			};
		}
		return {
			outcome: "unknown",
			reasonCode: input.reasonCode ?? "unknown_reason",
			approval: input.approval ?? {
				required: false,
				status: "unknown",
				currentGrantRevision,
				revokedAfterApproval: false,
			},
		};
	}

	return {
		async recordPolicyDecision(
			input: WorkerPolicyCheckInput,
		): Promise<DecisionReceipt | null> {
			const mapped = mapVerdict(input);
			return await sink.record({
				operationId: input.operationId ?? null,
				parentOperationId: input.parentOperationId ?? null,
				surface:
					input.surface ??
					(ctx.narrowerThanRoot ? "peer_delegation" : "worker_policy"),
				outcome: mapped.outcome,
				reasonCode: mapped.reasonCode,
				scope: {
					personId: ctx.execution.personId,
					workspaceId: ctx.execution.workspaceId,
					goalId: ctx.execution.goalId,
				},
				trigger: ctx.trigger,
				actor: {
					executionId: ctx.execution.executionId,
					agentId: ctx.execution.agentId,
					agentRevision: ctx.execution.agentRevision,
					rootAgentId:
						ctx.rootAgentId ??
						(ctx.role === "primary" ? ctx.execution.agentId : undefined),
					role: ctx.role,
					narrowerThanRoot: ctx.narrowerThanRoot,
					taskId: ctx.taskId,
					parentTaskId: ctx.parentTaskId,
					fence: ctx.fence,
					sourceId: ctx.execution.sourceId,
				},
				versions: {
					policyId: ctx.policyId,
					policyRevision: input.policyRevision ?? ctx.policyRevision,
					grantRevision: baseGrantRevision,
					goalRevision: ctx.goalRevision,
					taskRevision: ctx.taskRevision,
					rosterRevision: ctx.rosterRevision,
				},
				approval: mapped.approval,
				cost: {
					resource: ctx.resource ?? "tokens",
					metered:
						input.metered ??
						(mapped.outcome === "allow" || mapped.outcome === "unknown"),
					reportedSpent:
						input.reportedSpent ??
						(mapped.outcome === "allow" || mapped.outcome === "unknown"
							? null
							: 0),
					reportedMaximum: input.reportedMaximum ?? null,
				},
				effect: {
					capability: input.capability,
					destinationRef: input.destinationRef ?? null,
					deliveryOutcome: input.deliveryOutcome ?? null,
					artifactRevision: input.artifactRevision ?? null,
					adapterInvoked: input.adapterInvoked ?? null,
				},
			});
		},
		async recordRefusal(
			input: WorkerRefusalInput,
		): Promise<DecisionReceipt | null> {
			return await sink.record({
				operationId: input.operationId ?? null,
				parentOperationId: input.parentOperationId ?? null,
				surface:
					input.surface ??
					(input.reasonCode === "narrower_peer_delegation_declined"
						? "peer_delegation"
						: "owner_decision"),
				outcome: "refusal",
				reasonCode: input.reasonCode ?? "approval_refused",
				scope: {
					personId: ctx.execution.personId,
					workspaceId: ctx.execution.workspaceId,
					goalId: ctx.execution.goalId,
				},
				trigger: ctx.trigger,
				actor: {
					executionId: ctx.execution.executionId,
					agentId: ctx.execution.agentId,
					agentRevision: ctx.execution.agentRevision,
					rootAgentId:
						ctx.rootAgentId ??
						(ctx.role === "primary" ? ctx.execution.agentId : undefined),
					role: ctx.role,
					narrowerThanRoot: ctx.narrowerThanRoot,
					taskId: ctx.taskId,
					parentTaskId: ctx.parentTaskId,
					fence: ctx.fence,
					sourceId: ctx.execution.sourceId,
				},
				versions: {
					policyId: ctx.policyId,
					policyRevision: input.policyRevision ?? ctx.policyRevision,
					grantRevision: baseGrantRevision,
					goalRevision: ctx.goalRevision,
					taskRevision: ctx.taskRevision,
					rosterRevision: ctx.rosterRevision,
				},
				approval: {
					required: true,
					status: "refused",
					approvalId: input.approvalId ?? null,
					approverId: input.approverId ?? null,
					approverKind: input.approverKind ?? null,
					currentGrantRevision: baseGrantRevision,
					revokedAfterApproval: false,
				},
				cost: {
					resource: ctx.resource ?? "tokens",
					metered: false,
					reportedSpent: 0,
					reportedMaximum: null,
				},
				effect: {
					capability: input.capability,
					destinationRef: input.destinationRef ?? null,
					adapterInvoked: false,
				},
			});
		},
	};
}

// ---------------------------------------------------------------------------
// Database & Receipt Reconstruction Engine (PA-12 / PA-16)
// ---------------------------------------------------------------------------

interface BillingRow {
	operation_id: string;
	parent_id: string | null;
	grant_revision: string;
	resource: string;
	maximum: number | string;
	state: Receipt["state"];
	spent: number | string | null;
	invalid: boolean;
}

interface EffectRow {
	operation_id: string;
	task: string;
	revision: number;
	capability: string;
	evidence: string | null;
	goal_revision: number;
	parent_task: string | null;

	agent_id: string | null;

	root_id: string | null;
}

interface DeliveryReceiptRow {
	operation_id: string;
	outcome: string | undefined;
	policy_revision: string | null;
	result_id: string | null;
	grant_revision: string | null;
	recorded_at: Date;
}

interface OwnerDecisionRow {
	batch: string;
	owner_id: string;
	decision_revision: string;
	operation: string | null;
	agent_id: string | null;
	agent_revision: string | null;
	resolved_revision: string | null;
	choice_present: boolean | null;
	resolved_at: Date | null;
}

interface PeerQuestionRow {
	id: string;
	operation_id: string;
	decision_operation: string | null;
}

interface AgentEventRow {
	id: string;
	kind: string;
	sender: string;
	branch: string | null;
	correlation: string;
	revision: number;
	request_id: string;
}

interface AssignmentEvidence {
	execution: string;
	agent: string;
	revision: string;
	grant_revision: string;
}
interface TaskActor {
	task: string;
	agent: string | null;
	root: string | null;
	parent: string | null;
}
interface ExecutionEvidence {
	id: string;
	grant_revision: string;
	source_id: string | null;
}
interface DbEvidenceSnapshot {
	rosterPresent: boolean;
	taskActors: Map<string, TaskActor>;
	executions: Map<string, ExecutionEvidence>;
	assignments: Map<string, AssignmentEvidence>;
	tablesQueried: string[];
	billingByOp: Map<string, BillingRow>;
	usageTraceOps: Set<string>;
	effectsByOp: Map<string, EffectRow>;
	workerReceiptOps: Set<string>;
	deliveryByOp: Map<string, DeliveryReceiptRow>;
	peerQuestionByOp: Map<string, PeerQuestionRow>;
	ownerDecisions: OwnerDecisionRow[];
	agentEvents: AgentEventRow[];
}

async function hasTable(db: SQL, table: string): Promise<boolean> {
	const [row] = await db`select to_regclass(${table}) is not null as present`;
	return row?.present === true;
}

function toSafeNumber(
	value: number | string | null | undefined,
): number | null {
	if (value === null || value === undefined) return null;
	const parsed = typeof value === "number" ? value : Number(value);
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

async function loadDatabaseSnapshot(
	db: SQL,
	scope: DecisionScope,
): Promise<DbEvidenceSnapshot> {
	const tablesQueried: string[] = [];
	const assignments = new Map<string, AssignmentEvidence>();
	const taskActors = new Map<string, TaskActor>();
	const executions = new Map<string, ExecutionEvidence>();
	if (await hasTable(db, "identity_execution")) {
		tablesQueried.push("identity_execution");
		for (const row of await db<ExecutionEvidence[]>`
 select execution_id::text as id, grant_revision,source_id from identity_execution
 where person_id=${scope.personId} and workspace_id=${scope.workspaceId} and goal_id=${scope.goalId}`)
			executions.set(row.id, row);
	}
	if (
		tablesQueried.includes("identity_execution") &&
		(await hasTable(db, "agent_assignment"))
	) {
		tablesQueried.push("agent_assignment");
		const rows = await db<AssignmentEvidence[]>`
			select a.execution_id::text as execution, a.agent_id::text as agent,
				a.agent_revision::text as revision, e.grant_revision
			from agent_assignment a join identity_execution e using (execution_id,person_id)
			where e.person_id = ${scope.personId} and e.workspace_id = ${scope.workspaceId}
			  and e.goal_id = ${scope.goalId}
		`;
		for (const row of rows) assignments.set(row.execution, row);
	}
	const billingByOp = new Map<string, BillingRow>();
	const usageTraceOps = new Set<string>();
	const effectsByOp = new Map<string, EffectRow>();
	const workerReceiptOps = new Set<string>();
	const deliveryByOp = new Map<string, DeliveryReceiptRow>();
	const peerQuestionByOp = new Map<string, PeerQuestionRow>();
	let ownerDecisions: OwnerDecisionRow[] = [];
	let agentEvents: AgentEventRow[] = [];

	const [
		hasBilling,
		hasUsageTraces,
		hasCommitmentGoal,
		hasCommitmentEffect,
		hasTask,

		hasDeliveryResult,
		hasWorkerReceipt,
		hasAgentTask,
		hasAgentRoster,
		hasAgentEvent,
		hasDeliveryReceipt,
		hasWorkerDiscovery,
		hasOwnerDecision,
		hasOwnerResolution,
		hasPeerQuestion,
		hasPeerDecision,
	] = await Promise.all([
		hasTable(db, "billing_receipts"),
		hasTable(db, "usage_traces"),
		hasTable(db, "commitment_goal"),
		hasTable(db, "commitment_effect"),
		hasTable(db, "commitment_task"),

		hasTable(db, "delivery_result"),
		hasTable(db, "worker_receipt"),
		hasTable(db, "agent_task"),
		hasTable(db, "agent_roster"),
		hasTable(db, "agent_event"),
		hasTable(db, "delivery_receipt"),
		hasTable(db, "worker_discovery"),
		hasTable(db, "worker_owner_decision"),
		hasTable(db, "worker_owner_resolution"),
		hasTable(db, "agent_peer_question"),
		hasTable(db, "worker_peer_decision"),
	]);

	if (hasBilling) {
		tablesQueried.push("billing_receipts");
		const rows = await db<BillingRow[]>`
			select operation_id, parent_id, grant_revision, resource, maximum, state, spent, invalid
			from billing_receipts
			where person_id = ${scope.personId}
			  and workspace_id = ${scope.workspaceId}
			  and goal_id = ${scope.goalId}
			order by operation_id
		`;
		for (const row of rows) billingByOp.set(row.operation_id, row);
	}

	if (hasUsageTraces && hasBilling) {
		tablesQueried.push("usage_traces");
		const rows = await db<{ operation_id: string }[]>`
			select u.operation_id
			from usage_traces u
			join billing_receipts r using (operation_id)
			where r.person_id = ${scope.personId}
			  and r.workspace_id = ${scope.workspaceId}
			  and r.goal_id = ${scope.goalId}
		`;
		for (const row of rows) usageTraceOps.add(row.operation_id);
	}

	let rosterPresent = false;
	if (hasAgentRoster && hasAgentTask) {
		tablesQueried.push("agent_roster");
		// Only check coverage here. Today's revision cannot date a past decision.
		rosterPresent =
			(await db`select 1 from agent_roster where person_id=${scope.personId}`)
				.length > 0;
	}
	if (hasCommitmentGoal && hasTask) {
		tablesQueried.push("commitment_goal", "commitment_task");
		// A task has a parent relationship even before an effect or agent mapping exists.
		const rows = hasAgentTask
			? await db<TaskActor[]>`
select t.id::text as task,a.agent_id::text as agent,a.root_id::text as root,t.parent::text as parent
from commitment_task t join commitment_goal g on g.id=t.goal left join agent_task a on a.task=t.id
where g.person_id=${scope.personId} and g.workspace_id=${scope.workspaceId} and g.goal_id=${scope.goalId}`
			: await db<TaskActor[]>`
select t.id::text as task,null::text as agent,null::text as root,t.parent::text as parent
from commitment_task t join commitment_goal g on g.id=t.goal
where g.person_id=${scope.personId} and g.workspace_id=${scope.workspaceId} and g.goal_id=${scope.goalId}`;
		if (hasAgentTask) tablesQueried.push("agent_task");
		for (const row of rows) taskActors.set(row.task, row);
	}
	if (hasCommitmentGoal && hasCommitmentEffect && hasTask) {
		tablesQueried.push("commitment_effect");
		const rows = await db<Omit<EffectRow, "agent_id" | "root_id">[]>`
 select f.operation_id, f.task::text as task, f.revision, f.capability, f.evidence,
 g.revision as goal_revision, t.parent::text as parent_task
 from commitment_effect f
 join commitment_task t on t.id=f.task
 join commitment_goal g on g.id=t.goal
 where g.person_id=${scope.personId} and g.workspace_id=${scope.workspaceId} and g.goal_id=${scope.goalId}
 order by f.operation_id`;
		for (const row of rows) {
			const actor = taskActors.get(row.task);
			effectsByOp.set(row.operation_id, {
				...row,
				agent_id: actor?.agent ?? null,
				root_id: actor?.root ?? null,
			});
		}
	}

	if (hasDeliveryReceipt && hasCommitmentGoal) {
		tablesQueried.push("delivery_receipt");
		if (hasDeliveryResult) tablesQueried.push("delivery_result");
		const rows = hasDeliveryResult
			? await db<DeliveryReceiptRow[]>`
			select
				dr.operation_id,
				dr.outcome,
				res.policy::text as policy_revision,
				dr.result::text as result_id,
				res.grant_revision,
				dr.recorded_at
			from delivery_receipt dr
			join commitment_goal g on g.id = dr.goal
			left join delivery_result res on res.id = dr.result and res.goal = dr.goal
			where g.person_id = ${scope.personId}
			  and g.workspace_id = ${scope.workspaceId}
			  and g.goal_id = ${scope.goalId}
			order by dr.operation_id
 `
			: await db<DeliveryReceiptRow[]>`
 select dr.operation_id, dr.outcome, null::text as policy_revision, dr.result::text as result_id,
 null::text as grant_revision, dr.recorded_at
 from delivery_receipt dr join commitment_goal g on g.id=dr.goal
 where g.person_id=${scope.personId} and g.workspace_id=${scope.workspaceId} and g.goal_id=${scope.goalId}
 order by dr.operation_id
 `;
		for (const row of rows) {
			// Retain the historical grant and policy even for a newer outcome.
			deliveryByOp.set(row.operation_id, {
				...row,
				outcome:
					row.outcome && deliveryOutcomeAllowlist.has(row.outcome)
						? row.outcome
						: undefined,
			});
		}
	}

	if (hasPeerQuestion && hasTask && hasCommitmentGoal) {
		tablesQueried.push("agent_peer_question");
		if (hasPeerDecision) tablesQueried.push("worker_peer_decision");
		const rows = hasPeerDecision
			? await db<PeerQuestionRow[]>`
				select
					q.id::text as id,
					q.operation_id,
					pd.operation as decision_operation
				from agent_peer_question q
				join commitment_task t on t.id = q.task
				join commitment_goal g on g.id = t.goal
				left join worker_peer_decision pd on pd.question = q.id
				where g.person_id = ${scope.personId}
				  and g.workspace_id = ${scope.workspaceId}
				  and g.goal_id = ${scope.goalId}
			`
			: await db<PeerQuestionRow[]>`
				select
					q.id::text as id,
					q.operation_id,
					null::text as decision_operation
				from agent_peer_question q
				join commitment_task t on t.id = q.task
				join commitment_goal g on g.id = t.goal
				where g.person_id = ${scope.personId}
				  and g.workspace_id = ${scope.workspaceId}
				  and g.goal_id = ${scope.goalId}
			`;
		for (const row of rows) {
			peerQuestionByOp.set(row.operation_id, row);
			if (row.decision_operation) {
				peerQuestionByOp.set(row.decision_operation, row);
			}
		}
	}

	if (hasOwnerDecision && hasWorkerDiscovery && hasBilling) {
		tablesQueried.push("worker_discovery", "worker_owner_decision");
		if (hasOwnerResolution) tablesQueried.push("worker_owner_resolution");
		ownerDecisions = hasOwnerResolution
			? await db<OwnerDecisionRow[]>`
				select
					d.batch::text as batch,
					d.owner_id,
					d.revision as decision_revision,
					w.operation,
					w.agent_id,
					w.agent_revision,
					r.revision as resolved_revision,
					case when r.batch is null then null else (r.choice is not null) end as choice_present,
					r.resolved_at
				from worker_owner_decision d
				join worker_discovery w on w.batch = d.batch
				join billing_receipts br on br.operation_id = w.operation
				left join worker_owner_resolution r on r.batch = d.batch
				where br.person_id = ${scope.personId}
				  and br.workspace_id = ${scope.workspaceId}
				  and br.goal_id = ${scope.goalId}
				order by d.batch
			`
			: await db<OwnerDecisionRow[]>`
				select
					d.batch::text as batch,
					d.owner_id,
					d.revision as decision_revision,
					w.operation,
					w.agent_id,
					w.agent_revision,
					null::text as resolved_revision,
					null::boolean as choice_present,
					null::timestamptz as resolved_at
				from worker_owner_decision d
				join worker_discovery w on w.batch = d.batch
				join billing_receipts br on br.operation_id = w.operation
				where br.person_id = ${scope.personId}
				  and br.workspace_id = ${scope.workspaceId}
				  and br.goal_id = ${scope.goalId}
				order by d.batch
			`;
	}

	if (hasWorkerReceipt) {
		tablesQueried.push("worker_receipt");
		const scopedOps = new Set<string>([
			...effectsByOp.keys(),
			...billingByOp.keys(),
			...deliveryByOp.keys(),
			...peerQuestionByOp.keys(),
		]);
		for (const od of ownerDecisions) {
			if (od.operation) scopedOps.add(od.operation);
		}
		if (scopedOps.size > 0) {
			const wrRows = await db<{ operation_id: string }[]>`
				select operation_id
				from worker_receipt
				where operation_id in (
					select value
					from jsonb_array_elements_text(${JSON.stringify([...scopedOps])}::text::jsonb)
				)
			`;
			for (const row of wrRows) workerReceiptOps.add(row.operation_id);
		}
	}

	if (hasAgentEvent && hasTask && hasCommitmentGoal) {
		tablesQueried.push("agent_event");
		agentEvents = await db<AgentEventRow[]>`
			select
				e.id::text as id,
				e.kind,
				e.sender::text as sender,
				b.id::text as branch,
				e.correlation::text as correlation,
				e.revision,
				e.request_id
			from agent_event e
			join commitment_task t on t.id = e.correlation
left join commitment_task b on b.id=e.branch and b.goal=t.goal
			join commitment_goal g on g.id = t.goal
			where g.person_id = ${scope.personId}
			  and g.workspace_id = ${scope.workspaceId}
			  and g.goal_id = ${scope.goalId}
			  and e.owner_id = ${scope.personId}
			order by e.sequence
		`;
	}

	return {
		rosterPresent,
		taskActors,
		executions,
		assignments,
		tablesQueried,
		billingByOp,
		usageTraceOps,
		effectsByOp,
		workerReceiptOps,
		deliveryByOp,
		peerQuestionByOp,
		ownerDecisions,
		agentEvents,
	};
}

// Only an explicit unmetered declaration can account for zero without a ledger.
// Broker outcome, including a denial, is not a billing source.
function costEvidence(
	billing: BillingRow | undefined,
	operation: string | null,
	host?: DecisionReceipt["cost"],
	reopened = true,
): DecisionCostRecord {
	const operationId = sanitizeDecisionOpaqueId(operation);
	if (!billing) {
		const free = host?.metered === false;
		return {
			operationId,
			resource: host?.resource ?? "unknown",
			status: free ? "known" : "unknown",
			reserved: free ? 0 : (host?.reportedMaximum ?? null),
			spent: free ? (host.reportedSpent ?? 0) : null,
			held: free ? 0 : null,
			ledgerState: free ? "not_applicable" : reopened ? "missing" : "unknown",
		};
	}
	const closed = billing.state === "settled" || billing.state === "cancelled";
	const reserved = toSafeNumber(billing.maximum);
	const spent = billing.state === "cancelled" ? 0 : toSafeNumber(billing.spent);
	const valid =
		!billing.invalid && reserved !== null && (!closed || spent !== null);
	return {
		operationId: sanitizeDecisionOpaqueId(billing.operation_id),
		resource: isResource(billing.resource) ? billing.resource : "unknown",
		status: !valid ? "unknown" : closed ? "known" : "held",
		reserved,
		spent,
		held: closed ? 0 : reserved,
		ledgerState: billing.state,
	};
}

function parseEvidenceClassification(
	evidence: string | null,
	operation: string | null,
): {
	delivery?: string;
	partialId?: string | null;
	partialOutcome?: BrokerReceiptOutcome | null;
	kind:
		| "delivery"
		| "missing"
		| "undispatched"
		| "denied"
		| "broker"
		| "observed";
	brokerReceipt: BrokerReceiptLike | null;
} {
	if (evidence === null || !evidence.trim()) {
		return { kind: "missing", brokerReceipt: null };
	}
	try {
		const parsed = JSON.parse(evidence) as Record<string, unknown>;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const only = (...keys: string[]) =>
				Object.keys(parsed).every((key) => keys.includes(key));
			if (
				parsed.undispatched === true &&
				only("undispatched", "denied") &&
				(parsed.denied === undefined || parsed.denied === true)
			) {
				return {
					kind: parsed.denied === true ? "denied" : "undispatched",
					brokerReceipt: null,
				};
			}
			// Delivery writes a gate result even when no notice was accepted.
			// Do not misclassify a partial broker object omitting `id`
			// (`{"operation":"publish","outcome":"denied"}`) as a mismatched
			// delivery receipt.
			if (
				only("operation", "outcome") &&
				typeof parsed.operation === "string" &&
				typeof parsed.outcome === "string" &&
				deliveryOutcomeAllowlist.has(parsed.outcome) &&
				!(parsed.outcome === "denied" && parsed.operation !== operation)
			) {
				return {
					kind: "delivery",
					brokerReceipt: null,
					delivery: parsed.operation === operation ? parsed.outcome : undefined,
				};
			}
			const id = sanitizeDecisionOpaqueId(parsed.id);
			if (
				id !== null &&
				only("id", "operation", "outcome") &&
				(parsed.operation == null ||
					(typeof parsed.operation === "string" && parsed.operation.trim())) &&
				typeof parsed.outcome === "string" &&
				brokerOutcomes.has(parsed.outcome as BrokerReceiptOutcome)
			) {
				return {
					kind: "broker",
					brokerReceipt: {
						id,
						operation:
							typeof parsed.operation === "string" ? parsed.operation : null,
						outcome: parsed.outcome as BrokerReceiptOutcome,
					},
				};
			}
			// Runtime observations wrap an opaque reference and optional artifact.
			if (
				typeof parsed.evidence === "string" &&
				parsed.evidence.trim() &&
				(parsed.artifact === undefined ||
					(typeof parsed.artifact === "string" && parsed.artifact.trim())) &&
				Object.keys(parsed).every(
					(k) =>
						k === "evidence" ||
						k === "artifact" ||
						(k === "deferred" && parsed.deferred === true),
				)
			) {
				return { kind: "observed", brokerReceipt: null };
			}
			// Unknown JSON is not an opaque execution receipt. Retain only
			// comparable fields; callers pass complete=false so rejected
			// structured JSON can never manufacture a complete receipt pair.
			return {
				kind: "missing",
				brokerReceipt: null,
				partialId: id,
				partialOutcome:
					typeof parsed.outcome === "string" &&
					brokerOutcomes.has(parsed.outcome as BrokerReceiptOutcome)
						? (parsed.outcome as BrokerReceiptOutcome)
						: null,
			};
		}
		return { kind: "missing", brokerReceipt: null };
	} catch {
		// A damaged structured receipt cannot be an opaque observation.
		if (/^[{["}\]]/.test(evidence.trimStart()))
			return { kind: "missing", brokerReceipt: null };
	}
	return { kind: "observed", brokerReceipt: null };
}

// Multiple turns may cite an operation. Compare known lineage facts across
// every scoped observation before choosing a representative for display.
function matchTraces(
	db: DbEvidenceSnapshot | null,
	traces: readonly WorkerWideEvent[],
	operationId: string | null,
) {
	// A task can span many turns. Its ID alone cannot identify a witness.
	const matches =
		operationId === null
			? []
			: traces.filter(
					(t) =>
						t.lineage.operationIds.includes(operationId) ||
						t.effects.operations.some((e) => e.operationId === operationId) ||
						t.operation === operationId,
				);
	// The representative trace supplies display fields. Resolve database keys
	// across the operation, without borrowing a lease fence from another turn.
	function witnessId(key: "executionId" | "taskId") {
		const ids = new Set(
			matches
				.map(({ lineage }) => sanitizeDecisionOpaqueId(lineage[key]))
				.filter((id) => id !== null),
		);
		return ids.size === 1 ? [...ids][0] : null;
	}
	const traceExecution = witnessId("executionId");
	// Unanimous direct matches can identify a companion source without
	// establishing which execution or lease performed the operation.
	const grants = new Set(
		matches
			.map(({ lineage }) => sanitizeGrantRevision(lineage.grantRevision))
			.filter((g) => g !== null),
	);
	const traceGrant = grants.size === 1 ? [...grants][0] : null;
	const witnessedGrant =
		operationId !== null
			? (sanitizeGrantRevision(
					db?.billingByOp.get(operationId)?.grant_revision,
				) ??
				sanitizeGrantRevision(
					db?.deliveryByOp.get(operationId)?.grant_revision,
				) ??
				traceGrant)
			: null;
	const candidates =
		!traceExecution && witnessedGrant && db
			? Array.from(db.executions.values()).filter(
					(row) => row.grant_revision === witnessedGrant,
				)
			: [];
	const direct = traceExecution
		? db?.executions.get(traceExecution)?.source_id === null
		: candidates.length > 0 &&
			candidates.every((row) => row.source_id === null);
	const facts = new Map<string, string | number>();
	let trace: WorkerWideEvent | null = null;
	let conflict = false;
	let bestScore = -1;
	let bestKey = "";
	for (const candidate of matches) {
		const fields = [
			"taskId",
			"parentTaskId",
			"executionId",
			"sourceId",
			"agentId",
			"agentRevision",
			"grantRevision",
			"revision",
			"fence",
		] as const;
		let score = 0;
		for (const name of fields) {
			// Companion sources may differ between turns on the same direct execution.
			if (name === "sourceId" && direct) continue;
			const value = candidate.lineage[name];
			if (value == null || value === "unknown") continue;
			if (operationId && facts.has(name) && facts.get(name) !== value)
				conflict = true;
			facts.set(name, value);
			score++;
		}
		const key = JSON.stringify([
			candidate.operation,
			fields.map((name) => candidate.lineage[name]),
			candidate.trigger.mode,
			candidate.trigger.turnTrigger,
			candidate.trigger.claimReason,
		]);
		if (score > bestScore || (score === bestScore && key < bestKey)) {
			trace = candidate;
			bestKey = key;
			bestScore = score;
		}
	}

	return {
		trace,
		direct,
		conflict,
		matches,
		traceExecution:
			traceExecution ?? sanitizeDecisionOpaqueId(trace?.lineage.executionId),
		traceGrant,
		witnessedGrant,
		traceTask:
			witnessId("taskId") ?? sanitizeDecisionOpaqueId(trace?.lineage.taskId),
	};
}

export interface ReconstructDecisionProvenanceInput {
	scope: DecisionScope;
	db?: SQL;
	decisionReceipts?: readonly DecisionReceipt[];
	decisionDir?: string;
	workerTraces?: readonly WorkerWideEvent[];
	traceDir?: string;
	filter?: {
		operationId?: string;
		decisionId?: string;
		agentId?: string;
		taskId?: string;
		outcome?: DecisionOutcome;
	};
}

function blockedEffect(
	parsed: ReturnType<typeof parseEvidenceClassification>,
	broker: BrokerReceiptOutcome | null | undefined,
	delivery: string | null | undefined,
) {
	return (
		parsed.kind === "denied" ||
		parsed.kind === "undispatched" ||
		broker === "denied" ||
		broker === "revoked" ||
		broker === "expired" ||
		(delivery != null && delivery !== "accepted") ||
		(parsed.delivery != null && parsed.delivery !== "accepted")
	);
}

// A linked row without conclusive evidence cannot corroborate non-dispatch.
function uncertainOperationEvidence(
	parsed: ReturnType<typeof parseEvidenceClassification>,
) {
	return (
		parsed.kind === "missing" ||
		(parsed.kind === "delivery" && !parsed.delivery) ||
		parsed.brokerReceipt?.outcome === "failed" ||
		parsed.brokerReceipt?.outcome === "revoked" ||
		parsed.brokerReceipt?.outcome === "expired"
	);
}

// A gate can claim acceptance before a destination receipt is available.
function observedCommitmentEffect(
	parsed: ReturnType<typeof parseEvidenceClassification>,
	destination: string | undefined,
) {
	if (uncertainOperationEvidence(parsed)) return null;
	if (parsed.delivery === "accepted")
		return destination === "accepted" ? true : null;
	return (
		parsed.kind === "observed" || parsed.brokerReceipt?.outcome === "completed"
	);
}

function brokerCapabilityConflict(
	broker: BrokerReceiptLike | null,
	capability: string | undefined,
) {
	return (
		capability !== "unknown" && disagrees(broker?.operation ?? null, capability)
	);
}

function disagrees(
	claim: string | number | null,
	fact: string | number | null | undefined,
) {
	return claim != null && fact != null && claim !== fact;
}

// Worker traces can name a companion source alongside a direct execution.
// Only the execution row identifies the actor’s own source.
function sourceFor(
	db: DbEvidenceSnapshot | null,
	executionId: string | null,
	claim: string | null,
) {
	const row = executionId ? db?.executions.get(executionId) : undefined;
	// A stored null establishes direct execution. A missing row cannot.
	return row ? sanitizeDecisionOpaqueId(row.source_id) : claim;
}

function contradictsTrace(
	db: DbEvidenceSnapshot | null,
	l: WorkerWideEvent["lineage"],
	operationExecution: string | null,
	agent: string | null,
	revision: string | null,
	parent: string | null,
	grant: string | null,
) {
	const execution =
		sanitizeDecisionOpaqueId(l.executionId) ?? operationExecution;
	const assignment = execution ? db?.assignments.get(execution) : undefined;
	const taskId = sanitizeDecisionOpaqueId(l.taskId);
	const task = taskId ? db?.taskActors.get(taskId) : undefined;
	const traceAgent = sanitizeDecisionOpaqueId(l.agentId);
	const traceRevision = sanitizeDecisionOpaqueId(l.agentRevision);
	const traceGrant = sanitizeGrantRevision(l.grantRevision);
	const traceParent = sanitizeDecisionOpaqueId(l.parentTaskId);
	const executionGrant = execution
		? db?.executions.get(execution)?.grant_revision
		: undefined;
	const source = sanitizeDecisionOpaqueId(l.sourceId);
	return (
		disagrees(source, sourceFor(db, execution, null)) ||
		disagrees(agent, traceAgent) ||
		disagrees(agent, assignment?.agent) ||
		disagrees(agent, task?.agent) ||
		disagrees(traceAgent, assignment?.agent) ||
		disagrees(traceAgent, task?.agent) ||
		disagrees(assignment?.agent ?? null, task?.agent) ||
		disagrees(revision, traceRevision) ||
		disagrees(revision, assignment?.revision) ||
		disagrees(traceRevision, assignment?.revision) ||
		disagrees(parent, traceParent) ||
		(traceParent !== null &&
			task !== undefined &&
			traceParent !== task.parent) ||
		disagrees(grant, traceGrant) ||
		disagrees(grant, executionGrant) ||
		disagrees(traceGrant, executionGrant)
	);
}

export async function reconstructDecisionProvenance(
	input: ReconstructDecisionProvenanceInput,
): Promise<DecisionProvenanceReport> {
	const scope = requireDecisionScope(input.scope);

	// Compare canonical metadata before filtering. An exact replay adds no
	// evidence, while every variant of a reused decision ID is disputed.
	const rawReceipts = new Map<string, DecisionReceipt>();
	const variants = new Map<string, Set<string>>();
	function collect(receipt: DecisionReceipt) {
		if (!matchesScope(receipt.scope, scope)) return;
		const seen = variants.get(receipt.decisionId) ?? new Set<string>();
		const key = JSON.stringify(receipt);
		if (seen.has(key)) return;
		seen.add(key);
		variants.set(receipt.decisionId, seen);
		rawReceipts.set(key, receipt);
	}
	for (const row of input.decisionReceipts ?? []) {
		const receipt = reopenReceipt(row);
		if (receipt) collect(receipt);
	}
	if (input.decisionDir) {
		for (const receipt of await readDecisionReceipts({
			dir: input.decisionDir,
			scope,
		}))
			collect(receipt);
	}

	const scopedTraces: WorkerWideEvent[] = [];
	if (input.workerTraces) {
		for (const trace of input.workerTraces) {
			if (
				trace.lineage.personId === scope.personId &&
				trace.lineage.workspaceId === scope.workspaceId &&
				trace.lineage.goalId === scope.goalId
			) {
				scopedTraces.push(trace);
			}
		}
	}
	if (input.traceDir) {
		const diskTraces = await readLocalTraces({ dir: input.traceDir });
		for (const trace of diskTraces) {
			if (
				trace.lineage.personId === scope.personId &&
				trace.lineage.workspaceId === scope.workspaceId &&
				trace.lineage.goalId === scope.goalId
			) {
				scopedTraces.push(trace);
			}
		}
	}

	const dbSnapshot = input.db
		? await loadDatabaseSnapshot(input.db, scope)
		: null;

	const records: DecisionProvenanceRecord[] = [];
	const queried = new Set(dbSnapshot?.tablesQueried);
	const completeEvidence = [
		"billing_receipts",
		"usage_traces",
		"commitment_effect",
		"worker_receipt",
		"delivery_receipt",
		"delivery_result",
	].every((table) => queried.has(table));
	const ownerByBatch = new Map(
		dbSnapshot?.ownerDecisions.map((row) => [row.batch, row]),
	);
	const eventsById = new Map(
		dbSnapshot?.agentEvents
			.filter(
				(ev) => ev.kind === "work.declined" || ev.kind === "approval.requested",
			)
			.map((ev) => [ev.id, ev]),
	);
	// worker_discovery.operation is unique and worker_owner_decision.batch is its primary key.
	const ownerByOperation = new Map(
		dbSnapshot?.ownerDecisions.map((row) => [row.operation, row]),
	);
	const coveredOps = new Set<string>();
	let matchingReceipts = 0;

	// Reopened evidence has no arrival order. Reuse the replay key for a stable tie-break.
	for (const [, receipt] of [...rawReceipts].sort(([a], [b]) =>
		a < b ? -1 : a > b ? 1 : 0,
	)) {
		const opId = receipt.operationId;
		if (opId) coveredOps.add(opId);
		const event = receipt.approval.approvalId
			? eventsById.get(receipt.approval.approvalId)
			: undefined;
		// A decision with its own operation must not displace independent event evidence.
		const peerEvent = opId ? undefined : event;

		const {
			trace,
			direct,
			conflict: traceConflict,
			matches,
			traceExecution,
			traceTask,
			traceGrant,
		} = matchTraces(dbSnapshot, scopedTraces, opId);
		const billing = opId ? dbSnapshot?.billingByOp.get(opId) : undefined;
		const effectRow = opId ? dbSnapshot?.effectsByOp.get(opId) : undefined;
		const deliveryRow = opId ? dbSnapshot?.deliveryByOp.get(opId) : undefined;
		const usagePresent =
			opId && dbSnapshot && queried.has("usage_traces")
				? dbSnapshot.usageTraceOps.has(opId)
				: null;

		const unknowns = new Set<DecisionUnknownField>();
		if (!dbSnapshot) unknowns.add("database_unconnected");

		// Reconcile trigger from receipt + evlog trace.
		const trigger: DecisionTriggerRef = {
			mode:
				receipt.trigger.mode !== "unknown"
					? receipt.trigger.mode
					: (trace?.trigger.mode ?? "unknown"),
			turnTrigger:
				receipt.trigger.turnTrigger !== "unknown"
					? receipt.trigger.turnTrigger
					: (trace?.trigger.turnTrigger ?? "unknown"),
			claimReason:
				receipt.trigger.claimReason !== "unknown"
					? receipt.trigger.claimReason
					: (trace?.trigger.claimReason ?? "unknown"),
			triggerId: receipt.trigger.triggerId,
			causeOperationId:
				receipt.trigger.causeOperationId ?? receipt.parentOperationId,
		};
		if (
			trigger.mode === "unknown" &&
			trigger.turnTrigger === "unknown" &&
			trigger.claimReason === "unknown"
		) {
			unknowns.add("trigger_unknown");
		}

		// Reconcile actor attribution from receipt + trace + DB commitment/agent rows.
		const discovery = opId ? ownerByOperation.get(opId) : undefined;
		const discoveryRevision = sanitizeDecisionOpaqueId(
			discovery?.agent_revision,
		);
		const dbAgentId =
			sanitizeDecisionOpaqueId(peerEvent?.sender) ??
			sanitizeDecisionOpaqueId(discovery?.agent_id) ??
			sanitizeDecisionOpaqueId(effectRow?.agent_id);
		const lineage = opId ? trace?.lineage : undefined;

		const taskKey =
			peerEvent?.branch ?? effectRow?.task ?? traceTask ?? receipt.actor.taskId;
		const taskActor = taskKey ? dbSnapshot?.taskActors.get(taskKey) : undefined;
		const parent = effectRow
			? effectRow.parent_task
			: taskActor
				? taskActor.parent
				: peerEvent?.correlation;
		const dbRootId = sanitizeDecisionOpaqueId(
			effectRow?.root_id ?? taskActor?.root,
		);
		// A finished or reclaimed task no longer identifies its original lease.
		// Only an operation trace can attest the historical fence. The assignment
		// retains the agent revision for this execution independently of the roster.
		const executionId = traceExecution ?? receipt.actor.executionId;
		const assignment = executionId
			? dbSnapshot?.assignments.get(executionId)
			: undefined;
		const assignedAgent = sanitizeDecisionOpaqueId(assignment?.agent);
		const authoritativeAgent =
			dbAgentId ??
			assignedAgent ??
			sanitizeDecisionOpaqueId(taskActor?.agent) ??
			sanitizeDecisionOpaqueId(lineage?.agentId);
		const peerRelation =
			authoritativeAgent && dbRootId ? authoritativeAgent !== dbRootId : null;
		const actorAgentId =
			authoritativeAgent ??
			receipt.actor.agentId ??
			sanitizeDecisionOpaqueId(trace?.lineage.agentId);
		const actorRootAgentId = receipt.actor.rootAgentId ?? dbRootId;
		const derivedNarrower = receipt.actor.narrowerThanRoot ?? peerRelation;
		const actorRole: ActorRole =
			receipt.actor.role !== "unknown"
				? receipt.actor.role
				: peerRelation === true
					? "peer"
					: peerRelation === false
						? "primary"
						: "unknown";

		const actor: DecisionActorRef = {
			executionId,
			agentId: actorAgentId,
			agentRevision:
				discoveryRevision ??
				receipt.actor.agentRevision ??
				sanitizeDecisionOpaqueId(assignment?.revision) ??
				sanitizeDecisionOpaqueId(lineage?.agentRevision),
			rootAgentId: actorRootAgentId,
			role: actorRole,
			narrowerThanRoot: derivedNarrower,
			taskId: sanitizeDecisionOpaqueId(taskKey),
			parentTaskId:
				parent !== undefined
					? sanitizeDecisionOpaqueId(parent)
					: (receipt.actor.parentTaskId ??
						sanitizeDecisionOpaqueId(lineage?.parentTaskId)),
			fence: receipt.actor.fence ?? sanitizeDecisionOpaqueId(lineage?.fence),
			sourceId: direct
				? null
				: sourceFor(
						dbSnapshot,
						executionId,
						receipt.actor.sourceId ??
							sanitizeDecisionOpaqueId(lineage?.sourceId),
					),
		};
		if (
			input.filter?.agentId === undefined ||
			actorAgentId === input.filter.agentId
		)
			matchingReceipts++;
		const executionGrant = executionId
			? dbSnapshot?.executions.get(executionId)?.grant_revision
			: undefined;
		// Only operation witnesses can narrow the candidate set. Looking up
		// an assignment or task named solely by the receipt proves no link.
		const witnessedAgent =
			(peerEvent ? null : dbAgentId) ??
			(traceTask ? sanitizeDecisionOpaqueId(taskActor?.agent) : null) ??
			sanitizeDecisionOpaqueId(lineage?.agentId);
		const witnessedGrant =
			sanitizeGrantRevision(billing?.grant_revision) ??
			sanitizeGrantRevision(deliveryRow?.grant_revision) ??
			traceGrant;
		const ambiguousExecution =
			!traceExecution &&
			dbSnapshot &&
			Array.from(dbSnapshot.executions.values()).some(
				(other) =>
					other.id !== executionId &&
					(!witnessedGrant || other.grant_revision === witnessedGrant) &&
					!disagrees(
						witnessedAgent,
						dbSnapshot.assignments.get(other.id)?.agent,
					),
			);
		if (
			!executionGrant ||
			(!traceExecution && !witnessedAgent && !witnessedGrant) ||
			ambiguousExecution ||
			(receipt.actor.fence && !sanitizeDecisionOpaqueId(lineage?.fence)) ||
			((actor.agentId || actor.role === "peer" || actor.agentRevision) &&
				(!taskActor?.agent || !dbSnapshot?.rosterPresent || !assignment))
		)
			unknowns.add("actor_unknown");

		// Reconcile authority versions (grant, policy, goal, task, roster).
		const versions: DecisionAuthorityVersions = {
			policyId: receipt.versions.policyId,
			policyRevision:
				receipt.versions.policyRevision ??
				(receipt.surface === "delivery_gate"
					? sanitizeGrantRevision(deliveryRow?.policy_revision)
					: null),
			grantRevision: receipt.versions.grantRevision ?? witnessedGrant,
			goalRevision:
				receipt.versions.goalRevision ??
				positiveInt(effectRow?.goal_revision) ??
				positiveInt(trace?.lineage.revision),
			taskRevision:
				receipt.versions.taskRevision ?? positiveInt(effectRow?.revision),
			rosterRevision: receipt.versions.rosterRevision,
			brokerHandleId: receipt.versions.brokerHandleId,
		};
		if (!versions.grantRevision) unknowns.add("grant_revision_unknown");
		if (
			!versions.policyRevision &&
			(receipt.surface === "worker_policy" ||
				receipt.surface === "delivery_gate")
		) {
			unknowns.add("policy_revision_unknown");
		}

		// Use revisions recorded for this operation. Current grants cannot date a revocation.
		let outcome = receipt.outcome;
		let reasonCode = receipt.reasonCode;
		const approvalCheck = verifyApprovalBinding({
			required: receipt.approval.required,
			reportedApproved: receipt.approval.reportedApproved,
			bindingMissing: receipt.approval.bindingMissing,
			status: receipt.approval.status,
			approvalId: receipt.approval.approvalId,
			approverId: receipt.approval.approverId,
			approverKind: receipt.approval.approverKind,
			approvedGrantRevision: receipt.approval.approvedGrantRevision,
			approvedPolicyRevision: receipt.approval.approvedPolicyRevision,
			// A separate witness can disprove a cached approval without filling
			// missing version evidence on the decision itself.
			currentGrantRevision: grantForApproval(
				receipt.approval,
				versions.grantRevision ??
					(peerEvent ? null : sanitizeGrantRevision(executionGrant)) ??
					traceGrant,
			),
			currentPolicyRevision: versions.policyRevision,
			revokedAfterApproval: receipt.approval.revokedAfterApproval,
		});
		const approval = { ...approvalCheck.approval };
		for (const u of approvalCheck.unknowns) unknowns.add(u);

		if (
			approvalCheck.outcomeOverride &&
			outcome !== "unknown" &&
			(outcome !== "deny" ||
				approvalCheck.outcomeOverride === "stale_approval_after_revocation") &&
			outcome !== approvalCheck.outcomeOverride
		) {
			outcome = approvalCheck.outcomeOverride;
			if (approvalCheck.reasonOverride)
				reasonCode =
					outcome === "refusal"
						? refusalReason(reasonCode)
						: approvalCheck.reasonOverride;
		}
		const cost = costEvidence(billing, opId, receipt.cost, Boolean(dbSnapshot));
		// Reconcile observed effect from DB commitment_effect, worker_receipt,
		// delivery_receipt, and capability broker receipt.
		const parsedEvidence = parseEvidenceClassification(
			effectRow?.evidence ?? null,
			opId,
		);
		const broker = brokerFacts(
			brokerFact(
				"commitment",
				parsedEvidence.brokerReceipt?.id ?? parsedEvidence.partialId ?? null,
				parsedEvidence.brokerReceipt?.outcome ??
					parsedEvidence.partialOutcome ??
					null,
				parsedEvidence.kind === "broker",
			),
			brokerFact(
				"host",
				receipt.effect.brokerReceiptId,
				receipt.effect.brokerOutcome,
			),
		);
		const brokerOutcome = broker.receipt?.outcome ?? null;
		const brokerReceiptId = broker.receipt?.id ?? null;
		const deliveryOutcome =
			deliveryRow?.outcome ??
			parsedEvidence.delivery ??
			receipt.effect.deliveryOutcome ??
			null;
		const commitmentEffectObserved =
			opId && queried.has("commitment_effect")
				? effectRow
					? observedCommitmentEffect(parsedEvidence, deliveryRow?.outcome)
					: false
				: null;

		const workerReceiptPresent = Boolean(
			opId && dbSnapshot?.workerReceiptOps.has(opId),
		);
		const peerQuestion = opId
			? dbSnapshot?.peerQuestionByOp.get(opId)
			: undefined;

		const executedInDb =
			(commitmentEffectObserved === true && !broker.disagreement) ||
			workerReceiptPresent ||
			deliveryRow?.outcome === "accepted";
		const invalidDestination =
			deliveryRow !== undefined && deliveryRow.outcome === undefined;
		const resolution = reconcileEvidence({
			broker,
			cost,
			policy: outcome,
			brokerSurface: receipt.surface === "capability_broker",
			adapter: receipt.effect.adapterInvoked,
			executed: executedInDb,
			denied:
				blockedEffect(parsedEvidence, null, deliveryOutcome) ||
				(receipt.effect.deliveryOutcome !== null &&
					receipt.effect.deliveryOutcome !== "accepted"),
			corroboratedDenial: blockedEffect(
				parsedEvidence,
				parsedEvidence.brokerReceipt?.outcome,
				deliveryRow?.outcome,
			),
			accepted: [
				deliveryOutcome,
				receipt.effect.deliveryOutcome,
				parsedEvidence.delivery,
			].includes("accepted"),
			invalidDestination,
			invalidBinding:
				(parsedEvidence.kind === "delivery" &&
					(!parsedEvidence.delivery ||
						disagrees(parsedEvidence.delivery, deliveryRow?.outcome))) ||
				brokerCapabilityConflict(
					parsedEvidence.brokerReceipt,
					effectRow?.capability,
				) ||
				brokerCapabilityConflict(
					parsedEvidence.brokerReceipt,
					receipt.effect.capability,
				),
			unresolved: Boolean(
				effectRow &&
					(uncertainOperationEvidence(parsedEvidence) ||
						(parsedEvidence.delivery === "accepted" &&
							deliveryRow?.outcome !== "accepted")),
			),
			pendingReservation:
				billing?.state === "reserved" ||
				billing?.state === "started" ||
				billing?.state === "pending",
			approvalMissing: approval.required && approval.status !== "approved",
		});
		const {
			status: effectStatus,
			occurred: sideEffectOccurred,
			attempted: attemptedClaim,
		} = resolution;
		if (
			broker.incomplete ||
			(receipt.surface === "capability_broker" &&
				!broker.receipt &&
				effectStatus === "unknown")
		)
			unknowns.add("broker_receipt_missing");
		if (sideEffectOccurred === null && outcome !== "pending_approval")
			unknowns.add("effect_receipt_missing");
		const policyIncomplete =
			!opId ||
			!completeEvidence ||
			unknowns.has("actor_unknown") ||
			approval.status === "unknown" ||
			reasonCode === "unknown_reason" ||
			(approval.required &&
				(!approval.approvalId ||
					!approval.approverId ||
					!approval.approverKind ||
					approval.approverKind === "unknown")) ||
			!versions.policyRevision ||
			!versions.grantRevision;
		const proofs: ProofStatus[] = [
			invalidDestination && deliveryOutcome !== null ? "conflict" : "verified",
			resolution.proof,
			policyIncomplete ? "pending" : "verified",
		];
		// Compare immutable operation evidence. The current roster and live
		// goal revision can legitimately change after execution.
		if (
			(variants.get(receipt.decisionId)?.size ?? 0) > 1 ||
			(approval.status === "approved" &&
				disagrees(approval.approvedGrantRevision, versions.grantRevision)) ||
			(peerRelation === true &&
				receipt.actor.role !== "unknown" &&
				receipt.actor.role !== "peer" &&
				!(
					receipt.surface === "owner_decision" && receipt.actor.role === "owner"
				)) ||
			(peerRelation === false && receipt.actor.role === "peer") ||
			(peerRelation !== null &&
				receipt.actor.narrowerThanRoot !== null &&
				peerRelation !== receipt.actor.narrowerThanRoot) ||
			disagrees(receipt.actor.agentId, actor.agentId) ||
			disagrees(receipt.actor.agentId, taskActor?.agent) ||
			disagrees(actor.agentId, taskActor?.agent) ||
			disagrees(receipt.actor.agentId, assignedAgent) ||
			disagrees(versions.grantRevision, executionGrant) ||
			disagrees(actor.agentId, assignment?.agent) ||
			disagrees(actor.agentRevision, assignment?.revision) ||
			disagrees(versions.grantRevision, assignment?.grant_revision) ||
			traceConflict ||
			(opId &&
				matches.some(
					({ lineage: l }) =>
						contradictsTrace(
							dbSnapshot,
							l,
							executionId,
							actor.agentId,
							actor.agentRevision,
							actor.parentTaskId,
							versions.grantRevision,
						) ||
						disagrees(
							actor.executionId,
							sanitizeDecisionOpaqueId(l.executionId),
						) ||
						disagrees(actor.taskId, sanitizeDecisionOpaqueId(l.taskId)) ||
						disagrees(actor.sourceId, sanitizeDecisionOpaqueId(l.sourceId)) ||
						(parent === null &&
							sanitizeDecisionOpaqueId(l.parentTaskId) !== null) ||
						disagrees(actor.fence, sanitizeDecisionOpaqueId(l.fence)),
				)) ||
			(receipt.actor.sourceId !== null &&
				actor.sourceId !== receipt.actor.sourceId) ||
			disagrees(receipt.actor.executionId, actor.executionId) ||
			disagrees(receipt.actor.taskId, actor.taskId) ||
			disagrees(receipt.actor.agentRevision, discoveryRevision) ||
			disagrees(dbAgentId, effectRow?.agent_id) ||
			disagrees(receipt.actor.agentId, dbAgentId) ||
			disagrees(receipt.actor.rootAgentId, dbRootId) ||
			disagrees(receipt.actor.taskId, effectRow?.task) ||
			(parent !== undefined &&
				receipt.actor.parentTaskId !== null &&
				receipt.actor.parentTaskId !== parent) ||
			(event &&
				(disagrees(receipt.actor.parentTaskId, event.correlation) ||
					matches.some(({ lineage }) =>
						disagrees(
							sanitizeDecisionOpaqueId(lineage.parentTaskId),
							event.correlation,
						),
					) ||
					disagrees(receipt.versions.taskRevision, event.revision) ||
					disagrees(
						receipt.trigger.triggerId,
						sanitizeDecisionOpaqueId(event.request_id),
					))) ||
			disagrees(receipt.versions.taskRevision, effectRow?.revision) ||
			disagrees(versions.grantRevision, billing?.grant_revision) ||
			disagrees(versions.grantRevision, deliveryRow?.grant_revision) ||
			(receipt.surface === "delivery_gate" &&
				disagrees(
					receipt.versions.policyRevision,
					deliveryRow?.policy_revision,
				)) ||
			disagrees(receipt.effect.deliveryOutcome, deliveryOutcome) ||
			disagrees(
				receipt.effect.brokerReceiptId,
				parsedEvidence.brokerReceipt?.id,
			) ||
			disagrees(
				receipt.effect.brokerOutcome,
				parsedEvidence.brokerReceipt?.outcome,
			) ||
			(receipt.effect.capability !== "unknown" &&
				disagrees(receipt.effect.capability, effectRow?.capability))
		) {
			proofs.push("conflict");
		}

		// A dismissal corroborates refusal. A choice cannot authorize a separate effect.
		const owner = approval.approvalId
			? ownerByBatch.get(approval.approvalId)
			: undefined;
		// A discovery question is not an authorization for an operation, even
		// when the host omits the approval or points to another batch.
		const refusal = approval.status === "refused";
		// The operation may disprove an assertion without supplying a missing approval ID.
		const expectsChoice = !refusal;
		const assertsResolution =
			approval.reportedApproved === true ||
			refusal ||
			approval.status === "approved" ||
			approval.status === "stale_after_revocation";
		const disputedDiscovery =
			discovery &&
			(disagrees(approval.approvalId, discovery.batch) ||
				(assertsResolution &&
					(disagrees(approval.approverId, discovery.owner_id) ||
						(queried.has("worker_owner_resolution") &&
							(discovery.resolved_revision !== discovery.decision_revision ||
								discovery.choice_present !== expectsChoice)))) ||
				executedInDb ||
				attemptedClaim ||
				broker.partialAttempt ||
				outcome === "allow");
		if (disputedDiscovery) proofs.push("conflict");

		if (approval.required && assertsResolution) {
			const ownerTables =
				queried.has("worker_owner_decision") &&
				queried.has("worker_owner_resolution");
			if (
				owner &&
				(disagrees(approval.approverId, owner.owner_id) ||
					(refusal && disagrees(opId, owner.operation)) ||
					(ownerTables &&
						(owner.resolved_revision !== owner.decision_revision ||
							owner.choice_present !== expectsChoice)))
			) {
				proofs.push("conflict");
			} else if (
				(!ownerTables ||
					!owner ||
					!refusal ||
					!owner.operation ||
					owner.operation !== opId) &&
				!proofs.includes("conflict")
			) {
				proofs.push("pending");
				unknowns.add("approval_binding_missing");
			}
		}
		if (peerEvent) {
			// The sender identifies the peer, but the event does not name an execution.
			actor.executionId = null;
			actor.agentRevision = null;
			actor.fence = null;
			actor.sourceId = null;
			unknowns.add("actor_unknown");
		}
		const record: DecisionProvenanceRecord = {
			schema: DECISION_PROVENANCE_SCHEMA,
			decisionId: receipt.decisionId,
			recordedAt: receipt.recordedAt,
			operationId: opId,
			parentOperationId:
				receipt.parentOperationId ??
				sanitizeDecisionOpaqueId(billing?.parent_id),
			surface: receipt.surface,
			outcome,
			reasonCode,
			scope,
			trigger,
			actor,
			versions,
			approval,
			cost: resolution.cost,
			effect: {
				status: effectStatus,
				capability:
					receipt.effect.capability !== "unknown"
						? receipt.effect.capability
						: sanitizeCapabilityLabel(effectRow?.capability),
				destinationRef: receipt.effect.destinationRef,
				operationId: opId,
				brokerReceiptId,
				brokerOutcome,
				deliveryOutcome: invalidDestination ? null : deliveryOutcome,
				commitmentEffectObserved,
				artifactRevision:
					receipt.effect.artifactRevision ??
					sanitizeDecisionOpaqueId(deliveryRow?.result_id),
				sideEffectOccurred,
			},
			evidenceRefs: {
				workerTraceOperation: sanitizeDecisionOpaqueId(trace?.operation),
				billingOperationId: sanitizeDecisionOpaqueId(billing?.operation_id),
				usageTracePresent: usagePresent,
				brokerReceiptId,
				commitmentEffectId: effectRow?.operation_id ?? null,
				workerReceiptId: workerReceiptPresent ? opId : null,
				deliveryReceiptId: deliveryRow?.operation_id ?? null,
				ownerDecisionBatchId: disputedDiscovery
					? sanitizeDecisionOpaqueId(discovery.batch)
					: owner && owner.operation === opId
						? sanitizeDecisionOpaqueId(owner.batch)
						: null,
				peerQuestionId: sanitizeDecisionOpaqueId(peerQuestion?.id),
				agentEventId: null,
			},
			unknowns: [...unknowns].sort(),
			proofStatus: proofJoin(...proofs),
		};

		records.push(record);
	}

	// Reconstruct any authoritative DB records not already covered by a local
	// decision receipt (e.g., direct worker_owner_decision / resolution rows,
	// agent_event work.declined / approval.requested, or untraced commitment_effect).
	if (dbSnapshot) {
		for (const od of dbSnapshot.ownerDecisions) {
			// An owner resolution is independent evidence even if the host recorded a proposal.
			const billing = od.operation
				? dbSnapshot.billingByOp.get(od.operation)
				: undefined;
			const revisionMismatch =
				od.resolved_at !== null &&
				od.resolved_revision !== od.decision_revision;
			const resolved = od.resolved_at !== null && !revisionMismatch;
			const dismissed = resolved && od.choice_present === false;
			const outcome: DecisionOutcome = !resolved
				? "pending_approval"
				: dismissed
					? "refusal"
					: "unknown";
			const reasonCode: DecisionReasonCode = !resolved
				? "approval_required"
				: dismissed
					? "approval_dismissed"
					: "unknown_reason";
			const unknowns: DecisionUnknownField[] = ["decision_receipt_missing"];
			const {
				trace,
				direct,
				conflict: traceConflict,
				matches,
				traceExecution,
				traceTask,
				witnessedGrant: grantRevision,
			} = matchTraces(dbSnapshot, scopedTraces, od.operation);
			if (!trace) unknowns.push("worker_trace_missing");
			if (!grantRevision) unknowns.push("grant_revision_unknown");

			const operation = od.operation;
			const ownerEffect = operation
				? dbSnapshot.effectsByOp.get(operation)
				: undefined;
			const taskId = sanitizeDecisionOpaqueId(ownerEffect?.task) ?? traceTask;
			const assignment = traceExecution
				? dbSnapshot.assignments.get(traceExecution)
				: undefined;
			const ownerRevision =
				sanitizeDecisionOpaqueId(od.agent_revision) ??
				sanitizeDecisionOpaqueId(assignment?.revision);
			const ownerTask = taskId ? dbSnapshot.taskActors.get(taskId) : undefined;
			const ownerAgent =
				sanitizeDecisionOpaqueId(od.agent_id) ??
				sanitizeDecisionOpaqueId(ownerEffect?.agent_id) ??
				sanitizeDecisionOpaqueId(ownerTask?.agent) ??
				sanitizeDecisionOpaqueId(assignment?.agent);
			const ownerRoot = sanitizeDecisionOpaqueId(ownerTask?.root);
			if (!ownerRoot || !ownerAgent) unknowns.push("actor_unknown");
			const ownerDelivery = operation
				? dbSnapshot.deliveryByOp.get(operation)
				: undefined;
			const workerEvidence =
				operation !== null && dbSnapshot.workerReceiptOps.has(operation);
			const evidence = parseEvidenceClassification(
				ownerEffect?.evidence ?? null,
				operation,
			);
			const executed =
				evidence.kind === "observed" ||
				evidence.brokerReceipt?.outcome === "completed" ||
				workerEvidence ||
				ownerDelivery?.outcome === "accepted" ||
				evidence.delivery === "accepted";
			const broker = evidence.brokerReceipt;
			const brokerId = sanitizeDecisionOpaqueId(broker?.id);
			const ownerBroker = brokerFact(
				"commitment",
				broker?.id ?? evidence.partialId ?? null,
				broker?.outcome ?? evidence.partialOutcome ?? null,
				evidence.kind === "broker",
			);
			if (ownerBroker.kind === "incomplete")
				unknowns.push("broker_receipt_missing");
			const capabilityMismatch = brokerCapabilityConflict(
				broker,
				ownerEffect?.capability,
			);
			const bindingMismatch =
				capabilityMismatch ||
				(evidence.kind === "delivery" &&
					(!evidence.delivery ||
						disagrees(evidence.delivery, ownerDelivery?.outcome)));
			const deliveryMismatch =
				evidence.kind === "delivery" &&
				((ownerDelivery && ownerDelivery.outcome === undefined) ||
					!evidence.delivery ||
					disagrees(evidence.delivery, ownerDelivery?.outcome));
			const dbDenial = blockedEffect(
				evidence,
				broker?.outcome,
				ownerDelivery?.outcome,
			);
			const effectObserved =
				(workerEvidence || ownerDelivery?.outcome === "accepted") &&
				!dbDenial &&
				!bindingMismatch;
			const uncertainEffect =
				(ownerDelivery && ownerDelivery.outcome === undefined) ||
				deliveryMismatch ||
				executed ||
				capabilityMismatch ||
				(ownerEffect && uncertainOperationEvidence(evidence));
			const noEffect =
				dismissed && operation !== null && completeEvidence && !uncertainEffect;
			const ownerConflict =
				evidence.partialOutcome === "completed" ||
				evidence.partialOutcome === "failed" ||
				executed ||
				broker?.outcome === "failed" ||
				capabilityMismatch ||
				deliveryMismatch ||
				disagrees(ownerAgent, ownerEffect?.agent_id) ||
				disagrees(grantRevision, ownerDelivery?.grant_revision) ||
				disagrees(ownerAgent, ownerTask?.agent) ||
				matches.some(
					({ lineage }) =>
						disagrees(
							sanitizeDecisionOpaqueId(lineage.taskId),
							ownerEffect?.task,
						) ||
						((ownerEffect?.parent_task === null ||
							ownerTask?.parent === null) &&
							sanitizeDecisionOpaqueId(lineage.parentTaskId) !== null) ||
						contradictsTrace(
							dbSnapshot,
							lineage,
							traceExecution,
							ownerAgent,
							ownerRevision,
							sanitizeDecisionOpaqueId(
								ownerEffect?.parent_task ?? ownerTask?.parent,
							),
							grantRevision,
						),
				);
			records.push({
				schema: DECISION_PROVENANCE_SCHEMA,
				decisionId: opaqueReferenceHash("owner_dec", od.batch),
				recordedAt: od.resolved_at?.toISOString() ?? null,
				operationId: sanitizeDecisionOpaqueId(od.operation),
				parentOperationId: sanitizeDecisionOpaqueId(billing?.parent_id),
				surface: "owner_decision",
				outcome,
				reasonCode,
				scope,
				trigger: {
					mode: trace?.trigger.mode ?? "unknown",
					turnTrigger: trace?.trigger.turnTrigger ?? "unknown",
					claimReason: trace?.trigger.claimReason ?? "unknown",
					triggerId: sanitizeDecisionOpaqueId(od.batch),
					causeOperationId: sanitizeDecisionOpaqueId(od.operation),
				},
				actor: {
					executionId: traceExecution,
					agentId: ownerAgent,
					agentRevision: ownerRevision,
					rootAgentId: ownerRoot,
					role: "owner",
					narrowerThanRoot:
						ownerAgent && ownerRoot ? ownerAgent !== ownerRoot : null,
					taskId,
					parentTaskId: sanitizeDecisionOpaqueId(
						ownerEffect?.parent_task ?? ownerTask?.parent,
					),
					fence: sanitizeDecisionOpaqueId(trace?.lineage.fence),
					sourceId: direct
						? null
						: sourceFor(
								dbSnapshot,
								traceExecution,
								sanitizeDecisionOpaqueId(trace?.lineage.sourceId),
							),
				},
				versions: {
					policyId: null,
					policyRevision: sanitizeGrantRevision(od.decision_revision),
					grantRevision,
					goalRevision: null,
					taskRevision: null,
					rosterRevision: null,
					brokerHandleId: null,
				},
				approval: {
					required: true,
					status:
						executed || (dismissed && !noEffect)
							? "unknown"
							: !resolved
								? "pending"
								: dismissed
									? "refused"
									: "unknown",
					approvalId: sanitizeDecisionOpaqueId(od.batch),
					approverId: resolved ? sanitizeDecisionOpaqueId(od.owner_id) : null,
					approverKind: resolved ? "owner" : null,
					approvedGrantRevision: null,
					approvedPolicyRevision: null,
					currentGrantRevision: grantRevision,
					revokedAfterApproval: false,
					inferred: false,
				},
				cost: costEvidence(billing, od.operation),
				effect: {
					status: effectObserved
						? "verified"
						: noEffect
							? "none"
							: !resolved && !uncertainEffect
								? "pending"
								: "unknown",
					capability: "owner.decision",
					destinationRef: null,
					operationId: sanitizeDecisionOpaqueId(od.operation),
					brokerReceiptId: brokerId,
					brokerOutcome: broker?.outcome ?? null,
					deliveryOutcome:
						ownerDelivery && ownerDelivery.outcome === undefined
							? null
							: (ownerDelivery?.outcome ?? evidence.delivery ?? null),
					commitmentEffectObserved:
						operation && queried.has("commitment_effect")
							? ownerEffect
								? observedCommitmentEffect(evidence, ownerDelivery?.outcome)
								: false
							: null,
					artifactRevision: null,
					sideEffectOccurred: effectObserved ? true : noEffect ? false : null,
				},
				evidenceRefs: {
					workerTraceOperation: sanitizeDecisionOpaqueId(trace?.operation),
					billingOperationId: sanitizeDecisionOpaqueId(billing?.operation_id),
					usageTracePresent:
						queried.has("usage_traces") && od.operation
							? dbSnapshot.usageTraceOps.has(od.operation)
							: null,
					brokerReceiptId: brokerId,
					commitmentEffectId: ownerEffect
						? sanitizeDecisionOpaqueId(operation)
						: null,
					workerReceiptId: workerEvidence
						? sanitizeDecisionOpaqueId(operation)
						: null,
					deliveryReceiptId: ownerDelivery
						? sanitizeDecisionOpaqueId(operation)
						: null,
					ownerDecisionBatchId: sanitizeDecisionOpaqueId(od.batch),
					peerQuestionId: null,
					agentEventId: null,
				},
				unknowns: unknowns.sort(),
				proofStatus:
					revisionMismatch || traceConflict || ownerConflict
						? "conflict"
						: "pending",
			});
		}

		for (const ev of dbSnapshot.agentEvents) {
			if (ev.kind !== "work.declined" && ev.kind !== "approval.requested") {
				continue;
			}
			const syntheticId = opaqueReferenceHash("agent_evt", ev.id);
			const isDecline = ev.kind === "work.declined";
			const eventTask = ev.branch
				? dbSnapshot.taskActors.get(ev.branch)
				: undefined;
			const eventConflict =
				!eventTask ||
				disagrees(ev.sender, eventTask.agent) ||
				eventTask.parent !== ev.correlation;
			if (
				records.some(
					(r) => r.approval.approvalId === ev.id && r.operationId === null,
				)
			)
				continue;
			// A branch event has no operation key to establish cost or execution.
			const rootId = eventTask?.root ?? null;
			const narrowerThanRoot = rootId !== null ? ev.sender !== rootId : null;
			records.push({
				schema: DECISION_PROVENANCE_SCHEMA,
				decisionId: syntheticId,
				recordedAt: null,
				operationId: null,
				parentOperationId: null,
				surface: "peer_delegation",
				outcome: isDecline ? "refusal" : "pending_approval",
				reasonCode: isDecline
					? "narrower_peer_delegation_declined"
					: "approval_required",
				scope,
				trigger: {
					mode: "branch",
					turnTrigger: "request",
					claimReason: "branch",
					triggerId: sanitizeDecisionOpaqueId(ev.request_id),
					causeOperationId: sanitizeDecisionOpaqueId(ev.id),
				},
				actor: {
					executionId: null,
					agentId: sanitizeDecisionOpaqueId(ev.sender),
					agentRevision: null,
					rootAgentId: sanitizeDecisionOpaqueId(rootId),
					role:
						narrowerThanRoot === null
							? "unknown"
							: narrowerThanRoot
								? "peer"
								: "primary",
					narrowerThanRoot,
					taskId: sanitizeDecisionOpaqueId(ev.branch),
					parentTaskId: sanitizeDecisionOpaqueId(ev.correlation),
					fence: null,
					sourceId: null,
				},
				versions: {
					policyId: null,
					policyRevision: null,
					grantRevision: null,
					goalRevision: null,
					taskRevision: positiveInt(ev.revision),
					rosterRevision: null,
					brokerHandleId: null,
				},
				approval: {
					required: true,
					status: isDecline ? "refused" : "pending",
					approvalId: sanitizeDecisionOpaqueId(ev.id),
					approverId: null,
					approverKind: null,
					approvedGrantRevision: null,
					approvedPolicyRevision: null,
					currentGrantRevision: null,
					revokedAfterApproval: false,
					inferred: false,
				},
				cost: {
					status: "unknown",
					resource: "unknown",
					operationId: null,
					reserved: null,
					spent: null,
					held: null,
					ledgerState: "unknown",
				},
				effect: {
					status: isDecline || eventConflict ? "unknown" : "pending",
					capability: isDecline ? "branch.decline" : "branch.approval",
					destinationRef: null,
					operationId: null,
					brokerReceiptId: null,
					brokerOutcome: null,
					deliveryOutcome: null,
					commitmentEffectObserved: null,
					artifactRevision: null,
					sideEffectOccurred: null,
				},
				evidenceRefs: {
					workerTraceOperation: null,
					billingOperationId: null,
					usageTracePresent: null,
					brokerReceiptId: null,
					commitmentEffectId: null,
					workerReceiptId: null,
					deliveryReceiptId: null,
					ownerDecisionBatchId: null,
					peerQuestionId: null,
					agentEventId: sanitizeDecisionOpaqueId(ev.id),
				},
				unknowns:
					rootId === null
						? [
								"decision_receipt_missing",
								"policy_revision_unknown",
								"actor_unknown",
							]
						: ["decision_receipt_missing", "policy_revision_unknown"],
				proofStatus: eventConflict ? "conflict" : "pending",
			});
		}

		// Any commitment_effect not linked to a decision receipt stays explicitly pending.
		for (const [opId, effectRow] of dbSnapshot.effectsByOp) {
			if (coveredOps.has(opId)) continue;
			const discovery = ownerByOperation.get(opId);
			const billing = dbSnapshot.billingByOp.get(opId);
			const deliveryRow = dbSnapshot.deliveryByOp.get(opId);
			const {
				trace,
				direct,
				conflict: traceConflict,
				matches,
				traceExecution,
				witnessedGrant: grantRevision,
			} = matchTraces(dbSnapshot, scopedTraces, opId);
			const parsed = parseEvidenceClassification(effectRow.evidence, opId);
			const unknowns: DecisionUnknownField[] = ["decision_receipt_missing"];
			if (!trace) unknowns.push("worker_trace_missing");
			if (!billing) unknowns.push("cost_unverified");

			const executionId = traceExecution;
			const assignment = executionId
				? dbSnapshot.assignments.get(executionId)
				: undefined;
			const discoveryAgent = sanitizeDecisionOpaqueId(discovery?.agent_id);
			const effectAgent =
				discoveryAgent ??
				sanitizeDecisionOpaqueId(effectRow.agent_id) ??
				sanitizeDecisionOpaqueId(assignment?.agent);
			const effectRevision =
				sanitizeDecisionOpaqueId(discovery?.agent_revision) ??
				sanitizeDecisionOpaqueId(assignment?.revision);
			const narrowerThanRoot =
				effectAgent && effectRow.root_id
					? effectAgent !== effectRow.root_id
					: null;
			if (narrowerThanRoot === null) unknowns.push("actor_unknown");
			const broker = parsed.brokerReceipt?.outcome;
			const observed = observedCommitmentEffect(parsed, deliveryRow?.outcome);
			const executed =
				observed ||
				dbSnapshot.workerReceiptOps.has(opId) ||
				deliveryRow?.outcome === "accepted";
			const disputed =
				brokerCapabilityConflict(parsed.brokerReceipt, effectRow.capability) ||
				(parsed.kind === "delivery" &&
					(!parsed.delivery ||
						disagrees(parsed.delivery, deliveryRow?.outcome))) ||
				((executed || broker === "failed") &&
					blockedEffect(parsed, broker, deliveryRow?.outcome));
			const invalidDestination =
				deliveryRow !== undefined && deliveryRow.outcome === undefined;
			const gate = invalidDestination
				? null
				: (deliveryRow?.outcome ?? parsed.delivery ?? null);
			const brokerInfo = brokerFacts(
				brokerFact(
					"commitment",
					parsed.brokerReceipt?.id ?? parsed.partialId ?? null,
					broker ?? parsed.partialOutcome ?? null,
					parsed.kind === "broker",
				),
				brokerFact("host", null, null),
			);
			if (brokerInfo.incomplete) unknowns.push("broker_receipt_missing");
			const resolution = reconcileEvidence({
				broker: brokerInfo,
				cost: costEvidence(billing, opId),
				policy: "unknown",
				brokerSurface: false,
				adapter: null,
				executed,
				denied: blockedEffect(parsed, null, gate),
				corroboratedDenial: blockedEffect(
					parsed,
					parsed.brokerReceipt?.outcome,
					deliveryRow?.outcome,
				),
				accepted: parsed.delivery === "accepted" || gate === "accepted",
				invalidDestination,
				invalidBinding: disputed,
				unresolved:
					uncertainOperationEvidence(parsed) ||
					(parsed.delivery === "accepted" &&
						deliveryRow?.outcome !== "accepted"),
				pendingReservation: false,
				approvalMissing: false,
			});
			const conflict =
				(invalidDestination && parsed.delivery !== undefined) ||
				(executed && (broker === "failed" || brokerInfo.partialFailed)) ||
				(discovery !== undefined &&
					(executed ||
						broker === "failed" ||
						brokerInfo.partialAttempt ||
						parsed.delivery === "accepted" ||
						disagrees(discoveryAgent, effectRow.agent_id))) ||
				traceConflict ||
				disputed ||
				disagrees(grantRevision, deliveryRow?.grant_revision) ||
				matches.some(
					({ lineage }) =>
						contradictsTrace(
							dbSnapshot,
							lineage,
							traceExecution,
							effectAgent,
							effectRevision,
							effectRow.parent_task,
							grantRevision,
						) ||
						(effectRow.parent_task === null &&
							sanitizeDecisionOpaqueId(lineage.parentTaskId) !== null) ||
						disagrees(effectRow.task, sanitizeDecisionOpaqueId(lineage.taskId)),
				);
			const outcome: DecisionOutcome =
				parsed.kind === "denied" ||
				broker === "denied" ||
				broker === "expired" ||
				broker === "revoked"
					? "deny"
					: parsed.kind === "observed" ||
							broker === "completed" ||
							deliveryRow?.outcome === "accepted"
						? "allow"
						: "unknown";
			const reasonCode: DecisionReasonCode = broker
				? `broker_${broker}`
				: parsed.kind === "denied"
					? "policy_denied"
					: deliveryRow?.outcome === "accepted"
						? "delivery_accepted"
						: "unknown_reason";
			records.push({
				schema: DECISION_PROVENANCE_SCHEMA,
				decisionId: opaqueReferenceHash("op_dec", opId),
				recordedAt: deliveryRow?.recorded_at?.toISOString() ?? null,
				operationId: sanitizeDecisionOpaqueId(opId),
				parentOperationId: sanitizeDecisionOpaqueId(billing?.parent_id),
				surface: deliveryRow
					? "delivery_gate"
					: parsed.brokerReceipt
						? "capability_broker"
						: narrowerThanRoot
							? "peer_delegation"
							: "worker_policy",
				outcome,
				reasonCode,
				scope,
				trigger: {
					mode: trace?.trigger.mode ?? "unknown",
					turnTrigger: trace?.trigger.turnTrigger ?? "unknown",
					claimReason: trace?.trigger.claimReason ?? "unknown",
					triggerId: null,
					causeOperationId: sanitizeDecisionOpaqueId(billing?.parent_id),
				},
				actor: {
					executionId,
					agentId:
						effectAgent ?? sanitizeDecisionOpaqueId(trace?.lineage.agentId),
					agentRevision:
						effectRevision ??
						sanitizeDecisionOpaqueId(trace?.lineage.agentRevision),
					rootAgentId: sanitizeDecisionOpaqueId(effectRow.root_id),
					role:
						narrowerThanRoot === null
							? "unknown"
							: narrowerThanRoot
								? "peer"
								: "primary",
					narrowerThanRoot,
					taskId: sanitizeDecisionOpaqueId(effectRow.task),
					parentTaskId: sanitizeDecisionOpaqueId(effectRow.parent_task),
					fence: sanitizeDecisionOpaqueId(trace?.lineage.fence),
					sourceId: direct
						? null
						: sourceFor(
								dbSnapshot,
								traceExecution,
								sanitizeDecisionOpaqueId(trace?.lineage.sourceId),
							),
				},
				versions: {
					policyId: null,
					policyRevision: sanitizeGrantRevision(deliveryRow?.policy_revision),
					grantRevision,
					goalRevision: positiveInt(effectRow.goal_revision),
					taskRevision: positiveInt(effectRow.revision),
					rosterRevision: null,
					brokerHandleId: null,
				},
				approval: {
					required: false,
					status: "unknown",
					approvalId: null,
					approverId: null,
					approverKind: null,
					approvedGrantRevision: null,
					approvedPolicyRevision: null,
					currentGrantRevision: grantRevision,
					revokedAfterApproval: false,
					inferred: false,
				},
				cost: resolution.cost,
				effect: {
					status: resolution.status,
					capability: sanitizeCapabilityLabel(effectRow.capability),
					destinationRef: null,
					operationId: sanitizeDecisionOpaqueId(opId),
					brokerReceiptId: sanitizeDecisionOpaqueId(parsed.brokerReceipt?.id),
					brokerOutcome: parsed.brokerReceipt?.outcome ?? null,
					deliveryOutcome: gate,
					commitmentEffectObserved: observed,
					artifactRevision: sanitizeDecisionOpaqueId(deliveryRow?.result_id),
					sideEffectOccurred: resolution.occurred,
				},
				evidenceRefs: {
					workerTraceOperation: sanitizeDecisionOpaqueId(trace?.operation),
					billingOperationId: sanitizeDecisionOpaqueId(billing?.operation_id),
					usageTracePresent: queried.has("usage_traces")
						? dbSnapshot.usageTraceOps.has(opId)
						: null,
					brokerReceiptId: sanitizeDecisionOpaqueId(parsed.brokerReceipt?.id),
					commitmentEffectId: sanitizeDecisionOpaqueId(opId),
					workerReceiptId: dbSnapshot.workerReceiptOps.has(opId)
						? sanitizeDecisionOpaqueId(opId)
						: null,
					deliveryReceiptId: sanitizeDecisionOpaqueId(
						deliveryRow?.operation_id,
					),
					ownerDecisionBatchId: sanitizeDecisionOpaqueId(discovery?.batch),
					peerQuestionId: sanitizeDecisionOpaqueId(
						dbSnapshot.peerQuestionByOp.get(opId)?.id,
					),
					agentEventId: null,
				},
				unknowns: unknowns.sort(),
				proofStatus: proofJoin(
					resolution.proof,
					conflict ? "conflict" : "pending",
				),
			});
		}
	}

	// Apply the same absence rules to receipt-backed and database-only records.
	const finalized = records.map((record): DecisionProvenanceRecord => {
		const event = record.approval.approvalId
			? eventsById.get(record.approval.approvalId)
			: undefined;
		const task = event?.branch
			? dbSnapshot?.taskActors.get(event.branch)
			: undefined;
		const actor =
			event && !event.branch && !record.operationId
				? { ...record.actor, taskId: null }
				: record.actor;
		const mismatch =
			event &&
			(!task ||
				disagrees(event.sender, task.agent) ||
				task.parent !== event.correlation ||
				record.surface !== "peer_delegation" ||
				disagrees(actor.agentId, event.sender) ||
				disagrees(actor.taskId, event.branch) ||
				disagrees(actor.parentTaskId, event.correlation) ||
				record.outcome !==
					(event.kind === "work.declined" ? "refusal" : "pending_approval"));
		const missing = new Set(record.unknowns);
		const unresolved =
			Boolean(
				record.evidenceRefs.commitmentEffectId &&
					record.effect.commitmentEffectObserved === null,
			) ||
			Boolean(
				record.evidenceRefs.deliveryReceiptId &&
					record.effect.deliveryOutcome === null,
			);
		if (unresolved) missing.add("effect_receipt_missing");
		if (
			record.trigger.mode === "unknown" &&
			record.trigger.turnTrigger === "unknown" &&
			record.trigger.claimReason === "unknown"
		)
			missing.add("trigger_unknown");
		if (!record.versions.grantRevision) missing.add("grant_revision_unknown");
		if (!record.versions.policyRevision) missing.add("policy_revision_unknown");
		if (!record.actor.agentId && !record.actor.executionId)
			missing.add("actor_unknown");
		if (record.cost.status === "unknown") missing.add("cost_unverified");
		if (!record.evidenceRefs.workerTraceOperation)
			missing.add("worker_trace_missing");
		if (!completeEvidence || record.effect.status === "unknown")
			missing.add("effect_receipt_missing");
		if (
			(record.approval.status === "unknown" &&
				record.approval.approvalId !== null) ||
			((record.approval.status === "approved" ||
				record.approval.status === "refused") &&
				(!record.approval.approverId ||
					!record.approval.approverKind ||
					record.approval.approverKind === "unknown"))
		)
			missing.add("approver_unverified");
		return {
			...record,
			actor,
			evidenceRefs: event
				? {
						...record.evidenceRefs,
						agentEventId: sanitizeDecisionOpaqueId(event.id),
					}
				: record.evidenceRefs,
			proofStatus: proofJoin(
				mismatch ? "conflict" : "verified",
				record.proofStatus,
				unresolved ? "pending" : "verified",
			),
			unknowns: [...missing].sort(),
		};
	});
	// Apply explicit caller filters (strictly within the already-verified scope).
	const filtered = finalized.filter((record) => {
		if (
			input.filter?.operationId !== undefined &&
			record.operationId !== input.filter.operationId
		)
			return false;
		if (
			input.filter?.decisionId !== undefined &&
			record.decisionId !== input.filter.decisionId
		)
			return false;
		if (
			input.filter?.agentId !== undefined &&
			record.actor.agentId !== input.filter.agentId
		)
			return false;
		if (
			input.filter?.taskId !== undefined &&
			record.actor.taskId !== input.filter.taskId
		)
			return false;
		if (
			input.filter?.outcome !== undefined &&
			record.outcome !== input.filter.outcome
		)
			return false;
		return true;
	});

	const byOutcome: Record<DecisionOutcome, number> = {
		allow: 0,
		deny: 0,
		pending_approval: 0,
		refusal: 0,
		stale_approval_after_revocation: 0,
		unknown: 0,
	};
	const byProofStatus: Record<ProofStatus, number> = {
		verified: 0,
		pending: 0,
		conflict: 0,
	};
	let unknownFieldsCount = 0;
	let totalSettledCost = 0;
	let totalHeldCost = 0;
	const countedCostOps = new Set<string>();

	for (const rec of filtered) {
		byOutcome[rec.outcome]++;
		byProofStatus[rec.proofStatus]++;
		unknownFieldsCount += rec.unknowns.length;
		const costKey = rec.cost.operationId ?? rec.decisionId;
		if (!countedCostOps.has(costKey)) {
			countedCostOps.add(costKey);
			if (
				rec.cost.ledgerState === "settled" &&
				rec.cost.status === "known" &&
				rec.cost.spent !== null
			) {
				totalSettledCost += rec.cost.spent;
			}
			// Invalid usage freezes settlement but billing_usage still holds the reserve.
			if (rec.cost.held !== null) {
				totalHeldCost += rec.cost.held;
			}
		}
	}

	return {
		schema: DECISION_PROVENANCE_SCHEMA,
		scope,
		reconstructedAt: new Date().toISOString(),
		records: filtered,
		summary: {
			total: filtered.length,
			byOutcome,
			byProofStatus,
			verifiedCount: byProofStatus.verified,
			pendingCount: byProofStatus.pending,
			conflictCount: byProofStatus.conflict,
			unknownFieldsCount,
			totalSettledCost,
			totalHeldCost,
		},
		sourcesChecked: {
			decisionReceipts: matchingReceipts,
			workerTraces: input.filter?.agentId
				? scopedTraces.filter(
						(t) => t.lineage.agentId === input.filter?.agentId,
					).length
				: scopedTraces.length,
			databaseConnected: dbSnapshot !== null,
			tablesQueried: dbSnapshot?.tablesQueried ?? [],
		},
	};
}

// ---------------------------------------------------------------------------
// Redaction & Invariant Assertion Helper (for Audit Lane & Tests)
// ---------------------------------------------------------------------------

export function assertDecisionProvenanceRedacted(
	value: unknown,
	forbiddenCanaries: readonly string[] = [],
): { ok: boolean; violations: string[] } {
	const violations: string[] = [];

	function walk(node: unknown, path: string) {
		if (node === null || node === undefined) return;
		if (typeof node === "string") {
			if (hasSecretPattern(node)) {
				violations.push(`${path}: matched secret/url pattern`);
			}
			for (const canary of forbiddenCanaries) {
				if (canary && node.includes(canary)) {
					violations.push(`${path}: leaked forbidden canary`);
				}
			}
			return;
		}
		if (Array.isArray(node)) {
			for (let i = 0; i < node.length; i++) walk(node[i], `${path}[${i}]`);
			return;
		}
		if (typeof node === "object") {
			const obj = node as Record<string, unknown>;
			for (const [k, v] of Object.entries(obj)) {
				if (
					FORBIDDEN_PROVENANCE_KEYS.has(k) ||
					(k === "brokerHandleId" && v !== null)
				) {
					violations.push(`${path}.${k}: forbidden key present`);
				}
				if (k === "inferred" && v !== false) {
					violations.push(`${path}.${k}: inferred approval is forbidden`);
				}
				walk(v, `${path}.${k}`);
			}
		}
	}

	walk(value, "$");
	return { ok: violations.length === 0, violations };
}

// ---------------------------------------------------------------------------
// Versioned Example for Audit Lane (PA-12 / PA-16)
// ---------------------------------------------------------------------------

export function buildDecisionProvenanceAuditExample(): DecisionProvenanceAuditExample {
	const soloScope: DecisionScope = {
		personId: "person_solo_synthetic",
		workspaceId: "workspace_solo_synthetic",
		goalId: "goal_solo_travel_v1",
	};
	const teamScope: DecisionScope = {
		personId: "person_team_synthetic",
		workspaceId: "workspace_team_synthetic",
		goalId: "goal_team_brief_v1",
	};
	const grantV1 =
		"11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333/44444444-4444-4444-8444-444444444444";
	const grantV2 =
		"11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222/33333333-3333-4333-8333-333333333333/55555555-5555-4555-8555-555555555555";
	const sourceGrant = `${grantV1}/66666666-6666-4666-8666-666666666666`;
	const teamGrant =
		"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/cccccccc-cccc-4ccc-8ccc-cccccccccccc/dddddddd-dddd-4ddd-8ddd-dddddddddddd";

	const soloRecords: DecisionProvenanceRecord[] = [
		{
			schema: DECISION_PROVENANCE_SCHEMA,
			decisionId: "dec_solo_allow_01",
			recordedAt: "2026-12-22T10:00:00.000Z",
			operationId: "op_solo_connector_read_01",
			parentOperationId: null,
			surface: "capability_broker",
			outcome: "allow",
			reasonCode: "broker_completed",
			scope: soloScope,
			trigger: {
				mode: "request",
				turnTrigger: "request",
				claimReason: "request",
				triggerId: "trig_solo_01",
				causeOperationId: null,
			},
			actor: {
				executionId: "exec_solo_source_01",
				agentId: "agent_mirla_primary",
				agentRevision: "arev_primary_01",
				rootAgentId: "agent_mirla_primary",
				role: "primary",
				narrowerThanRoot: false,
				taskId: "task_solo_01",
				parentTaskId: null,
				fence: "fence_solo_01",
				sourceId: "source_calendar_ro",
			},
			versions: {
				policyId: "policy_solo_default",
				policyRevision: "prev_01",
				grantRevision: sourceGrant,
				goalRevision: 1,
				taskRevision: 1,
				rosterRevision: "rrev_solo_01",
				brokerHandleId: null,
			},
			approval: {
				required: false,
				status: "not_required",
				approvalId: null,
				approverId: null,
				approverKind: null,
				approvedGrantRevision: null,
				approvedPolicyRevision: null,
				currentGrantRevision: sourceGrant,
				revokedAfterApproval: false,
				inferred: false,
			},
			cost: {
				status: "known",
				resource: "tokens",
				operationId: "op_solo_connector_read_01",
				reserved: 10,
				spent: 3,
				held: 0,
				ledgerState: "settled",
			},
			effect: {
				status: "verified",
				capability: "connector.read",
				destinationRef: "dest_calendar_synthetic",
				operationId: "op_solo_connector_read_01",
				brokerReceiptId: "br_solo_01",
				brokerOutcome: "completed",
				deliveryOutcome: null,
				commitmentEffectObserved: true,
				artifactRevision: "art_itinerary_v1",
				sideEffectOccurred: true,
			},
			evidenceRefs: {
				workerTraceOperation: "turn_solo_01",
				billingOperationId: "op_solo_connector_read_01",
				usageTracePresent: true,
				brokerReceiptId: "br_solo_01",
				commitmentEffectId: "op_solo_connector_read_01",
				workerReceiptId: "op_solo_connector_read_01",
				deliveryReceiptId: null,
				ownerDecisionBatchId: null,
				peerQuestionId: null,
				agentEventId: null,
			},
			unknowns: [],
			proofStatus: "verified",
		},
		{
			schema: DECISION_PROVENANCE_SCHEMA,
			decisionId: "dec_solo_deny_02",
			recordedAt: "2026-12-22T10:01:00.000Z",
			operationId: "op_solo_ungranted_write_02",
			parentOperationId: null,
			surface: "worker_policy",
			outcome: "deny",
			reasonCode: "policy_denied",
			scope: soloScope,
			trigger: {
				mode: "request",
				turnTrigger: "request",
				claimReason: "request",
				triggerId: "trig_solo_02",
				causeOperationId: null,
			},
			actor: {
				executionId: "exec_solo_direct_01",
				agentId: "agent_mirla_primary",
				agentRevision: "arev_primary_01",
				rootAgentId: "agent_mirla_primary",
				role: "primary",
				narrowerThanRoot: false,
				taskId: "task_solo_01",
				parentTaskId: null,
				fence: "fence_solo_01",
				sourceId: null,
			},
			versions: {
				policyId: "policy_solo_default",
				policyRevision: "prev_01",
				grantRevision: grantV1,
				goalRevision: 1,
				taskRevision: 1,
				rosterRevision: "rrev_solo_01",
				brokerHandleId: null,
			},
			approval: {
				required: false,
				status: "not_required",
				approvalId: null,
				approverId: null,
				approverKind: null,
				approvedGrantRevision: null,
				approvedPolicyRevision: null,
				currentGrantRevision: grantV1,
				revokedAfterApproval: false,
				inferred: false,
			},
			cost: {
				status: "known",
				resource: "tokens",
				operationId: "op_solo_ungranted_write_02",
				reserved: 0,
				spent: 0,
				held: 0,
				ledgerState: "not_applicable",
			},
			effect: {
				status: "none",
				capability: "external.send",
				destinationRef: "dest_external_blocked",
				operationId: "op_solo_ungranted_write_02",
				brokerReceiptId: null,
				brokerOutcome: null,
				deliveryOutcome: null,
				commitmentEffectObserved: false,
				artifactRevision: null,
				sideEffectOccurred: false,
			},
			evidenceRefs: {
				workerTraceOperation: "turn_solo_02",
				billingOperationId: null,
				usageTracePresent: false,
				brokerReceiptId: null,
				commitmentEffectId: null,
				workerReceiptId: null,
				deliveryReceiptId: null,
				ownerDecisionBatchId: null,
				peerQuestionId: null,
				agentEventId: null,
			},
			unknowns: [],
			proofStatus: "verified",
		},
		{
			schema: DECISION_PROVENANCE_SCHEMA,
			decisionId: "dec_solo_pending_03",
			recordedAt: "2026-12-22T10:02:00.000Z",
			operationId: "op_solo_approval_req_03",
			parentOperationId: null,
			surface: "worker_policy",
			outcome: "pending_approval",
			reasonCode: "approval_required",
			scope: soloScope,
			trigger: {
				mode: "wake",
				turnTrigger: "change",
				claimReason: "change",
				triggerId: "trig_solo_03",
				causeOperationId: null,
			},
			actor: {
				executionId: "exec_solo_direct_01",
				agentId: "agent_mirla_primary",
				agentRevision: "arev_primary_01",
				rootAgentId: "agent_mirla_primary",
				role: "primary",
				narrowerThanRoot: false,
				taskId: "task_solo_01",
				parentTaskId: null,
				fence: "fence_solo_02",
				sourceId: null,
			},
			versions: {
				policyId: "policy_solo_default",
				policyRevision: "prev_01",
				grantRevision: grantV1,
				goalRevision: 1,
				taskRevision: 2,
				rosterRevision: "rrev_solo_01",
				brokerHandleId: null,
			},
			approval: {
				required: true,
				status: "pending",
				approvalId: "appr_solo_03",
				approverId: null,
				approverKind: null,
				approvedGrantRevision: null,
				approvedPolicyRevision: null,
				currentGrantRevision: grantV1,
				revokedAfterApproval: false,
				inferred: false,
			},
			cost: {
				status: "known",
				resource: "tokens",
				operationId: "op_solo_approval_req_03",
				reserved: 1,
				spent: 0,
				held: 0,
				ledgerState: "settled",
			},
			effect: {
				status: "pending",
				capability: "booking.revise",
				destinationRef: "dest_booking_synthetic",
				operationId: "op_solo_approval_req_03",
				brokerReceiptId: null,
				brokerOutcome: null,
				deliveryOutcome: null,
				commitmentEffectObserved: false,
				artifactRevision: null,
				sideEffectOccurred: false,
			},
			evidenceRefs: {
				workerTraceOperation: "turn_solo_03",
				billingOperationId: "op_solo_approval_req_03",
				usageTracePresent: true,
				brokerReceiptId: null,
				commitmentEffectId: null,
				workerReceiptId: null,
				deliveryReceiptId: null,
				ownerDecisionBatchId: "appr_solo_03",
				peerQuestionId: null,
				agentEventId: null,
			},
			unknowns: [],
			proofStatus: "pending",
		},
		{
			schema: DECISION_PROVENANCE_SCHEMA,
			decisionId: "dec_solo_refusal_04",
			recordedAt: "2026-12-22T10:03:00.000Z",
			operationId: "op_solo_approval_req_03",
			parentOperationId: null,
			surface: "owner_decision",
			outcome: "refusal",
			reasonCode: "approval_refused",
			scope: soloScope,
			trigger: {
				mode: "request",
				turnTrigger: "request",
				claimReason: "request",
				triggerId: "trig_solo_04",
				causeOperationId: null,
			},
			actor: {
				executionId: "exec_solo_direct_01",
				agentId: "agent_mirla_primary",
				agentRevision: "arev_primary_01",
				rootAgentId: "agent_mirla_primary",
				role: "owner",
				narrowerThanRoot: false,
				taskId: "task_solo_01",
				parentTaskId: null,
				fence: "fence_solo_02",
				sourceId: null,
			},
			versions: {
				policyId: "policy_solo_default",
				policyRevision: "prev_01",
				grantRevision: grantV1,
				goalRevision: 1,
				taskRevision: 2,
				rosterRevision: "rrev_solo_01",
				brokerHandleId: null,
			},
			approval: {
				required: true,
				status: "refused",
				approvalId: "appr_solo_03",
				approverId: "person_solo_synthetic",
				approverKind: "owner",
				approvedGrantRevision: null,
				approvedPolicyRevision: null,
				currentGrantRevision: grantV1,
				revokedAfterApproval: false,
				inferred: false,
			},
			cost: {
				status: "known",
				resource: "tokens",
				operationId: "op_solo_approval_req_03",
				reserved: 1,
				spent: 0,
				held: 0,
				ledgerState: "settled",
			},
			effect: {
				status: "none",
				capability: "booking.revise",
				destinationRef: "dest_booking_synthetic",
				operationId: "op_solo_approval_req_03",
				brokerReceiptId: null,
				brokerOutcome: null,
				deliveryOutcome: null,
				commitmentEffectObserved: false,
				artifactRevision: null,
				sideEffectOccurred: false,
			},
			evidenceRefs: {
				workerTraceOperation: "turn_solo_03",
				billingOperationId: "op_solo_approval_req_03",
				usageTracePresent: true,
				brokerReceiptId: null,
				commitmentEffectId: null,
				workerReceiptId: null,
				deliveryReceiptId: null,
				ownerDecisionBatchId: "appr_solo_03",
				peerQuestionId: null,
				agentEventId: null,
			},
			unknowns: [],
			proofStatus: "verified",
		},
		{
			schema: DECISION_PROVENANCE_SCHEMA,
			decisionId: "dec_solo_stale_05",
			recordedAt: "2026-12-22T10:05:00.000Z",
			operationId: "op_solo_stale_after_revoke_05",
			parentOperationId: null,
			surface: "capability_broker",
			outcome: "stale_approval_after_revocation",
			reasonCode: "approval_stale_grant_rotated",
			scope: soloScope,
			trigger: {
				mode: "wake",
				turnTrigger: "change",
				claimReason: "retry",
				triggerId: "trig_solo_05",
				causeOperationId: null,
			},
			actor: {
				executionId: "exec_solo_source_01",
				agentId: "agent_mirla_primary",
				agentRevision: "arev_primary_01",
				rootAgentId: "agent_mirla_primary",
				role: "primary",
				narrowerThanRoot: false,
				taskId: "task_solo_01",
				parentTaskId: null,
				fence: "fence_solo_03",
				sourceId: "source_calendar_ro",
			},
			versions: {
				policyId: "policy_solo_default",
				policyRevision: "prev_02",
				grantRevision: sourceGrant,
				goalRevision: 2,
				taskRevision: 3,
				rosterRevision: "rrev_solo_01",
				brokerHandleId: null,
			},
			approval: {
				required: true,
				status: "stale_after_revocation",
				approvalId: "appr_solo_v1",
				approverId: "person_solo_synthetic",
				approverKind: "owner",
				approvedGrantRevision: sourceGrant,
				approvedPolicyRevision: "prev_01",
				currentGrantRevision: `${grantV2}/66666666-6666-4666-8666-666666666666`,
				revokedAfterApproval: true,
				inferred: false,
			},
			cost: {
				status: "known",
				resource: "toolCalls",
				operationId: "op_solo_stale_after_revoke_05",
				reserved: 0,
				spent: 0,
				held: 0,
				ledgerState: "not_applicable",
			},
			effect: {
				status: "unknown",
				capability: "connector.read",
				destinationRef: "dest_calendar_synthetic",
				operationId: "op_solo_stale_after_revoke_05",
				brokerReceiptId: "br_solo_revoked_05",
				brokerOutcome: "revoked",
				deliveryOutcome: null,
				commitmentEffectObserved: false,
				artifactRevision: null,
				sideEffectOccurred: null,
			},
			evidenceRefs: {
				workerTraceOperation: "turn_solo_05",
				billingOperationId: null,
				usageTracePresent: false,
				brokerReceiptId: "br_solo_revoked_05",
				commitmentEffectId: null,
				workerReceiptId: null,
				deliveryReceiptId: null,
				ownerDecisionBatchId: null,
				peerQuestionId: null,
				agentEventId: null,
			},
			unknowns: ["approval_binding_missing", "effect_receipt_missing"],
			proofStatus: "pending",
		},
	];

	const teamRecords: DecisionProvenanceRecord[] = [
		{
			schema: DECISION_PROVENANCE_SCHEMA,
			decisionId: "dec_team_peer_allow_01",
			recordedAt: "2026-12-22T11:00:00.000Z",
			operationId: "op_team_peer_research_01",
			parentOperationId: "op_team_root_delegate_00",
			surface: "peer_delegation",
			outcome: "allow",
			reasonCode: "narrower_peer_capability_allowed",
			scope: teamScope,
			trigger: {
				mode: "branch",
				turnTrigger: "request",
				claimReason: "branch",
				triggerId: "trig_team_branch_01",
				causeOperationId: "op_team_root_delegate_00",
			},
			actor: {
				executionId: "exec_team_peer_01",
				agentId: "agent_research_peer",
				agentRevision: "arev_peer_01",
				rootAgentId: "agent_mirla_primary",
				role: "peer",
				narrowerThanRoot: true,
				taskId: "task_team_child_01",
				parentTaskId: "task_team_root_01",
				fence: "fence_team_child_01",
				sourceId: null,
			},
			versions: {
				policyId: "policy_team_narrower_peer",
				policyRevision: "prev_team_01",
				grantRevision: teamGrant,
				goalRevision: 1,
				taskRevision: 1,
				rosterRevision: "rrev_team_01",
				brokerHandleId: null,
			},
			approval: {
				required: false,
				status: "not_required",
				approvalId: null,
				approverId: null,
				approverKind: null,
				approvedGrantRevision: null,
				approvedPolicyRevision: null,
				currentGrantRevision: teamGrant,
				revokedAfterApproval: false,
				inferred: false,
			},
			cost: {
				status: "known",
				resource: "tokens",
				operationId: "op_team_peer_research_01",
				reserved: 8,
				spent: 4,
				held: 0,
				ledgerState: "settled",
			},
			effect: {
				status: "verified",
				capability: "research.read",
				destinationRef: null,
				operationId: "op_team_peer_research_01",
				brokerReceiptId: null,
				brokerOutcome: null,
				deliveryOutcome: null,
				commitmentEffectObserved: true,
				artifactRevision: "art_peer_note_v1",
				sideEffectOccurred: true,
			},
			evidenceRefs: {
				workerTraceOperation: "turn_team_peer_01",
				billingOperationId: "op_team_peer_research_01",
				usageTracePresent: true,
				brokerReceiptId: null,
				commitmentEffectId: "op_team_peer_research_01",
				workerReceiptId: null,
				deliveryReceiptId: null,
				ownerDecisionBatchId: null,
				peerQuestionId: null,
				agentEventId: null,
			},
			unknowns: [],
			proofStatus: "verified",
		},
		{
			schema: DECISION_PROVENANCE_SCHEMA,
			decisionId: "dec_team_peer_deny_02",
			recordedAt: "2026-12-22T11:01:00.000Z",
			operationId: "op_team_peer_notify_blocked_02",
			parentOperationId: "op_team_root_delegate_00",
			surface: "peer_delegation",
			outcome: "deny",
			reasonCode: "narrower_peer_scope_denied",
			scope: teamScope,
			trigger: {
				mode: "branch",
				turnTrigger: "request",
				claimReason: "branch",
				triggerId: "trig_team_branch_01",
				causeOperationId: "op_team_root_delegate_00",
			},
			actor: {
				executionId: "exec_team_peer_01",
				agentId: "agent_research_peer",
				agentRevision: "arev_peer_01",
				rootAgentId: "agent_mirla_primary",
				role: "peer",
				narrowerThanRoot: true,
				taskId: "task_team_child_01",
				parentTaskId: "task_team_root_01",
				fence: "fence_team_child_01",
				sourceId: null,
			},
			versions: {
				policyId: "policy_team_narrower_peer",
				policyRevision: "prev_team_01",
				grantRevision: teamGrant,
				goalRevision: 1,
				taskRevision: 1,
				rosterRevision: "rrev_team_01",
				brokerHandleId: null,
			},
			approval: {
				required: false,
				status: "not_required",
				approvalId: null,
				approverId: null,
				approverKind: null,
				approvedGrantRevision: null,
				approvedPolicyRevision: null,
				currentGrantRevision: teamGrant,
				revokedAfterApproval: false,
				inferred: false,
			},
			cost: {
				status: "known",
				resource: "tokens",
				operationId: "op_team_peer_notify_blocked_02",
				reserved: 0,
				spent: 0,
				held: 0,
				ledgerState: "not_applicable",
			},
			effect: {
				status: "none",
				capability: "notify",
				destinationRef: "dest_owner_channel_blocked",
				operationId: "op_team_peer_notify_blocked_02",
				brokerReceiptId: null,
				brokerOutcome: null,
				deliveryOutcome: "denied",
				commitmentEffectObserved: false,
				artifactRevision: null,
				sideEffectOccurred: false,
			},
			evidenceRefs: {
				workerTraceOperation: "turn_team_peer_01",
				billingOperationId: null,
				usageTracePresent: false,
				brokerReceiptId: null,
				commitmentEffectId: null,
				workerReceiptId: null,
				deliveryReceiptId: null,
				ownerDecisionBatchId: null,
				peerQuestionId: null,
				agentEventId: null,
			},
			unknowns: [],
			proofStatus: "verified",
		},
		{
			schema: DECISION_PROVENANCE_SCHEMA,
			decisionId: "dec_team_missing_proof_03",
			recordedAt: "2026-12-22T11:02:00.000Z",
			operationId: "op_team_unreconciled_03",
			parentOperationId: "op_team_root_delegate_00",
			surface: "worker_policy",
			outcome: "allow",
			reasonCode: "policy_allowed",
			scope: teamScope,
			trigger: {
				mode: "branch",
				turnTrigger: "request",
				claimReason: "branch",
				triggerId: "trig_team_branch_02",
				causeOperationId: "op_team_root_delegate_00",
			},
			actor: {
				executionId: "exec_team_peer_01",
				agentId: "agent_research_peer",
				agentRevision: "arev_peer_01",
				rootAgentId: "agent_mirla_primary",
				role: "peer",
				narrowerThanRoot: true,
				taskId: "task_team_child_01",
				parentTaskId: "task_team_root_01",
				fence: "fence_team_child_01",
				sourceId: null,
			},
			versions: {
				policyId: "policy_team_narrower_peer",
				policyRevision: "prev_team_01",
				grantRevision: teamGrant,
				goalRevision: 1,
				taskRevision: 1,
				rosterRevision: "rrev_team_01",
				brokerHandleId: null,
			},
			approval: {
				required: false,
				status: "not_required",
				approvalId: null,
				approverId: null,
				approverKind: null,
				approvedGrantRevision: null,
				approvedPolicyRevision: null,
				currentGrantRevision: teamGrant,
				revokedAfterApproval: false,
				inferred: false,
			},
			cost: {
				status: "unknown",
				resource: "tokens",
				operationId: "op_team_unreconciled_03",
				reserved: 6,
				spent: null,
				held: null,
				ledgerState: "missing",
			},
			effect: {
				status: "unknown",
				capability: "research.read",
				destinationRef: null,
				operationId: "op_team_unreconciled_03",
				brokerReceiptId: null,
				brokerOutcome: null,
				deliveryOutcome: null,
				commitmentEffectObserved: false,
				artifactRevision: null,
				sideEffectOccurred: null,
			},
			evidenceRefs: {
				workerTraceOperation: null,
				billingOperationId: null,
				usageTracePresent: false,
				brokerReceiptId: null,
				commitmentEffectId: null,
				workerReceiptId: null,
				deliveryReceiptId: null,
				ownerDecisionBatchId: null,
				peerQuestionId: null,
				agentEventId: null,
			},
			unknowns: [
				"actor_unknown",
				"cost_unverified",
				"effect_receipt_missing",
				"worker_trace_missing",
			],
			proofStatus: "pending",
		},
	];

	return {
		schema: DECISION_PROVENANCE_SCHEMA,
		exampleVersion: DECISION_AUDIT_EXAMPLE_VERSION,
		generatedFor: "audit_lane",
		synthetic: true,
		invariants: [
			"allowlisted_metadata_only",
			"no_chain_of_thought_secrets_or_raw_inputs",
			"no_inferred_approvals",
			"strict_scope_isolation",
			"missing_proof_stays_pending",
		],
		solo: {
			scope: soloScope,
			records: soloRecords,
		},
		team: {
			scope: teamScope,
			records: teamRecords,
		},
	};
}
