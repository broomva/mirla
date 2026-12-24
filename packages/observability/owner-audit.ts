import { isResource, type Resource } from "../billing";
import {
	canonicalJson,
	canonicalPrettyJson,
	inRange,
	normalizeTimeRange,
	RedactionTracker,
	sha256Hex,
	toIsoOrNull,
	validIdentifierInput,
} from "./owner-audit-redaction";
import {
	computeIntervalGaps,
	type DbAuditSnapshot,
	type DeliveryReceiptRow,
	type LocalTraceSnapshot,
	readLocalTraceSnapshot,
	readOwnerAuditDbSnapshot,
	recheckOwnerReader,
} from "./owner-audit-stores";
import {
	type AgentActivityEntry,
	type AuditDiscrepancy,
	type ChangeEntry,
	type ChargeEntry,
	type ClaimVerification,
	type CountStatus,
	type DecisionReceiptBatch,
	type DecisionReceiptRecord,
	type DeliveryEntry,
	type DeniedActionEntry,
	type HoldEntry,
	type NormalizedTimeRange,
	OWNER_AUDIT_SCHEMA,
	type OwnerAuditExport,
	type OwnerAuditOptions,
	type OwnerAuditResult,
	type OwnerAuditSummary,
	type OwnerAuditVerificationResult,
	type ProvenanceSourceKind,
	type QuantifiedCount,
	type QuietCheckEntry,
	type ResourceChargeSummary,
	type RetentionGap,
	type VerificationDifference,
	type WaitingActionEntry,
} from "./owner-audit-types";

export {
	canonicalJson,
	canonicalPrettyJson,
	normalizeTimeRange,
	RedactionTracker,
	sha256Hex,
} from "./owner-audit-redaction";
export {
	computeIntervalGaps,
	readLocalTraceSnapshot,
} from "./owner-audit-stores";
export * from "./owner-audit-types";

const RESOURCES: readonly Resource[] = [
	"tokens",
	"providerMicros",
	"toolCalls",
	"runtimeMs",
	"storageBytes",
	"externalMicros",
];

function computeCountStatus(
	verified: number,
	unknown: number,
	hasCoverageGap: boolean,
): CountStatus {
	if (unknown > 0 || hasCoverageGap) {
		return verified > 0 ? "partial_unknown" : "unknown";
	}
	return verified === 0 ? "verified_zero" : "verified_nonzero";
}

function makeQuantifiedCount(
	verified: number,
	unknown: number,
	hasCoverageGap: boolean,
): QuantifiedCount {
	return {
		verified,
		unknown,
		status: computeCountStatus(verified, unknown, hasCoverageGap),
	};
}

function computeExportDigest(
	payload: Omit<OwnerAuditExport, "auditId" | "generatedAt" | "digest">,
): string {
	return sha256Hex(canonicalJson(payload));
}

function validateRequest(options: OwnerAuditOptions):
	| {
			readonly valid: true;
			readonly range: NormalizedTimeRange;
			readonly now: Date;
			readonly useWallClock: boolean;
	  }
	| {
			readonly valid: false;
			readonly status: "invalid_request" | "denied";
			readonly reason: string;
	  } {
	if (!options || typeof options !== "object") {
		return {
			valid: false,
			status: "invalid_request",
			reason: "missing_options",
		};
	}
	if (!options.reader || !options.scope) {
		return {
			valid: false,
			status: "invalid_request",
			reason: "missing_reader_or_scope",
		};
	}
	if (
		!validIdentifierInput(options.reader.personId) ||
		!validIdentifierInput(options.scope.personId)
	) {
		return {
			valid: false,
			status: "invalid_request",
			reason: "invalid_person_id",
		};
	}
	if (
		options.scope.workspaceId !== undefined &&
		!validIdentifierInput(options.scope.workspaceId)
	) {
		return {
			valid: false,
			status: "invalid_request",
			reason: "invalid_workspace_id",
		};
	}
	if (options.scope.goalId !== undefined) {
		if (
			options.scope.workspaceId === undefined ||
			!validIdentifierInput(options.scope.goalId)
		) {
			return {
				valid: false,
				status: "invalid_request",
				reason: "invalid_goal_scope",
			};
		}
	}
	const range = normalizeTimeRange(options.range);
	if (!range) {
		return {
			valid: false,
			status: "invalid_request",
			reason: "invalid_time_range",
		};
	}
	const useWallClock = options.clock === undefined;
	const now = options.clock ? options.clock() : new Date();
	if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
		return { valid: false, status: "invalid_request", reason: "invalid_clock" };
	}
	if (options.reader.personId !== options.scope.personId) {
		return { valid: false, status: "denied", reason: "unauthorized" };
	}
	return { valid: true, range, now, useWallClock };
}

function receiptFingerprint(record: DecisionReceiptRecord): string {
	return canonicalJson({
		receiptId: record.receiptId,
		personId: record.personId,
		workspaceId: record.workspaceId,
		goalId: record.goalId,
		agentId: record.agentId,
		operationId: record.operationId,
		batchId: record.batchId,
		revisionId: record.revisionId,
		sourceId: record.sourceId,
		occurredAt: toIsoOrNull(record.occurredAt) ?? record.occurredAt,
		kind: record.kind,
		status: record.status,
		capability: record.capability,
		reasonCode: record.reasonCode,
		evidenceRef: record.evidenceRef,
		resource: record.resource,
		reportedUnits: record.reportedUnits,
		deliveryOutcome: record.deliveryOutcome,
		metadata: record.metadata ?? null,
	});
}

function deliveryOutcomeMatchesStatus(
	dbOutcome: string,
	status: DecisionReceiptRecord["status"],
): boolean {
	switch (dbOutcome) {
		case "accepted":
			return status === "accepted";
		case "silent":
			return status === "silent";
		case "attention_pending":
			return status === "pending" || status === "waiting";
		case "denied":
			return status === "denied";
		case "rejected":
			return (
				status === "denied" || status === "failed" || status === "attempted"
			);
		case "quiet":
		case "window":
		case "limited":
			return (
				status === "withheld" || status === "denied" || status === "attempted"
			);
		case "stale":
		case "abandoned":
		case "duplicate":
			return (
				status === "failed" || status === "denied" || status === "attempted"
			);
		default:
			return status === dbOutcome;
	}
}

