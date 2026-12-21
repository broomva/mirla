import type { SQL } from "bun";
import type { LogLevel, WideEvent } from "evlog";
import { readFsLogs, writeToFs } from "evlog/fs";
import {
	isResource,
	type Principal,
	type Receipt,
	type Resource,
} from "../billing";
import { traceLimit } from "./trace-limit";

export const WORKER_TRACE_SCHEMA = "mirla.worker.trace.v1" as const;

export type TriggerMode = "request" | "wake" | "defer" | "branch" | "unknown";
export type TurnTrigger = "request" | "change" | "idle" | "none" | "unknown";
export type ClaimReason =
	| "request"
	| "change"
	| "wake"
	| "retry"
	| "recovery"
	| "branch"
	| "deferred"
	| "unknown";
export type TurnOutcomeStatus =
	| "notified"
	| "pending"
	| "attention_pending"
	| "limited"
	| "quiet"
	| "noted"
	| "requested"
	| "withheld"
	| "complete"
	| "idle"
	| "waiting"
	| "denied"
	| "approval"
	| "blocked"
	| "budget"
	| "interrupted"
	| "uncertain"
	| "reassess"
	| "deferred"
	| "declined"
	| "incompatible"
	| "error"
	| "unknown";
export type DecisionStatus =
	| "call"
	| "answer"
	| "yield"
	| "effort"
	| "malformed"
	| "error"
	| "aborted"
	| "none"
	| "unknown";
export type PolicyVerdict = "allow" | "deny" | "approval" | "error" | "unknown";
export type ToolStepStatus =
	| "succeeded"
	| "denied"
	| "approval"
	| "deferred"
	| "error"
	| "aborted"
	| "unknown";
export type LookupStatus =
	"verified" | "missing_evidence" | "error" | "unknown";
export type EffectStatus =
	| "verified"
	| "undispatched"
	| "deferred"
	| "pending_unknown"
	| "cancelled"
	| "invalid"
	| "unreconciled";
export type RetryReason =
	| "none"
	| "malformed_decision"
	| "recovery"
	| "tool_loop"
	| "effort_change"
	| "deferred"
	| "multiple";
export type ErrorCategory =
	| "none"
	| "credential_expired"
	| "execution_denied"
	| "delegation_denied"
	| "roster_denied"
	| "invalid_commitment"
	| "aborted"
	| "stale_lease"
	| "unknown_error";
export type GuardStatus = "yes" | "no" | "unknown";
export type CacheStatus = "known" | "unknown";
export type UsageStatus = "known" | "unknown";
export type ContextStatus = "observed" | "unknown";
export type LedgerReadStatus = "verified" | "skipped" | "unavailable";

export interface ModelCacheCounts {
	uncached: number;
	read: number;
	written: number;
}

export interface ModelTelemetryMetadata {
	provider?: string;
	modelVersion?: string;
	cache?: ModelCacheCounts;
}

export interface ParentOperationLink {
	operationId: string;
	parentOperationId: string | null;
}

export interface DecisionStepTrace {
	operationId: string | null;
	status: DecisionStatus;
	toolName: string | null;
	effortLevel: string | null;
}

export interface PolicyDecisionTrace {
	proposalKind: "model" | "call" | "answer" | "unknown";
	capability: string;
	verdict: PolicyVerdict;
}

export interface LookupTrace {
	operationId: string;
	status: LookupStatus;
	actual: number | null;
	durationMs: number;
}

export interface ToolStepTrace {
	operationId: string;
	name: string;
	kind: "tool" | "delivery";
	status: ToolStepStatus;
	durationMs: number;
	maximum: number;
	actual: number | null;
	guardPassed: GuardStatus;
	evidencePresent: boolean;
	artifactPresent: boolean;
	checkDiscrepancy: boolean | null;
}

export interface OperationEffectTrace {
	operationId: string;
	parentOperationId: string | null;
	kind: "model" | "tool" | "delivery" | "recovery" | "unknown";
	attempted: boolean;
	guardPassed: GuardStatus;
	reportedActual: number | null;
	ledgerResource: Resource | "unknown";
	ledgerState: Receipt["state"] | "missing" | "unknown";
	ledgerMaximum: number | null;
	ledgerSpent: number | null;
	ledgerHeld: number | null;
	ledgerReleased: number | null;
	ledgerInvalid: boolean | null;
	evidencePresent: boolean | null;
	effectStatus: EffectStatus;
}

