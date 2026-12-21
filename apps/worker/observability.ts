import type { SQL } from "bun";
import { RosterDenied } from "../../packages/agents";
import type { Receipt, Resource } from "../../packages/billing";
import { InvalidCommitment } from "../../packages/commitments/events";
import { DelegationDenied } from "../../packages/commitments/goals/agents";
import { CredentialExpired } from "../../packages/commitments/goals/authority";
import { type Execution, ExecutionDenied } from "../../packages/identity";
import {
	type ClaimReason,
	createLocalTraceSink,
	type DecisionStatus,
	type DecisionStepTrace,
	type EffectStatus,
	type ErrorCategory,
	extractModelTelemetry,
	type GuardStatus,
	type LedgerReadStatus,
	type LocalTraceSink,
	type LookupTrace,
	type ModelCacheCounts,
	mapOutcomeStatus,
	type OperationEffectTrace,
	type ParentOperationLink,
	type PolicyDecisionTrace,
	type RetryReason,
	sanitizeOpaqueId,
	sanitizeOpaqueLabel,
	type ToolStepTrace,
	type TriggerMode,
	type TurnTrigger,
	WORKER_TRACE_SCHEMA,
	type WorkerTraceConfig,
	type WorkerTracePayload,
} from "../../packages/observability";
import { traceLimit } from "../../packages/observability/trace-limit";
import type {
	Context,
	Decision,
	Dispatch,
	EveTool,
	Runtime,
	Turn,
} from "../../packages/runtime";

const finishTrace = traceLimit(200);

export type WorkerObservability = LocalTraceSink | WorkerTraceConfig;

type Claim = Turn["claim"];

const UNDISPATCHED_EVIDENCE = JSON.stringify({ undispatched: true });
const DENIED_DISPATCH_EVIDENCE = JSON.stringify({
	undispatched: true,
	denied: true,
});

interface OperationRecord {
	operationId: string;
	kind: "model" | "tool" | "delivery" | "recovery" | "unknown";
	attempted: boolean;
	guardPassed: GuardStatus;
	reportedActual: number | null;
	deferred: boolean;
	checkDiscrepancy: boolean | null;
}

function isLocalTraceSink(value: WorkerObservability): value is LocalTraceSink {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as LocalTraceSink).emit === "function" &&
		typeof (value as LocalTraceSink).read === "function" &&
		typeof (value as LocalTraceSink).failures === "function"
	);
}

export function resolveObservabilitySink(
	config: WorkerObservability | undefined,
): LocalTraceSink | null {
	if (!config) return null;
	try {
		const sink = isLocalTraceSink(config)
			? config
			: createLocalTraceSink(config);
		return sink.enabled ? sink : null;
	} catch {
		return null;
	}
}

function classifyError(error: unknown, aborted: boolean): ErrorCategory {
	if (aborted) return "aborted";
	if (error instanceof CredentialExpired) return "credential_expired";
	if (error instanceof ExecutionDenied) return "execution_denied";
	if (error instanceof DelegationDenied) return "delegation_denied";
	if (error instanceof RosterDenied) return "roster_denied";
	if (error instanceof InvalidCommitment) return "invalid_commitment";
	if (error instanceof Error && error.message === "Stale lease")
		return "stale_lease";
	return error ? "unknown_error" : "none";
}

function mapClaimReason(reason: unknown): ClaimReason {
	if (
		reason === "request" ||
		reason === "change" ||
		reason === "wake" ||
		reason === "retry" ||
		reason === "recovery" ||
		reason === "branch" ||
		reason === "deferred"
	) {
		return reason;
	}
	return "unknown";
}

function nonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function classifyDecision(
	value: unknown,
	runtime: Runtime,
): {
	status: DecisionStatus;
	toolName: string | null;
	effortLevel: string | null;
} {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return { status: "malformed", toolName: null, effortLevel: null };
	}
	const d = value as Partial<Decision> & Record<string, unknown>;
	if (d.kind === "answer" && typeof d.text === "string") {
		return { status: "answer", toolName: null, effortLevel: null };
	}
	if (
		d.kind === "call" &&
		nonEmptyString(d.name) &&
		typeof d.input === "string"
	) {
		return {
			status: "call",
			toolName: runtime.tools.has(d.name) ? sanitizeOpaqueId(d.name) : null,
			effortLevel: null,
		};
	}
	if (d.kind === "yield" && nonEmptyString(d.question)) {
		return { status: "yield", toolName: null, effortLevel: null };
	}
	if (d.kind === "effort" && nonEmptyString(d.level)) {
		return {
			status: "effort",
			toolName: null,
			effortLevel: runtime.model.levels.has(d.level)
				? sanitizeOpaqueId(d.level)
				: null,
		};
	}
	return { status: "malformed", toolName: null, effortLevel: null };
}

