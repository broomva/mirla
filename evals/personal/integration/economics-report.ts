import type { Receipt, Resource } from "../../../packages/billing";
import type {
	TraceLedgerReconciliation,
	WorkerWideEvent,
} from "../../../packages/observability";

export const ECONOMICS_COMPARISON_SCHEMA =
	"mirla.economics.comparison.v1" as const;

export const ECONOMICS_STRATEGIES = [
	"solo",
	"temporary_worker",
	"persistent_specialist",
	"shared_context",
] as const;

export type EconomicsStrategy = (typeof ECONOMICS_STRATEGIES)[number];

export interface MatchedConditions {
	taskFamily: string;
	variant: string;
	horizon: string;
	budget: number;
	resource: Resource;
	access: readonly string[];
	factsDigest: string;
}

export interface LedgerOperationRow {
	operationId: string;
	parentId: string | null;
	resource: Resource;
	state: Receipt["state"];
	maximum: number;
	spent: number | null;
	held: number;
	allocated: number;
	released: number;
	invalid: boolean;
	taskId: string | null;
	parentTaskId: string | null;
	agentId: string | null;
	capability: string | null;
	evidencePresent: boolean;
}

export interface LedgerBalanceRow {
	kind: "person" | "workspace";
	resource: Resource;
	ceiling: number;
	reserved: number;
	spent: number;
	available: number;
}

export interface VerifiedOutcome {
	verified: boolean;
	grade: "passed" | "failed" | "pending";
	usefulArtifacts: number;
	artifactVersion: string | null;
	reason: string;
}

export interface UnsupportedPath {
	id: string;
	status: "pending";
	reason: string;
	missingCapability: string;
}

export const DEFAULT_UNSUPPORTED_PATHS: readonly UnsupportedPath[] = [
	{
		id: "live_provider_pricing",
		status: "pending",
		reason:
			"Local synthetic replay bills integer token units on the disposable goal ledger and does not call live providers or settle providerMicros/externalMicros.",
		missingCapability:
			"Authorized live provider billing adapter with real monetary pricing",
	},
	{
		id: "native_provider_cache_telemetry",
		status: "pending",
		reason:
			"Worker local observability only receives cache counts when a host supplies readModelTelemetry; synthetic EveModel does not emit native provider prompt-cache usage or cross-agent KV cache reuse.",
		missingCapability:
			"Native provider prompt-cache accounting and cross-agent cache telemetry",
	},
	{
		id: "shared_mutable_working_context",
		status: "pending",
		reason:
			"Shared context in this replay is mediated strictly through owner-approved immutable project records (records.discover/records.open); shared live mutable working context across concurrent agents is unsupported.",
		missingCapability:
			"Governed shared live working-context substrate with concurrent isolation",
	},
	{
		id: "multi_horizon_elapsed_idle",
		status: "pending",
		reason:
			"Compact local replay verifies single-horizon synthetic turns and does not exercise 24-hour real elapsed idle windows across all four execution strategies.",
		missingCapability:
			"24-hour elapsed multi-strategy idle wall-clock observation",
	},
	{
		id: "concurrent_parallel_branch_wall_clock",
		status: "pending",
		reason:
			"Compact single-process replay dispatches child branches sequentially via runBranch rather than concurrent multi-process workers under real contention.",
		missingCapability:
			"Multi-process concurrent branch wall-clock contention harness",
	},
	{
		id: "sealed_and_live_pilot",
		status: "pending",
		reason:
			"Sealed transfer tasks and consented live-pilot traffic with real external transports remain outside local synthetic replay.",
		missingCapability:
			"Sealed evaluation suite and consented live-pilot telemetry receipts",
	},
];

export interface ReconciledOperationEconomics {
	operationId: string;
	parentId: string | null;
	resource: Resource;
	state: Receipt["state"];
	isPoolWrapper: boolean;
	taskId: string | null;
	parentTaskId: string | null;
	ownerRole: "parent" | "child" | "unattributed";
	agentId: string | null;
	capability: string | null;
	maximum: number;
	spent: number | null;
	held: number;
	invalid: boolean;
	evidencePresent: boolean;
	costKnown: boolean;
	traceMentions: number;
	recoveredInTrace: boolean;
}

export interface ResourceCostBreakdown {
	resource: Resource;
	status: "known" | "unknown";
	totalCost: number | null;
	knownSettledCost: number;
	held: number;
	unknownHeldMaximum: number;
	unknownOperationIds: string[];
	parentSettledCost: number;
	childSettledCost: number;
	unattributedSettledCost: number;
	poolRowsExcludedFromSpent: number;
}