export interface WorkerTracePayload {
	schema: typeof WORKER_TRACE_SCHEMA;
	operation: string;
	trigger: {
		mode: TriggerMode;
		turnTrigger: TurnTrigger;
		claimReason: ClaimReason;
		gapsCount: number;
	};
	lineage: {
		turnId: string;
		taskId: string | null;
		parentTaskId: string | null;
		executionId: string;
		sourceId: string | null;
		agentId: string | null;
		agentRevision: string | null;
		personId: string;
		workspaceId: string;
		goalId: string;
		grantRevision: string;
		revision: number | null;
		fence: string | null;
		operationIds: string[];
		parentOperations: ParentOperationLink[];
		childTaskIds: string[];
	};
	context: {
		status: ContextStatus;
		eventsCount: number | null;
		evidenceCount: number | null;
		artifactsCount: number | null;
		questionsCount: number | null;
		recentCount: number | null;
		capabilitiesCount: number | null;
		effortLevelsCount: number | null;
		resource: Resource | "unknown";
		spent: number | null;
		held: number | null;
		unknown: number | null;
		remaining: number | null;
	};
	decision: {
		status: DecisionStatus;
		outcome: TurnOutcomeStatus;
		malformedCount: number;
		steps: DecisionStepTrace[];
		policy: {
			allow: number;
			deny: number;
			approval: number;
			error: number;
			decisions: PolicyDecisionTrace[];
		};
	};
	model: {
		profile: string;
		provider: string;
		effortLevel: string;
		inferences: number;
		chunks: number;
		usage: {
			status: UsageStatus;
			reportedActual: number | null;
			maximum: number | null;
			unknownOperations: number;
		};
	};
	timing: {
		startedAt: string;
		durationMs: number;
		firstTokenMs: number | null;
		modelDurationMs: number;
		toolDurationMs: number;
		lookupDurationMs: number;
		deadlineRemainingMs: number | null;
		leaseRemainingMs: number | null;
	};
	cache: {
		status: CacheStatus;
		uncached: number | null;
		read: number | null;
		written: number | null;
	};
	retries: {
		attemptCount: number;
		modelRetries: number;
		recovery: boolean;
		pendingOperationId: string | null;
		lookupCount: number;
		retryReason: RetryReason;
		lookups: LookupTrace[];
	};
	tools: {
		callCount: number;
		deliveryCount: number;
		calls: ToolStepTrace[];
	};
	effects: {
		ledgerReadStatus: LedgerReadStatus;
		attempted: number;
		verified: number;
		undispatched: number;
		deferred: number;
		pendingUnknown: number;
		cancelled: number;
		invalid: number;
		unreconciled: number;
		missingEvidence: number;
		operations: OperationEffectTrace[];
	};
	errorCategory: ErrorCategory;
}

export type WorkerWideEvent = WideEvent & WorkerTracePayload;

export type LocalTraceSinkConfig =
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
			write: (event: WorkerWideEvent) => void | Promise<void>;
	  };

export interface WorkerTraceConfig {
	enabled: boolean;
	service?: string;
	provider?: string;
	sink: LocalTraceSinkConfig;
	readModelTelemetry?: (
		operationId: string,
	) => ModelTelemetryMetadata | null | undefined;
	onFailure?: () => void;
}

export interface LocalTraceSink {
	readonly enabled: boolean;
	readonly service: string;
	readonly provider: string;
	readModelTelemetry(operationId: string): {
		provider: string | null;
		modelVersion: string | null;
		cache: ModelCacheCounts | null;
	};
	emit(
		payload: WorkerTracePayload,
		level?: "info" | "warn" | "error",
	): Promise<WorkerWideEvent | null>;
	read(): Promise<WorkerWideEvent[]>;
	failures(): number;
	recordDrop?(): void;
}

export interface ReconciledOperation {
	operationId: string;
	parentId: string | null;
	traceEffectStatus: EffectStatus;
	traceReportedActual: number | null;
	ledgerResource: Resource;
	ledgerState: Receipt["state"];
	ledgerMaximum: number;
	ledgerSpent: number | null;
	ledgerHeld: number;
	ledgerInvalid: boolean;
	evidencePresent: boolean;
	chargeMatches: boolean;
}

export interface TraceLedgerReconciliation {
	matched: ReconciledOperation[];
	missingInLedger: string[];
	missingInTraces: string[];
	unknownUsage: Array<{
		operationId: string;
		ledgerState: Receipt["state"];
		ledgerSpent: number | null;
		ledgerHeld: number;
		evidencePresent: boolean;
	}>;
	mismatches: ReconciledOperation[];
	totals: {
		traceEvents: number;
		traceOperations: number;
		ledgerReceipts: number;
		settledSpent: number;
		held: number;
		unknownCount: number;
		missingEvidenceCount: number;
	};
}