function extractPendingOperationId(
	checkpoint: Claim["checkpoint"],
): string | null {
	if (!checkpoint || typeof checkpoint.progress !== "string") return null;
	try {
		const parsed = JSON.parse(checkpoint.progress) as {
			pending?: { id?: unknown };
		};
		return sanitizeOpaqueId(parsed?.pending?.id);
	} catch {
		return null;
	}
}

function elapsedMs(startMs: number): number {
	return Math.max(0, Math.round(performance.now() - startMs));
}

function classifyEffectStatus(
	op: OperationRecord,
	row:
		| {
				state: Receipt["state"];
				spent: number | null;
				invalid: boolean;
				evidence: string | null;
		  }
		| undefined,
): EffectStatus {
	if (!row) return "unreconciled";
	if (row.invalid) return "invalid";
	if (row.state === "cancelled") return "cancelled";
	const evidencePresent = row.evidence !== null;
	if (
		row.state === "started" ||
		row.state === "pending" ||
		row.state === "reserved" ||
		row.spent === null ||
		!evidencePresent
	) {
		return "pending_unknown";
	}
	if (row.state === "settled") {
		if (
			row.evidence === UNDISPATCHED_EVIDENCE ||
			row.evidence === DENIED_DISPATCH_EVIDENCE
		) {
			return "undispatched";
		}
		if (op.deferred) return "deferred";
		if (op.checkDiscrepancy === true) return "pending_unknown";
		return "verified";
	}
	return "unreconciled";
}

export interface TurnTracer {
	attachClaim(claim: Claim, turnTrigger: TurnTrigger, gapsCount: number): void;
	wrapRuntime(runtime: Runtime): Runtime;
	finish(input: {
		status: string;
		gapsCount?: number;
		error?: unknown;
		aborted?: boolean;
		db?: SQL;
	}): Promise<void>;
}