export interface ArmEconomicsReport {
	strategy: EconomicsStrategy;
	conditions: MatchedConditions;
	rootTaskId: string | null;
	verifiedOutcome: VerifiedOutcome;
	latency: {
		summedTurnMs: number;
		modelMs: number;
		toolMs: number;
		lookupMs: number;
		firstTokenMs: number | null;
		turns: number;
		modelInferences: number;
		latencyPerVerifiedOutcomeMs: number | null;
	};
	usefulOutput: {
		verified: boolean;
		grade: "passed" | "failed" | "pending";
		usefulArtifacts: number;
		usefulOutputPerTurn: number | null;
		usefulOutputPerInference: number | null;
		artifactVersion: string | null;
		reason: string;
	};
	cache: {
		status: "known" | "partial" | "unknown";
		uncached: number | null;
		read: number | null;
		written: number | null;
		occupied: number | null;
		hitRatio: number | null;
		turnsKnown: number;
		turnsUnknown: number;
	};
	toolFailures: {
		totalCalls: number;
		deliveryCalls: number;
		succeeded: number;
		failed: number;
		totalFailures: number;
		deferred: number;
		denied: number;
		approvalRequired: number;
		errors: number;
		aborted: number;
		policyDenials: number;
		malformedDecisions: number;
		byTool: Record<
			string,
			{
				total: number;
				succeeded: number;
				failed: number;
				deferred: number;
			}
		>;
	};
	duplicateWork: {
		duplicateToolCalls: number;
		duplicateReads: number;
		repeatedCalls: number;
		recoveryInferences: number;
		repeatedOperationsInTraces: number;
		duplicateCallSignatures: string[];
	};
	recovery: {
		recoveryTurns: number;
		recoveredOperations: number;
		lookupCount: number;
		verifiedLookups: number;
		missingEvidenceLookups: number;
		lookupErrors: number;
		pendingUnknownCount: number;
		invalidCount: number;
		reconciledCleanly: boolean;
		recoveryCostKnown: boolean;
		recoveryCost: number | null;
	};
	costs: {
		resource: Resource;
		ceiling: number;
		status: "known" | "unknown";
		totalCost: number | null;
		knownSettledCost: number;
		held: number;
		unknownHeldMaximum: number;
		unknownOperationIds: string[];
		parentSettledCost: number;
		childSettledCost: number;
		unattributedSettledCost: number;
		costPerVerifiedOutcome: number | null;
		withinCeiling: boolean | null;
		byResource: Partial<Record<Resource, ResourceCostBreakdown>>;
		byOperation: ReconciledOperationEconomics[];
		doubleCountCheck: {
			distinctLedgerOperations: number;
			distinctNonPoolOperations: number;
			traceOperationMentions: number;
			poolRowsExcludedFromSpent: number;
			parentPlusChildEqualsTotal: boolean;
			balanceSpentMatchesLedger: boolean | null;
			balanceHeldMatchesLedger: boolean | null;
		};
	};
	reconciliation: {
		traceEvents: number;
		incompleteTurns: string[];
		missingInLedger: string[];
		missingInTraces: string[];
		mismatches: string[];
		traceSinkFailures: number;
	};
	unsupportedPaths: UnsupportedPath[];
}

export interface StrategyDelta {
	strategy: Exclude<EconomicsStrategy, "solo">;
	baseline: "solo";
	conditionsMatched: boolean;
	impact: "helped" | "hurt" | "neutral" | "pending";
	delegationHurt: boolean;
	reasons: string[];
	costDelta: number | null;
	costPerVerifiedOutcomeDelta: number | null;
	summedTurnDeltaMs: number;
	inferenceDelta: number;
	duplicateWorkDelta: number;
	toolFailureDelta: number;
}

export interface EconomicsComparisonReport {
	schema: typeof ECONOMICS_COMPARISON_SCHEMA;
	conditions: MatchedConditions;
	armOrder: EconomicsStrategy[];
	arms: Record<EconomicsStrategy, ArmEconomicsReport>;
	deltas: Record<Exclude<EconomicsStrategy, "solo">, StrategyDelta>;
	unsupportedPaths: UnsupportedPath[];
}

export interface BuildArmEconomicsInput {
	strategy: EconomicsStrategy;
	conditions: MatchedConditions;
	rootTaskId: string | null;
	traces: readonly WorkerWideEvent[];
	ledgerRows: readonly LedgerOperationRow[];
	balances?: readonly LedgerBalanceRow[];
	reconciliation?: TraceLedgerReconciliation | null;
	verifiedOutcome: VerifiedOutcome;
	traceSinkFailures?: number;
	unsupportedPaths?: readonly UnsupportedPath[];
}

const READ_CAPABILITIES = new Set([
	"report.read",
	"records.discover",
	"records.open",
	"records.read",
	"transit.read",
	"calendar.read",
	"agents.discover",
]);

function roundRatio(numerator: number, denominator: number): number | null {
	if (
		!Number.isFinite(numerator) ||
		!Number.isFinite(denominator) ||
		denominator <= 0
	) {
		return null;
	}
	return Math.round((numerator / denominator) * 10000) / 10000;
}