const OPAQUE_ID = /^(?=.{1,128}$)[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)?$/;
const SECRET_PREFIX =
	/^(?:sk-|pk_|rk_|whsec_|ghp_|gho_|ghu_|ghs_|ghr_|github_pat_|aiza|akia|asia|xox[baprs]-|npm_|eyj)/i;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const MAX_COLLECTION = 64;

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
const outcomeStatuses = new Set<TurnOutcomeStatus>([
	"notified",
	"pending",
	"attention_pending",
	"limited",
	"quiet",
	"noted",
	"requested",
	"withheld",
	"complete",
	"idle",
	"waiting",
	"denied",
	"approval",
	"blocked",
	"budget",
	"interrupted",
	"uncertain",
	"reassess",
	"deferred",
	"declined",
	"incompatible",
	"error",
	"unknown",
]);
const decisionStatuses = new Set<DecisionStatus>([
	"call",
	"answer",
	"yield",
	"effort",
	"malformed",
	"error",
	"aborted",
	"none",
	"unknown",
]);
const policyVerdicts = new Set<PolicyVerdict>([
	"allow",
	"deny",
	"approval",
	"error",
	"unknown",
]);
const toolStatuses = new Set<ToolStepStatus>([
	"succeeded",
	"denied",
	"approval",
	"deferred",
	"error",
	"aborted",
	"unknown",
]);
const lookupStatuses = new Set<LookupStatus>([
	"verified",
	"missing_evidence",
	"error",
	"unknown",
]);
const effectStatuses = new Set<EffectStatus>([
	"verified",
	"undispatched",
	"deferred",
	"pending_unknown",
	"cancelled",
	"invalid",
	"unreconciled",
]);
const retryReasons = new Set<RetryReason>([
	"none",
	"malformed_decision",
	"recovery",
	"tool_loop",
	"effort_change",
	"deferred",
	"multiple",
]);
const errorCategories = new Set<ErrorCategory>([
	"none",
	"credential_expired",
	"execution_denied",
	"delegation_denied",
	"roster_denied",
	"invalid_commitment",
	"aborted",
	"stale_lease",
	"unknown_error",
]);
const guardStatuses = new Set<GuardStatus>(["yes", "no", "unknown"]);
const ledgerStates = new Set<Receipt["state"] | "missing" | "unknown">([
	"pool",
	"closed",
	"reserved",
	"started",
	"pending",
	"settled",
	"cancelled",
	"missing",
	"unknown",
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

export function sanitizeOpaqueId(value: unknown): string | null {
	if (typeof value !== "string") return null;
	if (!OPAQUE_ID.test(value)) return null;
	if (value.includes("//") || value.includes("..")) return null;
	if (value.split("/").some((part) => SECRET_PREFIX.test(part))) return null;
	return value;
}

export function sanitizeOpaqueLabel(
	value: unknown,
	fallback = "unknown",
): string {
	return sanitizeOpaqueId(value) ?? fallback;
}

function nonNegativeInt(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: null;
}

function signedInt(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value)
		? value
		: null;
}

function requiredCount(value: unknown): number {
	return nonNegativeInt(value) ?? 0;
}

function sanitizeTimestamp(value: unknown): string {
	if (typeof value === "string" && ISO_TIMESTAMP.test(value)) return value;
	return new Date().toISOString();
}

export function requireLocalDirectory(dir: unknown): string {
	if (
		typeof dir !== "string" ||
		!dir.trim() ||
		dir.includes("\0") ||
		/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(dir) ||
		dir.includes("://")
	) {
		throw new Error(
			"Local filesystem directory required; network drains are disallowed",
		);
	}
	return dir;
}

export function extractModelTelemetry(value: unknown): {
	provider: string | null;
	modelVersion: string | null;
	cache: ModelCacheCounts | null;
} {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { provider: null, modelVersion: null, cache: null };
	}
	const record = value as Record<string, unknown>;
	const raw =
		record.telemetry &&
		typeof record.telemetry === "object" &&
		!Array.isArray(record.telemetry)
			? (record.telemetry as Record<string, unknown>)
			: record;
	const provider = sanitizeOpaqueId(raw.provider);
	const modelVersion = sanitizeOpaqueId(raw.modelVersion);
	let cache: ModelCacheCounts | null = null;
	if (raw.cache && typeof raw.cache === "object" && !Array.isArray(raw.cache)) {
		const c = raw.cache as Record<string, unknown>;
		const uncached = nonNegativeInt(c.uncached);
		const read = nonNegativeInt(c.read);
		const written = nonNegativeInt(c.written);
		if (uncached !== null && read !== null && written !== null) {
			cache = { uncached, read, written };
		}
	}
	return { provider, modelVersion, cache };
}

