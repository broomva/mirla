import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SQL, TransactionSQL } from "bun";
import { isResource } from "../billing";
import {
	DECISION_PROVENANCE_SCHEMA,
	DECISION_RECEIPT_SCHEMA,
	type DecisionProvenanceRecord,
	type DecisionReceipt,
	type DecisionScope,
	opaqueReferenceHash,
	readDecisionReceipts,
	reconstructDecisionProvenance,
} from "./decision-provenance";
import {
	readLocalTraces,
	requireLocalDirectory,
	WORKER_TRACE_SCHEMA,
	type WorkerWideEvent,
} from "./evlog";
import {
	inRange,
	normalizeTimeRange,
	RedactionTracker,
	toIsoOrNull,
	validIdentifierInput,
} from "./owner-audit-redaction";
import {
	type AvailableTables,
	recheckOwnerReader,
	verifyOwnerReaderInTx,
} from "./owner-audit-stores";
import type {
	DecisionReceiptAdapter,
	DecisionReceiptBatch,
	DecisionReceiptKind,
	DecisionReceiptQuery,
	DecisionReceiptRecord,
	DecisionReceiptStatus,
	IntervalGapWindow,
	NormalizedTimeRange,
	OwnerAuditReader,
	OwnerAuditScope,
	ReaderAuthorizeHook,
	SourceIntervalCoverage,
} from "./owner-audit-types";

export const DEFAULT_DECISION_PROVENANCE_SOURCE_ID =
	"decision_provenance" as const;

export interface DecisionProvenanceAdapterOptions {
	readonly db: SQL;
	readonly reader: OwnerAuditReader;
	readonly sourceId?: string;
	readonly decisionDir?: string;
	readonly decisionReceipts?: readonly DecisionReceipt[];
	readonly traceDir?: string;
	readonly workerTraces?: readonly WorkerWideEvent[];
	readonly coverage?: readonly SourceIntervalCoverage[];
	readonly requireCoreTables?: boolean;
	readonly clock?: () => Date;
	readonly authorizeReader?: ReaderAuthorizeHook;
}

export type DecisionProvenanceErrorCode =
	| "decision_provenance_invalid_scope"
	| "decision_provenance_invalid_range"
	| "decision_provenance_invalid_clock"
	| "decision_provenance_unauthorized"
	| "decision_provenance_scope_violation"
	| "decision_provenance_source_unreadable"
	| "decision_provenance_read_failed";

class DecisionProvenanceAdapterError extends Error {
	readonly code: DecisionProvenanceErrorCode;

	constructor(code: DecisionProvenanceErrorCode) {
		super(code);
		this.name = "DecisionProvenanceAdapterError";
		this.code = code;
	}
}

interface ProvenanceTablePresence {
	readonly authTables: AvailableTables;
	readonly identityExecution: boolean;
	readonly workerReceipt: boolean;
	readonly billingReceipts: boolean;
	readonly usageTraces: boolean;
	readonly commitmentGoal: boolean;
	readonly commitmentTask: boolean;
	readonly commitmentEffect: boolean;
	readonly agentTask: boolean;
	readonly deliveryReceipt: boolean;
	readonly personalCommitment: boolean;
	readonly personalBatch: boolean;
	readonly workerDiscovery: boolean;
	readonly workerOwnerDecision: boolean;
	readonly workerOwnerResolution: boolean;
	readonly identitySource: boolean;
}

interface DeliveryCorroborationRow {
	readonly operationId: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly evidence: string | null;
	readonly outcome: string;
	readonly recordedAt: string;
	readonly agentId: string | null;
}

interface DiscoveryCorroborationRow {
	readonly batch: string;
	readonly operationId: string | null;
	readonly checkedAt: string | null;
}

interface InactiveSourceRow {
	readonly workspaceId: string;
	readonly goalId: string;
	readonly sourceId: string;
}

interface DbProvenanceContext {
	readonly authorizedWorkspaces: ReadonlySet<string>;
	readonly scopes: readonly DecisionScope[];
	readonly inactiveSourceKeys: ReadonlySet<string>;
	readonly inactiveSources: readonly InactiveSourceRow[];
	readonly activeSourceIds: ReadonlySet<string>;
	readonly missingCoreTables: readonly string[];
	readonly deliveryByOp: ReadonlyMap<string, DeliveryCorroborationRow>;
	readonly usageTraceTsByOp: ReadonlyMap<string, string>;
	readonly discoveryByOp: ReadonlyMap<string, DiscoveryCorroborationRow>;
	readonly discoveryByBatch: ReadonlyMap<string, DiscoveryCorroborationRow>;
	readonly resolutionTsByBatch: ReadonlyMap<string, string>;
}

interface LocalDirScanResult<T> {
	readonly configured: boolean;
	readonly deleted: boolean;
	readonly corruptLines: number;
	readonly items: readonly T[];
}

async function detectProvenanceTables(
	tx: TransactionSQL,
): Promise<ProvenanceTablePresence> {
	const [row] = await tx`
		SELECT
			(to_regclass('"user"') IS NOT NULL) AS "user",
			(to_regclass('"session"') IS NOT NULL) AS "session",
			(to_regclass('identity_person') IS NOT NULL) AS "identityPerson",
			(to_regclass('identity_member') IS NOT NULL) AS "identityMember",
			(to_regclass('identity_goal') IS NOT NULL) AS "identityGoal",
			(to_regclass('identity_link') IS NOT NULL) AS "identityLink",
			(to_regclass('identity_source') IS NOT NULL) AS "identitySource",
			(to_regclass('identity_execution') IS NOT NULL) AS "identityExecution",
			(to_regclass('billing_usage') IS NOT NULL) AS "billingUsage",
			(to_regclass('billing_receipts') IS NOT NULL) AS "billingReceipts",
			(to_regclass('billing_cancellations') IS NOT NULL) AS "billingCancellations",
			(to_regclass('usage_traces') IS NOT NULL) AS "usageTraces",
			(to_regclass('commitment_goal') IS NOT NULL) AS "commitmentGoal",
			(to_regclass('commitment_task') IS NOT NULL) AS "commitmentTask",
			(to_regclass('commitment_effect') IS NOT NULL) AS "commitmentEffect",
			(to_regclass('personal_commitment') IS NOT NULL) AS "personalCommitment",
			(to_regclass('personal_batch') IS NOT NULL) AS "personalBatch",
			(to_regclass('agent_task') IS NOT NULL) AS "agentTask",
			(to_regclass('delivery_receipt') IS NOT NULL) AS "deliveryReceipt",
			(to_regclass('worker_receipt') IS NOT NULL) AS "workerReceipt",
			(to_regclass('worker_discovery') IS NOT NULL) AS "workerDiscovery",
			(to_regclass('worker_owner_decision') IS NOT NULL) AS "workerOwnerDecision",
			(to_regclass('worker_owner_resolution') IS NOT NULL) AS "workerOwnerResolution"
	`;
	const r = row as Record<string, boolean>;
	const authTables: AvailableTables = {
		user: Boolean(r.user),
		session: Boolean(r.session),
		identityPerson: Boolean(r.identityPerson),
		identityMember: Boolean(r.identityMember),
		identityGoal: Boolean(r.identityGoal),
		identityLink: Boolean(r.identityLink),
		identitySource: Boolean(r.identitySource),
		billingUsage: Boolean(r.billingUsage),
		billingReceipts: Boolean(r.billingReceipts),
		billingCancellations: Boolean(r.billingCancellations),
		usageTraces: Boolean(r.usageTraces),
		replayRecords: false,
		replayAudit: false,
		workspaceProject: false,
		workspaceProjectHasIsolation: false,
		workspaceRevision: false,
		workspacePublication: false,
		memoryRecord: false,
		memoryDisclosure: false,
		commitmentGoal: Boolean(r.commitmentGoal),
		commitmentRevision: false,
		commitmentTask: Boolean(r.commitmentTask),
		commitmentEffect: Boolean(r.commitmentEffect),
		commitmentArtifact: false,
		personalCommitment: Boolean(r.personalCommitment),
		personalBatch: Boolean(r.personalBatch),
		personalChange: false,
		skillVersion: false,
		agentIdentity: false,
		agentRoster: false,
		agentTask: Boolean(r.agentTask),
		agentEvent: false,
		agentRequest: false,
		agentFindingEvent: false,
		agentFindingTurn: false,
		agentPeerQuestion: false,
		deliveryPolicy: false,
		deliveryResult: false,
		deliveryReceipt: Boolean(r.deliveryReceipt),
		deliveryAttention: false,
		deliveryOfferReply: false,
		deliveryTopic: false,
		workerDiscovery: Boolean(r.workerDiscovery),
		workerOwnerDecision: Boolean(r.workerOwnerDecision),
		workerOwnerResolution: Boolean(r.workerOwnerResolution),
		deliveryDiscoveryReceipt: false,
	};
	return {
		authTables,
		identityExecution: Boolean(r.identityExecution),
		workerReceipt: Boolean(r.workerReceipt),
		billingReceipts: Boolean(r.billingReceipts),
		usageTraces: Boolean(r.usageTraces),
		commitmentGoal: Boolean(r.commitmentGoal),
		commitmentTask: Boolean(r.commitmentTask),
		commitmentEffect: Boolean(r.commitmentEffect),
		agentTask: Boolean(r.agentTask),
		deliveryReceipt: Boolean(r.deliveryReceipt),
		personalCommitment: Boolean(r.personalCommitment),
		personalBatch: Boolean(r.personalBatch),
		workerDiscovery: Boolean(r.workerDiscovery),
		workerOwnerDecision: Boolean(r.workerOwnerDecision),
		workerOwnerResolution: Boolean(r.workerOwnerResolution),
		identitySource: Boolean(r.identitySource),
	};
}