function isPoolState(state: Receipt["state"]): boolean {
	return state === "pool" || state === "closed";
}

function isUnknownOperationCost(row: LedgerOperationRow): boolean {
	if (isPoolState(row.state)) return row.invalid;
	if (row.invalid) return true;
	if (row.state === "cancelled") return false;
	if (
		row.state === "reserved" ||
		row.state === "started" ||
		row.state === "pending"
	) {
		return true;
	}
	return row.spent === null;
}

function validateConditions(conditions: MatchedConditions): void {
	if (
		typeof conditions.taskFamily !== "string" ||
		!conditions.taskFamily.trim()
	) {
		throw new Error("Invalid conditions: missing taskFamily");
	}
	if (typeof conditions.variant !== "string" || !conditions.variant.trim()) {
		throw new Error("Invalid conditions: missing variant");
	}
	if (typeof conditions.horizon !== "string" || !conditions.horizon.trim()) {
		throw new Error("Invalid conditions: missing horizon");
	}
	if (!Number.isSafeInteger(conditions.budget) || conditions.budget < 1) {
		throw new Error("Invalid conditions: budget must be a positive integer");
	}
	if (
		typeof conditions.factsDigest !== "string" ||
		!conditions.factsDigest.trim()
	) {
		throw new Error("Invalid conditions: missing factsDigest");
	}
	if (!Array.isArray(conditions.access) || conditions.access.length === 0) {
		throw new Error("Invalid conditions: access must be non-empty");
	}
}