export function mapOutcomeStatus(status: unknown): TurnOutcomeStatus {
	return pickEnum(outcomeStatuses, status, "unknown");
}
export function sanitizeWorkerTrace(
	input: WorkerTracePayload,
): WorkerTracePayload {
	const seenOps = new Set<string>();
	const operationIds: string[] = [];
	for (const id of input.lineage?.operationIds ?? []) {
		const clean = sanitizeOpaqueId(id);
		if (clean && !seenOps.has(clean) && operationIds.length < MAX_COLLECTION) {
			seenOps.add(clean);
			operationIds.push(clean);
		}
	}

	const parentOperations: ParentOperationLink[] = [];
	for (const link of input.lineage?.parentOperations ?? []) {
		if (parentOperations.length >= MAX_COLLECTION) break;
		const operationId = sanitizeOpaqueId(link?.operationId);
		if (!operationId) continue;
		parentOperations.push({
			operationId,
			parentOperationId: sanitizeOpaqueId(link.parentOperationId),
		});
	}

	const seenChildren = new Set<string>();
	const childTaskIds: string[] = [];
	for (const id of input.lineage?.childTaskIds ?? []) {
		const clean = sanitizeOpaqueId(id);
		if (
			clean &&
			!seenChildren.has(clean) &&
			childTaskIds.length < MAX_COLLECTION
		) {
			seenChildren.add(clean);
			childTaskIds.push(clean);
		}
	}

	const decisionSteps: DecisionStepTrace[] = [];
	for (const step of input.decision?.steps ?? []) {
		if (decisionSteps.length >= MAX_COLLECTION) break;
		decisionSteps.push({
			operationId: sanitizeOpaqueId(step?.operationId),
			status: pickEnum(decisionStatuses, step?.status, "unknown"),
			toolName: sanitizeOpaqueId(step?.toolName),
			effortLevel: sanitizeOpaqueId(step?.effortLevel),
		});
	}

	const policyDecisions: PolicyDecisionTrace[] = [];
	for (const item of input.decision?.policy?.decisions ?? []) {
		if (policyDecisions.length >= MAX_COLLECTION) break;
		const proposalKind =
			item?.proposalKind === "model" ||
			item?.proposalKind === "call" ||
			item?.proposalKind === "answer"
				? item.proposalKind
				: "unknown";
		policyDecisions.push({
			proposalKind,
			capability: sanitizeOpaqueLabel(item?.capability),
			verdict: pickEnum(policyVerdicts, item?.verdict, "unknown"),
		});
	}

	const lookups: LookupTrace[] = [];
	for (const item of input.retries?.lookups ?? []) {
		if (lookups.length >= MAX_COLLECTION) break;
		const operationId = sanitizeOpaqueId(item?.operationId);
		if (!operationId) continue;
		lookups.push({
			operationId,
			status: pickEnum(lookupStatuses, item?.status, "unknown"),
			actual: nonNegativeInt(item?.actual),
			durationMs: requiredCount(item?.durationMs),
		});
	}

	const toolCalls: ToolStepTrace[] = [];
	for (const call of input.tools?.calls ?? []) {
		if (toolCalls.length >= MAX_COLLECTION) break;
		const operationId = sanitizeOpaqueId(call?.operationId);
		if (!operationId) continue;
		toolCalls.push({
			operationId,
			name: sanitizeOpaqueLabel(call?.name),
			kind: call?.kind === "delivery" ? "delivery" : "tool",
			status: pickEnum(toolStatuses, call?.status, "unknown"),
			durationMs: requiredCount(call?.durationMs),
			maximum: requiredCount(call?.maximum),
			actual: nonNegativeInt(call?.actual),
			guardPassed: pickEnum(guardStatuses, call?.guardPassed, "unknown"),
			evidencePresent: Boolean(call?.evidencePresent),
			artifactPresent: Boolean(call?.artifactPresent),
			checkDiscrepancy:
				typeof call?.checkDiscrepancy === "boolean"
					? call.checkDiscrepancy
					: null,
		});
	}

	const operations: OperationEffectTrace[] = [];
	for (const op of input.effects?.operations ?? []) {
		if (operations.length >= MAX_COLLECTION) break;
		const operationId = sanitizeOpaqueId(op?.operationId);
		if (!operationId) continue;
		const kind =
			op?.kind === "model" ||
			op?.kind === "tool" ||
			op?.kind === "delivery" ||
			op?.kind === "recovery"
				? op.kind
				: "unknown";
		operations.push({
			operationId,
			parentOperationId: sanitizeOpaqueId(op?.parentOperationId),
			kind,
			attempted: Boolean(op?.attempted),
			guardPassed: pickEnum(guardStatuses, op?.guardPassed, "unknown"),
			reportedActual: nonNegativeInt(op?.reportedActual),
			ledgerResource: isResource(op?.ledgerResource)
				? op.ledgerResource
				: "unknown",
			ledgerState: pickEnum(ledgerStates, op?.ledgerState, "unknown"),
			ledgerMaximum: nonNegativeInt(op?.ledgerMaximum),
			ledgerSpent: nonNegativeInt(op?.ledgerSpent),
			ledgerHeld: nonNegativeInt(op?.ledgerHeld),
			ledgerReleased: nonNegativeInt(op?.ledgerReleased),
			ledgerInvalid:
				typeof op?.ledgerInvalid === "boolean" ? op.ledgerInvalid : null,
			evidencePresent:
				typeof op?.evidencePresent === "boolean" ? op.evidencePresent : null,
			effectStatus: pickEnum(effectStatuses, op?.effectStatus, "unreconciled"),
		});
	}

	const cacheUncached = nonNegativeInt(input.cache?.uncached);
	const cacheRead = nonNegativeInt(input.cache?.read);
	const cacheWritten = nonNegativeInt(input.cache?.written);
	const cacheKnown =
		input.cache?.status === "known" &&
		cacheUncached !== null &&
		cacheRead !== null &&
		cacheWritten !== null;

	const usageActual = nonNegativeInt(input.model?.usage?.reportedActual);
	const usageStatus: UsageStatus =
		input.model?.usage?.status === "known" && usageActual !== null
			? "known"
			: "unknown";

	const turnId = sanitizeOpaqueLabel(input.lineage?.turnId ?? input.operation);

	return {
		schema: WORKER_TRACE_SCHEMA,
		operation: turnId,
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
			gapsCount: requiredCount(input.trigger?.gapsCount),
		},
		lineage: {
			turnId,
			taskId: sanitizeOpaqueId(input.lineage?.taskId),
			parentTaskId: sanitizeOpaqueId(input.lineage?.parentTaskId),
			executionId: sanitizeOpaqueLabel(input.lineage?.executionId),
			sourceId: sanitizeOpaqueId(input.lineage?.sourceId),
			agentId: sanitizeOpaqueId(input.lineage?.agentId),
			agentRevision: sanitizeOpaqueId(input.lineage?.agentRevision),
			personId: sanitizeOpaqueLabel(input.lineage?.personId),
			workspaceId: sanitizeOpaqueLabel(input.lineage?.workspaceId),
			goalId: sanitizeOpaqueLabel(input.lineage?.goalId),
			grantRevision: sanitizeOpaqueLabel(input.lineage?.grantRevision),
			revision: nonNegativeInt(input.lineage?.revision),
			fence: sanitizeOpaqueId(input.lineage?.fence),
			operationIds,
			parentOperations,
			childTaskIds,
		},
		context: {
			status: input.context?.status === "observed" ? "observed" : "unknown",
			eventsCount: nonNegativeInt(input.context?.eventsCount),
			evidenceCount: nonNegativeInt(input.context?.evidenceCount),
			artifactsCount: nonNegativeInt(input.context?.artifactsCount),
			questionsCount: nonNegativeInt(input.context?.questionsCount),
			recentCount: nonNegativeInt(input.context?.recentCount),
			capabilitiesCount: nonNegativeInt(input.context?.capabilitiesCount),
			effortLevelsCount: nonNegativeInt(input.context?.effortLevelsCount),
			resource: isResource(input.context?.resource)
				? input.context.resource
				: "unknown",
			spent: nonNegativeInt(input.context?.spent),
			held: nonNegativeInt(input.context?.held),
			unknown: nonNegativeInt(input.context?.unknown),
			remaining: signedInt(input.context?.remaining),
		},
		decision: {
			status: pickEnum(decisionStatuses, input.decision?.status, "unknown"),
			outcome: mapOutcomeStatus(input.decision?.outcome),
			malformedCount: requiredCount(input.decision?.malformedCount),
			steps: decisionSteps,
			policy: {
				allow: requiredCount(input.decision?.policy?.allow),
				deny: requiredCount(input.decision?.policy?.deny),
				approval: requiredCount(input.decision?.policy?.approval),
				error: requiredCount(input.decision?.policy?.error),
				decisions: policyDecisions,
			},
		},
		model: {
			profile: sanitizeOpaqueLabel(input.model?.profile),
			provider: sanitizeOpaqueLabel(input.model?.provider),
			effortLevel: sanitizeOpaqueLabel(input.model?.effortLevel),
			inferences: requiredCount(input.model?.inferences),
			chunks: requiredCount(input.model?.chunks),
			usage: {
				status: usageStatus,
				reportedActual: usageStatus === "known" ? usageActual : null,
				maximum: nonNegativeInt(input.model?.usage?.maximum),
				unknownOperations: requiredCount(input.model?.usage?.unknownOperations),
			},
		},
		timing: {
			startedAt: sanitizeTimestamp(input.timing?.startedAt),
			durationMs: requiredCount(input.timing?.durationMs),
			firstTokenMs: nonNegativeInt(input.timing?.firstTokenMs),
			modelDurationMs: requiredCount(input.timing?.modelDurationMs),
			toolDurationMs: requiredCount(input.timing?.toolDurationMs),
			lookupDurationMs: requiredCount(input.timing?.lookupDurationMs),
			deadlineRemainingMs: signedInt(input.timing?.deadlineRemainingMs),
			leaseRemainingMs: signedInt(input.timing?.leaseRemainingMs),
		},
		cache: cacheKnown
			? {
					status: "known",
					uncached: cacheUncached,
					read: cacheRead,
					written: cacheWritten,
				}
			: {
					status: "unknown",
					uncached: null,
					read: null,
					written: null,
				},
		retries: {
			attemptCount: requiredCount(input.retries?.attemptCount),
			modelRetries: requiredCount(input.retries?.modelRetries),
			recovery: Boolean(input.retries?.recovery),
			pendingOperationId: sanitizeOpaqueId(input.retries?.pendingOperationId),
			lookupCount: requiredCount(input.retries?.lookupCount),
			retryReason: pickEnum(retryReasons, input.retries?.retryReason, "none"),
			lookups,
		},
		tools: {
			callCount: requiredCount(input.tools?.callCount),
			deliveryCount: requiredCount(input.tools?.deliveryCount),
			calls: toolCalls,
		},
		effects: {
			ledgerReadStatus:
				input.effects?.ledgerReadStatus === "verified" ||
				input.effects?.ledgerReadStatus === "skipped" ||
				input.effects?.ledgerReadStatus === "unavailable"
					? input.effects.ledgerReadStatus
					: "unavailable",
			attempted: requiredCount(input.effects?.attempted),
			verified: requiredCount(input.effects?.verified),
			undispatched: requiredCount(input.effects?.undispatched),
			deferred: requiredCount(input.effects?.deferred),
			pendingUnknown: requiredCount(input.effects?.pendingUnknown),
			cancelled: requiredCount(input.effects?.cancelled),
			invalid: requiredCount(input.effects?.invalid),
			unreconciled: requiredCount(input.effects?.unreconciled),
			missingEvidence: requiredCount(input.effects?.missingEvidence),
			operations,
		},
		errorCategory: pickEnum(errorCategories, input.errorCategory, "none"),
	};
}