function scopeKey(workspaceId: string, goalId: string): string {
	return `${workspaceId}\u0000${goalId}`;
}

function inactiveSourceKey(
	workspaceId: string,
	goalId: string,
	sourceId: string,
): string {
	return `${workspaceId}\u0000${goalId}\u0000${sourceId}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function scopeMatchesQuery(
	scope: Readonly<{
		personId?: unknown;
		workspaceId?: unknown;
		goalId?: unknown;
	}>,
	query: Readonly<DecisionReceiptQuery>,
	authorizedWorkspaces: ReadonlySet<string>,
): scope is DecisionScope {
	if (
		typeof scope.personId !== "string" ||
		typeof scope.workspaceId !== "string" ||
		typeof scope.goalId !== "string"
	) {
		return false;
	}
	if (scope.personId !== query.personId) return false;
	if (!authorizedWorkspaces.has(scope.workspaceId)) return false;
	if (
		query.workspaceId !== undefined &&
		scope.workspaceId !== query.workspaceId
	) {
		return false;
	}
	if (query.goalId !== undefined && scope.goalId !== query.goalId) {
		return false;
	}
	return (
		validIdentifierInput(scope.workspaceId) &&
		validIdentifierInput(scope.goalId)
	);
}

function readLocalDirectoryFiles(dir: string): {
	deleted: boolean;
	resolvedDir: string;
	files: string[];
} {
	if (typeof dir !== "string" || dir.trim().length === 0) {
		throw new DecisionProvenanceAdapterError(
			"decision_provenance_source_unreadable",
		);
	}
	const resolvedDir = resolve(dir);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(resolvedDir);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === "ENOENT") {
			return { deleted: true, resolvedDir, files: [] };
		}
		throw new DecisionProvenanceAdapterError(
			"decision_provenance_source_unreadable",
		);
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new DecisionProvenanceAdapterError(
			"decision_provenance_source_unreadable",
		);
	}
	try {
		requireLocalDirectory(resolvedDir);
	} catch {
		throw new DecisionProvenanceAdapterError(
			"decision_provenance_source_unreadable",
		);
	}
	let entries: string[];
	try {
		entries = readdirSync(resolvedDir)
			.filter((name) => name.endsWith(".jsonl"))
			.sort();
	} catch {
		throw new DecisionProvenanceAdapterError(
			"decision_provenance_source_unreadable",
		);
	}
	for (const name of entries) {
		const fullPath = join(resolvedDir, name);
		try {
			const fileStat = lstatSync(fullPath);
			if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
				throw new DecisionProvenanceAdapterError(
					"decision_provenance_source_unreadable",
				);
			}
		} catch (err) {
			if (err instanceof DecisionProvenanceAdapterError) throw err;
			throw new DecisionProvenanceAdapterError(
				"decision_provenance_source_unreadable",
			);
		}
	}
	return { deleted: false, resolvedDir, files: entries };
}

async function scanDecisionDir(
	dir: string | undefined,
	query: Readonly<DecisionReceiptQuery>,
	authorizedWorkspaces: ReadonlySet<string>,
): Promise<LocalDirScanResult<DecisionReceipt>> {
	if (dir === undefined) {
		return { configured: false, deleted: false, corruptLines: 0, items: [] };
	}
	const { deleted, resolvedDir, files } = readLocalDirectoryFiles(dir);
	if (deleted) {
		return { configured: true, deleted: true, corruptLines: 0, items: [] };
	}

	let corruptLines = 0;
	let inScopeSchemaLines = 0;
	for (const name of files) {
		let content: string;
		try {
			content = readFileSync(join(resolvedDir, name), "utf8");
		} catch {
			throw new DecisionProvenanceAdapterError(
				"decision_provenance_source_unreadable",
			);
		}
		for (const rawLine of content.split(String.fromCharCode(10))) {
			const line = rawLine.trim();
			if (!line) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				corruptLines += 1;
				continue;
			}
			if (!isPlainObject(parsed)) {
				corruptLines += 1;
				continue;
			}
			if (parsed.schema === WORKER_TRACE_SCHEMA) continue;
			if (parsed.schema !== DECISION_RECEIPT_SCHEMA) {
				corruptLines += 1;
				continue;
			}
			const rawScope = parsed.scope;
			if (!isPlainObject(rawScope)) {
				corruptLines += 1;
				continue;
			}
			if (
				typeof rawScope.personId !== "string" ||
				!validIdentifierInput(rawScope.personId)
			) {
				corruptLines += 1;
				continue;
			}
			if (rawScope.personId !== query.personId) {
				continue;
			}
			if (
				typeof rawScope.workspaceId !== "string" ||
				typeof rawScope.goalId !== "string" ||
				!validIdentifierInput(rawScope.workspaceId) ||
				!validIdentifierInput(rawScope.goalId)
			) {
				corruptLines += 1;
				continue;
			}
			if (scopeMatchesQuery(rawScope, query, authorizedWorkspaces)) {
				inScopeSchemaLines += 1;
			}
		}
	}

	let reopened: DecisionReceipt[];
	try {
		reopened = await readDecisionReceipts({
			dir: resolvedDir,
		});
	} catch {
		throw new DecisionProvenanceAdapterError(
			"decision_provenance_source_unreadable",
		);
	}

	const scopedReceipts = reopened.filter((receipt) =>
		scopeMatchesQuery(receipt.scope, query, authorizedWorkspaces),
	);
	if (scopedReceipts.length < inScopeSchemaLines) {
		corruptLines += inScopeSchemaLines - scopedReceipts.length;
	}

	return {
		configured: true,
		deleted: false,
		corruptLines,
		items: scopedReceipts,
	};
}

async function scanTraceDir(
	dir: string | undefined,
	query: Readonly<DecisionReceiptQuery>,
	authorizedWorkspaces: ReadonlySet<string>,
): Promise<LocalDirScanResult<WorkerWideEvent>> {
	if (dir === undefined) {
		return { configured: false, deleted: false, corruptLines: 0, items: [] };
	}
	const { deleted, resolvedDir, files } = readLocalDirectoryFiles(dir);
	if (deleted) {
		return { configured: true, deleted: true, corruptLines: 0, items: [] };
	}

	let corruptLines = 0;
	let inScopeSchemaLines = 0;
	for (const name of files) {
		let content: string;
		try {
			content = readFileSync(join(resolvedDir, name), "utf8");
		} catch {
			throw new DecisionProvenanceAdapterError(
				"decision_provenance_source_unreadable",
			);
		}
		for (const rawLine of content.split(String.fromCharCode(10))) {
			const line = rawLine.trim();
			if (!line) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				corruptLines += 1;
				continue;
			}
			if (!isPlainObject(parsed)) {
				corruptLines += 1;
				continue;
			}
			if (parsed.schema === DECISION_RECEIPT_SCHEMA) continue;
			if (parsed.schema !== WORKER_TRACE_SCHEMA) {
				corruptLines += 1;
				continue;
			}
			const rawLineage = parsed.lineage;
			if (!isPlainObject(rawLineage)) {
				corruptLines += 1;
				continue;
			}
			if (
				typeof rawLineage.personId !== "string" ||
				!validIdentifierInput(rawLineage.personId)
			) {
				corruptLines += 1;
				continue;
			}
			if (rawLineage.personId !== query.personId) {
				continue;
			}
			if (
				typeof rawLineage.workspaceId !== "string" ||
				typeof rawLineage.goalId !== "string" ||
				!validIdentifierInput(rawLineage.workspaceId) ||
				!validIdentifierInput(rawLineage.goalId)
			) {
				corruptLines += 1;
				continue;
			}
			if (scopeMatchesQuery(rawLineage, query, authorizedWorkspaces)) {
				inScopeSchemaLines += 1;
			}
		}
	}

	let reopened: WorkerWideEvent[];
	try {
		reopened = await readLocalTraces({
			dir: resolvedDir,
		});
	} catch {
		throw new DecisionProvenanceAdapterError(
			"decision_provenance_source_unreadable",
		);
	}

	const scopedTraces = reopened.filter((trace) =>
		scopeMatchesQuery(trace.lineage, query, authorizedWorkspaces),
	);
	if (scopedTraces.length < inScopeSchemaLines) {
		corruptLines += inScopeSchemaLines - scopedTraces.length;
	}

	return {
		configured: true,
		deleted: false,
		corruptLines,
		items: scopedTraces,
	};
}

function sanitizeCoverageEntry(
	cov: SourceIntervalCoverage,
	defaultSourceId: string,
	range: NormalizedTimeRange,
	redactor: RedactionTracker,
): SourceIntervalCoverage {
	let hasInvalidTimestamp = false;
	const parsedStart =
		cov.coveredStart === null ? null : toIsoOrNull(cov.coveredStart);
	if (cov.coveredStart !== null && parsedStart === null) {
		hasInvalidTimestamp = true;
	}
	const parsedEnd =
		cov.coveredEnd === null ? null : toIsoOrNull(cov.coveredEnd);
	if (cov.coveredEnd !== null && parsedEnd === null) {
		hasInvalidTimestamp = true;
	}

	const sanitizedMissing: IntervalGapWindow[] | undefined = cov.missingIntervals
		? cov.missingIntervals.map((gap) => {
				const gapStart = toIsoOrNull(gap.start);
				const gapEnd = toIsoOrNull(gap.end);
				const invalidGapTs = gapStart === null || gapEnd === null;
				if (invalidGapTs) {
					hasInvalidTimestamp = true;
				}
				return {
					start: invalidGapTs ? range.start : gapStart,
					end: invalidGapTs ? range.end : gapEnd,
					reason:
						redactor.sanitizeReason(gap.reason) ??
						(invalidGapTs
							? "invalid_coverage_timestamp"
							: "decision_provenance_missing_interval"),
				};
			})
		: undefined;

	const sanitizedReason =
		cov.retentionReason !== undefined
			? (redactor.sanitizeReason(cov.retentionReason) ?? "retention_gap")
			: hasInvalidTimestamp
				? "invalid_coverage_timestamp"
				: undefined;

	return {
		sourceId: redactor.sanitizeSourceName(cov.sourceId, defaultSourceId),
		coveredStart: parsedStart,
		coveredEnd: parsedEnd,
		complete: cov.complete && !hasInvalidTimestamp,
		...(cov.deleted ? { deleted: true } : {}),
		...(sanitizedMissing ? { missingIntervals: sanitizedMissing } : {}),
		...(sanitizedReason !== undefined
			? { retentionReason: sanitizedReason }
			: {}),
	};
}

function buildSanitizedMetadata(
	record: DecisionProvenanceRecord,
	sourceDeleted: boolean,
	redactor: RedactionTracker,
	conflictWitness?: "policy_or_broker_claim" | "reopened_execution_evidence",
): Readonly<Record<string, unknown>> {
	const metadata: Record<string, unknown> = {
		schema: DECISION_PROVENANCE_SCHEMA,
		proofStatus: record.proofStatus,
		decisionOutcome: record.outcome,
		surface: record.surface,
		sideEffectOccurred: record.effect.sideEffectOccurred,
		effectStatus: record.effect.status,
		brokerOutcome: record.effect.brokerOutcome,
		commitmentEffectObserved: record.effect.commitmentEffectObserved,
		deliveryOutcome: redactor.sanitizeReason(record.effect.deliveryOutcome),
		approvalStatus: record.approval.status,
		approvalRequired: record.approval.required,
		revokedAfterApproval: record.approval.revokedAfterApproval,
		costStatus: record.cost.status,
		costLedgerState: record.cost.ledgerState,
		deletedSource: sourceDeleted,
		unknowns: [...record.unknowns].sort(),
		evidenceRefs: {
			workerReceiptId: redactor.sanitizeId(record.evidenceRefs.workerReceiptId),
			brokerReceiptId: redactor.sanitizeId(record.evidenceRefs.brokerReceiptId),
			deliveryReceiptId: redactor.sanitizeId(
				record.evidenceRefs.deliveryReceiptId,
			),
			commitmentEffectId: redactor.sanitizeId(
				record.evidenceRefs.commitmentEffectId,
			),
			billingOperationId: redactor.sanitizeId(
				record.evidenceRefs.billingOperationId,
			),
			workerTraceOperation: redactor.sanitizeId(
				record.evidenceRefs.workerTraceOperation,
			),
			approvalId: redactor.sanitizeId(record.approval.approvalId),
			ownerDecisionBatchId: redactor.sanitizeId(
				record.evidenceRefs.ownerDecisionBatchId,
			),
			peerQuestionId: redactor.sanitizeId(record.evidenceRefs.peerQuestionId),
			agentEventId: redactor.sanitizeId(record.evidenceRefs.agentEventId),
			usageTracePresent: record.evidenceRefs.usageTracePresent,
		},
	};
	if (conflictWitness !== undefined) {
		metadata.conflictWitness = conflictWitness;
	}
	return metadata;
}

function isDeliveryProvenanceRecord(record: DecisionProvenanceRecord): boolean {
	return (
		record.surface === "delivery_gate" ||
		record.effect.deliveryOutcome !== null ||
		record.evidenceRefs.deliveryReceiptId !== null
	);
}

function mapDeliveryStatus(
	deliveryOutcome: string | null,
	outcome: DecisionProvenanceRecord["outcome"],
	effectStatus: DecisionProvenanceRecord["effect"]["status"],
	proofStatus: DecisionProvenanceRecord["proofStatus"],
): DecisionReceiptStatus {
	if (deliveryOutcome === "accepted") {
		return proofStatus === "verified" ? "accepted" : "pending";
	}
	if (deliveryOutcome === "silent") return "silent";
	if (
		deliveryOutcome === "attention_pending" ||
		outcome === "pending_approval"
	) {
		return "waiting";
	}
	if (
		deliveryOutcome === "denied" ||
		outcome === "deny" ||
		outcome === "refusal" ||
		outcome === "stale_approval_after_revocation"
	) {
		return "denied";
	}
	if (
		deliveryOutcome === "rejected" ||
		deliveryOutcome === "failed" ||
		effectStatus === "failed"
	) {
		return "failed";
	}
	if (
		deliveryOutcome === "window" ||
		deliveryOutcome === "quiet" ||
		deliveryOutcome === "limited" ||
		deliveryOutcome === "stale" ||
		deliveryOutcome === "duplicate" ||
		deliveryOutcome === "abandoned"
	) {
		return "withheld";
	}
	return proofStatus === "pending" ? "pending" : "unknown";
}

function resolveOccurredAt(
	record: DecisionProvenanceRecord,
	dbContext: DbProvenanceContext,
	traceTsByOp: ReadonlyMap<string, string>,
): string | null {
	const direct = toIsoOrNull(record.recordedAt);
	if (direct !== null) return direct;

	if (record.operationId) {
		const delTs = dbContext.deliveryByOp.get(record.operationId)?.recordedAt;
		if (delTs) return delTs;
		const usageTs = dbContext.usageTraceTsByOp.get(record.operationId);
		if (usageTs) return usageTs;
		const discTs = dbContext.discoveryByOp.get(record.operationId)?.checkedAt;
		if (discTs) return discTs;
		const traceTs = traceTsByOp.get(record.operationId);
		if (traceTs) return traceTs;
	}

	const batchId = record.evidenceRefs.ownerDecisionBatchId;
	if (batchId) {
		const resTs = dbContext.resolutionTsByBatch.get(batchId);
		if (resTs) return resTs;
		const discTs = dbContext.discoveryByBatch.get(batchId)?.checkedAt;
		if (discTs) return discTs;
	}

	return null;
}

function mapProvenanceRecordToReceipts(
	record: DecisionProvenanceRecord,
	range: NormalizedTimeRange,
	dbContext: DbProvenanceContext,
	traceTsByOp: ReadonlyMap<string, string>,
	redactor: RedactionTracker,
): DecisionReceiptRecord[] {
	const occurredAt = resolveOccurredAt(record, dbContext, traceTsByOp);
	if (occurredAt !== null && !inRange(occurredAt, range)) {
		return [];
	}

	const sanitizedDecisionId = redactor.sanitizeId(record.decisionId);
	const receiptId =
		sanitizedDecisionId !== null && sanitizedDecisionId !== "[redacted]"
			? sanitizedDecisionId
			: opaqueReferenceHash(
					"dec",
					[
						record.decisionId ?? "",
						record.scope.workspaceId,
						record.scope.goalId,
						record.operationId ?? "",
						record.surface,
						record.outcome,
						record.reasonCode,
						occurredAt ?? "",
						record.actor.agentId ?? "",
						record.actor.taskId ?? "",
						record.evidenceRefs.workerReceiptId ?? "",
						record.evidenceRefs.brokerReceiptId ?? "",
						record.evidenceRefs.deliveryReceiptId ?? "",
						record.evidenceRefs.commitmentEffectId ?? "",
						record.evidenceRefs.ownerDecisionBatchId ?? "",
						record.evidenceRefs.peerQuestionId ?? "",
						record.evidenceRefs.agentEventId ?? "",
					].join("\u0000"),
				);
	const operationId = redactor.sanitizeId(record.operationId);
	const dbDel = record.operationId
		? dbContext.deliveryByOp.get(record.operationId)
		: undefined;
	const rawBatchId =
		record.evidenceRefs.ownerDecisionBatchId ??
		(record.operationId
			? (dbContext.discoveryByOp.get(record.operationId)?.batch ?? null)
			: null);
	const batchId = redactor.sanitizeId(rawBatchId);
	const revisionId = redactor.sanitizeId(record.effect.artifactRevision);
	const rawSourceId = record.actor.sourceId;
	const sourceId = redactor.sanitizeId(rawSourceId);
	const sourceDeleted =
		rawSourceId !== null &&
		dbContext.inactiveSourceKeys.has(
			inactiveSourceKey(
				record.scope.workspaceId,
				record.scope.goalId,
				rawSourceId,
			),
		);
	const capability = redactor.sanitizeId(record.effect.capability);
	const reasonCode = redactor.sanitizeReason(record.reasonCode);
	const deliveryOutcome = redactor.sanitizeReason(
		record.effect.deliveryOutcome ?? dbDel?.outcome ?? null,
	);
	const reportedUnits =
		record.cost.status === "known"
			? record.cost.spent
			: record.cost.status === "held"
				? record.cost.held
				: null;

	const isDelivery = isDeliveryProvenanceRecord(record);
	const agentId = redactor.sanitizeId(
		record.actor.agentId ?? (isDelivery ? (dbDel?.agentId ?? null) : null),
	);

	const baseFields = {
		receiptId,
		personId: record.scope.personId,
		workspaceId: record.scope.workspaceId,
		goalId: record.scope.goalId,
		agentId,
		operationId,
		batchId,
		revisionId,
		sourceId,
		occurredAt,
		capability,
		resource: isResource(record.cost.resource) ? record.cost.resource : null,
		reportedUnits,
		deliveryOutcome: isDelivery ? deliveryOutcome : null,
	};

	// Conflict must NEVER be downgraded to verified or plain pending_proof.
	// Emit two conflicting provenance witnesses under the same receiptId so
	// owner-audit quarantines the claim with verification: "conflicting" and
	// records a discrepancy while preserving all provenance evidence refs.
	if (record.proofStatus === "conflict") {
		let conflictKind: DecisionReceiptKind;
		if (isDelivery) {
			conflictKind = "delivery";
		} else if (
			record.outcome === "deny" ||
			record.outcome === "refusal" ||
			record.outcome === "stale_approval_after_revocation"
		) {
			conflictKind = "action_denied";
		} else if (record.outcome === "pending_approval") {
			conflictKind = "action_waiting";
		} else {
			conflictKind = "change";
		}

		const claimStatus: DecisionReceiptStatus =
			isDelivery && record.effect.deliveryOutcome !== null
				? mapDeliveryStatus(
						record.effect.deliveryOutcome,
						record.outcome,
						record.effect.status,
						"verified",
					)
				: record.outcome === "deny" ||
						record.outcome === "refusal" ||
						record.outcome === "stale_approval_after_revocation" ||
						record.effect.brokerOutcome === "denied"
					? "denied"
					: record.outcome === "pending_approval"
						? "waiting"
						: record.outcome === "allow"
							? "accepted"
							: "pending";

		const candidateReopenedStatus: DecisionReceiptStatus =
			isDelivery && dbDel !== undefined
				? mapDeliveryStatus(
						dbDel.outcome,
						record.outcome,
						record.effect.status,
						"verified",
					)
				: record.evidenceRefs.workerReceiptId !== null ||
						record.effect.commitmentEffectObserved === true ||
						record.effect.sideEffectOccurred === true
					? "attempted"
					: record.effect.status === "failed" ||
							record.effect.brokerOutcome === "failed"
						? "failed"
						: record.effect.sideEffectOccurred === false
							? isDelivery
								? "silent"
								: "denied"
							: "unknown";
		const reopenedStatus: DecisionReceiptStatus =
			candidateReopenedStatus === claimStatus
				? claimStatus === "unknown"
					? "pending"
					: "unknown"
				: candidateReopenedStatus;

		return [
			{
				...baseFields,
				kind: conflictKind,
				status: claimStatus,
				reasonCode: reasonCode ?? "provenance_conflict",
				evidenceRef: null,
				metadata: buildSanitizedMetadata(
					record,
					sourceDeleted,
					redactor,
					"policy_or_broker_claim",
				),
			},
			{
				...baseFields,
				kind: conflictKind,
				status: reopenedStatus,
				reasonCode: "provenance_evidence_conflict",
				evidenceRef: null,
				metadata: buildSanitizedMetadata(
					record,
					sourceDeleted,
					redactor,
					"reopened_execution_evidence",
				),
			},
		];
	}

	const verified = record.proofStatus === "verified";
	const metadata = buildSanitizedMetadata(record, sourceDeleted, redactor);

	if (isDelivery) {
		const status = mapDeliveryStatus(
			record.effect.deliveryOutcome ?? dbDel?.outcome ?? null,
			record.outcome,
			record.effect.status,
			record.proofStatus,
		);
		const evidenceRef = !verified
			? null
			: dbDel !== undefined
				? redactor.sanitizeId(dbDel.evidence)
				: redactor.sanitizeId(
						record.evidenceRefs.deliveryReceiptId ??
							record.evidenceRefs.commitmentEffectId ??
							record.evidenceRefs.workerReceiptId,
					);
		return [
			{
				...baseFields,
				kind: "delivery",
				status,
				reasonCode,
				evidenceRef,
				metadata,
			},
		];
	}

	if (
		record.outcome === "deny" ||
		record.outcome === "refusal" ||
		record.outcome === "stale_approval_after_revocation"
	) {
		const evidenceRef = verified
			? redactor.sanitizeId(
					record.evidenceRefs.brokerReceiptId ??
						record.evidenceRefs.commitmentEffectId ??
						record.evidenceRefs.workerReceiptId ??
						record.approval.approvalId ??
						record.evidenceRefs.workerTraceOperation ??
						record.decisionId,
				)
			: null;
		return [
			{
				...baseFields,
				kind: "action_denied",
				status: verified ? "denied" : "pending",
				reasonCode,
				evidenceRef,
				metadata,
			},
		];
	}

	if (record.outcome === "pending_approval") {
		const evidenceRef = verified
			? redactor.sanitizeId(
					record.approval.approvalId ??
						record.evidenceRefs.commitmentEffectId ??
						record.evidenceRefs.workerReceiptId ??
						record.decisionId,
				)
			: null;
		return [
			{
				...baseFields,
				kind: "action_waiting",
				status: "waiting",
				reasonCode,
				evidenceRef,
				metadata,
			},
		];
	}

	if (
		verified &&
		(record.reasonCode === "delivery_quiet" ||
			(record.effect.status === "none" &&
				record.effect.sideEffectOccurred === false))
	) {
		const evidenceRef = redactor.sanitizeId(
			record.evidenceRefs.commitmentEffectId ??
				record.evidenceRefs.workerReceiptId ??
				record.evidenceRefs.brokerReceiptId ??
				record.evidenceRefs.billingOperationId ??
				record.decisionId,
		);
		return [
			{
				...baseFields,
				kind: "quiet_check",
				status: "silent",
				reasonCode,
				evidenceRef,
				metadata,
			},
		];
	}

	const status: DecisionReceiptStatus = !verified
		? record.effect.status === "failed"
			? "failed"
			: "pending"
		: record.effect.status === "verified"
			? "accepted"
			: record.effect.status === "failed"
				? "failed"
				: "attempted";
	const evidenceRef = verified
		? redactor.sanitizeId(
				record.evidenceRefs.brokerReceiptId ??
					record.evidenceRefs.commitmentEffectId ??
					record.evidenceRefs.workerReceiptId ??
					record.evidenceRefs.billingOperationId ??
					record.decisionId,
			)
		: null;

	return [
		{
			...baseFields,
			kind: "change",
			status,
			reasonCode,
			evidenceRef,
			metadata,
		},
	];
}

export function createDecisionProvenanceAdapter(
	options: DecisionProvenanceAdapterOptions,
): DecisionReceiptAdapter {
	const initRedactor = new RedactionTracker();
	const sourceId = initRedactor.sanitizeSourceName(
		options.sourceId,
		DEFAULT_DECISION_PROVENANCE_SOURCE_ID,
	);
	const requireCoreTables = options.requireCoreTables !== false;

	return {
		sourceId,
		async read(
			query: Readonly<DecisionReceiptQuery>,
		): Promise<DecisionReceiptBatch> {
			try {
				if (
					!query ||
					!validIdentifierInput(query.personId) ||
					(query.workspaceId !== undefined &&
						!validIdentifierInput(query.workspaceId)) ||
					(query.goalId !== undefined &&
						(query.workspaceId === undefined ||
							!validIdentifierInput(query.goalId)))
				) {
					throw new DecisionProvenanceAdapterError(
						"decision_provenance_invalid_scope",
					);
				}

				const range = normalizeTimeRange({
					start: query.start,
					end: query.end,
				});
				if (!range) {
					throw new DecisionProvenanceAdapterError(
						"decision_provenance_invalid_range",
					);
				}

				const useWallClock = options.clock === undefined;
				const now = options.clock ? options.clock() : new Date();
				if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
					throw new DecisionProvenanceAdapterError(
						"decision_provenance_invalid_clock",
					);
				}

				// Strict owner boundary: adapter refuses to query any personId other than reader.personId.
				if (
					!options.reader ||
					!validIdentifierInput(options.reader.personId) ||
					options.reader.personId !== query.personId
				) {
					throw new DecisionProvenanceAdapterError(
						"decision_provenance_unauthorized",
					);
				}

				const auditScope: OwnerAuditScope = {
					personId: query.personId,
					workspaceId: query.workspaceId,
					goalId: query.goalId,
				};

				// Step 1: Verify reader authorization & take a consistent READ ONLY snapshot
				// of authorized scopes, deleted/inactive sources, and timestamp corroboration.
				const dbContext = await options.db.begin(
					"ISOLATION LEVEL REPEATABLE READ READ ONLY",
					async (tx): Promise<DbProvenanceContext> => {
						const presence = await detectProvenanceTables(tx);
						const auth = await verifyOwnerReaderInTx(
							tx,
							presence.authTables,
							options.reader,
							auditScope,
							now,
							useWallClock,
							options.authorizeReader,
						);
						if (!auth.authorized) {
							throw new DecisionProvenanceAdapterError(
								"decision_provenance_unauthorized",
							);
						}

						const authorizedWorkspaces = auth.authorizedWorkspaces;
						const scopeMap = new Map<string, DecisionScope>();
						const addScope = (workspaceId: string, goalId: string) => {
							if (!authorizedWorkspaces.has(workspaceId)) return;
							if (
								query.workspaceId !== undefined &&
								workspaceId !== query.workspaceId
							) {
								return;
							}
							if (query.goalId !== undefined && goalId !== query.goalId) {
								return;
							}
							if (
								!validIdentifierInput(workspaceId) ||
								!validIdentifierInput(goalId)
							) {
								return;
							}
							scopeMap.set(scopeKey(workspaceId, goalId), {
								personId: query.personId,
								workspaceId,
								goalId,
							});
						};

						if (query.workspaceId !== undefined && query.goalId !== undefined) {
							addScope(query.workspaceId, query.goalId);
						} else {
							if (presence.authTables.identityGoal) {
								const rows: Array<{ workspaceId: string; goalId: string }> =
									await tx`
										SELECT DISTINCT workspace_id AS "workspaceId", goal_id AS "goalId"
										FROM identity_goal
										WHERE person_id = ${query.personId}
										ORDER BY workspace_id, goal_id`;
								for (const r of rows) addScope(r.workspaceId, r.goalId);
							}
							if (presence.commitmentGoal) {
								const rows: Array<{ workspaceId: string; goalId: string }> =
									await tx`
										SELECT DISTINCT workspace_id AS "workspaceId", goal_id AS "goalId"
										FROM commitment_goal
										WHERE person_id = ${query.personId}
										ORDER BY workspace_id, goal_id`;
								for (const r of rows) addScope(r.workspaceId, r.goalId);
							}
							if (presence.billingReceipts) {
								const rows: Array<{ workspaceId: string; goalId: string }> =
									await tx`
										SELECT DISTINCT workspace_id AS "workspaceId", goal_id AS "goalId"
										FROM billing_receipts
										WHERE person_id = ${query.personId}
										ORDER BY workspace_id, goal_id`;
								for (const r of rows) addScope(r.workspaceId, r.goalId);
							}
							if (presence.identityExecution) {
								const rows: Array<{ workspaceId: string; goalId: string }> =
									await tx`
										SELECT DISTINCT workspace_id AS "workspaceId", goal_id AS "goalId"
										FROM identity_execution
										WHERE person_id = ${query.personId}
										ORDER BY workspace_id, goal_id`;
								for (const r of rows) addScope(r.workspaceId, r.goalId);
							}
						}

						const missingCoreTables: string[] = [];
						if (requireCoreTables) {
							if (!presence.billingReceipts) {
								missingCoreTables.push("billing_receipts");
							}
							if (!presence.commitmentEffect) {
								missingCoreTables.push("commitment_effect");
							}
							if (!presence.workerReceipt) {
								missingCoreTables.push("worker_receipt");
							}
						}

						const inactiveSourceKeys = new Set<string>();
						const inactiveSources: InactiveSourceRow[] = [];
						const activeSourceIds = new Set<string>();
						if (presence.identitySource) {
							const rows: Array<{
								workspaceId: string;
								goalId: string;
								sourceId: string;
								active: boolean;
							}> = await tx`
								SELECT
									workspace_id AS "workspaceId",
									goal_id AS "goalId",
									source_id AS "sourceId",
									active
								FROM identity_source
								WHERE person_id = ${query.personId}
								ORDER BY workspace_id, goal_id, source_id`;
							for (const r of rows) {
								if (!authorizedWorkspaces.has(r.workspaceId)) continue;
								if (
									query.workspaceId !== undefined &&
									r.workspaceId !== query.workspaceId
								) {
									continue;
								}
								if (query.goalId !== undefined && r.goalId !== query.goalId) {
									continue;
								}
								if (r.active) {
									activeSourceIds.add(r.sourceId);
								} else {
									const key = inactiveSourceKey(
										r.workspaceId,
										r.goalId,
										r.sourceId,
									);
									if (!inactiveSourceKeys.has(key)) {
										inactiveSourceKeys.add(key);
										inactiveSources.push({
											workspaceId: r.workspaceId,
											goalId: r.goalId,
											sourceId: r.sourceId,
										});
									}
								}
							}
						}

						const deliveryByOp = new Map<string, DeliveryCorroborationRow>();
						if (presence.deliveryReceipt && presence.commitmentGoal) {
							const canJoinAgent =
								presence.commitmentEffect &&
								presence.commitmentTask &&
								presence.agentTask;
							const rows: Array<{
								operationId: string;
								workspaceId: string;
								goalId: string;
								evidence: string | null;
								outcome: string;
								recordedAt: Date;
								agentId: string | null;
							}> = canJoinAgent
								? await tx`
									SELECT
										d.operation_id AS "operationId",
										g.workspace_id AS "workspaceId",
										g.goal_id AS "goalId",
										d.evidence,
										d.outcome,
										d.recorded_at AS "recordedAt",
										at.agent_id::text AS "agentId"
									FROM delivery_receipt d
									JOIN commitment_goal g ON g.id = d.goal
									LEFT JOIN commitment_effect e ON e.operation_id = d.operation_id
									LEFT JOIN commitment_task ct ON ct.id = e.task AND ct.goal = g.id
									LEFT JOIN agent_task at ON at.task = ct.id
									WHERE g.person_id = ${query.personId}
									ORDER BY d.recorded_at, d.operation_id`
								: await tx`
									SELECT
										d.operation_id AS "operationId",
										g.workspace_id AS "workspaceId",
										g.goal_id AS "goalId",
										d.evidence,
										d.outcome,
										d.recorded_at AS "recordedAt",
										NULL::text AS "agentId"
									FROM delivery_receipt d
									JOIN commitment_goal g ON g.id = d.goal
									WHERE g.person_id = ${query.personId}
									ORDER BY d.recorded_at, d.operation_id`;
							for (const r of rows) {
								if (!authorizedWorkspaces.has(r.workspaceId)) continue;
								if (
									query.workspaceId !== undefined &&
									r.workspaceId !== query.workspaceId
								) {
									continue;
								}
								if (query.goalId !== undefined && r.goalId !== query.goalId) {
									continue;
								}
								deliveryByOp.set(r.operationId, {
									operationId: r.operationId,
									workspaceId: r.workspaceId,
									goalId: r.goalId,
									evidence: r.evidence,
									outcome: r.outcome,
									recordedAt: r.recordedAt.toISOString(),
									agentId: r.agentId,
								});
							}
						}

						const usageTraceTsByOp = new Map<string, string>();
						if (presence.usageTraces && presence.billingReceipts) {
							const rows: Array<{
								operationId: string;
								workspaceId: string;
								goalId: string;
								recordedAt: Date;
							}> = await tx`
								SELECT
									t.operation_id AS "operationId",
									b.workspace_id AS "workspaceId",
									b.goal_id AS "goalId",
									t.recorded_at AS "recordedAt"
								FROM usage_traces t
								JOIN billing_receipts b ON b.operation_id = t.operation_id
								WHERE b.person_id = ${query.personId}
								ORDER BY t.recorded_at, t.operation_id`;
							for (const r of rows) {
								if (!authorizedWorkspaces.has(r.workspaceId)) continue;
								if (
									query.workspaceId !== undefined &&
									r.workspaceId !== query.workspaceId
								) {
									continue;
								}
								if (query.goalId !== undefined && r.goalId !== query.goalId) {
									continue;
								}
								usageTraceTsByOp.set(r.operationId, r.recordedAt.toISOString());
							}
						}

						const discoveryByOp = new Map<string, DiscoveryCorroborationRow>();
						const discoveryByBatch = new Map<
							string,
							DiscoveryCorroborationRow
						>();
						if (
							presence.workerDiscovery &&
							presence.personalBatch &&
							presence.personalCommitment
						) {
							const rows: Array<{
								batch: string;
								workspaceId: string;
								goalId: string;
								operationId: string | null;
								checkedAt: Date | null;
							}> = await tx`
								SELECT
									w.batch::text AS batch,
									c.workspace_id AS "workspaceId",
									c.goal_id AS "goalId",
									w.operation AS "operationId",
									w.checked_at AS "checkedAt"
								FROM worker_discovery w
								JOIN personal_batch pb ON pb.id = w.batch
								JOIN personal_commitment c ON c.id = pb.subscription
								WHERE c.person_id = ${query.personId}
								ORDER BY w.checked_at NULLS LAST, w.batch`;
							for (const r of rows) {
								if (!authorizedWorkspaces.has(r.workspaceId)) continue;
								if (
									query.workspaceId !== undefined &&
									r.workspaceId !== query.workspaceId
								) {
									continue;
								}
								if (query.goalId !== undefined && r.goalId !== query.goalId) {
									continue;
								}
								const entry: DiscoveryCorroborationRow = {
									batch: r.batch,
									operationId: r.operationId,
									checkedAt: r.checkedAt ? r.checkedAt.toISOString() : null,
								};
								discoveryByBatch.set(r.batch, entry);
								if (r.operationId) {
									discoveryByOp.set(r.operationId, entry);
								}
							}
						}

						const resolutionTsByBatch = new Map<string, string>();
						if (
							presence.workerOwnerDecision &&
							presence.workerOwnerResolution &&
							presence.personalBatch &&
							presence.personalCommitment &&
							presence.authTables.identityMember
						) {
							const workspaceFilter = query.workspaceId ?? null;
							const goalFilter = query.goalId ?? null;
							const rows: Array<{
								batch: string;
								workspaceId: string;
								goalId: string;
								resolvedAt: Date;
							}> = await tx`
								SELECT
									od.batch::text AS batch,
									c.workspace_id AS "workspaceId",
									c.goal_id AS "goalId",
									r.resolved_at AS "resolvedAt"
								FROM worker_owner_decision od
								JOIN worker_owner_resolution r ON r.batch = od.batch
								JOIN personal_batch pb ON pb.id = od.batch
								JOIN personal_commitment c ON c.id = pb.subscription
								JOIN identity_member m
								  ON m.person_id = c.person_id
								 AND m.workspace_id = c.workspace_id
								 AND m.active
								 AND m.role <> 'viewer'
								WHERE od.owner_id = ${query.personId}
								  AND c.person_id = ${query.personId}
								  AND (${workspaceFilter}::text IS NULL OR c.workspace_id = ${workspaceFilter})
								  AND (${goalFilter}::text IS NULL OR c.goal_id = ${goalFilter})
								ORDER BY r.resolved_at, od.batch`;
							for (const r of rows) {
								if (!authorizedWorkspaces.has(r.workspaceId)) continue;
								resolutionTsByBatch.set(r.batch, r.resolvedAt.toISOString());
							}
						}

						const scopes = [...scopeMap.values()].sort((a, b) =>
							a.workspaceId !== b.workspaceId
								? a.workspaceId < b.workspaceId
									? -1
									: 1
								: a.goalId < b.goalId
									? -1
									: a.goalId > b.goalId
										? 1
										: 0,
						);

						return {
							authorizedWorkspaces,
							scopes,
							inactiveSourceKeys,
							inactiveSources,
							activeSourceIds,
							missingCoreTables,
							deliveryByOp,
							usageTraceTsByOp,
							discoveryByOp,
							discoveryByBatch,
							resolutionTsByBatch,
						};
					},
				);

				// Step 2: Read optional local trusted host receipts and worker traces,
				// strictly scoped to authorized workspaces and query bounds.
				const decisionDirScan = await scanDecisionDir(
					options.decisionDir,
					query,
					dbContext.authorizedWorkspaces,
				);
				const traceDirScan = await scanTraceDir(
					options.traceDir,
					query,
					dbContext.authorizedWorkspaces,
				);

				const scopedInMemoryReceipts = (options.decisionReceipts ?? []).filter(
					(receipt) =>
						scopeMatchesQuery(
							receipt.scope,
							query,
							dbContext.authorizedWorkspaces,
						),
				);
				const scopedInMemoryTraces = (options.workerTraces ?? []).filter(
					(trace) =>
						scopeMatchesQuery(
							trace.lineage,
							query,
							dbContext.authorizedWorkspaces,
						),
				);

				const allScopedReceipts = [
					...decisionDirScan.items,
					...scopedInMemoryReceipts,
				];
				const allScopedTraces = [
					...traceDirScan.items,
					...scopedInMemoryTraces,
				];

				const traceTsByOp = new Map<string, string>();
				for (const trace of allScopedTraces) {
					const ts = toIsoOrNull(trace.timestamp);
					if (!ts) continue;
					if (trace.operation && !traceTsByOp.has(trace.operation)) {
						traceTsByOp.set(trace.operation, ts);
					}
					for (const op of trace.effects.operations) {
						if (op.operationId && !traceTsByOp.has(op.operationId)) {
							traceTsByOp.set(op.operationId, ts);
						}
					}
				}

				// Merge any authorized scopes discovered only from local receipts/traces
				const mergedScopeMap = new Map<string, DecisionScope>();
				for (const s of dbContext.scopes) {
					mergedScopeMap.set(scopeKey(s.workspaceId, s.goalId), s);
				}
				for (const r of allScopedReceipts) {
					mergedScopeMap.set(
						scopeKey(r.scope.workspaceId, r.scope.goalId),
						r.scope,
					);
				}
				for (const t of allScopedTraces) {
					mergedScopeMap.set(
						scopeKey(t.lineage.workspaceId, t.lineage.goalId),
						{
							personId: t.lineage.personId,
							workspaceId: t.lineage.workspaceId,
							goalId: t.lineage.goalId,
						},
					);
				}
				const scopes = [...mergedScopeMap.values()].sort((a, b) =>
					a.workspaceId !== b.workspaceId
						? a.workspaceId < b.workspaceId
							? -1
							: 1
						: a.goalId < b.goalId
							? -1
							: a.goalId > b.goalId
								? 1
								: 0,
				);

				const receiptsByScope = new Map<string, DecisionReceipt[]>();
				for (const r of allScopedReceipts) {
					const key = scopeKey(r.scope.workspaceId, r.scope.goalId);
					const list = receiptsByScope.get(key);
					if (list) list.push(r);
					else receiptsByScope.set(key, [r]);
				}
				const tracesByScope = new Map<string, WorkerWideEvent[]>();
				for (const t of allScopedTraces) {
					const key = scopeKey(t.lineage.workspaceId, t.lineage.goalId);
					const list = tracesByScope.get(key);
					if (list) list.push(t);
					else tracesByScope.set(key, [t]);
				}

				// Step 3: Reconstruct decision provenance per authorized scope via decision-provenance.
				const redactor = new RedactionTracker();
				const mappedReceipts: DecisionReceiptRecord[] = [];
				for (const scope of scopes) {
					const key = scopeKey(scope.workspaceId, scope.goalId);
					const report = await reconstructDecisionProvenance({
						scope,
						db: options.db,
						decisionReceipts: receiptsByScope.get(key) ?? [],
						workerTraces: tracesByScope.get(key) ?? [],
					});

					for (const record of report.records) {
						// Fail closed if provenance reconstruction ever returns a record outside query scope.
						if (
							record.scope.personId !== query.personId ||
							!dbContext.authorizedWorkspaces.has(record.scope.workspaceId) ||
							(query.workspaceId !== undefined &&
								record.scope.workspaceId !== query.workspaceId) ||
							(query.goalId !== undefined &&
								record.scope.goalId !== query.goalId)
						) {
							throw new DecisionProvenanceAdapterError(
								"decision_provenance_scope_violation",
							);
						}
						const mapped = mapProvenanceRecordToReceipts(
							record,
							range,
							dbContext,
							traceTsByOp,
							redactor,
						);
						mappedReceipts.push(...mapped);
					}
				}

				// Step 4: Re-verify reader authorization & workspace memberships after reconstruction
				// to prevent mid-read revocation leaks.
				const recheckNow = options.clock ? options.clock() : new Date();
				if (
					!(recheckNow instanceof Date) ||
					!Number.isFinite(recheckNow.getTime())
				) {
					throw new DecisionProvenanceAdapterError(
						"decision_provenance_invalid_clock",
					);
				}
				const stillAuthorized = await recheckOwnerReader(
					options.db,
					options.reader,
					auditScope,
					recheckNow,
					useWallClock,
					[...dbContext.authorizedWorkspaces],
					options.authorizeReader,
				);
				if (!stillAuthorized) {
					throw new DecisionProvenanceAdapterError(
						"decision_provenance_unauthorized",
					);
				}

				// Step 5: Assemble deterministic coverage & missing/deleted source markers.
				const coverage: SourceIntervalCoverage[] = [];
				if (options.coverage && options.coverage.length > 0) {
					for (const cov of options.coverage) {
						coverage.push(
							sanitizeCoverageEntry(cov, sourceId, range, redactor),
						);
					}
				} else {
					coverage.push({
						sourceId,
						coveredStart: range.start,
						coveredEnd: range.end,
						complete:
							dbContext.missingCoreTables.length === 0 &&
							!decisionDirScan.deleted &&
							decisionDirScan.corruptLines === 0 &&
							!traceDirScan.deleted &&
							traceDirScan.corruptLines === 0,
						...(dbContext.missingCoreTables.length > 0
							? {
									retentionReason: `missing_provenance_tables:${dbContext.missingCoreTables.join("/")}`,
								}
							: decisionDirScan.deleted
								? { retentionReason: "decision_receipt_dir_deleted" }
								: decisionDirScan.corruptLines > 0
									? { retentionReason: "corrupt_decision_receipt_lines" }
									: traceDirScan.deleted
										? { retentionReason: "trace_dir_deleted" }
										: traceDirScan.corruptLines > 0
											? { retentionReason: "corrupt_trace_lines" }
											: {}),
					});
				}

				for (const missingTable of dbContext.missingCoreTables) {
					coverage.push({
						sourceId: redactor.sanitizeSourceName(
							`${sourceId}:table:${missingTable}`,
							sourceId,
						),
						coveredStart: null,
						coveredEnd: null,
						complete: false,
						deleted: true,
						retentionReason: `provenance_table_missing:${missingTable}`,
					});
				}

				if (decisionDirScan.configured && decisionDirScan.deleted) {
					coverage.push({
						sourceId: redactor.sanitizeSourceName(
							`${sourceId}:decision_dir`,
							sourceId,
						),
						coveredStart: null,
						coveredEnd: null,
						complete: false,
						deleted: true,
						retentionReason: "decision_receipt_dir_deleted",
					});
				} else if (
					decisionDirScan.configured &&
					decisionDirScan.corruptLines > 0
				) {
					coverage.push({
						sourceId: redactor.sanitizeSourceName(
							`${sourceId}:decision_dir`,
							sourceId,
						),
						coveredStart: range.start,
						coveredEnd: range.end,
						complete: false,
						retentionReason: "corrupt_decision_receipt_lines",
					});
				}

				if (traceDirScan.configured && traceDirScan.deleted) {
					coverage.push({
						sourceId: redactor.sanitizeSourceName(
							`${sourceId}:trace_dir`,
							sourceId,
						),
						coveredStart: null,
						coveredEnd: null,
						complete: false,
						deleted: true,
						retentionReason: "trace_dir_deleted",
					});
				} else if (traceDirScan.configured && traceDirScan.corruptLines > 0) {
					coverage.push({
						sourceId: redactor.sanitizeSourceName(
							`${sourceId}:trace_dir`,
							sourceId,
						),
						coveredStart: range.start,
						coveredEnd: range.end,
						complete: false,
						retentionReason: "corrupt_trace_lines",
					});
				}

				const emittedInactiveCoverageIds = new Set<string>();
				for (const inactive of dbContext.inactiveSources) {
					const covSourceName = dbContext.activeSourceIds.has(inactive.sourceId)
						? redactor.sanitizeSourceName(
								`${inactive.workspaceId}/${inactive.goalId}/${inactive.sourceId}`,
								sourceId,
							)
						: redactor.sanitizeSourceName(inactive.sourceId, sourceId);
					if (emittedInactiveCoverageIds.has(covSourceName)) continue;
					emittedInactiveCoverageIds.add(covSourceName);
					coverage.push({
						sourceId: covSourceName,
						coveredStart: null,
						coveredEnd: null,
						complete: false,
						deleted: true,
						retentionReason: "identity_source_inactive",
					});
				}

				mappedReceipts.sort((a, b) => {
					const tsA = a.occurredAt ?? "";
					const tsB = b.occurredAt ?? "";
					if (tsA !== tsB) return tsA < tsB ? -1 : 1;
					if (a.receiptId !== b.receiptId) {
						return a.receiptId < b.receiptId ? -1 : 1;
					}
					const opA = a.operationId ?? "";
					const opB = b.operationId ?? "";
					if (opA !== opB) return opA < opB ? -1 : 1;
					return a.status < b.status ? -1 : a.status > b.status ? 1 : 0;
				});

				coverage.sort((a, b) => {
					if (a.sourceId !== b.sourceId) {
						return a.sourceId < b.sourceId ? -1 : 1;
					}
					const sA = a.coveredStart ?? "";
					const sB = b.coveredStart ?? "";
					return sA < sB ? -1 : sA > sB ? 1 : 0;
				});

				return {
					receipts: mappedReceipts,
					coverage,
				};
			} catch (err) {
				if (err instanceof DecisionProvenanceAdapterError) {
					throw err;
				}
				throw new DecisionProvenanceAdapterError(
					"decision_provenance_read_failed",
				);
			}
		},
	};
}