function buildAuditDocument(args: {
	readonly options: OwnerAuditOptions;
	readonly range: NormalizedTimeRange;
	readonly now: Date;
	readonly dbSnapshot: DbAuditSnapshot;
	readonly traceSnapshot: LocalTraceSnapshot;
	readonly adapterBatch: DecisionReceiptBatch | null;
	readonly adapterError: boolean;
}): OwnerAuditExport {
	const {
		options,
		range,
		now,
		dbSnapshot,
		traceSnapshot,
		adapterBatch,
		adapterError,
	} = args;
	const redactor = new RedactionTracker();

	const quietChecks: QuietCheckEntry[] = [];
	const changes: ChangeEntry[] = [];
	const deniedActions: DeniedActionEntry[] = [];
	const waitingActions: WaitingActionEntry[] = [];
	const charges: ChargeEntry[] = [];
	const holds: HoldEntry[] = [];
	const deliveries: DeliveryEntry[] = [];
	const retentionGaps: RetentionGap[] = [];
	const discrepancies: AuditDiscrepancy[] = [];
	const sources: Array<{
		readonly sourceKind: ProvenanceSourceKind;
		readonly sourceId: string;
		readonly status: "available" | "unavailable" | "deleted" | "partial";
		readonly recordCount: number;
	}> = [];

	let gapSeq = 0;
	let discSeq = 0;
	let duplicatesCollapsed = 0;
	let unverifiedDeliveryClaimsRejected = 0;
	let pendingQuietChecks = 0;
	let holdConflictCount = 0;
	const chargeDiscrepanciesByResource = new Map<Resource, number>();
	let chargeDiscrepanciesWithoutResource = 0;
	const recordChargeDiscrepancy = (resource: Resource | null) => {
		if (resource !== null) {
			chargeDiscrepanciesByResource.set(
				resource,
				(chargeDiscrepanciesByResource.get(resource) ?? 0) + 1,
			);
		} else {
			chargeDiscrepanciesWithoutResource += 1;
		}
	};

	const normalizeGapInstant = (
		raw: string | null,
		fallback: string | null,
	): string | null => {
		if (raw === null) return null;
		const normalized = toIsoOrNull(raw);
		if (normalized !== null) return normalized;
		// Record redaction telemetry for hostile/unparseable values without ever emitting raw bytes.
		redactor.sanitizeReason(raw);
		return fallback;
	};

	const addGap = (
		kind: RetentionGap["kind"],
		sourceKind: ProvenanceSourceKind,
		sourceId: string,
		start: string | null,
		end: string | null,
		affectedCount: number | null,
		reason: string,
	) => {
		gapSeq += 1;
		let normalizedStart = normalizeGapInstant(start, range.start);
		let normalizedEnd = normalizeGapInstant(end, range.end);
		if (
			normalizedStart !== null &&
			normalizedEnd !== null &&
			Date.parse(normalizedStart) > Date.parse(normalizedEnd)
		) {
			normalizedStart = range.start;
			normalizedEnd = range.end;
		}
		retentionGaps.push({
			id: `gap-${gapSeq}`,
			kind,
			sourceKind,
			sourceId: redactor.sanitizeSourceName(sourceId, "source"),
			start: normalizedStart,
			end: normalizedEnd,
			affectedCount,
			reason: redactor.sanitizeReason(reason) ?? "retention_gap",
		});
	};

	const addDiscrepancy = (
		kind: AuditDiscrepancy["kind"],
		sourceId: string,
		recordId: string,
		expected: string | null,
		observed: string | null,
		detail: string,
	) => {
		discSeq += 1;
		discrepancies.push({
			id: `disc-${discSeq}`,
			kind,
			sourceId: redactor.sanitizeSourceName(sourceId, "source"),
			recordId: redactor.sanitizeId(recordId) ?? "unknown",
			expected:
				expected === null
					? null
					: (redactor.sanitizeReason(expected) ?? "redacted"),
			observed:
				observed === null
					? null
					: (redactor.sanitizeReason(observed) ?? "redacted"),
			detail: redactor.sanitizeReason(detail) ?? "discrepancy",
		});
	};

	const { tables } = dbSnapshot;

	// Track source availability from PostgreSQL
	const tableChecks: readonly [string, boolean, number][] = [
		["billing_usage", tables.billingUsage, dbSnapshot.billing.length],
		[
			"usage_traces",
			tables.usageTraces,
			dbSnapshot.billing.filter((b) => b.traceRecordedAt !== null).length,
		],
		[
			"protected_replay.audit",
			tables.replayAudit,
			dbSnapshot.replayAudit.length,
		],
		[
			"workspace_revision",
			tables.workspaceRevision,
			dbSnapshot.workspaceRevisions.length,
		],
		["memory_record", tables.memoryRecord, dbSnapshot.memoryRecords.length],
		[
			"memory_disclosure",
			tables.memoryDisclosure,
			dbSnapshot.memoryDisclosures.length,
		],
		["commitment_goal", tables.commitmentGoal, dbSnapshot.goalRevisions.length],
		[
			"personal_change",
			tables.personalChange,
			dbSnapshot.personalChanges.length,
		],
		["agent_identity", tables.agentIdentity, dbSnapshot.agents.length],
		[
			"agent_roster",
			tables.agentRoster,
			dbSnapshot.agents.filter((a) => a.isPrimary !== null).length,
		],
		[
			"delivery_receipt",
			tables.deliveryReceipt,
			dbSnapshot.deliveryReceipts.length,
		],
		[
			"delivery_discovery_receipt",
			tables.deliveryDiscoveryReceipt,
			dbSnapshot.discoveryDeliveries.length,
		],
		["worker_discovery", tables.workerDiscovery, dbSnapshot.discoveries.length],
	];

	for (const [tableName, available, count] of tableChecks) {
		sources.push({
			sourceKind:
				tableName === "protected_replay.audit"
					? "replay_audit"
					: "postgres_table",
			sourceId: tableName,
			status: available ? "available" : "unavailable",
			recordCount: count,
		});
	}

	if (!tables.billingUsage) {
		addGap(
			"unavailable_source",
			"postgres_table",
			"billing_usage",
			range.start,
			range.end,
			null,
			"billing_ledger_unavailable",
		);
	}
	if (!tables.usageTraces) {
		addGap(
			"unavailable_source",
			"postgres_table",
			"usage_traces",
			range.start,
			range.end,
			null,
			"usage_traces_unavailable",
		);
	}
	if (!tables.deliveryReceipt) {
		addGap(
			"unavailable_source",
			"postgres_table",
			"delivery_receipt",
			range.start,
			range.end,
			null,
			"delivery_receipt_unavailable",
		);
	}
	if (!tables.agentIdentity) {
		addGap(
			"unavailable_source",
			"postgres_table",
			"agent_identity",
			range.start,
			range.end,
			null,
			"agent_identity_unavailable",
		);
	}
	if (tables.agentIdentity && !tables.agentRoster) {
		addGap(
			"unavailable_source",
			"postgres_table",
			"agent_roster",
			range.start,
			range.end,
			null,
			"agent_roster_unavailable",
		);
	} else if (
		tables.agentIdentity &&
		tables.agentRoster &&
		dbSnapshot.agents.length > 0 &&
		dbSnapshot.agents.every((a) => a.isPrimary === null)
	) {
		addGap(
			"incomplete_history",
			"postgres_table",
			"agent_roster",
			range.start,
			range.end,
			dbSnapshot.agents.length,
			"agent_roster_missing_owner_row",
		);
	}

	// Authoritative lookup indexes for cross-recomputation
	const deletedSourceIds = new Set<string>();
	for (const src of dbSnapshot.sources) {
		if (!src.active) {
			deletedSourceIds.add(src.sourceId);
			addGap(
				"deleted_source",
				"postgres_table",
				`identity_source:${src.sourceId}`,
				range.start,
				range.end,
				null,
				"source_disconnected_or_deleted",
			);
		}
	}

	const deliveryByOp = new Map(
		dbSnapshot.deliveryReceipts.map((row) => [row.operationId, row]),
	);
	const discoveryDeliveryByOp = new Map(
		dbSnapshot.discoveryDeliveries.map((row) => [row.operationId, row]),
	);
	const discoveryByBatch = new Map(
		dbSnapshot.discoveries.map((row) => [row.batch, row]),
	);
	const discoveryByOp = new Map(
		dbSnapshot.discoveries
			.filter(
				(row): row is typeof row & { operationId: string } =>
					row.operationId !== null,
			)
			.map((row) => [row.operationId, row]),
	);
	const workspaceRevById = new Map(
		dbSnapshot.workspaceRevisions.map((row) => [row.revisionId, row]),
	);

	// 1. Billing charges & active holds
	const billingByOp = new Map(
		dbSnapshot.billing.map((row) => [row.operationId, row]),
	);
	const inRangeBillingByOp = new Map<
		string,
		(typeof dbSnapshot.billing)[number]
	>();
	const inWindowBillingHoldByOp = new Map<
		string,
		(typeof dbSnapshot.billing)[number]
	>();
	const inRangeUnresolvedEffectByOp = new Map<
		string,
		(typeof dbSnapshot.unresolvedEffects)[number]
	>();
	let untimestampedBillingCount = 0;

	const seenHoldIds = new Set<string>();
	const seenDeliveryOps = new Set<string>();
	const seenQuietOps = new Set<string>();
	const seenQuietBatches = new Set<string>();
	const seenDeniedOps = new Set<string>();
	const seenWaitingIds = new Set<string>();

	for (const row of dbSnapshot.billing) {
		const crossTimestamp =
			row.traceRecordedAt ??
			row.fallbackRecordedAt ??
			deliveryByOp.get(row.operationId)?.recordedAt ??
			discoveryDeliveryByOp.get(row.operationId)?.recordedAt ??
			discoveryByOp.get(row.operationId)?.checkedAt ??
			null;

		if (crossTimestamp !== null && !inRange(crossTimestamp, range)) {
			// Still surface active holds that began before range.end and remain held
			const parsedTs = Date.parse(crossTimestamp);
			if (
				(row.held > 0 || row.invalid) &&
				Number.isFinite(parsedTs) &&
				parsedTs < range.endMs
			) {
				inWindowBillingHoldByOp.set(row.operationId, row);
				const sanitizedOp = redactor.sanitizeId(row.operationId) ?? "unknown";
				const holdId = `billing-hold:${sanitizedOp}`;
				if (!seenHoldIds.has(holdId)) {
					seenHoldIds.add(holdId);
					holds.push({
						id: holdId,
						kind: row.invalid ? "billing_invalid_block" : "billing_hold",
						workspaceId: redactor.sanitizeId(row.workspaceId),
						goalId: redactor.sanitizeId(row.goalId),
						agentId: redactor.sanitizeId(row.agentId),
						operationId: sanitizedOp,
						resource: row.resource,
						heldUnits: row.held,
						expiresAt: null,
						recordedAt: crossTimestamp,
						verification: "verified",
						provenance: {
							sourceKind: "postgres_table",
							sourceId: "billing_usage",
							recordId: sanitizedOp,
							digest: null,
							observedAt: crossTimestamp,
							verification: "verified",
						},
					});
				}
			}
			continue;
		}

		inRangeBillingByOp.set(row.operationId, row);
		if (row.held > 0 || row.invalid) {
			inWindowBillingHoldByOp.set(row.operationId, row);
		}

		let verification: ClaimVerification = "verified";
		if (crossTimestamp === null) {
			untimestampedBillingCount += 1;
			verification = "missing_interval";
			addDiscrepancy(
				"missing_interval_record",
				"billing_usage",
				row.operationId,
				"timestamped_receipt",
				"missing_timestamp",
				"billing_receipt_missing_timestamp_interval_unproven",
			);
		} else if (
			row.effectEvidencePresent === false ||
			(row.state === "settled" &&
				row.traceRecordedAt !== null &&
				row.traceEvidenceId === null)
		) {
			verification = "pending_proof";
			addDiscrepancy(
				"missing_proof",
				"billing_usage",
				row.operationId,
				"non_null_evidence",
				"missing_evidence",
				"charge_missing_evidence_proof_remains_pending",
			);
		}

		const classification: ChargeEntry["classification"] =
			row.invalid ||
			row.state === "started" ||
			row.state === "pending" ||
			(row.state === "settled" && row.spent === null)
				? "unknown_cost"
				: row.state === "settled"
					? "accepted_settled"
					: row.state === "cancelled"
						? "attempted_cancelled"
						: row.state === "closed"
							? "pool_closed"
							: "pending_hold";

		const sanitizedOp = redactor.sanitizeId(row.operationId) ?? "unknown";
		charges.push({
			operationId: sanitizedOp,
			parentOperationId: redactor.sanitizeId(row.parentId),
			workspaceId: redactor.sanitizeId(row.workspaceId) ?? "unknown",
			goalId: redactor.sanitizeId(row.goalId) ?? "unknown",
			agentId: redactor.sanitizeId(row.agentId),
			resource: row.resource,
			state: row.state,
			classification,
			maximum: row.maximum,
			spent: row.spent,
			held: row.held,
			allocated: row.allocated,
			released: row.released,
			invalid: row.invalid,
			evidencePresent:
				row.effectEvidencePresent !== null
					? row.effectEvidencePresent
					: row.traceRecordedAt !== null
						? row.traceEvidenceId !== null
						: null,
			recordedAt: crossTimestamp,
			verification,
			provenance: {
				sourceKind: "postgres_table",
				sourceId: "billing_usage",
				recordId: sanitizedOp,
				digest: null,
				observedAt: crossTimestamp,
				verification,
			},
		});

		if (row.held > 0 || row.invalid) {
			const holdId = `billing-hold:${sanitizedOp}`;
			if (!seenHoldIds.has(holdId)) {
				seenHoldIds.add(holdId);
				holds.push({
					id: holdId,
					kind: row.invalid ? "billing_invalid_block" : "billing_hold",
					workspaceId: redactor.sanitizeId(row.workspaceId),
					goalId: redactor.sanitizeId(row.goalId),
					agentId: redactor.sanitizeId(row.agentId),
					operationId: sanitizedOp,
					resource: row.resource,
					heldUnits: row.held,
					expiresAt: null,
					recordedAt: crossTimestamp,
					verification,
					provenance: {
						sourceKind: "postgres_table",
						sourceId: "billing_usage",
						recordId: sanitizedOp,
						digest: null,
						observedAt: crossTimestamp,
						verification,
					},
				});
			}
		}
	}

	if (untimestampedBillingCount > 0) {
		addGap(
			"untimestamped_records",
			"postgres_table",
			"billing_usage",
			range.start,
			range.end,
			untimestampedBillingCount,
			"billing_receipts_without_trace_or_delivery_timestamp",
		);
	}

	// Billing cancellations as holds
	for (const cancel of dbSnapshot.cancellations) {
		const sanitizedWs = redactor.sanitizeId(cancel.workspaceId) ?? "unknown";
		const sanitizedGoal = redactor.sanitizeId(cancel.goalId) ?? "unknown";
		const id = `cancel:${sanitizedWs}:${sanitizedGoal}`;
		holds.push({
			id,
			kind: "goal_cancellation",
			workspaceId: sanitizedWs,
			goalId: sanitizedGoal,
			agentId: null,
			operationId: null,
			resource: null,
			heldUnits: null,
			expiresAt: null,
			recordedAt: null,
			verification: "verified",
			provenance: {
				sourceKind: "postgres_table",
				sourceId: "billing_cancellations",
				recordId: id,
				digest: null,
				observedAt: null,
				verification: "verified",
			},
		});
	}

	// Active task leases & waiting tasks
	for (const task of dbSnapshot.tasks) {
		const sanitizedTaskId = redactor.sanitizeId(task.taskId) ?? "unknown";
		if (task.state === "waiting") {
			const waitId = `task-wait:${sanitizedTaskId}`;
			seenWaitingIds.add(waitId);
			waitingActions.push({
				id: waitId,
				kind: "task_waiting",
				disposition: "pending",
				occurredAt: null,
				dueAt: task.wakeAt,
				workspaceId: redactor.sanitizeId(task.workspaceId),
				goalId: redactor.sanitizeId(task.goalId),
				agentId: redactor.sanitizeId(task.agentId),
				operationId: null,
				reasonCode: redactor.sanitizeReason(task.reason),
				verification: "verified",
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "commitment_task",
					recordId: sanitizedTaskId,
					digest: null,
					observedAt: null,
					verification: "verified",
				},
			});
		}
		if (
			task.fenced &&
			task.leaseEnd &&
			Date.parse(task.leaseEnd) > now.getTime()
		) {
			holds.push({
				id: `task-lease:${sanitizedTaskId}`,
				kind: "task_lease",
				workspaceId: redactor.sanitizeId(task.workspaceId),
				goalId: redactor.sanitizeId(task.goalId),
				agentId: redactor.sanitizeId(task.agentId),
				operationId: null,
				resource: null,
				heldUnits: null,
				expiresAt: task.leaseEnd,
				recordedAt: null,
				verification: "verified",
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "commitment_task",
					recordId: sanitizedTaskId,
					digest: null,
					observedAt: null,
					verification: "verified",
				},
			});
		}
	}

	// Unresolved effects (missing evidence proof!)
	for (const effect of dbSnapshot.unresolvedEffects) {
		if (effect.recordedAt !== null && !inRange(effect.recordedAt, range))
			continue;
		inRangeUnresolvedEffectByOp.set(effect.operationId, effect);
		const sanitizedOp = redactor.sanitizeId(effect.operationId) ?? "unknown";
		holds.push({
			id: `unresolved-effect:${sanitizedOp}`,
			kind: "unresolved_effect",
			workspaceId: redactor.sanitizeId(effect.workspaceId),
			goalId: redactor.sanitizeId(effect.goalId),
			agentId: redactor.sanitizeId(effect.agentId),
			operationId: sanitizedOp,
			resource: null,
			heldUnits: null,
			expiresAt: null,
			recordedAt: effect.recordedAt,
			verification: "pending_proof",
			provenance: {
				sourceKind: "postgres_table",
				sourceId: "commitment_effect",
				recordId: sanitizedOp,
				digest: null,
				observedAt: effect.recordedAt,
				verification: "pending_proof",
			},
		});
	}

	// 2. Protected replay tombstones & denied audit entries
	for (const tombstone of dbSnapshot.replayTombstones) {
		if (
			tombstone.traceRecordedAt !== null &&
			!inRange(tombstone.traceRecordedAt, range)
		) {
			continue;
		}
		if (tombstone.tombstoned) {
			addGap(
				"tombstoned_replay",
				"replay_audit",
				"protected_replay.records",
				tombstone.traceRecordedAt ?? range.start,
				tombstone.traceRecordedAt ?? range.end,
				1,
				"transcript_deleted_or_expired_tombstone_retained",
			);
		}
	}

	for (const row of dbSnapshot.replayAudit) {
		if (!row.allowed) {
			const recordId = `replay-audit:${row.sequence}`;
			deniedActions.push({
				id: recordId,
				kind: "replay_denied",
				occurredAt: row.accessedAt,
				workspaceId: redactor.sanitizeId(row.workspaceId),
				goalId: redactor.sanitizeId(row.goalId),
				agentId: null,
				operationId: redactor.sanitizeId(row.operationId),
				capability: `replay.${redactor.sanitizeReason(row.action) ?? "access"}`,
				reasonCode: redactor.sanitizeReason(row.purpose) ?? "denied",
				verification: "verified",
				provenance: {
					sourceKind: "replay_audit",
					sourceId: "protected_replay.audit",
					recordId,
					digest: null,
					observedAt: row.accessedAt,
					verification: "verified",
				},
			});
		}
	}

	const isDeliveryReceiptProven = (row: DeliveryReceiptRow): boolean =>
		row.outcome === "accepted" &&
		row.resultExists &&
		row.evidence !== null &&
		row.linkId !== null &&
		row.channel !== null;

	// 3. Deliveries (authoritative DB receipts)
	for (const row of dbSnapshot.deliveryReceipts) {
		const sanitizedOp = redactor.sanitizeId(row.operationId) ?? "unknown";
		seenDeliveryOps.add(row.operationId);

		let classification: DeliveryEntry["classification"];
		let verification: ClaimVerification = "verified";
		let proofReopened = false;

		if (row.outcome === "accepted") {
			proofReopened = isDeliveryReceiptProven(row);
			if (proofReopened) {
				classification = "accepted_delivery";
			} else {
				unverifiedDeliveryClaimsRejected += 1;
				classification = "unverified_claim";
				verification = "pending_proof";
				addDiscrepancy(
					"missing_proof",
					"delivery_receipt",
					row.operationId,
					"reopened_delivery_result_and_evidence",
					"missing_delivery_result",
					"accepted_delivery_receipt_missing_reopened_result",
				);
			}
		} else if (row.outcome === "silent") {
			classification = "silence";
			proofReopened = true;
			seenQuietOps.add(row.operationId);
			quietChecks.push({
				id: `delivery-silent:${sanitizedOp}`,
				kind: "delivery_silent",
				disposition: "silence",
				occurredAt: row.recordedAt,
				workspaceId: redactor.sanitizeId(row.workspaceId),
				goalId: redactor.sanitizeId(row.goalId),
				agentId: redactor.sanitizeId(row.agentId),
				operationId: sanitizedOp,
				sourceId: null,
				reasonCode: "silent",
				verification: "verified",
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "delivery_receipt",
					recordId: sanitizedOp,
					digest: null,
					observedAt: row.recordedAt,
					verification: "verified",
				},
			});
		} else if (row.outcome === "attention_pending") {
			classification = "pending";
			proofReopened = true;
			const waitId = `delivery-pending:${sanitizedOp}`;
			seenWaitingIds.add(waitId);
			waitingActions.push({
				id: waitId,
				kind: "delivery_pending",
				disposition: "pending",
				occurredAt: row.recordedAt,
				dueAt: null,
				workspaceId: redactor.sanitizeId(row.workspaceId),
				goalId: redactor.sanitizeId(row.goalId),
				agentId: redactor.sanitizeId(row.agentId),
				operationId: sanitizedOp,
				reasonCode: "attention_pending",
				verification: "verified",
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "delivery_receipt",
					recordId: sanitizedOp,
					digest: null,
					observedAt: row.recordedAt,
					verification: "verified",
				},
			});
		} else {
			classification = "attempted_blocked";
			proofReopened = true;
			if (
				row.outcome === "denied" ||
				row.outcome === "rejected" ||
				row.outcome === "limited" ||
				row.outcome === "window" ||
				row.outcome === "quiet"
			) {
				seenDeniedOps.add(row.operationId);
				deniedActions.push({
					id: `delivery-denied:${sanitizedOp}`,
					kind: "delivery_denied",
					occurredAt: row.recordedAt,
					workspaceId: redactor.sanitizeId(row.workspaceId),
					goalId: redactor.sanitizeId(row.goalId),
					agentId: redactor.sanitizeId(row.agentId),
					operationId: sanitizedOp,
					capability: "delivery.send",
					reasonCode: redactor.sanitizeReason(row.outcome) ?? "denied",
					verification: "verified",
					provenance: {
						sourceKind: "postgres_table",
						sourceId: "delivery_receipt",
						recordId: sanitizedOp,
						digest: null,
						observedAt: row.recordedAt,
						verification: "verified",
					},
				});
			}
		}

		deliveries.push({
			id: `delivery:${sanitizedOp}`,
			operationId: sanitizedOp,
			workspaceId: redactor.sanitizeId(row.workspaceId),
			goalId: redactor.sanitizeId(row.goalId),
			agentId: redactor.sanitizeId(row.agentId),
			channel: redactor.sanitizeId(row.channel),
			linkId: redactor.sanitizeId(row.linkId),
			outcome: redactor.sanitizeReason(row.outcome) ?? "unknown",
			classification,
			recordedAt: row.recordedAt,
			evidenceRef: redactor.sanitizeId(row.evidence),
			proofReopened,
			replyReceivedAt: row.replyReceivedAt,
			verification,
			provenance: {
				sourceKind: "postgres_table",
				sourceId: "delivery_receipt",
				recordId: sanitizedOp,
				digest: null,
				observedAt: row.recordedAt,
				verification,
			},
		});
	}

	for (const row of dbSnapshot.discoveryDeliveries) {
		const sanitizedOp = redactor.sanitizeId(row.operationId) ?? "unknown";
		seenDeliveryOps.add(row.operationId);
		const proofReopened = row.billingSettled && row.decisionExists;
		const verification: ClaimVerification = proofReopened
			? "verified"
			: "pending_proof";
		if (!proofReopened) {
			unverifiedDeliveryClaimsRejected += 1;
			addDiscrepancy(
				"missing_proof",
				"delivery_discovery_receipt",
				row.operationId,
				"settled_billing_and_owner_decision",
				"unsettled_or_missing_decision",
				"discovery_delivery_missing_settled_billing_or_decision",
			);
		}
		deliveries.push({
			id: `discovery-delivery:${sanitizedOp}`,
			operationId: sanitizedOp,
			workspaceId: redactor.sanitizeId(row.workspaceId),
			goalId: redactor.sanitizeId(row.goalId),
			agentId: redactor.sanitizeId(row.agentId),
			channel: redactor.sanitizeId(row.channel),
			linkId: redactor.sanitizeId(row.linkId),
			outcome: "accepted",
			classification: proofReopened ? "accepted_delivery" : "unverified_claim",
			recordedAt: row.recordedAt,
			evidenceRef: redactor.sanitizeId(row.revision),
			proofReopened,
			replyReceivedAt: null,
			verification,
			provenance: {
				sourceKind: "postgres_table",
				sourceId: "delivery_discovery_receipt",
				recordId: sanitizedOp,
				digest: null,
				observedAt: row.recordedAt,
				verification,
			},
		});
	}

	// Attention & topic completeness retention checks
	for (const att of dbSnapshot.attentionHistory) {
		if (!att.historyComplete) {
			addGap(
				"incomplete_history",
				"postgres_table",
				"delivery_attention",
				att.startsAt,
				att.endsAt,
				null,
				"delivery_attention_history_incomplete",
			);
		}
		const intervalGaps = computeIntervalGaps(
			range,
			att.startsAt,
			att.endsAt,
			undefined,
			"delivery_attention_window_does_not_cover_range",
		);
		for (const gap of intervalGaps) {
			addGap(
				"missing_interval",
				"postgres_table",
				"delivery_attention",
				gap.start,
				gap.end,
				null,
				gap.reason,
			);
		}
	}
	for (const topic of dbSnapshot.topicHistory) {
		if (!topic.historyComplete) {
			addGap(
				"incomplete_history",
				"postgres_table",
				`delivery_topic:${topic.topicId}`,
				range.start,
				range.end,
				null,
				"delivery_topic_history_incomplete",
			);
		}
	}

	// 4. Worker discoveries (quiet checks vs pending checks vs waiting owner decisions)
	for (const disc of dbSnapshot.discoveries) {
		const sanitizedBatch = redactor.sanitizeId(disc.batch) ?? "unknown";
		if (disc.checkedAt !== null && !inRange(disc.checkedAt, range)) {
			// Still surface pre-range unresolved owner decisions that remain pending during the window
			const parsedCheckedAt = Date.parse(disc.checkedAt);
			if (
				disc.hasDecision &&
				!disc.decisionResolved &&
				Number.isFinite(parsedCheckedAt) &&
				parsedCheckedAt < range.endMs
			) {
				const waitId = `owner-decision:${sanitizedBatch}`;
				if (!seenWaitingIds.has(waitId)) {
					seenWaitingIds.add(waitId);
					waitingActions.push({
						id: waitId,
						kind: "owner_decision",
						disposition: "pending",
						occurredAt: disc.checkedAt,
						dueAt: null,
						workspaceId: redactor.sanitizeId(disc.workspaceId),
						goalId: redactor.sanitizeId(disc.goalId),
						agentId: redactor.sanitizeId(disc.agentId),
						operationId: redactor.sanitizeId(disc.operationId),
						reasonCode: "owner_decision_unresolved",
						verification: "verified",
						provenance: {
							sourceKind: "postgres_table",
							sourceId: "worker_owner_decision",
							recordId: sanitizedBatch,
							digest: null,
							observedAt: disc.checkedAt,
							verification: "verified",
						},
					});
				}
			}
			continue;
		}

		const sourceDeleted =
			tables.identitySource &&
			(disc.sourceActive === false || disc.sourceActive === null);
		if (sourceDeleted) {
			deletedSourceIds.add(disc.sourceId);
			addDiscrepancy(
				"deleted_source_reference",
				"worker_discovery",
				disc.batch,
				"active_identity_source",
				"inactive_or_missing_source",
				"discovery_references_deleted_or_disconnected_source",
			);
		}

		const baseVerification: ClaimVerification = sourceDeleted
			? "deleted_source"
			: disc.checkedAt === null
				? "missing_interval"
				: "verified";

		if (disc.checkedAt === null) {
			addGap(
				"untimestamped_records",
				"postgres_table",
				"worker_discovery",
				range.start,
				range.end,
				1,
				"worker_discovery_missing_checked_at_timestamp",
			);
		}

		if (disc.hasDecision && !disc.decisionResolved) {
			const waitId = `owner-decision:${sanitizedBatch}`;
			seenWaitingIds.add(waitId);
			waitingActions.push({
				id: waitId,
				kind: "owner_decision",
				disposition: "pending",
				occurredAt: disc.checkedAt,
				dueAt: null,
				workspaceId: redactor.sanitizeId(disc.workspaceId),
				goalId: redactor.sanitizeId(disc.goalId),
				agentId: redactor.sanitizeId(disc.agentId),
				operationId: redactor.sanitizeId(disc.operationId),
				reasonCode: "owner_decision_unresolved",
				verification: baseVerification,
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "worker_owner_decision",
					recordId: sanitizedBatch,
					digest: null,
					observedAt: disc.checkedAt,
					verification: baseVerification,
				},
			});
		} else if (disc.state === "pending" || disc.state === "started") {
			pendingQuietChecks += 1;
			const waitId = `discovery-pending:${sanitizedBatch}`;
			seenWaitingIds.add(waitId);
			waitingActions.push({
				id: waitId,
				kind: "discovery_pending",
				disposition: "pending",
				occurredAt: disc.checkedAt,
				dueAt: null,
				workspaceId: redactor.sanitizeId(disc.workspaceId),
				goalId: redactor.sanitizeId(disc.goalId),
				agentId: redactor.sanitizeId(disc.agentId),
				operationId: redactor.sanitizeId(disc.operationId),
				reasonCode: redactor.sanitizeReason(disc.state),
				verification: baseVerification,
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "worker_discovery",
					recordId: sanitizedBatch,
					digest: null,
					observedAt: disc.checkedAt,
					verification: baseVerification,
				},
			});
		} else if (
			(disc.state === "done" && !disc.hasNote && !disc.hasDecision) ||
			disc.state === "withheld" ||
			disc.state === "obsolete"
		) {
			seenQuietBatches.add(disc.batch);
			if (disc.operationId) seenQuietOps.add(disc.operationId);
			quietChecks.push({
				id: `discovery-quiet:${sanitizedBatch}`,
				kind: "discovery_quiet",
				disposition: "silence",
				occurredAt: disc.checkedAt,
				workspaceId: redactor.sanitizeId(disc.workspaceId),
				goalId: redactor.sanitizeId(disc.goalId),
				agentId: redactor.sanitizeId(disc.agentId),
				operationId: redactor.sanitizeId(disc.operationId),
				sourceId: redactor.sanitizeId(disc.sourceId),
				reasonCode:
					disc.state === "done"
						? "no_material_change"
						: (redactor.sanitizeReason(disc.state) ?? "quiet"),
				verification: baseVerification,
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "worker_discovery",
					recordId: sanitizedBatch,
					digest: redactor.sanitizeId(disc.revision),
					observedAt: disc.checkedAt,
					verification: baseVerification,
				},
			});
		}
	}

	// 5. Durable changes (workspace, personal changes, memory, disclosures, goals, artifacts, skills)
	const seenWorkspaceProjectsDeleted = new Set<string>();
	for (const rev of dbSnapshot.workspaceRevisions) {
		const sanitizedRevId = redactor.sanitizeId(rev.revisionId) ?? "unknown";
		const isDeleted = rev.projectDeletedAt !== null;
		if (isDeleted && !seenWorkspaceProjectsDeleted.has(rev.projectId)) {
			seenWorkspaceProjectsDeleted.add(rev.projectId);
			addGap(
				"deleted_source",
				"postgres_table",
				`workspace_project:${rev.projectId}`,
				rev.projectDeletedAt,
				range.end,
				1,
				"workspace_project_deleted",
			);
		}
		if (inRange(rev.stagedAt, range)) {
			const verification: ClaimVerification = isDeleted
				? "deleted_source"
				: "verified";
			changes.push({
				id: `workspace-staged:${sanitizedRevId}`,
				kind: "workspace_staged",
				status: isDeleted ? "deleted" : "attempted",
				occurredAt: rev.stagedAt,
				workspaceId: redactor.sanitizeId(rev.workspaceId),
				goalId: redactor.sanitizeId(rev.goalId),
				agentId: redactor.sanitizeId(rev.agentId),
				targetId: sanitizedRevId,
				digest: redactor.sanitizeId(rev.digest),
				sourceDeleted: isDeleted,
				verification,
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "workspace_revision",
					recordId: sanitizedRevId,
					digest: redactor.sanitizeId(rev.digest),
					observedAt: rev.stagedAt,
					verification,
				},
			});
		}
		if (rev.publishedAt !== null && inRange(rev.publishedAt, range)) {
			const verification: ClaimVerification = isDeleted
				? "deleted_source"
				: "verified";
			changes.push({
				id: `workspace-published:${sanitizedRevId}`,
				kind: "workspace_published",
				status: isDeleted ? "deleted" : "accepted",
				occurredAt: rev.publishedAt,
				workspaceId: redactor.sanitizeId(rev.workspaceId),
				goalId: redactor.sanitizeId(rev.goalId),
				agentId: redactor.sanitizeId(rev.agentId),
				targetId: sanitizedRevId,
				digest: redactor.sanitizeId(rev.digest),
				sourceDeleted: isDeleted,
				verification,
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "workspace_publication",
					recordId: sanitizedRevId,
					digest: redactor.sanitizeId(rev.digest),
					observedAt: rev.publishedAt,
					verification,
				},
			});
		}
	}

	for (const change of dbSnapshot.personalChanges) {
		const sourceDeleted =
			tables.identitySource &&
			(change.sourceActive === false || change.sourceActive === null);
		if (sourceDeleted) {
			deletedSourceIds.add(change.sourceId);
			addDiscrepancy(
				"deleted_source_reference",
				"personal_change",
				change.eventId,
				"active_identity_source",
				"inactive_or_missing_source",
				"personal_change_references_deleted_source",
			);
		}
		const verification: ClaimVerification = sourceDeleted
			? "deleted_source"
			: "verified";
		const sanitizedEventId = redactor.sanitizeId(change.eventId) ?? "unknown";
		changes.push({
			id: `source-change:${sanitizedEventId}`,
			kind: "source_change",
			status: sourceDeleted ? "deleted" : "accepted",
			occurredAt: change.occurredAt,
			workspaceId: redactor.sanitizeId(change.workspaceId),
			goalId: redactor.sanitizeId(change.goalId),
			agentId: null,
			targetId: `${redactor.sanitizeId(change.sourceId) ?? "source"}:${redactor.sanitizeId(change.resource) ?? "resource"}:v${change.version}`,
			digest: null,
			sourceDeleted,
			verification,
			provenance: {
				sourceKind: "postgres_table",
				sourceId: "personal_change",
				recordId: sanitizedEventId,
				digest: null,
				observedAt: change.occurredAt,
				verification,
			},
		});
	}

	for (const mem of dbSnapshot.memoryRecords) {
		const sourceDeleted =
			tables.identitySource &&
			mem.sourceId !== null &&
			(mem.sourceActive === false || mem.sourceActive === null);
		const verification: ClaimVerification = sourceDeleted
			? "deleted_source"
			: "verified";
		const sanitizedRev = redactor.sanitizeId(mem.revision) ?? "unknown";
		changes.push({
			id: `memory:${sanitizedRev}`,
			kind: "memory_record",
			status: sourceDeleted ? "deleted" : "accepted",
			occurredAt: mem.observedAt,
			workspaceId: redactor.sanitizeId(mem.workspaceId),
			goalId: redactor.sanitizeId(mem.goalId),
			agentId: null,
			targetId: sanitizedRev,
			digest: null,
			sourceDeleted,
			verification,
			provenance: {
				sourceKind: "postgres_table",
				sourceId: "memory_record",
				recordId: sanitizedRev,
				digest: null,
				observedAt: mem.observedAt,
				verification,
			},
		});
	}

	for (const disc of dbSnapshot.memoryDisclosures) {
		const sourceDeleted = !disc.summaryPresent;
		if (sourceDeleted) {
			addGap(
				"deleted_source",
				"postgres_table",
				`memory_disclosure:${disc.grantId}`,
				disc.publishedAt ?? disc.approvedAt,
				range.end,
				1,
				"disclosed_memory_summary_erased",
			);
		}
		const verification: ClaimVerification = sourceDeleted
			? "deleted_source"
			: "verified";
		const sanitizedGrant = redactor.sanitizeId(disc.grantId) ?? "unknown";
		changes.push({
			id: `disclosure:${sanitizedGrant}`,
			kind: "memory_disclosure",
			status:
				disc.withdrawnAt !== null
					? "withdrawn"
					: sourceDeleted
						? "deleted"
						: disc.publishedAt !== null
							? "accepted"
							: "attempted",
			occurredAt: disc.publishedAt ?? disc.approvedAt,
			workspaceId: redactor.sanitizeId(disc.workspaceId),
			goalId: redactor.sanitizeId(disc.goalId),
			agentId: redactor.sanitizeId(disc.author),
			targetId: redactor.sanitizeId(disc.recordId) ?? "unknown",
			digest: null,
			sourceDeleted,
			verification,
			provenance: {
				sourceKind: "postgres_table",
				sourceId: "memory_disclosure",
				recordId: sanitizedGrant,
				digest: null,
				observedAt: disc.publishedAt ?? disc.approvedAt,
				verification,
			},
		});
	}

	if (dbSnapshot.goalRevisions.length > 0) {
		addGap(
			"untimestamped_records",
			"postgres_table",
			"commitment_revision",
			range.start,
			range.end,
			dbSnapshot.goalRevisions.length,
			"goal_revisions_lack_timestamp_column",
		);
		for (const rev of dbSnapshot.goalRevisions) {
			const sanitizedRecordId =
				redactor.sanitizeId(`${rev.goalUuid}:r${rev.revision}`) ?? "unknown";
			changes.push({
				id: `goal-rev:${sanitizedRecordId}`,
				kind: "goal_revision",
				status: rev.status === "cancelled" ? "withdrawn" : "accepted",
				occurredAt: null,
				workspaceId: redactor.sanitizeId(rev.workspaceId),
				goalId: redactor.sanitizeId(rev.goalId),
				agentId: null,
				targetId: sanitizedRecordId,
				digest: null,
				sourceDeleted: false,
				verification: "missing_interval",
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "commitment_revision",
					recordId: sanitizedRecordId,
					digest: null,
					observedAt: null,
					verification: "missing_interval",
				},
			});
		}
	}

	if (dbSnapshot.artifactVersions.length > 0) {
		addGap(
			"untimestamped_records",
			"postgres_table",
			"commitment_artifact",
			range.start,
			range.end,
			dbSnapshot.artifactVersions.length,
			"commitment_artifacts_lack_timestamp_column",
		);
		for (const art of dbSnapshot.artifactVersions) {
			const sanitizedVersion = redactor.sanitizeId(art.version) ?? "unknown";
			changes.push({
				id: `artifact:${sanitizedVersion}`,
				kind: "artifact_version",
				status: art.conflict
					? "conflicted"
					: art.current
						? "accepted"
						: "attempted",
				occurredAt: null,
				workspaceId: redactor.sanitizeId(art.workspaceId),
				goalId: redactor.sanitizeId(art.goalId),
				agentId: null,
				targetId: sanitizedVersion,
				digest: null,
				sourceDeleted: false,
				verification: "missing_interval",
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "commitment_artifact",
					recordId: sanitizedVersion,
					digest: null,
					observedAt: null,
					verification: "missing_interval",
				},
			});
		}
	}

	for (const skill of dbSnapshot.skillVersions) {
		if (skill.recordedAt !== null && !inRange(skill.recordedAt, range))
			continue;
		const verification: ClaimVerification =
			skill.recordedAt === null ? "missing_interval" : "verified";
		const sanitizedId = redactor.sanitizeId(skill.id) ?? "unknown";
		changes.push({
			id: `skill:${sanitizedId}`,
			kind: "skill_version",
			status: skill.withdrawn
				? "withdrawn"
				: skill.promoted !== null
					? "accepted"
					: "attempted",
			occurredAt: skill.recordedAt,
			workspaceId: redactor.sanitizeId(skill.workspaceId),
			goalId: redactor.sanitizeId(skill.goalId),
			agentId: null,
			targetId: sanitizedId,
			digest: null,
			sourceDeleted: false,
			verification,
			provenance: {
				sourceKind: "postgres_table",
				sourceId: "skill_version",
				recordId: sanitizedId,
				digest: null,
				observedAt: skill.recordedAt,
				verification,
			},
		});
	}

	// 6. Team agent events (delegations, approvals, declines, peer questions)
	const terminalBranches = new Set(
		dbSnapshot.agentEvents
			.filter(
				(ev) => ev.kind === "work.completed" || ev.kind === "work.declined",
			)
			.map((ev) => ev.branch),
	);

	for (const ev of dbSnapshot.agentEvents) {
		const sanitizedId = redactor.sanitizeId(ev.id) ?? "unknown";
		if (ev.kind === "work.declined") {
			deniedActions.push({
				id: `agent-declined:${sanitizedId}`,
				kind: "delegation_declined",
				occurredAt: null,
				workspaceId: redactor.sanitizeId(ev.workspaceId),
				goalId: redactor.sanitizeId(ev.goalId),
				agentId: redactor.sanitizeId(ev.sender),
				operationId: null,
				capability: "agent.delegation",
				reasonCode: "work_declined",
				verification: "verified",
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "agent_event",
					recordId: sanitizedId,
					digest: null,
					observedAt: null,
					verification: "verified",
				},
			});
		} else if (
			ev.kind === "approval.requested" &&
			!terminalBranches.has(ev.branch)
		) {
			const waitId = `agent-approval:${sanitizedId}`;
			seenWaitingIds.add(waitId);
			waitingActions.push({
				id: waitId,
				kind: "approval_requested",
				disposition: "pending",
				occurredAt: null,
				dueAt: ev.expiresAt,
				workspaceId: redactor.sanitizeId(ev.workspaceId),
				goalId: redactor.sanitizeId(ev.goalId),
				agentId: redactor.sanitizeId(ev.sender),
				operationId: null,
				reasonCode: "approval_requested",
				verification: "verified",
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "agent_event",
					recordId: sanitizedId,
					digest: null,
					observedAt: null,
					verification: "verified",
				},
			});
		} else if (
			ev.kind === "delegation.requested" &&
			!terminalBranches.has(ev.branch)
		) {
			const waitId = `agent-delegation:${sanitizedId}`;
			seenWaitingIds.add(waitId);
			waitingActions.push({
				id: waitId,
				kind: "delegation_open",
				disposition: "pending",
				occurredAt: null,
				dueAt: ev.expiresAt,
				workspaceId: redactor.sanitizeId(ev.workspaceId),
				goalId: redactor.sanitizeId(ev.goalId),
				agentId: redactor.sanitizeId(ev.recipient),
				operationId: null,
				reasonCode: "delegation_in_flight",
				verification: "verified",
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "agent_event",
					recordId: sanitizedId,
					digest: null,
					observedAt: null,
					verification: "verified",
				},
			});
		}
	}

	for (const pq of dbSnapshot.agentPeerQuestions) {
		if (pq.recordedAt !== null && !inRange(pq.recordedAt, range)) continue;
		if (pq.result === null) {
			const sanitizedId = redactor.sanitizeId(pq.id) ?? "unknown";
			const waitId = `peer-question:${sanitizedId}`;
			seenWaitingIds.add(waitId);
			waitingActions.push({
				id: waitId,
				kind: "peer_question_open",
				disposition: "pending",
				occurredAt: pq.recordedAt,
				dueAt: pq.deadline,
				workspaceId: redactor.sanitizeId(pq.workspaceId),
				goalId: redactor.sanitizeId(pq.goalId),
				agentId: redactor.sanitizeId(pq.responder),
				operationId: redactor.sanitizeId(pq.operationId),
				reasonCode: "confirm_dependency_pending",
				verification: "verified",
				provenance: {
					sourceKind: "postgres_table",
					sourceId: "agent_peer_question",
					recordId: sanitizedId,
					digest: null,
					observedAt: pq.recordedAt,
					verification: "verified",
				},
			});
		}
	}

	// 7. Recompute local trace logs against reopened DB evidence
	if (traceSnapshot.configured) {
		const traceSourceId = redactor.sanitizeSourceName(
			traceSnapshot.sourceId,
			"local_traces",
		);
		sources.push({
			sourceKind: "local_trace_log",
			sourceId: traceSourceId,
			status: traceSnapshot.deleted
				? "deleted"
				: traceSnapshot.unreadable
					? "unavailable"
					: traceSnapshot.missingIntervals.length > 0 ||
							traceSnapshot.corruptLines > 0 ||
							traceSnapshot.unreadableFiles > 0
						? "partial"
						: "available",
			recordCount: traceSnapshot.events.length,
		});

		if (traceSnapshot.deleted) {
			addGap(
				"deleted_source",
				"local_trace_log",
				traceSourceId,
				range.start,
				range.end,
				null,
				"local_trace_source_deleted_or_missing",
			);
		}
		if (traceSnapshot.unreadable) {
			addGap(
				"unavailable_source",
				"local_trace_log",
				traceSourceId,
				range.start,
				range.end,
				null,
				"local_trace_source_unreadable",
			);
		}
		if (traceSnapshot.unreadableFiles > 0) {
			addGap(
				"unavailable_source",
				"local_trace_log",
				traceSourceId,
				range.start,
				range.end,
				traceSnapshot.unreadableFiles,
				"local_trace_files_unreadable",
			);
		}
		if (traceSnapshot.corruptLines > 0) {
			addGap(
				"corrupt_records",
				"local_trace_log",
				traceSourceId,
				range.start,
				range.end,
				traceSnapshot.corruptLines,
				"corrupt_jsonl_trace_lines_skipped",
			);
		}
		if (traceSnapshot.crossOwnerCount > 0) {
			// Opaque boundary signal only: never expose foreign owner counts or identifiers.
			addDiscrepancy(
				"cross_owner_rejected",
				traceSourceId,
				"boundary_violation",
				null,
				"foreign_records_excluded",
				"cross_owner_trace_events_excluded",
			);
		}
		for (const gap of traceSnapshot.missingIntervals) {
			addGap(
				"missing_interval",
				"local_trace_log",
				traceSourceId,
				gap.start,
				gap.end,
				null,
				gap.reason,
			);
		}

		// Pre-group trace events by normalized identity key so conflicting duplicates quarantine
		// BOTH sides regardless of input order or timestamp formatting, without triggering unsafe_identifier.
		const traceGroups = new Map<
			string,
			Array<{
				readonly event: (typeof traceSnapshot.events)[number];
				readonly fp: string;
			}>
		>();
		for (const event of traceSnapshot.events) {
			const normalizedTs = toIsoOrNull(event.timestamp) ?? event.timestamp;
			const traceKey = `${event.lineage.turnId}::${normalizedTs}`;
			const fp = canonicalJson({
				...event,
				timestamp: normalizedTs,
			});
			const group = traceGroups.get(traceKey);
			if (group) {
				group.push({ event, fp });
			} else {
				traceGroups.set(traceKey, [{ event, fp }]);
			}
		}

		for (const traceKey of [...traceGroups.keys()].sort()) {
			const group = traceGroups.get(traceKey);
			if (!group || group.length === 0) continue;
			const uniqueFps = new Set(group.map((item) => item.fp));
			if (uniqueFps.size > 1) {
				// Quarantine BOTH/ALL conflicting sides; exclude from verified totals.
				addDiscrepancy(
					"duplicate_conflict",
					traceSourceId,
					traceKey,
					"consistent_event",
					"conflicting_duplicate",
					"conflicting_local_trace_quarantined",
				);
				const sharedTurnId =
					redactor.sanitizeId(group[0]?.event.lineage.turnId) ?? "unknown";
				const sharedTimestamp = toIsoOrNull(group[0]?.event.timestamp);
				const wsValues = new Set(
					group.map((item) => item.event.lineage.workspaceId ?? null),
				);
				const goalValues = new Set(
					group.map((item) => item.event.lineage.goalId ?? null),
				);
				const agentValues = new Set(
					group.map((item) => item.event.lineage.agentId ?? null),
				);
				const sharedWs =
					wsValues.size === 1 ? redactor.sanitizeId([...wsValues][0]) : null;
				const sharedGoal =
					goalValues.size === 1
						? redactor.sanitizeId([...goalValues][0])
						: null;
				const sharedAgent =
					agentValues.size === 1
						? redactor.sanitizeId([...agentValues][0])
						: null;

				const touchesQuiet = group.some(
					(item) =>
						item.event.decision.outcome === "quiet" ||
						item.event.decision.outcome === "idle" ||
						item.event.decision.outcome === "withheld",
				);
				if (touchesQuiet) {
					quietChecks.push({
						id: `trace-quiet-conflict:${sharedTurnId}`,
						kind: "trace_quiet",
						disposition: "unknown",
						occurredAt: sharedTimestamp,
						workspaceId: sharedWs,
						goalId: sharedGoal,
						agentId: sharedAgent,
						operationId: null,
						sourceId: null,
						reasonCode: "conflicting_duplicate",
						verification: "conflicting",
						provenance: {
							sourceKind: "local_trace_log",
							sourceId: traceSourceId,
							recordId: sharedTurnId,
							digest: null,
							observedAt: sharedTimestamp,
							verification: "conflicting",
						},
					});
				}
				const touchesDenied = group.some(
					(item) =>
						item.event.decision.policy.deny > 0 ||
						item.event.decision.outcome === "denied",
				);
				if (touchesDenied) {
					deniedActions.push({
						id: `trace-denied-conflict:${sharedTurnId}`,
						kind: "policy_denied",
						occurredAt: sharedTimestamp,
						workspaceId: sharedWs,
						goalId: sharedGoal,
						agentId: sharedAgent,
						operationId: null,
						capability: "policy.guard",
						reasonCode: "conflicting_duplicate",
						verification: "conflicting",
						provenance: {
							sourceKind: "local_trace_log",
							sourceId: traceSourceId,
							recordId: sharedTurnId,
							digest: null,
							observedAt: sharedTimestamp,
							verification: "conflicting",
						},
					});
				}
				const conflictingDeliveryOps = new Set<string>();
				const conflictingChargeOps = new Set<string>();
				for (const item of group) {
					for (const op of item.event.effects.operations) {
						if (op.kind === "delivery") {
							conflictingDeliveryOps.add(op.operationId);
						}
						if (op.attempted) {
							conflictingChargeOps.add(op.operationId);
						}
					}
				}
				for (const opId of [...conflictingChargeOps].sort()) {
					recordChargeDiscrepancy(billingByOp.get(opId)?.resource ?? null);
				}
				const touchesNotified = group.some(
					(item) => item.event.decision.outcome === "notified",
				);
				if (conflictingDeliveryOps.size > 0) {
					for (const opId of [...conflictingDeliveryOps].sort()) {
						const sanitizedOpId = redactor.sanitizeId(opId) ?? "unknown";
						unverifiedDeliveryClaimsRejected += 1;
						deliveries.push({
							id: `trace-delivery-conflict:${sharedTurnId}:${sanitizedOpId}`,
							operationId: sanitizedOpId,
							workspaceId: sharedWs,
							goalId: sharedGoal,
							agentId: sharedAgent,
							channel: null,
							linkId: null,
							outcome: "conflicting_duplicate",
							classification: "unverified_claim",
							recordedAt: sharedTimestamp,
							evidenceRef: null,
							proofReopened: false,
							replyReceivedAt: null,
							verification: "conflicting",
							provenance: {
								sourceKind: "local_trace_log",
								sourceId: traceSourceId,
								recordId: sanitizedOpId,
								digest: null,
								observedAt: sharedTimestamp,
								verification: "conflicting",
							},
						});
					}
				} else if (touchesNotified) {
					unverifiedDeliveryClaimsRejected += 1;
					deliveries.push({
						id: `trace-delivery-conflict:${sharedTurnId}`,
						operationId: sharedTurnId,
						workspaceId: sharedWs,
						goalId: sharedGoal,
						agentId: sharedAgent,
						channel: null,
						linkId: null,
						outcome: "conflicting_duplicate",
						classification: "unverified_claim",
						recordedAt: sharedTimestamp,
						evidenceRef: null,
						proofReopened: false,
						replyReceivedAt: null,
						verification: "conflicting",
						provenance: {
							sourceKind: "local_trace_log",
							sourceId: traceSourceId,
							recordId: sharedTurnId,
							digest: null,
							observedAt: sharedTimestamp,
							verification: "conflicting",
						},
					});
				}
				continue;
			}

			if (group.length > 1) {
				duplicatesCollapsed += group.length - 1;
				addDiscrepancy(
					"duplicate_collapsed",
					traceSourceId,
					traceKey,
					"single_event",
					"identical_duplicate",
					"duplicate_local_trace_collapsed",
				);
			}

			const event = group[0]?.event;
			if (!event) continue;

			// Recompute trace operations against reopened DB ledger & deliveries
			for (const op of event.effects.operations) {
				const dbBill = inRangeBillingByOp.get(op.operationId);
				const outOfRangeBill =
					dbBill === undefined ? billingByOp.get(op.operationId) : undefined;
				if (op.kind === "delivery" && op.effectStatus === "verified") {
					const dbDel = deliveryByOp.get(op.operationId);
					const dbDiscDel = discoveryDeliveryByOp.get(op.operationId);
					const destination = dbDel ?? dbDiscDel;
					const scopeAndActorBound =
						destination !== undefined &&
						!(dbDel && dbDiscDel) &&
						event.lineage.workspaceId === destination.workspaceId &&
						event.lineage.goalId === destination.goalId &&
						event.lineage.agentId === destination.agentId;
					const verifiedInDb =
						scopeAndActorBound &&
						(dbDel
							? isDeliveryReceiptProven(dbDel)
							: dbDiscDel?.billingSettled === true &&
								dbDiscDel.decisionExists === true);
					if (!verifiedInDb) {
						unverifiedDeliveryClaimsRejected += 1;
						addDiscrepancy(
							"unbacked_delivery",
							traceSourceId,
							op.operationId,
							"accepted_db_delivery_receipt_with_matching_scope_and_actor",
							destination
								? scopeAndActorBound
									? (dbDel?.outcome ?? "unproven")
									: "scope_or_actor_mismatch"
								: "missing",
							"trace_claimed_verified_delivery_not_proven_in_db",
						);
						deliveries.push({
							id: `trace-unbacked-delivery:${redactor.sanitizeId(op.operationId) ?? "unknown"}`,
							operationId: redactor.sanitizeId(op.operationId) ?? "unknown",
							workspaceId: redactor.sanitizeId(event.lineage.workspaceId),
							goalId: redactor.sanitizeId(event.lineage.goalId),
							agentId: redactor.sanitizeId(event.lineage.agentId),
							channel: null,
							linkId: null,
							outcome: "unverified_trace_claim",
							classification: "unverified_claim",
							recordedAt: toIsoOrNull(event.timestamp),
							evidenceRef: null,
							proofReopened: false,
							replyReceivedAt: null,
							verification: "mismatched",
							provenance: {
								sourceKind: "local_trace_log",
								sourceId: traceSourceId,
								recordId: redactor.sanitizeId(op.operationId) ?? "unknown",
								digest: null,
								observedAt: toIsoOrNull(event.timestamp),
								verification: "mismatched",
							},
						});
					}
				}
				if (dbBill) {
					if (
						event.lineage.workspaceId !== dbBill.workspaceId ||
						event.lineage.goalId !== dbBill.goalId
					) {
						recordChargeDiscrepancy(dbBill.resource);
						addDiscrepancy(
							"claim_mismatch",
							traceSourceId,
							op.operationId,
							"matching_billing_scope",
							"scope_mismatch",
							"trace_operation_scope_disagrees_with_reopened_billing",
						);
					}
					if (
						op.reportedActual !== null &&
						op.reportedActual !== undefined &&
						dbBill.spent !== null
					) {
						if (op.reportedActual !== dbBill.spent) {
							recordChargeDiscrepancy(dbBill.resource);
							addDiscrepancy(
								"claim_mismatch",
								traceSourceId,
								op.operationId,
								`db_spent:${dbBill.spent}`,
								`trace_reported:${op.reportedActual}`,
								"trace_reported_usage_disagrees_with_reopened_billing",
							);
						}
					} else if (
						op.reportedActual !== null &&
						op.reportedActual !== undefined &&
						op.reportedActual > 0 &&
						dbBill.spent === null &&
						dbBill.state !== "settled"
					) {
						recordChargeDiscrepancy(dbBill.resource);
						addDiscrepancy(
							"claim_mismatch",
							traceSourceId,
							op.operationId,
							`db_state:${dbBill.state}`,
							`trace_reported:${op.reportedActual}`,
							"trace_reported_spend_while_db_is_not_settled",
						);
					}
				} else if (outOfRangeBill && op.attempted) {
					recordChargeDiscrepancy(outOfRangeBill.resource);
					addDiscrepancy(
						"claim_mismatch",
						traceSourceId,
						op.operationId,
						"in_range_billing_receipt",
						"out_of_range_billing_receipt",
						"trace_in_range_operation_references_out_of_range_billing",
					);
				} else if (op.attempted) {
					recordChargeDiscrepancy(null);
					addDiscrepancy(
						"unbacked_charge",
						traceSourceId,
						op.operationId,
						"billing_receipt",
						"missing",
						"trace_operation_missing_from_reopened_billing",
					);
				}
			}

			// Policy denials from traces
			if (
				event.decision.policy.deny > 0 ||
				event.decision.outcome === "denied"
			) {
				const primaryOp = event.lineage.operationIds[0] ?? event.lineage.turnId;
				if (!seenDeniedOps.has(primaryOp)) {
					seenDeniedOps.add(primaryOp);
					deniedActions.push({
						id: `trace-denied:${redactor.sanitizeId(event.lineage.turnId) ?? "unknown"}`,
						kind: "policy_denied",
						occurredAt: toIsoOrNull(event.timestamp),
						workspaceId: redactor.sanitizeId(event.lineage.workspaceId),
						goalId: redactor.sanitizeId(event.lineage.goalId),
						agentId: redactor.sanitizeId(event.lineage.agentId),
						operationId: redactor.sanitizeId(primaryOp),
						capability: "policy.guard",
						reasonCode:
							redactor.sanitizeReason(event.decision.outcome) ?? "denied",
						verification: "verified",
						provenance: {
							sourceKind: "local_trace_log",
							sourceId: traceSourceId,
							recordId: redactor.sanitizeId(event.lineage.turnId) ?? "unknown",
							digest: null,
							observedAt: toIsoOrNull(event.timestamp),
							verification: "verified",
						},
					});
				}
			}

			// Quiet check traces (only when not already recorded from DB)
			if (
				event.decision.outcome === "quiet" ||
				event.decision.outcome === "idle" ||
				event.decision.outcome === "withheld"
			) {
				const opIds = event.lineage.operationIds;
				const primaryOp = opIds[0] ?? null;
				const pendingDiscOp = opIds.find((opId) => {
					const dbDisc = discoveryByOp.get(opId);
					return (
						dbDisc !== undefined &&
						(dbDisc.state === "pending" ||
							dbDisc.state === "started" ||
							(dbDisc.hasDecision && !dbDisc.decisionResolved))
					);
				});
				if (pendingDiscOp !== undefined) {
					addDiscrepancy(
						"claim_mismatch",
						traceSourceId,
						event.lineage.turnId,
						"pending_discovery_or_decision",
						event.decision.outcome,
						"trace_claimed_silence_while_reopened_db_is_pending",
					);
					quietChecks.push({
						id: `trace-quiet-mismatch:${redactor.sanitizeId(event.lineage.turnId) ?? "unknown"}`,
						kind: "trace_quiet",
						disposition: "unknown",
						occurredAt: toIsoOrNull(event.timestamp),
						workspaceId: redactor.sanitizeId(event.lineage.workspaceId),
						goalId: redactor.sanitizeId(event.lineage.goalId),
						agentId: redactor.sanitizeId(event.lineage.agentId),
						operationId: redactor.sanitizeId(pendingDiscOp),
						sourceId: redactor.sanitizeId(event.lineage.sourceId),
						reasonCode:
							redactor.sanitizeReason(event.decision.outcome) ?? "quiet",
						verification: "mismatched",
						provenance: {
							sourceKind: "local_trace_log",
							sourceId: traceSourceId,
							recordId: redactor.sanitizeId(event.lineage.turnId) ?? "unknown",
							digest: null,
							observedAt: toIsoOrNull(event.timestamp),
							verification: "mismatched",
						},
					});
				} else if (!opIds.some((opId) => seenQuietOps.has(opId))) {
					for (const opId of opIds) {
						seenQuietOps.add(opId);
					}
					quietChecks.push({
						id: `trace-quiet:${redactor.sanitizeId(event.lineage.turnId) ?? "unknown"}`,
						kind: "trace_quiet",
						disposition: "silence",
						occurredAt: toIsoOrNull(event.timestamp),
						workspaceId: redactor.sanitizeId(event.lineage.workspaceId),
						goalId: redactor.sanitizeId(event.lineage.goalId),
						agentId: redactor.sanitizeId(event.lineage.agentId),
						operationId: redactor.sanitizeId(primaryOp),
						sourceId: redactor.sanitizeId(event.lineage.sourceId),
						reasonCode:
							redactor.sanitizeReason(event.decision.outcome) ?? "quiet",
						verification: "verified",
						provenance: {
							sourceKind: "local_trace_log",
							sourceId: traceSourceId,
							recordId: redactor.sanitizeId(event.lineage.turnId) ?? "unknown",
							digest: null,
							observedAt: toIsoOrNull(event.timestamp),
							verification: "verified",
						},
					});
				}
			}
		}
	}

	// 8. Recompute Injectable Decision Adapter Receipts against reopened DB evidence
	let adapterHasGap = false;
	if (options.decisionAdapter) {
		const adapterSourceId = redactor.sanitizeSourceName(
			options.decisionAdapter.sourceId,
			"decision_adapter",
		);
		if (adapterError || !adapterBatch) {
			adapterHasGap = true;
			sources.push({
				sourceKind: "decision_adapter",
				sourceId: adapterSourceId,
				status: "unavailable",
				recordCount: 0,
			});
			addGap(
				"adapter_error",
				"decision_adapter",
				adapterSourceId,
				range.start,
				range.end,
				null,
				"decision_adapter_read_failed",
			);
		} else {
			let adapterDeleted = false;
			let adapterPartial = false;

			for (const cov of adapterBatch.coverage) {
				const covSourceId = redactor.sanitizeSourceName(
					cov.sourceId,
					adapterSourceId,
				);
				if (cov.deleted) {
					adapterDeleted = true;
					adapterHasGap = true;
					deletedSourceIds.add(cov.sourceId);
					addGap(
						"deleted_source",
						"decision_adapter",
						covSourceId,
						range.start,
						range.end,
						null,
						cov.retentionReason ?? "decision_source_deleted",
					);
					continue;
				}
				const intervalGaps = computeIntervalGaps(
					range,
					cov.coveredStart,
					cov.coveredEnd,
					cov.missingIntervals,
					cov.retentionReason ?? "decision_adapter_missing_interval",
				);
				for (const gap of intervalGaps) {
					adapterPartial = true;
					adapterHasGap = true;
					addGap(
						"missing_interval",
						"decision_adapter",
						covSourceId,
						gap.start,
						gap.end,
						null,
						gap.reason,
					);
				}
				const hasInvalidStart =
					cov.coveredStart !== null && toIsoOrNull(cov.coveredStart) === null;
				const hasInvalidEnd =
					cov.coveredEnd !== null && toIsoOrNull(cov.coveredEnd) === null;
				let hasInvalidMissingWindow = false;
				for (const win of cov.missingIntervals ?? []) {
					const wStart = toIsoOrNull(win.start);
					const wEnd = toIsoOrNull(win.end);
					if (wStart === null && typeof win.start === "string") {
						redactor.sanitizeReason(win.start);
					}
					if (wEnd === null && typeof win.end === "string") {
						redactor.sanitizeReason(win.end);
					}
					if (
						wStart === null ||
						wEnd === null ||
						Date.parse(wStart) >= Date.parse(wEnd)
					) {
						hasInvalidMissingWindow = true;
					}
				}
				const parsedCovStart = toIsoOrNull(cov.coveredStart);
				const parsedCovEnd = toIsoOrNull(cov.coveredEnd);
				const hasInvertedCoverage =
					parsedCovStart !== null &&
					parsedCovEnd !== null &&
					Date.parse(parsedCovStart) > Date.parse(parsedCovEnd);
				const hasInvalidCoverageBound =
					hasInvalidStart ||
					hasInvalidEnd ||
					hasInvertedCoverage ||
					hasInvalidMissingWindow;

				if (
					hasInvalidCoverageBound ||
					(!cov.complete && intervalGaps.length === 0)
				) {
					adapterPartial = true;
					adapterHasGap = true;
					addGap(
						"incomplete_history",
						"decision_adapter",
						covSourceId,
						cov.coveredStart ?? range.start,
						cov.coveredEnd ?? range.end,
						null,
						cov.retentionReason ?? "decision_adapter_coverage_incomplete",
					);
				}
			}

			const authorizedWorkspaceSet = new Set(dbSnapshot.authorizedWorkspaces);
			let adapterSawCrossOwner = false;
			const ownInScopeReceipts: DecisionReceiptRecord[] = [];

			for (const receipt of adapterBatch.receipts) {
				// Check ownership FIRST before reading metadata or IDs so foreign records
				// never affect redaction counters, categories, record counts, or discrepancy IDs.
				if (receipt.personId !== options.scope.personId) {
					adapterSawCrossOwner = true;
					continue;
				}
				if (
					receipt.workspaceId !== null &&
					!authorizedWorkspaceSet.has(receipt.workspaceId)
				) {
					continue;
				}
				if (
					options.scope.workspaceId !== undefined &&
					receipt.workspaceId !== options.scope.workspaceId
				) {
					continue;
				}
				if (
					options.scope.goalId !== undefined &&
					receipt.goalId !== options.scope.goalId
				) {
					continue;
				}
				// Filter out-of-range timestamped receipts BEFORE counting, redacting, or grouping.
				// Untimestamped receipts (occurredAt === null) stay in scope so missing intervals are surfaced.
				const parsedOccurredAt = toIsoOrNull(receipt.occurredAt);
				if (parsedOccurredAt !== null && !inRange(parsedOccurredAt, range)) {
					continue;
				}
				ownInScopeReceipts.push(receipt);
			}

			sources.push({
				sourceKind: "decision_adapter",
				sourceId: adapterSourceId,
				status: adapterDeleted
					? "deleted"
					: adapterPartial
						? "partial"
						: "available",
				recordCount: ownInScopeReceipts.length,
			});

			if (adapterSawCrossOwner) {
				// Emit only an opaque boundary signal with zero foreign fields or counts.
				addDiscrepancy(
					"cross_owner_rejected",
					adapterSourceId,
					"boundary_violation",
					null,
					"foreign_records_excluded",
					"cross_owner_decision_receipts_excluded",
				);
			}

			// Pre-group own in-range receipts by receiptId so conflicting duplicates quarantine
			// BOTH sides and output is completely independent of input ordering.
			const receiptGroups = new Map<
				string,
				Array<{ readonly receipt: DecisionReceiptRecord; readonly fp: string }>
			>();
			for (const receipt of ownInScopeReceipts) {
				const fp = receiptFingerprint(receipt);
				const group = receiptGroups.get(receipt.receiptId);
				if (group) {
					group.push({ receipt, fp });
				} else {
					receiptGroups.set(receipt.receiptId, [{ receipt, fp }]);
				}
			}

			for (const receiptId of [...receiptGroups.keys()].sort()) {
				const group = receiptGroups.get(receiptId);
				if (!group || group.length === 0) continue;

				// Scrub metadata of own receipts in canonical order by fingerprint so
				// redaction counts are also order-independent.
				const sortedGroup = [...group].sort((a, b) =>
					a.fp < b.fp ? -1 : a.fp > b.fp ? 1 : 0,
				);
				const uniqueFps = new Set(sortedGroup.map((item) => item.fp));

				if (uniqueFps.size > 1) {
					for (const item of sortedGroup) {
						redactor.scrubMetadata(item.receipt.metadata);
					}
					addDiscrepancy(
						"duplicate_conflict",
						adapterSourceId,
						receiptId,
						"consistent_receipt",
						"conflicting_duplicate",
						"conflicting_duplicate_decision_receipt_quarantined",
					);
					const sanitizedConflictId =
						redactor.sanitizeId(receiptId) ?? "unknown";
					const kinds = new Set(sortedGroup.map((item) => item.receipt.kind));
					const tsValues = new Set(
						sortedGroup.map((item) => toIsoOrNull(item.receipt.occurredAt)),
					);
					const sharedOccurredAt =
						tsValues.size === 1 ? ([...tsValues][0] ?? null) : null;
					const wsValues = new Set(
						sortedGroup.map((item) => item.receipt.workspaceId),
					);
					const goalValues = new Set(
						sortedGroup.map((item) => item.receipt.goalId),
					);
					const agentValues = new Set(
						sortedGroup.map((item) => item.receipt.agentId),
					);
					const sharedWs =
						wsValues.size === 1 ? redactor.sanitizeId([...wsValues][0]) : null;
					const sharedGoal =
						goalValues.size === 1
							? redactor.sanitizeId([...goalValues][0])
							: null;
					const sharedAgent =
						agentValues.size === 1
							? redactor.sanitizeId([...agentValues][0])
							: null;

					if (kinds.has("delivery")) {
						unverifiedDeliveryClaimsRejected += 1;
						deliveries.push({
							id: `decision-delivery-conflict:${sanitizedConflictId}`,
							operationId: sanitizedConflictId,
							workspaceId: sharedWs,
							goalId: sharedGoal,
							agentId: sharedAgent,
							channel: null,
							linkId: null,
							outcome: "conflicting_duplicate",
							classification: "unverified_claim",
							recordedAt: sharedOccurredAt,
							evidenceRef: null,
							proofReopened: false,
							replyReceivedAt: null,
							verification: "conflicting",
							provenance: {
								sourceKind: "decision_adapter",
								sourceId: adapterSourceId,
								recordId: sanitizedConflictId,
								digest: null,
								observedAt: sharedOccurredAt,
								verification: "conflicting",
							},
						});
					}
					if (kinds.has("charge")) {
						const chargeResources = [
							...new Set(
								sortedGroup
									.filter(
										(item) =>
											item.receipt.kind === "charge" &&
											item.receipt.resource !== null &&
											isResource(item.receipt.resource),
									)
									.map((item) => item.receipt.resource as Resource),
							),
						].sort();
						if (chargeResources.length > 0) {
							for (const res of chargeResources) {
								charges.push({
									operationId: `decision-charge-conflict:${sanitizedConflictId}${chargeResources.length > 1 ? `:${res}` : ""}`,
									parentOperationId: null,
									workspaceId: sharedWs ?? "unknown",
									goalId: sharedGoal ?? "unknown",
									agentId: sharedAgent,
									resource: res,
									state: "pending",
									classification: "unknown_cost",
									maximum: 0,
									spent: null,
									held: 0,
									allocated: 0,
									released: 0,
									invalid: false,
									evidencePresent: false,
									recordedAt: sharedOccurredAt,
									verification: "conflicting",
									provenance: {
										sourceKind: "decision_adapter",
										sourceId: adapterSourceId,
										recordId: sanitizedConflictId,
										digest: null,
										observedAt: sharedOccurredAt,
										verification: "conflicting",
									},
								});
							}
						} else {
							recordChargeDiscrepancy(null);
						}
					}
					if (kinds.has("hold")) {
						holdConflictCount += 1;
					}
					if (kinds.has("action_denied")) {
						deniedActions.push({
							id: `decision-denied-conflict:${sanitizedConflictId}`,
							kind: "decision_denied",
							occurredAt: sharedOccurredAt,
							workspaceId: sharedWs,
							goalId: sharedGoal,
							agentId: sharedAgent,
							operationId: null,
							capability: null,
							reasonCode: "conflicting_duplicate",
							verification: "conflicting",
							provenance: {
								sourceKind: "decision_adapter",
								sourceId: adapterSourceId,
								recordId: sanitizedConflictId,
								digest: null,
								observedAt: sharedOccurredAt,
								verification: "conflicting",
							},
						});
					}
					if (kinds.has("quiet_check")) {
						quietChecks.push({
							id: `decision-quiet-conflict:${sanitizedConflictId}`,
							kind: "decision_quiet",
							disposition: "unknown",
							occurredAt: sharedOccurredAt,
							workspaceId: sharedWs,
							goalId: sharedGoal,
							agentId: sharedAgent,
							operationId: null,
							sourceId: null,
							reasonCode: "conflicting_duplicate",
							verification: "conflicting",
							provenance: {
								sourceKind: "decision_adapter",
								sourceId: adapterSourceId,
								recordId: sanitizedConflictId,
								digest: null,
								observedAt: sharedOccurredAt,
								verification: "conflicting",
							},
						});
					}
					if (kinds.has("action_waiting")) {
						waitingActions.push({
							id: `decision-waiting-conflict:${sanitizedConflictId}`,
							kind: "decision_waiting",
							disposition: "pending",
							occurredAt: sharedOccurredAt,
							dueAt: null,
							workspaceId: sharedWs,
							goalId: sharedGoal,
							agentId: sharedAgent,
							operationId: null,
							reasonCode: "conflicting_duplicate",
							verification: "conflicting",
							provenance: {
								sourceKind: "decision_adapter",
								sourceId: adapterSourceId,
								recordId: sanitizedConflictId,
								digest: null,
								observedAt: sharedOccurredAt,
								verification: "conflicting",
							},
						});
					}
					if (kinds.has("change")) {
						changes.push({
							id: `decision-change-conflict:${sanitizedConflictId}`,
							kind: "decision_change",
							status: "conflicted",
							occurredAt: sharedOccurredAt,
							workspaceId: sharedWs,
							goalId: sharedGoal,
							agentId: sharedAgent,
							targetId: sanitizedConflictId,
							digest: null,
							sourceDeleted: false,
							verification: "conflicting",
							provenance: {
								sourceKind: "decision_adapter",
								sourceId: adapterSourceId,
								recordId: sanitizedConflictId,
								digest: null,
								observedAt: sharedOccurredAt,
								verification: "conflicting",
							},
						});
					}
					continue;
				}

				const receipt = sortedGroup[0]?.receipt;
				if (!receipt) continue;
				redactor.scrubMetadata(receipt.metadata);

				if (sortedGroup.length > 1) {
					duplicatesCollapsed += sortedGroup.length - 1;
					addDiscrepancy(
						"duplicate_collapsed",
						adapterSourceId,
						receipt.receiptId,
						"single_receipt",
						"identical_duplicate",
						"identical_decision_receipt_collapsed",
					);
				}

				// Timestamp / interval check (out-of-range timestamped receipts were already filtered above)
				const occurredAt = toIsoOrNull(receipt.occurredAt);
				let missingInterval = false;
				if (occurredAt === null) {
					missingInterval = true;
					adapterHasGap = true;
					addGap(
						"untimestamped_records",
						"decision_adapter",
						adapterSourceId,
						range.start,
						range.end,
						1,
						"decision_receipt_missing_timestamp",
					);
					addDiscrepancy(
						"missing_interval_record",
						adapterSourceId,
						receipt.receiptId,
						"timestamp_in_range",
						"missing_timestamp",
						"decision_receipt_lacks_timestamp",
					);
				}

				const sourceDeleted =
					receipt.sourceId !== null && deletedSourceIds.has(receipt.sourceId);
				if (sourceDeleted) {
					addDiscrepancy(
						"deleted_source_reference",
						adapterSourceId,
						receipt.receiptId,
						"active_source",
						"deleted_source",
						"decision_receipt_references_deleted_source",
					);
				}

				const sanitizedReceiptId =
					redactor.sanitizeId(receipt.receiptId) ?? "unknown";
				const sanitizedOp = redactor.sanitizeId(receipt.operationId);
				const sanitizedWs = redactor.sanitizeId(receipt.workspaceId);
				const sanitizedGoal = redactor.sanitizeId(receipt.goalId);
				const sanitizedAgent = redactor.sanitizeId(receipt.agentId);
				const sanitizedSource = redactor.sanitizeId(receipt.sourceId);
				const sanitizedReason = redactor.sanitizeReason(receipt.reasonCode);
				const sanitizedEvidence = redactor.sanitizeId(receipt.evidenceRef);

				const defaultVerification: ClaimVerification = sourceDeleted
					? "deleted_source"
					: missingInterval
						? "missing_interval"
						: sanitizedEvidence !== null
							? "verified"
							: "pending_proof";

				const mirrorsExistingNonAcceptedDbDelivery =
					receipt.kind === "delivery" &&
					receipt.status !== "accepted" &&
					receipt.operationId !== null &&
					seenDeliveryOps.has(receipt.operationId);

				if (
					defaultVerification === "pending_proof" &&
					!mirrorsExistingNonAcceptedDbDelivery
				) {
					addDiscrepancy(
						"missing_proof",
						adapterSourceId,
						receipt.receiptId,
						"evidence_ref",
						"null",
						"decision_receipt_missing_evidence_ref_remains_pending",
					);
				}

				switch (receipt.kind) {
					case "delivery": {
						const dbDel = receipt.operationId
							? deliveryByOp.get(receipt.operationId)
							: undefined;
						const dbDiscDel = receipt.operationId
							? discoveryDeliveryByOp.get(receipt.operationId)
							: undefined;

						// One reopened row must corroborate the whole claim. A matching
						// operation ID cannot stand in for actor, evidence or outcome.
						const destination = dbDel ?? dbDiscDel;
						const outcome = dbDel?.outcome ?? (dbDiscDel ? "accepted" : null);
						const dbEvidence = dbDel
							? dbDel.evidence
							: (dbDiscDel?.revision ?? null);
						const scopeAndActorBound =
							destination !== undefined &&
							!(dbDel && dbDiscDel) &&
							receipt.workspaceId === destination.workspaceId &&
							receipt.goalId === destination.goalId &&
							receipt.agentId === destination.agentId &&
							(receipt.deliveryOutcome === null ||
								receipt.deliveryOutcome === outcome);
						const acceptedBound =
							scopeAndActorBound &&
							receipt.evidenceRef !== null &&
							receipt.evidenceRef === dbEvidence;
						const nonAcceptedEvidenceBound =
							dbEvidence === null
								? receipt.evidenceRef === null
								: receipt.evidenceRef === dbEvidence;
						const nonAcceptedBound =
							scopeAndActorBound &&
							nonAcceptedEvidenceBound &&
							outcome !== null &&
							deliveryOutcomeMatchesStatus(outcome, receipt.status);

						if (receipt.status === "accepted") {
							const verifiedInDb =
								acceptedBound &&
								outcome === "accepted" &&
								(dbDel
									? isDeliveryReceiptProven(dbDel)
									: dbDiscDel?.billingSettled === true &&
										dbDiscDel.decisionExists === true);
							if (!verifiedInDb) {
								unverifiedDeliveryClaimsRejected += 1;
								addDiscrepancy(
									"unbacked_delivery",
									adapterSourceId,
									receipt.receiptId,
									"accepted_db_delivery_receipt",
									dbDel?.outcome ?? "missing",
									"decision_receipt_claimed_accepted_delivery_not_proven_in_db",
								);
								deliveries.push({
									id: `decision-unbacked-delivery:${sanitizedReceiptId}`,
									operationId: sanitizedOp ?? sanitizedReceiptId,
									workspaceId: sanitizedWs,
									goalId: sanitizedGoal,
									agentId: sanitizedAgent,
									channel: null,
									linkId: null,
									outcome:
										redactor.sanitizeReason(receipt.deliveryOutcome) ??
										"unverified_claim",
									classification: "unverified_claim",
									recordedAt: occurredAt,
									evidenceRef: sanitizedEvidence,
									proofReopened: false,
									replyReceivedAt: null,
									verification: "mismatched",
									provenance: {
										sourceKind: "decision_adapter",
										sourceId: adapterSourceId,
										recordId: sanitizedReceiptId,
										digest: sanitizedEvidence,
										observedAt: occurredAt,
										verification: "mismatched",
									},
								});
							}
							// When verified in DB, already represented by authoritative DB delivery entry.
						} else if (
							receipt.operationId &&
							seenDeliveryOps.has(receipt.operationId)
						) {
							if (!nonAcceptedBound) {
								unverifiedDeliveryClaimsRejected += 1;
								addDiscrepancy(
									"unbacked_delivery",
									adapterSourceId,
									receipt.receiptId,
									"matching_destination",
									outcome ?? "missing",
									"decision_delivery_conflicts_with_reopened_row",
								);
								deliveries.push({
									id: `decision-delivery-conflict:${sanitizedReceiptId}`,
									operationId: sanitizedOp ?? sanitizedReceiptId,
									workspaceId: sanitizedWs,
									goalId: sanitizedGoal,
									agentId: sanitizedAgent,
									channel: null,
									linkId: null,
									outcome:
										redactor.sanitizeReason(receipt.deliveryOutcome) ??
										"conflicting_claim",
									classification: "unverified_claim",
									recordedAt: occurredAt,
									evidenceRef: sanitizedEvidence,
									proofReopened: false,
									replyReceivedAt: null,
									verification: "conflicting",
									provenance: {
										sourceKind: "decision_adapter",
										sourceId: adapterSourceId,
										recordId: sanitizedReceiptId,
										digest: sanitizedEvidence,
										observedAt: occurredAt,
										verification: "conflicting",
									},
								});
							}
						} else if (receipt.status === "silent") {
							deliveries.push({
								id: `decision-delivery:${sanitizedReceiptId}`,
								operationId: sanitizedOp ?? sanitizedReceiptId,
								workspaceId: sanitizedWs,
								goalId: sanitizedGoal,
								agentId: sanitizedAgent,
								channel: null,
								linkId: null,
								outcome: "silent",
								classification: "silence",
								recordedAt: occurredAt,
								evidenceRef: sanitizedEvidence,
								proofReopened: sanitizedEvidence !== null,
								replyReceivedAt: null,
								verification: defaultVerification,
								provenance: {
									sourceKind: "decision_adapter",
									sourceId: adapterSourceId,
									recordId: sanitizedReceiptId,
									digest: sanitizedEvidence,
									observedAt: occurredAt,
									verification: defaultVerification,
								},
							});
						} else if (
							receipt.status === "pending" ||
							receipt.status === "waiting"
						) {
							deliveries.push({
								id: `decision-delivery:${sanitizedReceiptId}`,
								operationId: sanitizedOp ?? sanitizedReceiptId,
								workspaceId: sanitizedWs,
								goalId: sanitizedGoal,
								agentId: sanitizedAgent,
								channel: null,
								linkId: null,
								outcome: "pending",
								classification: "pending",
								recordedAt: occurredAt,
								evidenceRef: sanitizedEvidence,
								proofReopened: false,
								replyReceivedAt: null,
								verification: defaultVerification,
								provenance: {
									sourceKind: "decision_adapter",
									sourceId: adapterSourceId,
									recordId: sanitizedReceiptId,
									digest: sanitizedEvidence,
									observedAt: occurredAt,
									verification: defaultVerification,
								},
							});
						} else {
							deliveries.push({
								id: `decision-delivery:${sanitizedReceiptId}`,
								operationId: sanitizedOp ?? sanitizedReceiptId,
								workspaceId: sanitizedWs,
								goalId: sanitizedGoal,
								agentId: sanitizedAgent,
								channel: null,
								linkId: null,
								outcome:
									redactor.sanitizeReason(
										receipt.deliveryOutcome ?? receipt.status,
									) ?? "blocked",
								classification: "attempted_blocked",
								recordedAt: occurredAt,
								evidenceRef: sanitizedEvidence,
								proofReopened: sanitizedEvidence !== null,
								replyReceivedAt: null,
								verification: defaultVerification,
								provenance: {
									sourceKind: "decision_adapter",
									sourceId: adapterSourceId,
									recordId: sanitizedReceiptId,
									digest: sanitizedEvidence,
									observedAt: occurredAt,
									verification: defaultVerification,
								},
							});
						}
						break;
					}
					case "charge": {
						const dbBill = receipt.operationId
							? inRangeBillingByOp.get(receipt.operationId)
							: undefined;
						const outOfRangeBill =
							dbBill === undefined && receipt.operationId
								? billingByOp.get(receipt.operationId)
								: undefined;
						const affectedResource: Resource | null =
							dbBill?.resource ??
							outOfRangeBill?.resource ??
							(receipt.resource !== null && isResource(receipt.resource)
								? receipt.resource
								: null);
						if (!dbBill && outOfRangeBill) {
							recordChargeDiscrepancy(outOfRangeBill.resource);
							if (
								receipt.resource !== null &&
								isResource(receipt.resource) &&
								receipt.resource !== outOfRangeBill.resource
							) {
								recordChargeDiscrepancy(receipt.resource);
							}
							addDiscrepancy(
								"claim_mismatch",
								adapterSourceId,
								receipt.receiptId,
								"in_range_billing_receipt",
								"out_of_range_billing_receipt",
								"decision_charge_references_out_of_range_billing",
							);
						} else if (!dbBill) {
							recordChargeDiscrepancy(affectedResource);
							addDiscrepancy(
								"unbacked_charge",
								adapterSourceId,
								receipt.receiptId,
								"billing_receipt",
								"missing",
								"decision_charge_not_found_in_reopened_billing_ledger",
							);
						} else {
							if (
								receipt.resource !== null &&
								receipt.resource !== dbBill.resource
							) {
								recordChargeDiscrepancy(dbBill.resource);
								if (isResource(receipt.resource)) {
									recordChargeDiscrepancy(receipt.resource);
								}
								addDiscrepancy(
									"claim_mismatch",
									adapterSourceId,
									receipt.receiptId,
									`db_resource:${dbBill.resource}`,
									`adapter_resource:${receipt.resource}`,
									"decision_charge_resource_disagrees_with_reopened_billing",
								);
							}
							if (
								(receipt.workspaceId !== null &&
									receipt.workspaceId !== dbBill.workspaceId) ||
								(receipt.goalId !== null && receipt.goalId !== dbBill.goalId) ||
								(receipt.agentId !== null &&
									dbBill.agentId !== null &&
									receipt.agentId !== dbBill.agentId)
							) {
								recordChargeDiscrepancy(dbBill.resource);
								addDiscrepancy(
									"claim_mismatch",
									adapterSourceId,
									receipt.receiptId,
									"matching_billing_scope_and_actor",
									"scope_or_actor_mismatch",
									"decision_charge_scope_or_actor_disagrees_with_reopened_billing",
								);
							}
							if (
								receipt.status === "accepted" &&
								(dbBill.state !== "settled" || dbBill.invalid)
							) {
								recordChargeDiscrepancy(dbBill.resource);
								addDiscrepancy(
									"claim_mismatch",
									adapterSourceId,
									receipt.receiptId,
									`db_state:${dbBill.state}`,
									"accepted",
									"decision_claimed_settled_charge_while_db_not_settled_or_invalid",
								);
							}
							if (
								receipt.reportedUnits !== null &&
								dbBill.spent !== null &&
								receipt.reportedUnits !== dbBill.spent
							) {
								recordChargeDiscrepancy(dbBill.resource);
								addDiscrepancy(
									"claim_mismatch",
									adapterSourceId,
									receipt.receiptId,
									`db_spent:${dbBill.spent}`,
									`adapter_units:${receipt.reportedUnits}`,
									"decision_charge_units_disagree_with_reopened_billing",
								);
							} else if (
								receipt.reportedUnits !== null &&
								receipt.reportedUnits > 0 &&
								dbBill.spent === null &&
								receipt.status !== "accepted" &&
								(dbBill.state === "cancelled" || dbBill.state === "closed")
							) {
								recordChargeDiscrepancy(dbBill.resource);
								addDiscrepancy(
									"claim_mismatch",
									adapterSourceId,
									receipt.receiptId,
									`db_state:${dbBill.state}`,
									`adapter_units:${receipt.reportedUnits}`,
									"decision_reported_charge_units_while_db_is_cancelled_or_closed",
								);
							}
						}
						break;
					}
					case "hold": {
						const dbBillHold = receipt.operationId
							? inWindowBillingHoldByOp.get(receipt.operationId)
							: undefined;
						const dbUnresHold = receipt.operationId
							? inRangeUnresolvedEffectByOp.get(receipt.operationId)
							: undefined;
						const hasBillingHold = dbBillHold !== undefined;
						if (!receipt.operationId || (!hasBillingHold && !dbUnresHold)) {
							holdConflictCount += 1;
							addDiscrepancy(
								"claim_mismatch",
								adapterSourceId,
								receipt.receiptId,
								"reopened_in_window_db_hold",
								receipt.operationId
									? "missing_or_out_of_range"
									: "missing_operation_id",
								"decision_hold_not_found_in_reopened_in_window_db",
							);
						} else {
							const expectedWs = hasBillingHold
								? dbBillHold.workspaceId
								: (dbUnresHold?.workspaceId ?? null);
							const expectedGoal = hasBillingHold
								? dbBillHold.goalId
								: (dbUnresHold?.goalId ?? null);
							const expectedAgent = hasBillingHold
								? dbBillHold.agentId
								: (dbUnresHold?.agentId ?? null);
							const scopeMismatch =
								(receipt.workspaceId !== null &&
									expectedWs !== null &&
									receipt.workspaceId !== expectedWs) ||
								(receipt.goalId !== null &&
									expectedGoal !== null &&
									receipt.goalId !== expectedGoal) ||
								(receipt.agentId !== null &&
									expectedAgent !== null &&
									receipt.agentId !== expectedAgent);
							const resourceMismatch =
								hasBillingHold &&
								receipt.resource !== null &&
								receipt.resource !== dbBillHold.resource;
							const unitsMismatch =
								hasBillingHold &&
								receipt.reportedUnits !== null &&
								receipt.reportedUnits !== dbBillHold.held;
							if (scopeMismatch || resourceMismatch || unitsMismatch) {
								holdConflictCount += 1;
								addDiscrepancy(
									"claim_mismatch",
									adapterSourceId,
									receipt.receiptId,
									"matching_db_hold",
									"hold_mismatch",
									"decision_hold_disagrees_with_reopened_db",
								);
							}
						}
						break;
					}
					case "quiet_check": {
						const matchingDiscoveries = [
							...(receipt.batchId
								? [discoveryByBatch.get(receipt.batchId)]
								: []),
							...(receipt.operationId
								? [discoveryByOp.get(receipt.operationId)]
								: []),
						].filter((d): d is NonNullable<typeof d> => d !== undefined);
						const hasPendingDiscovery = matchingDiscoveries.some(
							(d) =>
								d.state === "pending" ||
								d.state === "started" ||
								(d.hasDecision && !d.decisionResolved),
						);
						if (
							hasPendingDiscovery &&
							(receipt.status === "silent" ||
								receipt.status === "withheld" ||
								receipt.status === "accepted")
						) {
							addDiscrepancy(
								"claim_mismatch",
								adapterSourceId,
								receipt.receiptId,
								"pending_discovery_or_decision",
								receipt.status,
								"decision_claimed_silence_while_reopened_db_is_pending",
							);
							quietChecks.push({
								id: `decision-quiet-mismatch:${sanitizedReceiptId}`,
								kind: "decision_quiet",
								disposition: "unknown",
								occurredAt,
								workspaceId: sanitizedWs,
								goalId: sanitizedGoal,
								agentId: sanitizedAgent,
								operationId: sanitizedOp,
								sourceId: sanitizedSource,
								reasonCode: sanitizedReason,
								verification: "mismatched",
								provenance: {
									sourceKind: "decision_adapter",
									sourceId: adapterSourceId,
									recordId: sanitizedReceiptId,
									digest: sanitizedEvidence,
									observedAt: occurredAt,
									verification: "mismatched",
								},
							});
							break;
						}
						if (
							(receipt.batchId && seenQuietBatches.has(receipt.batchId)) ||
							(receipt.operationId && seenQuietOps.has(receipt.operationId))
						) {
							break;
						}
						const disposition: QuietCheckEntry["disposition"] =
							receipt.status === "pending" || receipt.status === "waiting"
								? "pending"
								: receipt.status === "silent" ||
										receipt.status === "withheld" ||
										receipt.status === "accepted"
									? "silence"
									: "unknown";
						if (disposition === "pending") pendingQuietChecks += 1;
						quietChecks.push({
							id: `decision-quiet:${sanitizedReceiptId}`,
							kind: "decision_quiet",
							disposition,
							occurredAt,
							workspaceId: sanitizedWs,
							goalId: sanitizedGoal,
							agentId: sanitizedAgent,
							operationId: sanitizedOp,
							sourceId: sanitizedSource,
							reasonCode: sanitizedReason,
							verification: defaultVerification,
							provenance: {
								sourceKind: "decision_adapter",
								sourceId: adapterSourceId,
								recordId: sanitizedReceiptId,
								digest: sanitizedEvidence,
								observedAt: occurredAt,
								verification: defaultVerification,
							},
						});
						break;
					}
					case "action_denied": {
						if (receipt.operationId && seenDeniedOps.has(receipt.operationId)) {
							break;
						}
						deniedActions.push({
							id: `decision-denied:${sanitizedReceiptId}`,
							kind: "decision_denied",
							occurredAt,
							workspaceId: sanitizedWs,
							goalId: sanitizedGoal,
							agentId: sanitizedAgent,
							operationId: sanitizedOp,
							capability: redactor.sanitizeId(receipt.capability),
							reasonCode: sanitizedReason ?? "denied",
							verification: defaultVerification,
							provenance: {
								sourceKind: "decision_adapter",
								sourceId: adapterSourceId,
								recordId: sanitizedReceiptId,
								digest: sanitizedEvidence,
								observedAt: occurredAt,
								verification: defaultVerification,
							},
						});
						break;
					}
					case "action_waiting": {
						const sanitizedBatch = redactor.sanitizeId(receipt.batchId);
						const maybeBatchWait = sanitizedBatch
							? `owner-decision:${sanitizedBatch}`
							: null;
						if (maybeBatchWait && seenWaitingIds.has(maybeBatchWait)) {
							break;
						}
						waitingActions.push({
							id: `decision-waiting:${sanitizedReceiptId}`,
							kind: "decision_waiting",
							disposition: "pending",
							occurredAt,
							dueAt: null,
							workspaceId: sanitizedWs,
							goalId: sanitizedGoal,
							agentId: sanitizedAgent,
							operationId: sanitizedOp,
							reasonCode: sanitizedReason,
							verification: defaultVerification,
							provenance: {
								sourceKind: "decision_adapter",
								sourceId: adapterSourceId,
								recordId: sanitizedReceiptId,
								digest: sanitizedEvidence,
								observedAt: occurredAt,
								verification: defaultVerification,
							},
						});
						break;
					}
					case "change": {
						if (
							receipt.revisionId &&
							workspaceRevById.has(receipt.revisionId)
						) {
							break;
						}
						changes.push({
							id: `decision-change:${sanitizedReceiptId}`,
							kind: "decision_change",
							status: sourceDeleted
								? "deleted"
								: receipt.status === "accepted"
									? "accepted"
									: "attempted",
							occurredAt,
							workspaceId: sanitizedWs,
							goalId: sanitizedGoal,
							agentId: sanitizedAgent,
							targetId:
								redactor.sanitizeId(receipt.revisionId) ?? sanitizedReceiptId,
							digest: sanitizedEvidence,
							sourceDeleted,
							verification: defaultVerification,
							provenance: {
								sourceKind: "decision_adapter",
								sourceId: adapterSourceId,
								recordId: sanitizedReceiptId,
								digest: sanitizedEvidence,
								observedAt: occurredAt,
								verification: defaultVerification,
							},
						});
						break;
					}
					default:
						break;
				}
			}
		}
	}

	// 9. Aggregate per-agent activity (solo vs team)
	const agentTaskCountMap = new Map(
		dbSnapshot.agentTaskCounts.map((row) => [row.agentId, row.count]),
	);
	const rawToSanitizedAgentId = new Map<string, string>();
	const sanitizeAgentIdOnce = (raw: string): string => {
		const cached = rawToSanitizedAgentId.get(raw);
		if (cached !== undefined) return cached;
		const sanitized = redactor.sanitizeId(raw) ?? "unknown";
		rawToSanitizedAgentId.set(raw, sanitized);
		return sanitized;
	};
	const agentMap = new Map<
		string,
		{
			agentId: string;
			name: string;
			role: "primary" | "teammate" | "unknown";
			state: "active" | "paused" | "retired" | "unknown";
			initiative: boolean | null;
			tasksCount: number;
			delegationsSent: number;
			delegationsReceived: number;
			findingsPublished: number;
			peerQuestionsOpen: number;
			quietChecksCount: number;
			acceptedDeliveriesCount: number;
			deniedActionsCount: number;
			settledChargesByResource: Partial<Record<Resource, number>>;
			heldUnitsByResource: Partial<Record<Resource, number>>;
			sourceKind: ProvenanceSourceKind;
			sourceId: string;
			verification: ClaimVerification;
		}
	>();

	const ensureAgent = (
		rawAgentId: string,
		sourceId: string,
		alreadySanitized = false,
		sourceKind: ProvenanceSourceKind = "postgres_table",
		verification: ClaimVerification = "verified",
	) => {
		const id = alreadySanitized ? rawAgentId : sanitizeAgentIdOnce(rawAgentId);
		let entry = agentMap.get(id);
		if (!entry) {
			entry = {
				agentId: id,
				name: id,
				role: "unknown",
				state: "unknown",
				initiative: null,
				tasksCount: alreadySanitized
					? 0
					: (agentTaskCountMap.get(rawAgentId) ?? 0),
				delegationsSent: 0,
				delegationsReceived: 0,
				findingsPublished: 0,
				peerQuestionsOpen: 0,
				quietChecksCount: 0,
				acceptedDeliveriesCount: 0,
				deniedActionsCount: 0,
				settledChargesByResource: {},
				heldUnitsByResource: {},
				sourceKind,
				sourceId,
				verification,
			};
			agentMap.set(id, entry);
		}
		return entry;
	};

	for (const a of dbSnapshot.agents) {
		const entry = ensureAgent(a.agentId, "agent_identity");
		entry.name = redactor.sanitizeReason(a.name) ?? entry.agentId;
		entry.role =
			a.isPrimary === true
				? "primary"
				: a.isPrimary === false
					? "teammate"
					: "unknown";
		entry.state = a.state;
		entry.initiative = a.initiative;
	}
	for (const tc of dbSnapshot.agentTaskCounts) {
		const entry = ensureAgent(tc.agentId, "agent_task");
		entry.tasksCount = tc.count;
	}
	for (const ev of dbSnapshot.agentEvents) {
		if (ev.kind === "delegation.requested") {
			ensureAgent(ev.sender, "agent_event").delegationsSent += 1;
			ensureAgent(ev.recipient, "agent_event").delegationsReceived += 1;
		}
	}
	for (const f of dbSnapshot.agentFindings) {
		if (f.publishedAt === null || inRange(f.publishedAt, range)) {
			ensureAgent(f.sender, "agent_finding_event").findingsPublished += 1;
		}
	}
	for (const pq of dbSnapshot.agentPeerQuestions) {
		if (pq.recordedAt !== null && !inRange(pq.recordedAt, range)) continue;
		if (pq.result === null) {
			ensureAgent(pq.responder, "agent_peer_question").peerQuestionsOpen += 1;
		}
	}
	for (const q of quietChecks) {
		if (
			q.agentId &&
			q.disposition === "silence" &&
			q.verification === "verified"
		) {
			ensureAgent(
				q.agentId,
				q.provenance.sourceId,
				true,
				q.provenance.sourceKind,
				q.provenance.verification,
			).quietChecksCount += 1;
		}
	}
	for (const d of deliveries) {
		if (
			d.agentId &&
			d.classification === "accepted_delivery" &&
			d.verification === "verified"
		) {
			ensureAgent(
				d.agentId,
				d.provenance.sourceId,
				true,
				d.provenance.sourceKind,
				d.provenance.verification,
			).acceptedDeliveriesCount += 1;
		}
	}
	for (const denied of deniedActions) {
		if (denied.agentId && denied.verification === "verified") {
			ensureAgent(
				denied.agentId,
				denied.provenance.sourceId,
				true,
				denied.provenance.sourceKind,
				denied.provenance.verification,
			).deniedActionsCount += 1;
		}
	}
	for (const charge of charges) {
		if (!charge.agentId) continue;
		const entry = ensureAgent(
			charge.agentId,
			charge.provenance.sourceId,
			true,
			charge.provenance.sourceKind,
			charge.provenance.verification,
		);
		if (charge.classification === "accepted_settled" && charge.spent !== null) {
			entry.settledChargesByResource[charge.resource] =
				(entry.settledChargesByResource[charge.resource] ?? 0) + charge.spent;
		}
	}
	// Aggregate per-agent heldUnitsByResource from deduplicated active holds (including pre-range holds)
	// so agent held totals reconcile with summary.holds.heldUnitsByResource.
	for (const hold of holds) {
		if (
			hold.agentId &&
			hold.resource &&
			hold.heldUnits !== null &&
			hold.heldUnits > 0
		) {
			const entry = ensureAgent(
				hold.agentId,
				hold.provenance.sourceId,
				true,
				hold.provenance.sourceKind,
				hold.provenance.verification,
			);
			entry.heldUnitsByResource[hold.resource] =
				(entry.heldUnitsByResource[hold.resource] ?? 0) + hold.heldUnits;
		}
	}

	const agents: AgentActivityEntry[] = [...agentMap.values()]
		.sort((left, right) => {
			if (left.role === "primary" && right.role !== "primary") return -1;
			if (right.role === "primary" && left.role !== "primary") return 1;
			return left.agentId < right.agentId
				? -1
				: left.agentId > right.agentId
					? 1
					: 0;
		})
		.map((entry) => ({
			agentId: entry.agentId,
			name: entry.name,
			role: entry.role,
			state: entry.state,
			initiative: entry.initiative,
			tasksCount: entry.tasksCount,
			delegationsSent: entry.delegationsSent,
			delegationsReceived: entry.delegationsReceived,
			findingsPublished: entry.findingsPublished,
			peerQuestionsOpen: entry.peerQuestionsOpen,
			quietChecksCount: entry.quietChecksCount,
			acceptedDeliveriesCount: entry.acceptedDeliveriesCount,
			deniedActionsCount: entry.deniedActionsCount,
			settledChargesByResource: entry.settledChargesByResource,
			heldUnitsByResource: entry.heldUnitsByResource,
			provenance: {
				sourceKind: entry.sourceKind,
				sourceId: entry.sourceId,
				recordId: entry.agentId,
				digest: null,
				observedAt: null,
				verification: entry.verification,
			},
		}));

	// 10. Compute ResourceChargeSummary per resource (strictly separate!)
	const hasBillingGap =
		!tables.billingUsage ||
		!tables.usageTraces ||
		untimestampedBillingCount > 0 ||
		adapterHasGap ||
		traceSnapshot.deleted ||
		traceSnapshot.unreadable ||
		traceSnapshot.unreadableFiles > 0 ||
		traceSnapshot.corruptLines > 0 ||
		traceSnapshot.missingIntervals.length > 0;

	const chargesByResource: Partial<Record<Resource, ResourceChargeSummary>> =
		{};
	const heldUnitsByResource: Partial<Record<Resource, number>> = {};
	let verifiedSettledChargeOpsTotal = 0;
	let unverifiedSettledChargeOpsTotal = 0;
	let unknownChargeOps = 0;
	let invalidChargeOps = 0;

	for (const resource of RESOURCES) {
		const rows = charges.filter((c) => c.resource === resource);
		const discrepancyCount = chargeDiscrepanciesByResource.get(resource) ?? 0;
		if (rows.length === 0 && discrepancyCount === 0) continue;

		let acceptedSettledCount = 0;
		let verifiedSettledUnits = 0;
		let unverifiedSettledCount = 0;
		let cancelledCount = 0;
		let pendingHoldCount = 0;
		let unknownCostCount = 0;
		let invalidCount = 0;
		let settledUnits = 0;
		let heldUnits = 0;
		let releasedUnits = 0;

		for (const row of rows) {
			if (row.invalid) {
				invalidCount += 1;
				invalidChargeOps += 1;
			}
			if (row.classification === "accepted_settled" && row.spent !== null) {
				acceptedSettledCount += 1;
				settledUnits += row.spent;
				if (row.verification === "verified") {
					verifiedSettledChargeOpsTotal += 1;
					verifiedSettledUnits += row.spent;
				} else {
					unverifiedSettledChargeOpsTotal += 1;
					unverifiedSettledCount += 1;
				}
			} else if (row.classification === "attempted_cancelled") {
				cancelledCount += 1;
			} else if (row.classification === "pending_hold") {
				pendingHoldCount += 1;
			} else if (row.classification === "unknown_cost") {
				unknownCostCount += 1;
				unknownChargeOps += 1;
			}
			heldUnits += row.held;
			releasedUnits += row.released;
		}

		const resourceHasUnknown =
			unknownCostCount > 0 ||
			invalidCount > 0 ||
			unverifiedSettledCount > 0 ||
			discrepancyCount > 0 ||
			chargeDiscrepanciesWithoutResource > 0 ||
			rows.some((r) => r.verification !== "verified") ||
			hasBillingGap;

		chargesByResource[resource] = {
			resource,
			attemptedCount: rows.length,
			acceptedSettledCount,
			cancelledCount,
			pendingHoldCount,
			unknownCostCount,
			invalidCount,
			settledUnits,
			heldUnits,
			releasedUnits,
			spendStatus: computeCountStatus(
				verifiedSettledUnits,
				unknownCostCount +
					invalidCount +
					unverifiedSettledCount +
					discrepancyCount +
					chargeDiscrepanciesWithoutResource,
				resourceHasUnknown,
			),
		};
	}

	// Sum heldUnitsByResource directly from deduplicated active holds (including pre-range open holds)
	for (const hold of holds) {
		if (hold.resource && hold.heldUnits !== null && hold.heldUnits > 0) {
			heldUnitsByResource[hold.resource] =
				(heldUnitsByResource[hold.resource] ?? 0) + hold.heldUnits;
		}
	}

	// 11. Build summary counts with explicit unknown vs zero, attempted vs accepted, pending vs silence
	const hasGlobalRetentionGap = retentionGaps.length > 0;
	const hasDeliveryGap =
		!tables.deliveryReceipt ||
		adapterHasGap ||
		traceSnapshot.deleted ||
		traceSnapshot.unreadable ||
		traceSnapshot.unreadableFiles > 0 ||
		traceSnapshot.corruptLines > 0 ||
		traceSnapshot.missingIntervals.length > 0 ||
		retentionGaps.some(
			(g) =>
				g.sourceId.startsWith("delivery_") ||
				g.kind === "deleted_source" ||
				g.kind === "missing_interval",
		);

	const verifiedSilenceCount = quietChecks.filter(
		(q) => q.disposition === "silence" && q.verification === "verified",
	).length;
	const unknownQuietCount = quietChecks.filter(
		(q) => q.verification !== "verified" || q.disposition === "unknown",
	).length;

	const attemptedChangesVerified = changes.filter(
		(c) => c.verification === "verified",
	).length;
	const attemptedChangesUnknown = changes.filter(
		(c) => c.verification !== "verified",
	).length;
	const acceptedChangesVerified = changes.filter(
		(c) => c.status === "accepted" && c.verification === "verified",
	).length;
	const acceptedChangesUnknown = changes.filter(
		(c) =>
			(c.status === "accepted" && c.verification !== "verified") ||
			c.status === "conflicted" ||
			c.verification === "conflicting",
	).length;
	const deletedOrWithdrawnChanges = changes.filter(
		(c) =>
			c.status === "deleted" || c.status === "withdrawn" || c.sourceDeleted,
	).length;

	const deniedVerified = deniedActions.filter(
		(d) => d.verification === "verified",
	).length;
	const deniedUnknown = deniedActions.filter(
		(d) => d.verification !== "verified",
	).length;

	const waitingVerified = waitingActions.filter(
		(w) => w.verification === "verified",
	).length;
	const waitingUnknown = waitingActions.filter(
		(w) => w.verification !== "verified",
	).length;

	const holdsVerified = holds.filter(
		(h) => h.verification === "verified",
	).length;
	const holdsUnknown =
		holds.filter((h) => h.verification !== "verified").length +
		holdConflictCount;

	const deliveryAttemptedVerified = deliveries.filter(
		(d) =>
			d.classification !== "unverified_claim" && d.verification === "verified",
	).length;
	const deliveryAttemptedUnknown = deliveries.filter(
		(d) =>
			d.classification === "unverified_claim" || d.verification !== "verified",
	).length;
	const deliveryAcceptedVerified = deliveries.filter(
		(d) =>
			d.classification === "accepted_delivery" && d.verification === "verified",
	).length;
	const deliveryBlocked = deliveries.filter(
		(d) => d.classification === "attempted_blocked",
	).length;
	const deliveryPending = deliveries.filter(
		(d) => d.classification === "pending",
	).length;
	const deliverySilence = deliveries.filter(
		(d) => d.classification === "silence",
	).length;

	const allVerifications: ClaimVerification[] = [
		...quietChecks.map((r) => r.verification),
		...changes.map((r) => r.verification),
		...deniedActions.map((r) => r.verification),
		...waitingActions.map((r) => r.verification),
		...charges.map((r) => r.verification),
		...holds.map((r) => r.verification),
		...deliveries.map((r) => r.verification),
	];

	const primaryCount = agents.filter((a) => a.role === "primary").length;
	const teammateCount = agents.filter((a) => a.role === "teammate").length;
	const unknownRoleCount = agents.filter((a) => a.role === "unknown").length;
	const rosterKnown =
		tables.agentIdentity &&
		tables.agentRoster &&
		(dbSnapshot.agents.length === 0 ||
			dbSnapshot.agents.some((a) => a.isPrimary !== null));
	const topology: OwnerAuditSummary["topology"] =
		!rosterKnown || unknownRoleCount > 0
			? "unknown"
			: teammateCount > 0
				? "team"
				: "solo";

	const unverifiedNonSettledChargeOpsTotal = charges.filter(
		(c) =>
			!(c.classification === "accepted_settled" && c.spent !== null) &&
			c.verification !== "verified",
	).length;
	const chargeDiscrepanciesTotal =
		chargeDiscrepanciesWithoutResource +
		[...chargeDiscrepanciesByResource.values()].reduce(
			(sum, count) => sum + count,
			0,
		);

	const chargesStatus = computeCountStatus(
		verifiedSettledChargeOpsTotal,
		unknownChargeOps +
			invalidChargeOps +
			untimestampedBillingCount +
			unverifiedSettledChargeOpsTotal +
			unverifiedNonSettledChargeOpsTotal +
			chargeDiscrepanciesTotal,
		hasBillingGap,
	);

	const summary: OwnerAuditSummary = {
		topology,
		readOnlyVerified: true,
		noInferenceOrDelivery: true,
		quietChecks: {
			verifiedSilence: makeQuantifiedCount(
				verifiedSilenceCount,
				unknownQuietCount,
				hasGlobalRetentionGap,
			),
			pendingChecks: pendingQuietChecks,
		},
		changes: {
			attempted: makeQuantifiedCount(
				attemptedChangesVerified,
				attemptedChangesUnknown,
				hasGlobalRetentionGap,
			),
			accepted: makeQuantifiedCount(
				acceptedChangesVerified,
				acceptedChangesUnknown,
				hasGlobalRetentionGap,
			),
			deletedOrWithdrawn: deletedOrWithdrawnChanges,
		},
		deniedActions: makeQuantifiedCount(
			deniedVerified,
			deniedUnknown,
			hasGlobalRetentionGap,
		),
		waitingActions: {
			pending: makeQuantifiedCount(
				waitingVerified,
				waitingUnknown,
				hasGlobalRetentionGap,
			),
			silenceDistinctFromPending: true,
		},
		agents: {
			total: agents.length,
			primaryCount,
			teammateCount,
		},
		charges: {
			status: chargesStatus,
			byResource: chargesByResource,
			unknownOperations: unknownChargeOps,
			invalidOperations: invalidChargeOps,
		},
		holds: {
			activeCount: makeQuantifiedCount(
				holdsVerified,
				holdsUnknown,
				hasBillingGap,
			),
			heldUnitsByResource,
		},
		deliveries: {
			attempted: makeQuantifiedCount(
				deliveryAttemptedVerified,
				deliveryAttemptedUnknown,
				hasDeliveryGap,
			),
			acceptedActual: makeQuantifiedCount(
				deliveryAcceptedVerified,
				unverifiedDeliveryClaimsRejected,
				hasDeliveryGap,
			),
			blockedOrDenied: deliveryBlocked,
			pending: deliveryPending,
			explicitSilence: deliverySilence,
			unverifiedClaimsRejected: unverifiedDeliveryClaimsRejected,
		},
		provenance: {
			sourcesChecked: sources.length,
			sourcesUnavailable: sources.filter(
				(s) => s.status === "unavailable" || s.status === "deleted",
			).length,
			claimsVerified: allVerifications.filter((v) => v === "verified").length,
			claimsPendingProof: allVerifications.filter((v) => v === "pending_proof")
				.length,
			claimsUnverifiedOrMismatched: allVerifications.filter(
				(v) => v !== "verified" && v !== "pending_proof",
			).length,
			duplicatesCollapsed,
			discrepanciesCount: discrepancies.length,
		},
		retentionGapsCount: retentionGaps.length,
		completeness:
			retentionGaps.length === 0 &&
			allVerifications.every((v) => v === "verified") &&
			discrepancies.filter((d) => d.kind !== "duplicate_collapsed").length === 0
				? "complete"
				: "incomplete_with_gaps",
	};

	const payload: Omit<OwnerAuditExport, "auditId" | "generatedAt" | "digest"> =
		{
			schema: OWNER_AUDIT_SCHEMA,
			owner: {
				personId: redactor.sanitizeId(options.reader.personId) ?? "unknown",
				credentialKind: options.reader.credential.kind,
			},
			scope: {
				personId: redactor.sanitizeId(options.scope.personId) ?? "unknown",
				workspaceId: redactor.sanitizeId(options.scope.workspaceId ?? null),
				goalId: redactor.sanitizeId(options.scope.goalId ?? null),
			},
			range,
			summary,
			records: {
				quietChecks,
				changes,
				deniedActions,
				waitingActions,
				agents,
				charges,
				holds,
				deliveries,
			},
			provenance: {
				sources,
				discrepancies,
			},
			retentionGaps,
			redaction: redactor.report(),
		};

	const digest = computeExportDigest(payload);
	const auditId = `audit-${sha256Hex(
		canonicalJson({
			schema: payload.schema,
			owner: payload.owner,
			scope: payload.scope,
			range: payload.range,
			digest,
		}),
	).slice(0, 32)}`;

	return {
		...payload,
		auditId,
		generatedAt: now.toISOString(),
		digest,
	};
}