const writeTrace = traceLimit(100);
const notifyFailure = traceLimit(100);

function isWorkerWideEvent(event: WideEvent): event is WorkerWideEvent {
	if (
		!event ||
		typeof event !== "object" ||
		event.schema !== WORKER_TRACE_SCHEMA
	)
		return false;
	const row = event as Partial<WorkerWideEvent>;
	return (
		typeof row.lineage?.personId === "string" &&
		typeof row.lineage.workspaceId === "string" &&
		typeof row.lineage.goalId === "string" &&
		typeof row.lineage.turnId === "string" &&
		Array.isArray(row.effects?.operations) &&
		row.effects.operations.every((op) => typeof op?.operationId === "string") &&
		Array.isArray(row.tools?.calls) &&
		Array.isArray(row.retries?.lookups) &&
		typeof row.decision?.policy?.deny === "number" &&
		typeof row.timing?.durationMs === "number" &&
		typeof row.model?.inferences === "number" &&
		typeof row.cache?.status === "string"
	);
}

export function createLocalTraceSink(
	config: WorkerTraceConfig,
): LocalTraceSink {
	const enabled = Boolean(config.enabled);
	const service = sanitizeOpaqueLabel(config.service, "mirla-worker");
	const provider = sanitizeOpaqueLabel(config.provider, "unknown");
	const memoryBuffer: WorkerWideEvent[] = [];
	const maxEvents =
		config.sink.kind === "memory"
			? Math.max(1, nonNegativeInt(config.sink.maxEvents) ?? 500)
			: 0;
	let failureCount = 0;

	function recordFailure() {
		failureCount++;
		if (config.onFailure) void notifyFailure(async () => config.onFailure?.());
	}

	if (enabled && config.sink.kind === "fs") {
		// Validate eagerly only if enabled and clearly malformed network path.
		requireLocalDirectory(config.sink.dir);
	}

	return {
		enabled,
		service,
		provider,
		readModelTelemetry(operationId: string) {
			if (!enabled || !config.readModelTelemetry) {
				return { provider: null, modelVersion: null, cache: null };
			}
			try {
				return extractModelTelemetry(config.readModelTelemetry(operationId));
			} catch {
				return { provider: null, modelVersion: null, cache: null };
			}
		},
		async emit(
			payload: WorkerTracePayload,
			level: "info" | "warn" | "error" = "info",
		): Promise<WorkerWideEvent | null> {
			if (!enabled) return null;
			const result = await writeTrace(async () => {
				// Use evlog's local file adapter directly. Its global emitter would
				// also deliver these fields to any drains configured by the host.
				const event: WorkerWideEvent = {
					...sanitizeWorkerTrace(payload),
					timestamp: new Date().toISOString(),
					level,
					service,
					environment: "local",
				};
				if (config.sink.kind === "fs") {
					const dir = requireLocalDirectory(config.sink.dir);
					const { maxFiles = 7, maxSizePerFile = 10 * 1024 * 1024 } =
						config.sink;
					if (!nonNegativeInt(maxFiles) || !nonNegativeInt(maxSizePerFile)) {
						throw new Error("Trace rotation requires positive integer limits");
					}
					await writeToFs(event, {
						dir,
						maxFiles,
						maxSizePerFile,
						pretty: false,
					});
				} else if (config.sink.kind === "memory") {
					memoryBuffer.push(structuredClone(event));
					while (memoryBuffer.length > maxEvents) memoryBuffer.shift();
				} else if (config.sink.kind === "custom") {
					await config.sink.write(structuredClone(event));
				} else {
					throw new Error("Unsupported local trace sink");
				}
				return event;
			});
			if (!result) recordFailure();
			return result;
		},
		async read(): Promise<WorkerWideEvent[]> {
			if (!enabled) return [];
			if (config.sink.kind === "memory") {
				return structuredClone(memoryBuffer);
			}
			if (config.sink.kind === "fs") {
				return await readLocalTraces({ dir: config.sink.dir });
			}
			return [];
		},
		recordDrop: recordFailure,
		failures(): number {
			return failureCount;
		},
	};
}