export function buildArmEconomicsReport(
	input: BuildArmEconomicsInput,
): ArmEconomicsReport {
	validateConditions(input.conditions);

	const {
		strategy,
		conditions,
		rootTaskId,
		traces,
		ledgerRows,
		balances = [],
		reconciliation = null,
		verifiedOutcome,
		traceSinkFailures = 0,
		unsupportedPaths = DEFAULT_UNSUPPORTED_PATHS,
	} = input;

	// Deduplicate reopened ledger rows strictly by operationId so no operation is counted twice.
	const ledgerByOp = new Map<string, LedgerOperationRow>();
	for (const row of ledgerRows) {
		if (!row.operationId || typeof row.operationId !== "string") {
			throw new Error("Invalid ledger row: missing operationId");
		}
		if (ledgerByOp.has(row.operationId)) {
			throw new Error(
				`Duplicate ledger operation detected: ${row.operationId}`,
			);
		}
		ledgerByOp.set(row.operationId, row);
	}

	// Collect trace-level operation mentions, timings, cache, tools, retries, and recovery.
	const traceMentionsByOp = new Map<string, number>();
	const recoveredOps = new Set<string>();
	const traceUnknownModelOps = new Set<string>();
	const traceObservedOps = new Set<string>();

	let summedTurnMs = 0;
	let modelMs = 0;
	let toolMs = 0;
	let lookupMs = 0;
	let firstTokenMs: number | null = null;
	let modelInferences = 0;

	let cacheTurnsKnown = 0;
	let cacheTurnsUnknown = 0;
	let cacheUncached = 0;
	let cacheRead = 0;
	let cacheWritten = 0;

	let totalToolCalls = 0;
	let deliveryCalls = 0;
	let toolSucceeded = 0;
	let toolFailed = 0;
	let toolDeferred = 0;
	let toolDenied = 0;
	let toolApprovalRequired = 0;
	let toolErrors = 0;
	let toolAborted = 0;
	let policyDenials = 0;
	let malformedDecisions = 0;
	const byTool: ArmEconomicsReport["toolFailures"]["byTool"] =
		Object.create(null);

	let recoveryTurns = 0;
	let lookupCount = 0;
	let verifiedLookups = 0;
	let missingEvidenceLookups = 0;
	let lookupErrors = 0;

	// Duplicate work tracking:
	// - Per-task repeated calls of the same tool name (e.g., calling report.read twice in one task)
	// - Cross-actor/cross-turn repeated reads of the same read capability within the arm
	// - Inferences on recovery turns, reported separately from repeated tool calls
	const callsPerTaskAndTool = new Map<string, number>();
	const readCallsByCapability = new Map<string, number>();
	const duplicateCallSignatures: string[] = [];
	let duplicateToolCalls = 0;
	let duplicateReads = 0;
	let repeatedCalls = 0;
	let recoveryInferences = 0;

	const incompleteTurns: string[] = [];
	let missingDetails = 0;
	for (const trace of traces) {
		// Count within each turn. Recovery may legitimately repeat an ID across turns.
		const { attempted, operations } = trace.effects;
		const ids = new Set(operations.map((op) => op.operationId));
		const lineage = new Set(trace.lineage.operationIds);
		if (
			!Number.isSafeInteger(attempted) ||
			attempted < 0 ||
			attempted !== operations.length ||
			ids.size !== attempted ||
			lineage.size !== attempted ||
			operations.some((op) => !lineage.has(op.operationId)) ||
			trace.tools.callCount + trace.tools.deliveryCount !==
				trace.tools.calls.length ||
			trace.retries.lookupCount !== trace.retries.lookups.length
		) {
			incompleteTurns.push(trace.lineage.turnId);
		}
		missingDetails +=
			Number.isSafeInteger(attempted) && attempted >= ids.size
				? attempted - ids.size
				: Infinity;

		summedTurnMs += trace.timing.durationMs;
		modelMs += trace.timing.modelDurationMs;
		toolMs += trace.timing.toolDurationMs;
		lookupMs += trace.timing.lookupDurationMs;
		if (trace.timing.firstTokenMs !== null) {
			firstTokenMs =
				firstTokenMs === null
					? trace.timing.firstTokenMs
					: Math.min(firstTokenMs, trace.timing.firstTokenMs);
		}
		modelInferences += trace.model.inferences;

		if (trace.model.inferences > 0) {
			if (
				trace.cache.status === "known" &&
				trace.cache.uncached !== null &&
				trace.cache.read !== null &&
				trace.cache.written !== null
			) {
				cacheTurnsKnown++;
				cacheUncached += trace.cache.uncached;
				cacheRead += trace.cache.read;
				cacheWritten += trace.cache.written;
			} else {
				cacheTurnsUnknown++;
			}
		}

		policyDenials += trace.decision.policy.deny;
		malformedDecisions += trace.decision.malformedCount;

		if (trace.retries.recovery) {
			recoveryTurns++;
		}
		lookupCount += trace.retries.lookupCount;
		for (const lookup of trace.retries.lookups) {
			if (lookup.status === "verified") {
				verifiedLookups++;
				recoveredOps.add(lookup.operationId);
			} else if (lookup.status === "missing_evidence") {
				missingEvidenceLookups++;
			} else if (lookup.status === "error") {
				lookupErrors++;
			}
		}

		if (trace.retries.recovery) recoveryInferences += trace.model.inferences;
		const taskKey = trace.lineage.taskId ?? trace.lineage.turnId;
		for (const call of trace.tools.calls) {
			if (call.kind === "delivery") deliveryCalls++;
			else totalToolCalls++;

			const entry = byTool[call.name] ?? {
				total: 0,
				succeeded: 0,
				failed: 0,
				deferred: 0,
			};
			entry.total++;
			if (call.status === "succeeded") {
				toolSucceeded++;
				entry.succeeded++;
			} else if (call.status === "deferred") {
				toolDeferred++;
				entry.deferred++;
			} else {
				toolFailed++;

				entry.failed++;
				if (call.status === "denied") toolDenied++;
				else if (call.status === "approval") toolApprovalRequired++;
				else if (call.status === "error") toolErrors++;
				else if (call.status === "aborted") toolAborted++;
			}
			byTool[call.name] = entry;

			const sig = `${taskKey}:${call.name}`;
			const seenCount = (callsPerTaskAndTool.get(sig) ?? 0) + 1;
			callsPerTaskAndTool.set(sig, seenCount);
			let repeated = seenCount > 1;
			if (repeated) duplicateToolCalls++;
			if (READ_CAPABILITIES.has(call.name)) {
				const readCount = (readCallsByCapability.get(call.name) ?? 0) + 1;
				readCallsByCapability.set(call.name, readCount);
				if (readCount > 1) {
					duplicateReads++;
					repeated = true;
				}
			}
			if (repeated) {
				repeatedCalls++;
				duplicateCallSignatures.push(sig);
			}
		}

		for (const op of trace.effects.operations) {
			traceObservedOps.add(op.operationId);
			traceMentionsByOp.set(
				op.operationId,
				(traceMentionsByOp.get(op.operationId) ?? 0) + 1,
			);
			if (op.kind === "model" && op.reportedActual === null) {
				traceUnknownModelOps.add(op.operationId);
			}
		}
	}

	let traceOperationMentions = 0;
	let repeatedOperationsInTraces = 0;
	for (const count of traceMentionsByOp.values()) {
		traceOperationMentions += count;
		if (count > 1) repeatedOperationsInTraces += count - 1;
	}

	// Cross-check trace operations vs reopened ledger rows.
	const missingInLedger: string[] = [];
	for (const opId of traceObservedOps) {
		if (!ledgerByOp.has(opId)) missingInLedger.push(opId);
	}
	missingInLedger.sort();

	const missingInTraces: string[] = [];
	for (const [opId, row] of ledgerByOp) {
		if (!isPoolState(row.state) && !traceObservedOps.has(opId)) {
			missingInTraces.push(opId);
		}
	}
	missingInTraces.sort();

	const mismatches: string[] = [];
	if (reconciliation) {
		for (const m of reconciliation.mismatches) {
			mismatches.push(m.operationId);
		}
	}

	// Aggregate costs strictly by distinct ledger operation ID (never double-counting parent/child or pool rows).
	const byResource: Partial<Record<Resource, ResourceCostBreakdown>> = {};
	const byOperation: ReconciledOperationEconomics[] = [];
	let poolRowsExcludedFromSpent = 0;
	let pendingUnknownCount = 0;
	let invalidCount = 0;

	const ensureResource = (res: Resource): ResourceCostBreakdown => {
		const existing = byResource[res];
		if (existing) return existing;
		const created: ResourceCostBreakdown = {
			resource: res,
			status: "known",
			totalCost: 0,
			knownSettledCost: 0,
			held: 0,
			unknownHeldMaximum: 0,
			unknownOperationIds: [],
			parentSettledCost: 0,
			childSettledCost: 0,
			unattributedSettledCost: 0,
			poolRowsExcludedFromSpent: 0,
		};
		byResource[res] = created;
		return created;
	};

	// Always initialize primary goal resource breakdown so zero-operation arms are explicit.
	ensureResource(conditions.resource);

	for (const row of [...ledgerByOp.values()].sort((a, b) =>
		a.operationId.localeCompare(b.operationId),
	)) {
		const bucket = ensureResource(row.resource);
		const poolWrapper = isPoolState(row.state);
		const unknownOp = isUnknownOperationCost(row);
		const ownerRole: ReconciledOperationEconomics["ownerRole"] =
			row.taskId === null
				? "unattributed"
				: row.parentTaskId === null &&
						(rootTaskId === null || row.taskId === rootTaskId)
					? "parent"
					: "child";

		if (row.invalid) invalidCount++;
		if (poolWrapper && row.invalid) {
			bucket.status = "unknown";
			bucket.unknownOperationIds.push(row.operationId);
		}
		if (poolWrapper) {
			poolRowsExcludedFromSpent++;
			bucket.poolRowsExcludedFromSpent++;
			// Pool held is exclusively unallocated remainder (maximum - allocated); never double counts children.
			bucket.held += row.held;
		} else {
			bucket.held += row.held;
			if (row.state === "settled" && row.spent !== null && !row.invalid) {
				bucket.knownSettledCost += row.spent;
				if (ownerRole === "parent") bucket.parentSettledCost += row.spent;
				else if (ownerRole === "child") bucket.childSettledCost += row.spent;
				else bucket.unattributedSettledCost += row.spent;
			}
			if (unknownOp) {
				pendingUnknownCount++;
				bucket.status = "unknown";
				bucket.unknownHeldMaximum += row.held > 0 ? row.held : row.maximum;
				bucket.unknownOperationIds.push(row.operationId);
			}
		}

		byOperation.push({
			operationId: row.operationId,
			parentId: row.parentId,
			resource: row.resource,
			state: row.state,
			isPoolWrapper: poolWrapper,
			taskId: row.taskId,
			parentTaskId: row.parentTaskId,
			ownerRole,
			agentId: row.agentId,
			capability: row.capability,
			maximum: row.maximum,
			spent: row.spent,
			held: row.held,
			invalid: row.invalid,
			evidencePresent: row.evidencePresent,
			costKnown: !unknownOp,
			traceMentions: traceMentionsByOp.get(row.operationId) ?? 0,
			recoveredInTrace: recoveredOps.has(row.operationId),
		});
	}

	// Any operation observed in traces but absent from the reopened ledger keeps cost unknown.
	const primaryBucket = ensureResource(conditions.resource);
	// A matching prefix of trace and ledger IDs cannot establish the total.
	// Pool reservations and other resources cannot fill a missing charge.
	const additionalRows = missingInTraces.filter(
		(id) => ledgerByOp.get(id)?.resource === conditions.resource,
	).length;
	if (
		missingDetails > additionalRows ||
		(missingDetails > 0 &&
			!balances.some((b) => b.resource === conditions.resource)) ||
		!ledgerRows.some(
			(row) => row.resource === conditions.resource && !isPoolState(row.state),
		)
	)
		primaryBucket.status = "unknown";
	for (const missingOpId of missingInLedger) {
		primaryBucket.status = "unknown";
		primaryBucket.unknownOperationIds.push(missingOpId);
	}
	// Any model operation whose trace reported unknown usage and was neither settled nor cancelled in the ledger stays unknown.
	for (const opId of traceUnknownModelOps) {
		const row = ledgerByOp.get(opId);
		if (row?.state === "cancelled" && !row.invalid) continue;
		if (row?.state !== "settled" || row.spent === null || row.invalid) {
			const bucket = ensureResource(row?.resource ?? conditions.resource);
			bucket.status = "unknown";
			if (!bucket.unknownOperationIds.includes(opId)) {
				bucket.unknownOperationIds.push(opId);
			}
		}
	}

	// Finalize totalCost per resource: NEVER coerce unknown to a number!
	for (const bucket of Object.values(byResource)) {
		if (!bucket) continue;
		bucket.unknownOperationIds.sort();
		bucket.totalCost =
			bucket.status === "known" ? bucket.knownSettledCost : null;
	}

	// Count all recoveries, but sum only the selected billing resource.
	let recoveryCostKnown = true;
	let recoveryCostSum = 0;
	for (const opId of recoveredOps) {
		const row = ledgerByOp.get(opId);
		if (row && row.resource !== conditions.resource) continue;
		if (row?.state === "cancelled" && !row.invalid) continue;
		if (row?.state !== "settled" || row.spent === null || row.invalid) {
			recoveryCostKnown = false;
		} else {
			recoveryCostSum += row.spent;
		}
	}

	// Reopened billing_balances double-count verification on the primary goal resource.
	const matchingBalances = balances.filter(
		(b) => b.resource === conditions.resource,
	);
	const balanceSpentMatchesLedger =
		matchingBalances.length > 0
			? matchingBalances.every(
					(b) => b.spent === primaryBucket.knownSettledCost,
				)
			: null;
	const balanceHeldMatchesLedger =
		matchingBalances.length > 0
			? matchingBalances.every((b) => b.reserved === primaryBucket.held)
			: null;

	if (
		balanceSpentMatchesLedger === false ||
		balanceHeldMatchesLedger === false
	) {
		primaryBucket.status = "unknown";
		primaryBucket.totalCost = null;
	}
	const parentPlusChildEqualsTotal =
		primaryBucket.parentSettledCost +
			primaryBucket.childSettledCost +
			primaryBucket.unattributedSettledCost ===
		primaryBucket.knownSettledCost;

	const verifiedCount =
		verifiedOutcome.verified && verifiedOutcome.usefulArtifacts > 0
			? verifiedOutcome.usefulArtifacts
			: 0;

	const costPerVerifiedOutcome =
		primaryBucket.status === "known" &&
		primaryBucket.totalCost !== null &&
		verifiedCount > 0
			? roundRatio(primaryBucket.totalCost, verifiedCount)
			: null;

	const latencyPerVerifiedOutcomeMs =
		verifiedCount > 0 ? roundRatio(summedTurnMs, verifiedCount) : null;

	const cacheStatus: ArmEconomicsReport["cache"]["status"] =
		cacheTurnsKnown > 0 && cacheTurnsUnknown === 0
			? "known"
			: cacheTurnsKnown > 0 && cacheTurnsUnknown > 0
				? "partial"
				: "unknown";
	const cacheOccupied =
		cacheStatus === "unknown" ? null : cacheUncached + cacheRead + cacheWritten;
	const cacheHitRatio =
		cacheStatus === "known" && cacheOccupied !== null && cacheOccupied > 0
			? roundRatio(cacheRead, cacheOccupied)
			: null;

	const withinCeiling =
		primaryBucket.knownSettledCost + primaryBucket.held > conditions.budget
			? false
			: primaryBucket.status === "known"
				? true
				: null;

	const reconciledCleanly =
		traces.length > 0 &&
		incompleteTurns.length === 0 &&
		traceSinkFailures === 0 &&
		missingInTraces.length === 0 &&
		missingInLedger.length === 0 &&
		mismatches.length === 0 &&
		pendingUnknownCount === 0 &&
		invalidCount === 0 &&
		primaryBucket.status === "known";

	const distinctNonPoolOperations = byOperation.filter(
		(o) => !o.isPoolWrapper,
	).length;

	return {
		strategy,
		conditions,
		rootTaskId,
		verifiedOutcome,
		latency: {
			summedTurnMs,
			modelMs,
			toolMs,
			lookupMs,
			firstTokenMs,
			turns: traces.length,
			modelInferences,
			latencyPerVerifiedOutcomeMs,
		},
		usefulOutput: {
			verified: verifiedOutcome.verified,
			grade: verifiedOutcome.grade,
			usefulArtifacts: verifiedOutcome.usefulArtifacts,
			usefulOutputPerTurn: roundRatio(
				verifiedOutcome.verified ? verifiedOutcome.usefulArtifacts : 0,
				traces.length,
			),
			usefulOutputPerInference: roundRatio(
				verifiedOutcome.verified ? verifiedOutcome.usefulArtifacts : 0,
				modelInferences,
			),
			artifactVersion: verifiedOutcome.artifactVersion,
			reason: verifiedOutcome.reason,
		},
		cache: {
			status: cacheStatus,
			uncached: cacheStatus === "unknown" ? null : cacheUncached,
			read: cacheStatus === "unknown" ? null : cacheRead,
			written: cacheStatus === "unknown" ? null : cacheWritten,
			occupied: cacheOccupied,
			hitRatio: cacheHitRatio,
			turnsKnown: cacheTurnsKnown,
			turnsUnknown: cacheTurnsUnknown,
		},
		toolFailures: {
			totalCalls: totalToolCalls,
			deliveryCalls,
			succeeded: toolSucceeded,
			failed: toolFailed,
			// A dispatch guard can record both a policy denial and a failed call.
			totalFailures: toolFailed,
			deferred: toolDeferred,
			denied: toolDenied,
			approvalRequired: toolApprovalRequired,
			errors: toolErrors,
			aborted: toolAborted,
			policyDenials,
			malformedDecisions,
			byTool,
		},
		duplicateWork: {
			duplicateToolCalls,
			duplicateReads,
			repeatedCalls,
			recoveryInferences,
			repeatedOperationsInTraces,
			duplicateCallSignatures,
		},
		recovery: {
			recoveryTurns,
			recoveredOperations: recoveredOps.size,
			lookupCount,
			verifiedLookups,
			missingEvidenceLookups,
			lookupErrors,
			pendingUnknownCount,
			invalidCount,
			reconciledCleanly,
			recoveryCostKnown,
			recoveryCost:
				recoveredOps.size === 0
					? 0
					: recoveryCostKnown
						? recoveryCostSum
						: null,
		},
		costs: {
			resource: conditions.resource,
			ceiling: conditions.budget,
			status: primaryBucket.status,
			totalCost: primaryBucket.totalCost,
			knownSettledCost: primaryBucket.knownSettledCost,
			held: primaryBucket.held,
			unknownHeldMaximum: primaryBucket.unknownHeldMaximum,
			unknownOperationIds: primaryBucket.unknownOperationIds,
			parentSettledCost: primaryBucket.parentSettledCost,
			childSettledCost: primaryBucket.childSettledCost,
			unattributedSettledCost: primaryBucket.unattributedSettledCost,
			costPerVerifiedOutcome,
			withinCeiling,
			byResource,
			byOperation,
			doubleCountCheck: {
				distinctLedgerOperations: ledgerByOp.size,
				distinctNonPoolOperations,
				traceOperationMentions,
				poolRowsExcludedFromSpent,
				parentPlusChildEqualsTotal,
				balanceSpentMatchesLedger,
				balanceHeldMatchesLedger,
			},
		},
		reconciliation: {
			traceEvents: traces.length,
			incompleteTurns,
			missingInLedger,
			missingInTraces,
			mismatches,
			traceSinkFailures,
		},
		unsupportedPaths: [...unsupportedPaths],
	};
}