export function beginWorkerTrace(
	config: WorkerObservability | undefined,
	init: {
		mode: TriggerMode;
		execution: Execution;
		source: Execution | null;
		clock: () => Date;
	},
): TurnTracer | null {
	const sink = resolveObservabilitySink(config);
	if (!sink) return null;

	const turnId = `turn-${crypto.randomUUID()}`;
	const startedAt = (() => {
		try {
			return init.clock().toISOString();
		} catch {
			return new Date().toISOString();
		}
	})();
	const turnStart = performance.now();

	let turnTrigger: TurnTrigger = "none";
	let claimReason: ClaimReason =
		init.mode === "branch"
			? "branch"
			: init.mode === "defer"
				? "deferred"
				: "unknown";
	let gapsCount = 0;
	let taskId: string | null = null;
	let revision: number | null = null;
	let fence: string | null = null;
	let deadlineMs: number | null = null;
	let leaseEndsAtMs: number | null = null;
	let recovery = false;
	let pendingOperationId: string | null = null;

	let contextObserved = false;
	let eventsCount: number | null = null;
	let evidenceCount: number | null = null;
	let artifactsCount: number | null = null;
	let questionsCount: number | null = null;
	let recentCount: number | null = null;
	let capabilitiesCount: number | null = null;
	let effortLevelsCount: number | null = null;
	let contextResource: Resource | "unknown" = "unknown";
	let contextSpent: number | null = null;
	let contextHeld: number | null = null;
	let contextUnknown: number | null = null;
	let contextRemaining: number | null = null;

	let modelProfile = "unknown";
	let modelProvider = sink.provider;
	let effortLevel = "unknown";
	let inferences = 0;
	let chunks = 0;
	let firstTokenMs: number | null = null;
	let modelDurationMs = 0;
	let toolDurationMs = 0;
	let lookupDurationMs = 0;
	let modelActualSum = 0;
	let modelActualKnownCount = 0;
	let modelMaximumSum = 0;

	let unknownModelOperations = 0;
	let cacheCount = 0;
	let cacheTotals: ModelCacheCounts | null = null;

	let malformedCount = 0;
	let effortChanges = 0;
	const decisionSteps: DecisionStepTrace[] = [];
	const policyCounts = { allow: 0, deny: 0, approval: 0, error: 0 };
	const policyDecisions: PolicyDecisionTrace[] = [];
	const lookups: LookupTrace[] = [];
	const toolCalls: ToolStepTrace[] = [];
	const operations = new Map<string, OperationRecord>();
	let lastToolOp: OperationRecord | null = null;
	let finished = false;

	function observeContext(ctx: Context) {
		try {
			eventsCount = ctx.events.length;
			evidenceCount = ctx.evidence.length;
			artifactsCount = ctx.artifacts.length;
			questionsCount = ctx.questions.length;
			recentCount = ctx.recent.length;
			capabilitiesCount = ctx.capabilities.length;
			effortLevelsCount = ctx.effort.length;
			contextResource = ctx.resource;
			contextSpent = ctx.spent;
			contextHeld = ctx.held;
			contextUnknown = ctx.unknown;
			contextRemaining = ctx.remaining;
			effortLevel = sanitizeOpaqueLabel(ctx.level);
			contextObserved = true;
		} catch {
			contextObserved = false;
			// Passive observation must never throw.
		}
	}

	function upsertOperation(
		operationId: string,
		kind: OperationRecord["kind"],
		attempted: boolean,
	): OperationRecord {
		const existing = operations.get(operationId);
		if (existing) {
			if (existing.kind === "unknown" || existing.kind === "recovery") {
				existing.kind = kind;
			}
			if (attempted) existing.attempted = true;
			return existing;
		}
		const record: OperationRecord = {
			operationId,
			kind,
			attempted,
			guardPassed: "unknown",
			reportedActual: null,
			deferred: false,
			checkDiscrepancy: null,
		};
		operations.set(operationId, record);
		return record;
	}

	function wrapDispatch(dispatch: Dispatch, op: OperationRecord): Dispatch {
		return {
			...dispatch,
			async guard(source?: Execution) {
				try {
					await dispatch.guard(source);
					if (op.guardPassed === "unknown") op.guardPassed = "yes";
				} catch (error) {
					op.guardPassed = "no";
					throw error;
				}
			},
		};
	}

	function wrapTool(
		name: string,
		kind: "tool" | "delivery",
		tool: EveTool,
	): EveTool {
		return {
			maximum: tool.maximum,
			async run(input, dispatch) {
				const start = performance.now();
				const op = upsertOperation(dispatch.id, kind, true);
				lastToolOp = op;
				const wrapped = wrapDispatch(dispatch, op);
				try {
					const result = await tool.run(input, wrapped);
					const durationMs = elapsedMs(start);
					toolDurationMs += durationMs;
					const actual =
						typeof result?.actual === "number" &&
						Number.isSafeInteger(result.actual) &&
						result.actual >= 0
							? result.actual
							: null;
					op.reportedActual = actual;
					const deferred = Boolean(result?.deferred);
					op.deferred = deferred;
					const evidencePresent =
						typeof result?.evidence === "string" && result.evidence.length > 0;
					const artifactPresent =
						typeof result?.artifact === "string" && result.artifact.length > 0;
					toolCalls.push({
						operationId: dispatch.id,
						name: sanitizeOpaqueLabel(name),
						kind,
						status: deferred ? "deferred" : "succeeded",
						durationMs,
						maximum: tool.maximum,
						actual,
						guardPassed: op.guardPassed,
						evidencePresent,
						artifactPresent,
						checkDiscrepancy: op.checkDiscrepancy,
					});
					return result;
				} catch (error) {
					const durationMs = elapsedMs(start);
					toolDurationMs += durationMs;
					const message = error instanceof Error ? error.message : "";
					const status = dispatch.signal.aborted
						? "aborted"
						: message === "Dispatch denied" ||
								error instanceof ExecutionDenied ||
								error instanceof DelegationDenied ||
								error instanceof RosterDenied
							? "denied"
							: message === "Dispatch requires approval"
								? "approval"
								: "error";
					toolCalls.push({
						operationId: dispatch.id,
						name: sanitizeOpaqueLabel(name),
						kind,
						status,
						durationMs,
						maximum: tool.maximum,
						actual: null,
						guardPassed: op.guardPassed,
						evidencePresent: false,
						artifactPresent: false,
						checkDiscrepancy: op.checkDiscrepancy,
					});
					throw error;
				}
			},
		};
	}

	function computeRetryReason(): RetryReason {
		const reasons: RetryReason[] = [];
		if (recovery) reasons.push("recovery");
		if (malformedCount > 0) reasons.push("malformed_decision");
		if (effortChanges > 0) reasons.push("effort_change");
		if (toolCalls.length > 0 && inferences > 1) reasons.push("tool_loop");
		if (init.mode === "defer") reasons.push("deferred");
		if (reasons.length === 0) return "none";
		if (reasons.length === 1) return reasons[0];
		return "multiple";
	}

	const trace: TurnTracer = {
		attachClaim(claim, trigger, gaps) {
			try {
				turnTrigger = trigger;
				claimReason = mapClaimReason(claim.reason);
				gapsCount = Math.max(0, gaps);
				taskId = claim.lease.task;
				revision = claim.lease.revision;
				fence = claim.lease.fence;
				deadlineMs = claim.deadline.getTime();
				leaseEndsAtMs = claim.leaseEndsAt.getTime();
				const pendingId = extractPendingOperationId(claim.checkpoint);
				if (pendingId) {
					recovery = true;
					pendingOperationId = pendingId;
					upsertOperation(pendingId, "recovery", true);
				}
			} catch {
				// Passive observation must never throw.
			}
		},
		wrapRuntime(runtime: Runtime): Runtime {
			modelProfile = sanitizeOpaqueLabel(
				runtime.model?.profile ?? runtime.profile,
			);
			const wrappedTools = new Map<string, () => EveTool>();
			for (const [name, factory] of runtime.tools) {
				wrappedTools.set(name, () => wrapTool(name, "tool", factory()));
			}
			const originalCheck = runtime.check;
			return {
				...runtime,
				tools: wrappedTools,
				delivery: wrapTool("delivery", "delivery", runtime.delivery),
				async policy(proposal, ctx, signal) {
					observeContext(ctx);
					const capability =
						proposal.kind === "model"
							? "compute"
							: proposal.kind === "answer"
								? "notify"
								: runtime.tools.has(proposal.name)
									? sanitizeOpaqueLabel(proposal.name)
									: "unknown";
					try {
						const verdict = await runtime.policy(proposal, ctx, signal);
						if (verdict === "allow") policyCounts.allow++;
						else if (verdict === "deny") policyCounts.deny++;
						else if (verdict === "approval") policyCounts.approval++;
						policyDecisions.push({
							proposalKind: proposal.kind,
							capability,
							verdict,
						});
						return verdict;
					} catch (error) {
						policyCounts.error++;
						policyDecisions.push({
							proposalKind: proposal.kind,
							capability,
							verdict: "error",
						});
						throw error;
					}
				},
				async lookup(id, signal) {
					const start = performance.now();
					upsertOperation(id, "recovery", true);
					try {
						const proof = await runtime.lookup(id, signal);
						const durationMs = elapsedMs(start);
						lookupDurationMs += durationMs;
						if (!proof) {
							lookups.push({
								operationId: id,
								status: "missing_evidence",
								actual: null,
								durationMs,
							});
						} else {
							const actual =
								typeof proof.actual === "number" &&
								Number.isSafeInteger(proof.actual) &&
								proof.actual >= 0
									? proof.actual
									: null;
							const op = upsertOperation(id, "recovery", true);
							if (actual !== null) op.reportedActual = actual;
							lookups.push({
								operationId: id,
								status: "verified",
								actual,
								durationMs,
							});
						}
						return proof;
					} catch (error) {
						const durationMs = elapsedMs(start);
						lookupDurationMs += durationMs;
						lookups.push({
							operationId: id,
							status: "error",
							actual: null,
							durationMs,
						});
						throw error;
					}
				},
				check: originalCheck
					? async (observation, assignment, signal) => {
							const discrepancy = await originalCheck(
								observation,
								assignment,
								signal,
							);
							if (lastToolOp) {
								lastToolOp.checkDiscrepancy = Boolean(discrepancy);
								const latestCall = toolCalls[toolCalls.length - 1];
								if (
									latestCall &&
									latestCall.operationId === lastToolOp.operationId
								) {
									latestCall.checkDiscrepancy = lastToolOp.checkDiscrepancy;
								}
							}
							return discrepancy;
						}
					: undefined,
				model: {
					profile: runtime.model.profile,
					levels: runtime.model.levels,
					async *stream(ctx, dispatch) {
						observeContext(ctx);
						inferences++;
						const op = upsertOperation(dispatch.id, "model", true);
						const wrapped = wrapDispatch(dispatch, op);
						modelMaximumSum += dispatch.maximum;
						let passed = false;
						const guard = wrapped.guard;
						wrapped.guard = async (source) => {
							await guard(source);
							passed = true;
						};
						const previousChunks = chunks;
						const start = performance.now();
						let completed = false;
						try {
							const inner = runtime.model.stream(ctx, wrapped);
							// Delegate cancellation and exceptions as well as normal pulls.
							const value = yield* {
								[Symbol.asyncIterator]() {
									return {
										async next() {
											const part = await inner.next();
											if (!part.done) {
												chunks++;
												firstTokenMs ??= elapsedMs(start);
											}
											return part;
										},
										return: inner.return.bind(inner),
										throw: inner.throw.bind(inner),
									};
								},
							};
							completed = true;
							const actual =
								typeof value?.actual === "number" &&
								Number.isSafeInteger(value.actual) &&
								value.actual >= 0
									? value.actual
									: null;
							if (actual !== null) {
								op.reportedActual = actual;
								modelActualSum += actual;
								modelActualKnownCount++;
							} else {
								unknownModelOperations++;
							}
							let telemetry: ReturnType<typeof extractModelTelemetry>;
							try {
								telemetry = extractModelTelemetry(
									sink.readModelTelemetry(dispatch.id),
								);
							} catch {
								// A host-provided sink can fail even when the model completed.
								telemetry = extractModelTelemetry(null);
							}
							if (telemetry.provider) modelProvider = telemetry.provider;
							if (telemetry.modelVersion) modelProfile = telemetry.modelVersion;
							if (telemetry.cache) {
								cacheCount++;
								cacheTotals = cacheTotals
									? {
											uncached: cacheTotals.uncached + telemetry.cache.uncached,
											read: cacheTotals.read + telemetry.cache.read,
											written: cacheTotals.written + telemetry.cache.written,
										}
									: { ...telemetry.cache };
							}
							const classified = classifyDecision(value?.decision, runtime);
							if (classified.status === "malformed") malformedCount++;
							if (classified.status === "effort") effortChanges++;
							decisionSteps.push({
								operationId: dispatch.id,
								status: classified.status,
								toolName: classified.toolName,
								effortLevel: classified.effortLevel,
							});
							return value;
						} finally {
							modelDurationMs += elapsedMs(start);
							if (!completed) {
								if (
									!passed &&
									op.guardPassed === "no" &&
									chunks === previousChunks
								) {
									inferences--;
									modelMaximumSum -= dispatch.maximum;
								} else {
									unknownModelOperations++;
								}
								decisionSteps.push({
									operationId: dispatch.id,
									status: dispatch.signal.aborted ? "aborted" : "error",
									toolName: null,
									effortLevel: null,
								});
							}
						}
					},
				},
			};
		},
		async finish({ status, gapsCount: finalGaps, error, aborted, db }) {
			if (finished) return;
			finished = true;
			try {
				if (typeof finalGaps === "number") gapsCount = Math.max(0, finalGaps);
				const nowMs = (() => {
					try {
						return init.clock().getTime();
					} catch {
						return Date.now();
					}
				})();
				let parentTaskId: string | null = null;
				const childTaskIds: string[] = [];
				const parentOperations: ParentOperationLink[] = [];
				let ledgerReadStatus: LedgerReadStatus = "skipped";
				const ledgerByOp = new Map<
					string,
					{
						operationId: string;
						parentId: string | null;
						resource: Resource;
						state: Receipt["state"];
						maximum: number;
						spent: number | null;
						held: number;
						released: number;
						invalid: boolean;
						evidence: string | null;
					}
				>();

				if (db && (taskId || operations.size > 0)) {
					try {
						if (taskId) {
							const lineage: Array<{
								parent: string | null;
								child: string | null;
							}> = await db`
								SELECT p.id AS parent, c.id AS child
								FROM commitment_task t
								JOIN commitment_goal g ON g.id = t.goal
								LEFT JOIN commitment_task p ON p.id = t.parent AND p.goal = t.goal
								LEFT JOIN commitment_task c ON c.parent = t.id AND c.goal = t.goal
								WHERE t.id = ${taskId} AND g.person_id = ${init.execution.personId}
								AND g.workspace_id = ${init.execution.workspaceId} AND g.goal_id = ${init.execution.goalId}
								ORDER BY c.id LIMIT 64`;
							parentTaskId = sanitizeOpaqueId(lineage[0]?.parent);
							for (const row of lineage) {
								const clean = sanitizeOpaqueId(row.child);
								if (clean) childTaskIds.push(clean);
							}
						}
						const observedIds = [...operations.keys()];
						if (observedIds.length > 0) {
							const rows: Array<{
								operationId: string;
								parentId: string | null;
								resource: Resource;
								state: Receipt["state"];
								maximum: number;
								spent: number | null;
								held: number;
								released: number;
								invalid: boolean;
								evidence: string | null;
							}> = await db`
								SELECT
									b.operation_id AS "operationId",
									b.parent_id AS "parentId",
									b.resource,
									b.state,
									b.maximum::float8 AS maximum,
									b.spent::float8 AS spent,
									b.held::float8 AS held,
									b.released::float8 AS released,
									b.invalid,
									f.evidence
								FROM billing_usage b
								LEFT JOIN commitment_effect f USING (operation_id)
								WHERE b.operation_id IN ${db(observedIds)}
								  AND b.person_id = ${init.execution.personId}
								  AND b.workspace_id = ${init.execution.workspaceId}
								  AND b.goal_id = ${init.execution.goalId}
								ORDER BY b.operation_id`;
							for (const row of rows) {
								ledgerByOp.set(row.operationId, row);
							}
						}
						ledgerReadStatus = "verified";
					} catch {
						ledgerReadStatus = "unavailable";
					}
				}

				const operationTraces: OperationEffectTrace[] = [];
				let verified = 0;
				let undispatched = 0;
				let deferred = 0;
				let pendingUnknown = 0;
				let cancelled = 0;
				let invalid = 0;
				let unreconciled = 0;
				let missingEvidence = 0;

				for (const op of operations.values()) {
					const row = ledgerByOp.get(op.operationId);
					const effectStatus =
						ledgerReadStatus === "verified"
							? classifyEffectStatus(op, row)
							: "unreconciled";
					const evidencePresent =
						ledgerReadStatus === "verified" && row
							? row.evidence !== null
							: null;
					if (evidencePresent === false && row?.state !== "cancelled")
						missingEvidence++;
					if (effectStatus === "verified") verified++;
					else if (effectStatus === "undispatched") undispatched++;
					else if (effectStatus === "deferred") deferred++;
					else if (effectStatus === "pending_unknown") pendingUnknown++;
					else if (effectStatus === "cancelled") cancelled++;
					else if (effectStatus === "invalid") invalid++;
					else unreconciled++;

					parentOperations.push({
						operationId: op.operationId,
						parentOperationId: row?.parentId ?? null,
					});

					operationTraces.push({
						operationId: op.operationId,
						parentOperationId: row?.parentId ?? null,
						kind: op.kind,
						attempted: op.attempted,
						guardPassed: op.guardPassed,
						reportedActual: op.reportedActual,
						ledgerResource: row ? row.resource : "unknown",
						ledgerState:
							ledgerReadStatus === "verified"
								? row
									? row.state
									: "missing"
								: "unknown",
						ledgerMaximum: row ? row.maximum : null,
						ledgerSpent: row ? row.spent : null,
						ledgerHeld: row ? row.held : null,
						ledgerReleased: row ? row.released : null,
						ledgerInvalid: row ? row.invalid : null,
						evidencePresent,
						effectStatus,
					});
				}

				// Count missing evidence from failed/null recovery lookups if not already counted.
				for (const lookup of lookups) {
					if (lookup.status === "missing_evidence") {
						const opRow = ledgerByOp.get(lookup.operationId);
						if (!opRow) {
							missingEvidence++;
						}
					}
				}

				const outcome = mapOutcomeStatus(status);
				const errorCategory = classifyError(error, Boolean(aborted));
				const lastStep = decisionSteps[decisionSteps.length - 1];
				const decisionStatus: DecisionStatus = lastStep
					? lastStep.status
					: outcome === "idle" || outcome === "deferred"
						? "none"
						: "unknown";

				const usageKnown =
					inferences > 0 &&
					unknownModelOperations === 0 &&
					modelActualKnownCount === inferences;

				const payload: WorkerTracePayload = {
					schema: WORKER_TRACE_SCHEMA,
					operation: turnId,
					trigger: {
						mode: init.mode,
						turnTrigger,
						claimReason,
						gapsCount,
					},
					lineage: {
						turnId,
						taskId,
						parentTaskId,
						executionId: init.execution.executionId,
						sourceId: init.source?.sourceId ?? init.execution.sourceId ?? null,
						agentId: init.execution.agentId ?? null,
						agentRevision: init.execution.agentRevision ?? null,
						personId: init.execution.personId,
						workspaceId: init.execution.workspaceId,
						goalId: init.execution.goalId,
						grantRevision: init.execution.grantRevision,
						revision,
						fence,
						operationIds: [...operations.keys()],
						parentOperations,
						childTaskIds,
					},
					context: contextObserved
						? {
								status: "observed",
								eventsCount,
								evidenceCount,
								artifactsCount,
								questionsCount,
								recentCount,
								capabilitiesCount,
								effortLevelsCount,
								resource: contextResource,
								spent: contextSpent,
								held: contextHeld,
								unknown: contextUnknown,
								remaining: contextRemaining,
							}
						: {
								status: "unknown",
								eventsCount: null,
								evidenceCount: null,
								artifactsCount: null,
								questionsCount: null,
								recentCount: null,
								capabilitiesCount: null,
								effortLevelsCount: null,
								resource: "unknown",
								spent: null,
								held: null,
								unknown: null,
								remaining: null,
							},
					decision: {
						status: decisionStatus,
						outcome,
						malformedCount,
						steps: decisionSteps,
						policy: {
							...policyCounts,
							decisions: policyDecisions,
						},
					},
					model: {
						profile: modelProfile,
						provider: modelProvider,
						effortLevel,
						inferences,
						chunks,
						usage: {
							status: usageKnown ? "known" : "unknown",
							reportedActual: usageKnown ? modelActualSum : null,
							maximum: inferences > 0 ? modelMaximumSum : null,
							unknownOperations:
								unknownModelOperations +
								(pendingUnknown > 0 && inferences === 0 ? pendingUnknown : 0),
						},
					},
					timing: {
						startedAt,
						durationMs: elapsedMs(turnStart),
						firstTokenMs,
						modelDurationMs,
						toolDurationMs,
						lookupDurationMs,
						deadlineRemainingMs:
							deadlineMs !== null ? Math.round(deadlineMs - nowMs) : null,
						leaseRemainingMs:
							leaseEndsAtMs !== null ? Math.round(leaseEndsAtMs - nowMs) : null,
					},
					cache:
						cacheTotals && cacheCount === inferences
							? {
									status: "known",
									uncached: cacheTotals.uncached,
									read: cacheTotals.read,
									written: cacheTotals.written,
								}
							: {
									status: "unknown",
									uncached: null,
									read: null,
									written: null,
								},
					retries: {
						attemptCount: operations.size,
						modelRetries: Math.max(0, inferences - 1),
						recovery,
						pendingOperationId,
						lookupCount: lookups.length,
						retryReason: computeRetryReason(),
						lookups,
					},
					tools: {
						callCount: toolCalls.filter((c) => c.kind === "tool").length,
						deliveryCount: toolCalls.filter((c) => c.kind === "delivery")
							.length,
						calls: toolCalls,
					},
					effects: {
						ledgerReadStatus,
						attempted: operations.size,
						verified,
						undispatched,
						deferred,
						pendingUnknown,
						cancelled,
						invalid,
						unreconciled,
						missingEvidence,
						operations: operationTraces,
					},
					errorCategory,
				};

				const level: "info" | "warn" | "error" =
					outcome === "error" || errorCategory !== "none" || invalid > 0
						? "error"
						: outcome === "denied" ||
								outcome === "approval" ||
								outcome === "blocked" ||
								outcome === "budget" ||
								outcome === "interrupted" ||
								outcome === "uncertain" ||
								outcome === "reassess" ||
								outcome === "incompatible" ||
								malformedCount > 0 ||
								missingEvidence > 0 ||
								pendingUnknown > 0
							? "warn"
							: "info";

				await sink.emit(payload, level);
			} catch {
				// Telemetry failure must never alter worker execution or billing.
			}
		},
	};
	return {
		...trace,
		async finish(input) {
			let started = false;
			await finishTrace(() => {
				started = true;
				return trace.finish(input);
			});
			if (!started) {
				try {
					sink.recordDrop?.();
				} catch {
					/* A dropped trace must not affect work. */
				}
			}
		},
	};
}