export async function readLocalTraces(options: {
	dir: string;
	since?: Date | string;
	until?: Date | string;
	level?: LogLevel | LogLevel[];
}): Promise<WorkerWideEvent[]> {
	const dir = requireLocalDirectory(options.dir);
	const events: WorkerWideEvent[] = [];
	for await (const event of readFsLogs({
		dir,
		since: options.since,
		until: options.until,
		level: options.level,
	})) {
		if (isWorkerWideEvent(event)) events.push(event);
	}
	return events;
}

export async function reconcileTracesWithLedger(
	db: SQL,
	principal: Pick<Principal, "personId" | "workspaceId" | "goalId">,
	traces: readonly WorkerWideEvent[],
): Promise<TraceLedgerReconciliation> {
	const [tables] = await db`
		SELECT
			(to_regclass('commitment_effect') IS NOT NULL) AS effects,
			(to_regclass('usage_traces') IS NOT NULL) AS traces`;
	const ledgerRows: Array<{
		operationId: string;
		parentId: string | null;
		resource: Resource;
		state: Receipt["state"];
		maximum: number;
		spent: number | null;
		held: number;
		invalid: boolean;
		evidencePresent: boolean;
	}> = tables?.effects
		? await db`
			SELECT
				b.operation_id AS "operationId",
				b.parent_id AS "parentId",
				b.resource,
				b.state,
				b.maximum::float8 AS maximum,
				b.spent::float8 AS spent,
				b.held::float8 AS held,
				b.invalid,
				(f.evidence IS NOT NULL) AS "evidencePresent"
			FROM billing_usage b
			LEFT JOIN commitment_effect f USING (operation_id)
			WHERE b.person_id = ${principal.personId}
			  AND b.workspace_id = ${principal.workspaceId}
			  AND b.goal_id = ${principal.goalId}
			ORDER BY b.operation_id`
		: tables?.traces
			? await db`
				SELECT
					b.operation_id AS "operationId",
					b.parent_id AS "parentId",
					b.resource,
					b.state,
					b.maximum::float8 AS maximum,
					b.spent::float8 AS spent,
					b.held::float8 AS held,
					b.invalid,
					(t.metadata->>'evidenceId' IS NOT NULL) AS "evidencePresent"
				FROM billing_usage b
				LEFT JOIN usage_traces t USING (operation_id)
				WHERE b.person_id = ${principal.personId}
				  AND b.workspace_id = ${principal.workspaceId}
				  AND b.goal_id = ${principal.goalId}
				ORDER BY b.operation_id`
			: await db`
				SELECT
					b.operation_id AS "operationId",
					b.parent_id AS "parentId",
					b.resource,
					b.state,
					b.maximum::float8 AS maximum,
					b.spent::float8 AS spent,
					b.held::float8 AS held,
					b.invalid,
					false AS "evidencePresent"
				FROM billing_usage b
				WHERE b.person_id = ${principal.personId}
				  AND b.workspace_id = ${principal.workspaceId}
				  AND b.goal_id = ${principal.goalId}
				ORDER BY b.operation_id`;

	const ledgerByOp = new Map(ledgerRows.map((row) => [row.operationId, row]));
	const traceByOp = new Map<
		string,
		Pick<OperationEffectTrace, "effectStatus" | "reportedActual">
	>();
	const conflicts = new Set<string>();
	function incomplete(status: EffectStatus) {
		return status === "pending_unknown" || status === "unreconciled";
	}

	let traceEvents = 0;
	for (const trace of traces) {
		const scope = trace.lineage;
		if (
			scope.personId !== principal.personId ||
			scope.workspaceId !== principal.workspaceId ||
			scope.goalId !== principal.goalId
		)
			continue;
		traceEvents++;
		for (const op of trace.effects?.operations ?? []) {
			// Writes can arrive out of order. Only incomplete observations can
			// be superseded. Never discard a contradictory terminal result or charge.
			const id = op.operationId;
			const prior = traceByOp.get(id);
			if (!prior) {
				traceByOp.set(id, {
					effectStatus: op.effectStatus,
					reportedActual: op.reportedActual,
				});
				continue;
			}
			if (op.reportedActual !== null) {
				if (
					prior.reportedActual !== null &&
					prior.reportedActual !== op.reportedActual
				)
					conflicts.add(id);
				prior.reportedActual ??= op.reportedActual;
			}
			if (prior.effectStatus === op.effectStatus) continue;
			if (incomplete(prior.effectStatus)) {
				if (op.effectStatus !== "unreconciled")
					prior.effectStatus = op.effectStatus;
			} else if (!incomplete(op.effectStatus)) conflicts.add(id);
		}
	}

	const matched: ReconciledOperation[] = [];
	const missingInLedger: string[] = [];
	const missingInTraces: string[] = [];
	const unknownUsage: TraceLedgerReconciliation["unknownUsage"] = [];
	const mismatches: ReconciledOperation[] = [];

	for (const [operationId, traceOp] of traceByOp) {
		const row = ledgerByOp.get(operationId);
		if (!row) {
			missingInLedger.push(operationId);
			continue;
		}
		const actual = traceOp.reportedActual;
		const settledWithProof =
			row.state === "settled" && row.spent !== null && row.evidencePresent;
		let chargeMatches =
			!conflicts.has(operationId) &&
			!row.invalid &&
			(row.state !== "settled" || actual === null || actual === row.spent);
		switch (traceOp.effectStatus) {
			case "cancelled":
				chargeMatches &&=
					row.state === "cancelled" && (actual === null || actual === 0);
				break;
			case "verified":
			case "deferred":
				chargeMatches &&= settledWithProof;
				break;
			case "undispatched":
				chargeMatches &&= settledWithProof && row.spent === 0;
				break;
			case "pending_unknown":
			case "unreconciled":
				// A later settlement may supersede an incomplete observation.
				chargeMatches &&= row.state !== "cancelled";
				break;
			// Invalid or unrecognized status cannot establish a match.
			default:
				chargeMatches = false;
		}
		const entry: ReconciledOperation = {
			operationId,
			parentId: row.parentId,
			traceEffectStatus: conflicts.has(operationId)
				? "invalid"
				: traceOp.effectStatus,
			traceReportedActual: conflicts.has(operationId)
				? null
				: traceOp.reportedActual,
			ledgerResource: row.resource,
			ledgerState: row.state,
			ledgerMaximum: row.maximum,
			ledgerSpent: row.spent,
			ledgerHeld: row.held,
			ledgerInvalid: row.invalid,
			evidencePresent: row.evidencePresent,
			chargeMatches,
		};
		matched.push(entry);
		if (!chargeMatches) mismatches.push(entry);
	}

	let settledSpent = 0;
	let held = 0;
	let missingEvidenceCount = 0;

	for (const row of ledgerRows) {
		if (row.state === "settled" && row.spent !== null) {
			settledSpent += row.spent;
		}
		held += row.held;

		if (!traceByOp.has(row.operationId)) {
			missingInTraces.push(row.operationId);
		}
		if (row.state === "cancelled") continue;
		if (!row.evidencePresent) missingEvidenceCount++;
		if (
			row.spent === null ||
			row.state === "started" ||
			row.state === "pending" ||
			!row.evidencePresent
		) {
			unknownUsage.push({
				operationId: row.operationId,
				ledgerState: row.state,
				ledgerSpent: row.spent,
				ledgerHeld: row.held,
				evidencePresent: row.evidencePresent,
			});
		}
	}

	return {
		matched,
		missingInLedger,
		missingInTraces,
		unknownUsage,
		mismatches,
		totals: {
			traceEvents,
			traceOperations: traceByOp.size,
			ledgerReceipts: ledgerRows.length,
			settledSpent,
			held,
			unknownCount: unknownUsage.length,
			missingEvidenceCount,
		},
	};
}