function conditionsMatch(a: MatchedConditions, b: MatchedConditions): boolean {
	return (
		a.taskFamily === b.taskFamily &&
		a.variant === b.variant &&
		a.horizon === b.horizon &&
		a.budget === b.budget &&
		a.resource === b.resource &&
		a.factsDigest === b.factsDigest &&
		a.access.length === b.access.length &&
		a.access.every((item, index) => item === b.access[index])
	);
}

function computeDelta(
	solo: ArmEconomicsReport,
	arm: ArmEconomicsReport,
): StrategyDelta {
	const strategy = arm.strategy;
	if (strategy === "solo") {
		throw new Error("Cannot compute non-solo delta for solo strategy");
	}
	const matched = conditionsMatch(solo.conditions, arm.conditions);
	if (!matched) {
		throw new Error(
			`Unmatched comparison conditions between solo and ${strategy}`,
		);
	}

	const costDelta =
		solo.costs.totalCost !== null && arm.costs.totalCost !== null
			? arm.costs.totalCost - solo.costs.totalCost
			: null;
	const costPerVerifiedOutcomeDelta =
		solo.costs.costPerVerifiedOutcome !== null &&
		arm.costs.costPerVerifiedOutcome !== null
			? Math.round(
					(arm.costs.costPerVerifiedOutcome -
						solo.costs.costPerVerifiedOutcome) *
						10000,
				) / 10000
			: null;
	const summedTurnDeltaMs =
		arm.latency.summedTurnMs - solo.latency.summedTurnMs;
	const inferenceDelta =
		arm.latency.modelInferences - solo.latency.modelInferences;
	const duplicateWorkDelta =
		arm.duplicateWork.repeatedCalls - solo.duplicateWork.repeatedCalls;
	const toolFailureDelta =
		arm.toolFailures.totalFailures - solo.toolFailures.totalFailures;

	const gains: string[] = [];
	const regressions: string[] = [];
	const gaps: string[] = [];
	if (solo.costs.withinCeiling === false) gaps.push("solo_budget_exceeded");
	if (arm.costs.withinCeiling === false)
		regressions.push("strategy_budget_exceeded");
	if (
		solo.verifiedOutcome.grade === "pending" ||
		arm.verifiedOutcome.grade === "pending"
	) {
		gaps.push("missing_outcome_evidence");
	} else if (solo.verifiedOutcome.verified && !arm.verifiedOutcome.verified) {
		regressions.push("regressed_verified_outcome");
		if (arm.verifiedOutcome.reason === "budget")
			regressions.push("budget_exhaustion");
	} else if (!arm.verifiedOutcome.verified) {
		gaps.push("neither_arm_verified");
	} else if (!solo.verifiedOutcome.verified) {
		gains.push("improved_verified_outcome");
	}
	if (
		costDelta === null ||
		solo.costs.status === "unknown" ||
		arm.costs.status === "unknown"
	) {
		gaps.push("unknown_cost_prevents_efficiency_claim");
	}
	if (!solo.recovery.reconciledCleanly || !arm.recovery.reconciledCleanly) {
		gaps.push("incomplete_reconciliation");
	}

	// Record every direction independently. Summed turn times are descriptive only.
	function compare(delta: number | null, higher: string, lower: string) {
		if (delta === null) return;
		if (delta > 0) regressions.push(higher);
		if (delta < 0) gains.push(lower);
	}
	compare(costDelta, "higher_total_cost", "lower_total_cost");
	compare(
		costPerVerifiedOutcomeDelta,
		"higher_cost_per_verified_outcome",
		"lower_cost_per_verified_outcome",
	);
	compare(
		inferenceDelta,
		"coordination_inference_overhead",
		"fewer_inferences",
	);
	compare(duplicateWorkDelta, "extra_duplicate_work", "less_duplicate_work");
	compare(toolFailureDelta, "extra_tool_failures", "fewer_tool_failures");
	compare(
		arm.toolFailures.policyDenials - solo.toolFailures.policyDenials,
		"extra_policy_denials",
		"fewer_policy_denials",
	);
	compare(
		arm.toolFailures.malformedDecisions - solo.toolFailures.malformedDecisions,
		"extra_malformed_decisions",
		"fewer_malformed_decisions",
	);
	if (solo.verifiedOutcome.verified && arm.verifiedOutcome.verified) {
		compare(
			solo.verifiedOutcome.usefulArtifacts -
				arm.verifiedOutcome.usefulArtifacts,
			"fewer_useful_artifacts",
			"more_useful_artifacts",
		);
	}

	let impact: StrategyDelta["impact"] = "neutral";
	if (gaps.length) impact = "pending";
	else if (regressions.length) impact = "hurt";
	else if (gains.length) impact = "helped";
	const reasons = [...gaps, ...regressions, ...gains];
	if (!reasons.length) reasons.push("matched_solo_economics");

	return {
		strategy,
		baseline: "solo",
		conditionsMatched: matched,
		impact,
		delegationHurt: impact === "hurt",
		reasons,
		costDelta,
		costPerVerifiedOutcomeDelta,
		summedTurnDeltaMs,
		inferenceDelta,
		duplicateWorkDelta,
		toolFailureDelta,
	};
}