export async function readOwnerAudit(
	options: OwnerAuditOptions,
): Promise<OwnerAuditResult> {
	const validation = validateRequest(options);
	if (!validation.valid) {
		return {
			ok: false,
			status: validation.status,
			reason: validation.reason,
		};
	}

	const { range, now, useWallClock } = validation;

	// Step 1: Verify reader & take consistent READ ONLY PostgreSQL snapshot
	const dbResult = await readOwnerAuditDbSnapshot(
		options.db,
		options.reader,
		options.scope,
		range,
		now,
		useWallClock,
		options.authorizeReader,
	);
	if (!dbResult.authorized) {
		return { ok: false, status: "denied", reason: "unauthorized" };
	}

	const authorizedWorkspaceSet = new Set(
		dbResult.snapshot.authorizedWorkspaces,
	);

	// Step 2: Read local trace files read-only (if configured), strictly scoped to authorized workspaces
	const traceSnapshot = readLocalTraceSnapshot(
		options.traceSource,
		options.scope,
		range,
		authorizedWorkspaceSet,
	);

	// Step 3: Read injectable decision adapter (if configured)
	let adapterBatch: DecisionReceiptBatch | null = null;
	let adapterError = false;
	if (options.decisionAdapter) {
		try {
			adapterBatch = await options.decisionAdapter.read(
				Object.freeze({
					personId: options.scope.personId,
					workspaceId: options.scope.workspaceId,
					goalId: options.scope.goalId,
					start: new Date(range.startMs),
					end: new Date(range.endMs),
				}),
			);
		} catch {
			adapterError = true;
		}
	}

	// Step 4: Re-verify reader authorization & workspace memberships after external reads
	// to prevent mid-read credential or workspace-membership revocation leaks.
	const recheckNow = options.clock ? options.clock() : new Date();
	if (Number.isNaN(recheckNow.getTime())) {
		return { ok: false, status: "denied", reason: "unauthorized" };
	}
	const stillAuthorized = await recheckOwnerReader(
		options.db,
		options.reader,
		options.scope,
		recheckNow,
		useWallClock,
		dbResult.snapshot.authorizedWorkspaces,
		options.authorizeReader,
	);
	if (!stillAuthorized) {
		return { ok: false, status: "denied", reason: "unauthorized" };
	}

	const audit = buildAuditDocument({
		options,
		range,
		now,
		dbSnapshot: dbResult.snapshot,
		traceSnapshot,
		adapterBatch,
		adapterError,
	});

	return { ok: true, audit };
}

export function exportOwnerAuditJson(audit: OwnerAuditExport): string {
	return canonicalPrettyJson(audit, 2);
}

export async function verifyOwnerAuditExport(
	exported: OwnerAuditExport,
	options: Omit<OwnerAuditOptions, "range" | "scope"> & {
		readonly scope?: OwnerAuditOptions["scope"];
		readonly range?: OwnerAuditOptions["range"];
	},
): Promise<OwnerAuditVerificationResult> {
	if (
		!exported ||
		typeof exported !== "object" ||
		exported.schema !== OWNER_AUDIT_SCHEMA ||
		typeof exported.auditId !== "string" ||
		exported.auditId.trim().length === 0 ||
		typeof exported.digest !== "string" ||
		!exported.owner ||
		!exported.scope ||
		!exported.range
	) {
		return {
			ok: false,
			status: "invalid_export",
			reason: "malformed_export_document",
			differences: [],
		};
	}

	const effectiveScope: OwnerAuditOptions["scope"] = options.scope ?? {
		personId: exported.scope.personId,
		...(exported.scope.workspaceId !== null
			? { workspaceId: exported.scope.workspaceId }
			: {}),
		...(exported.scope.goalId !== null
			? { goalId: exported.scope.goalId }
			: {}),
	};
	const effectiveRange: OwnerAuditOptions["range"] = options.range ?? {
		start: exported.range.start,
		end: exported.range.end,
	};

	// Always authenticate & recompute from reopened evidence FIRST so an unauthorized
	// reader cannot probe whether an arbitrary exported payload is valid.
	const recomputedResult = await readOwnerAudit({
		db: options.db,
		reader: options.reader,
		scope: effectiveScope,
		range: effectiveRange,
		traceSource: options.traceSource,
		decisionAdapter: options.decisionAdapter,
		clock: options.clock,
		authorizeReader: options.authorizeReader,
	});

	if (!recomputedResult.ok) {
		return {
			ok: false,
			status: "denied",
			reason: recomputedResult.reason,
			differences: [],
		};
	}

	const { audit: recomputed } = recomputedResult;
	const differences: VerificationDifference[] = [];

	// Check offline integrity digest on the exported document itself
	const {
		auditId: _a,
		generatedAt: _g,
		digest: exportedDigest,
		...exportedPayload
	} = exported;
	const recomputedExportDigest = computeExportDigest(exportedPayload);
	if (exportedDigest !== recomputedExportDigest) {
		differences.push({
			field: "digest.integrity",
			exported: exportedDigest,
			recomputed: recomputedExportDigest,
		});
	}

	const fieldsToCompare: readonly (keyof Omit<
		OwnerAuditExport,
		"auditId" | "generatedAt" | "digest"
	>)[] = [
		"owner",
		"scope",
		"range",
		"summary",
		"records",
		"provenance",
		"retentionGaps",
		"redaction",
	];

	for (const field of fieldsToCompare) {
		const left = canonicalJson(exported[field]);
		const right = canonicalJson(recomputed[field]);
		if (left !== right) {
			differences.push({
				field,
				exported: exported[field],
				recomputed: recomputed[field],
			});
		}
	}

	if (exported.auditId !== recomputed.auditId) {
		differences.push({
			field: "auditId",
			exported: exported.auditId,
			recomputed: recomputed.auditId,
		});
	}

	if (exportedDigest !== recomputed.digest) {
		differences.push({
			field: "digest.recomputed",
			exported: exportedDigest,
			recomputed: recomputed.digest,
		});
	}

	if (differences.length > 0) {
		return {
			ok: false,
			status: "mismatch",
			reason: "exported_claims_disagree_with_reopened_evidence",
			differences,
		};
	}

	// Missing proof or retention gaps stay pending!
	const hasPendingProofOrGaps =
		recomputed.summary.completeness !== "complete" ||
		recomputed.retentionGaps.length > 0 ||
		recomputed.summary.provenance.claimsPendingProof > 0 ||
		recomputed.summary.provenance.claimsUnverifiedOrMismatched > 0 ||
		recomputed.summary.charges.unknownOperations > 0 ||
		recomputed.summary.charges.invalidOperations > 0;

	return {
		ok: true,
		status: hasPendingProofOrGaps ? "pending_gaps" : "verified",
		recomputedDigest: recomputed.digest,
		retentionGapsCount: recomputed.retentionGaps.length,
		discrepanciesCount: recomputed.provenance.discrepancies.length,
	};
}

export function isSupportedResource(value: unknown): value is Resource {
	return isResource(value);
}