export function compareEconomicsArms(
	arms: Record<EconomicsStrategy, ArmEconomicsReport>,
	options?: {
		armOrder?: readonly EconomicsStrategy[];
		unsupportedPaths?: readonly UnsupportedPath[];
	},
): EconomicsComparisonReport {
	const armOrder: EconomicsStrategy[] = options?.armOrder
		? [...options.armOrder]
		: [...ECONOMICS_STRATEGIES];

	if (
		armOrder.length !== ECONOMICS_STRATEGIES.length ||
		new Set(armOrder).size !== ECONOMICS_STRATEGIES.length
	) {
		throw new Error("armOrder must include each economics strategy once");
	}

	const solo = arms.solo;
	for (const strategy of ECONOMICS_STRATEGIES) {
		if (!arms[strategy]) {
			throw new Error(`Missing economics arm: ${strategy}`);
		}
		if (arms[strategy].strategy !== strategy) {
			throw new Error(`Mismatched strategy key for arm: ${strategy}`);
		}
		if (!conditionsMatch(solo.conditions, arms[strategy].conditions)) {
			throw new Error(
				`Matched conditions violation between solo and ${strategy}`,
			);
		}
	}

	const deltas: EconomicsComparisonReport["deltas"] = {
		temporary_worker: computeDelta(solo, arms.temporary_worker),
		persistent_specialist: computeDelta(solo, arms.persistent_specialist),
		shared_context: computeDelta(solo, arms.shared_context),
	};

	return {
		schema: ECONOMICS_COMPARISON_SCHEMA,
		conditions: solo.conditions,
		armOrder,
		arms,
		deltas,
		unsupportedPaths: [
			...(options?.unsupportedPaths ?? DEFAULT_UNSUPPORTED_PATHS),
		],
	};
}
