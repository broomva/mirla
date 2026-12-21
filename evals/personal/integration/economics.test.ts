import { describe, expect, test } from "bun:test";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import {
	createLocalTraceSink,
	WORKER_TRACE_SCHEMA,
	type WorkerWideEvent,
} from "../../../packages/observability";
import {
	buildArmEconomicsReport,
	compareEconomicsArms,
	DEFAULT_UNSUPPORTED_PATHS,
	defaultModelFactory,
	ECONOMICS_COMPARISON_SCHEMA,
	ECONOMICS_STRATEGIES,
	type EconomicsStrategy,
	type LedgerBalanceRow,
	type LedgerOperationRow,
	type MatchedConditions,
	runEconomicsArm,
	runEconomicsComparison,
	runPoolParentChildBillingScenario,
	runUnknownCostAndRecoveryScenario,
} from "./economics";

const BASE_CONDITIONS: MatchedConditions = {
	taskFamily: "synthetic_unit_economics",
	variant: "unit",
	horizon: "local_single_horizon",
	budget: 12,
	resource: "tokens",
	access: ["owner.work", "fact.read", "artifact.publish"],
	factsDigest: "digest-unit-v1",
};

function makeTrace(overrides?: {
	turnId?: string;
	taskId?: string | null;
	parentTaskId?: string | null;
	agentId?: string | null;
	durationMs?: number;
	modelDurationMs?: number;
	toolDurationMs?: number;
	lookupDurationMs?: number;
	firstTokenMs?: number | null;
	inferences?: number;
	cache?: WorkerWideEvent["cache"];
	malformedCount?: number;
	policyDeny?: number;
	recovery?: boolean;
	lookups?: WorkerWideEvent["retries"]["lookups"];
	toolCalls?: WorkerWideEvent["tools"]["calls"];
	operations?: WorkerWideEvent["effects"]["operations"];
}): WorkerWideEvent {
	const turnId = overrides?.turnId ?? "turn-1";
	const operations = overrides?.operations ?? [];
	const toolCalls = overrides?.toolCalls ?? [];
	const lookups = overrides?.lookups ?? [];
	return {
		timestamp: "2026-12-20T00:00:00.000Z",
		level: "info",
		service: "mirla-economics",
		environment: "local",
		schema: WORKER_TRACE_SCHEMA,
		operation: turnId,
		trigger: {
			mode: "request",
			turnTrigger: "request",
			claimReason: "request",
			gapsCount: 0,
		},
		lineage: {
			turnId,
			taskId: overrides?.taskId ?? "task-root",
			parentTaskId: overrides?.parentTaskId ?? null,
			executionId: "exec-1",
			sourceId: null,
			agentId: overrides?.agentId ?? "agent-root",
			agentRevision: null,
			personId: "owner",
			workspaceId: "space",
			goalId: "goal",
			grantRevision: "grant-1",
			revision: 1,
			fence: "fence-1",
			operationIds: operations.map((op) => op.operationId),
			parentOperations: [],
			childTaskIds: [],
		},
		context: {
			status: "observed",
			eventsCount: 0,
			evidenceCount: 0,
			artifactsCount: 1,
			questionsCount: 0,
			recentCount: 0,
			capabilitiesCount: 4,
			effortLevelsCount: 1,
			resource: "tokens",
			spent: 0,
			held: 0,
			unknown: 0,
			remaining: 12,
		},
		decision: {
			status: "yield",
			outcome: "waiting",
			malformedCount: overrides?.malformedCount ?? 0,
			steps: [],
			policy: {
				allow: 1,
				deny: overrides?.policyDeny ?? 0,
				approval: 0,
				error: 0,
				decisions: [],
			},
		},
		model: {
			profile: "synthetic",
			provider: "synthetic",
			effortLevel: "default",
			inferences: overrides?.inferences ?? 1,
			chunks: 1,
			usage: {
				status: "known",
				reportedActual: 1,
				maximum: 1,
				unknownOperations: 0,
			},
		},
		timing: {
			startedAt: "2026-12-20T00:00:00.000Z",
			durationMs: overrides?.durationMs ?? 20,
			firstTokenMs:
				overrides?.firstTokenMs === undefined ? 5 : overrides.firstTokenMs,
			modelDurationMs: overrides?.modelDurationMs ?? 12,
			toolDurationMs: overrides?.toolDurationMs ?? 6,
			lookupDurationMs: overrides?.lookupDurationMs ?? 0,
			deadlineRemainingMs: 60_000,
			leaseRemainingMs: 60_000,
		},
		cache: overrides?.cache ?? {
			status: "unknown",
			uncached: null,
			read: null,
			written: null,
		},
		retries: {
			attemptCount: 1,
			modelRetries: 0,
			recovery: overrides?.recovery ?? false,
			pendingOperationId: null,
			lookupCount: lookups.length,
			retryReason: "none",
			lookups,
		},
		tools: {
			callCount: toolCalls.length,
			deliveryCount: 0,
			calls: toolCalls,
		},
		effects: {
			ledgerReadStatus: "verified",
			attempted: operations.length,
			verified: operations.filter((op) => op.effectStatus === "verified")
				.length,
			undispatched: 0,
			deferred: 0,
			pendingUnknown: operations.filter(
				(op) => op.effectStatus === "pending_unknown",
			).length,
			cancelled: 0,
			invalid: 0,
			unreconciled: 0,
			missingEvidence: 0,
			operations,
		},
		errorCategory: "none",
	};
}

function makeLedgerRow(
	partial: Partial<LedgerOperationRow> & { operationId: string },
): LedgerOperationRow {
	return {
		parentId: null,
		resource: "tokens",
		state: "settled",
		maximum: 1,
		spent: 1,
		held: 0,
		allocated: 0,
		released: 0,
		invalid: false,
		taskId: "task-root",
		parentTaskId: null,
		agentId: "agent-root",
		capability: "compute",
		evidencePresent: true,
		...partial,
	};
}

const mkArm = (
	strategy: EconomicsStrategy,
	cost: number,
	verified: boolean,
	inferences: number,
	conditions = BASE_CONDITIONS,
	usefulArtifacts = verified ? 1 : 0,
) =>
	buildArmEconomicsReport({
		strategy,
		conditions,
		rootTaskId: "task-root",
		traces: [
			makeTrace({
				inferences,
				operations: [
					{
						operationId: `op-${strategy}`,
						parentOperationId: null,
						kind: "model",
						attempted: true,
						guardPassed: "yes",
						reportedActual: cost,
						ledgerResource: "tokens",
						ledgerState: "settled",
						ledgerMaximum: cost,
						ledgerSpent: cost,
						ledgerHeld: 0,
						ledgerReleased: 0,
						ledgerInvalid: false,
						evidencePresent: true,
						effectStatus: "verified",
					},
				],
			}),
		],
		ledgerRows: [
			makeLedgerRow({
				operationId: `op-${strategy}`,
				maximum: cost,
				spent: cost,
			}),
		],
		verifiedOutcome: {
			verified,
			grade: verified ? "passed" : "failed",
			usefulArtifacts,
			artifactVersion: verified ? "v1" : null,
			reason: verified ? "verified" : "budget",
		},
	});

describe("economics accounting and comparison invariants (service-free)", () => {
	test("bounded trace details cannot certify a matching ledger prefix", async () => {
		const conditions = { ...BASE_CONDITIONS, budget: 100 };
		const sink = createLocalTraceSink({
			enabled: true,
			sink: { kind: "memory" },
		});
		for (const n of [63, 64, 65]) {
			const solo = mkArm("solo", 70, true, n, conditions);
			const operations = Array.from(
				{ length: n },
				(_, i) =>
					({
						operationId: `op-${i}`,
						parentOperationId: null,
						kind: "model",
						attempted: true,
						guardPassed: "yes",
						reportedActual: 1,
						ledgerResource: "tokens",
						ledgerState: "settled",
						ledgerMaximum: 1,
						ledgerSpent: 1,
						ledgerHeld: 0,
						ledgerReleased: 0,
						ledgerInvalid: false,
						evidencePresent: true,
						effectStatus: "verified",
					}) as const,
			);
			const event = await sink.emit(makeTrace({ operations, inferences: n }));
			if (!event) throw Error("Expected local event");
			expect(event.effects.attempted).toBe(n);
			expect(event.effects.operations).toHaveLength(Math.min(n, 64));
			if (n === 65) {
				const unrelated = buildArmEconomicsReport({
					strategy: "temporary_worker",
					conditions,
					rootTaskId: "task-root",
					traces: [event],
					ledgerRows: [
						...operations
							.slice(0, 64)
							.map(({ operationId }) => makeLedgerRow({ operationId })),
						makeLedgerRow({ operationId: "unrelated", taskId: "another-task" }),
					],
					verifiedOutcome: solo.verifiedOutcome,
				});
				expect(unrelated.costs.knownSettledCost).toBe(65);
				expect(unrelated.costs.totalCost).toBeNull();
				expect(unrelated.costs.withinCeiling).toBeNull();
				expect(unrelated.recovery.reconciledCleanly).toBe(false);
			}
			for (const count of new Set([n, 64].filter((k) => k <= n))) {
				const arm = buildArmEconomicsReport({
					strategy: "temporary_worker",
					conditions,
					rootTaskId: "task-root",
					traces: [event],
					balances: [
						{
							kind: "person",
							resource: "tokens",
							ceiling: 100,
							spent: n,
							reserved: 0,
							available: 100 - n,
						},
					],
					ledgerRows: operations
						.slice(0, count)
						.map(({ operationId }) => makeLedgerRow({ operationId })),
					verifiedOutcome: solo.verifiedOutcome,
				});
				expect(arm.costs.knownSettledCost).toBe(count);
				expect(arm.costs.totalCost).toBe(count === n ? n : null);
				expect(arm.recovery.reconciledCleanly).toBe(n <= 64);
				expect(arm.reconciliation.incompleteTurns).toEqual(
					n > 64 ? [event.lineage.turnId] : [],
				);
				const arms = {
					solo,
					temporary_worker: arm,
					persistent_specialist: mkArm(
						"persistent_specialist",
						70,
						true,
						n,
						conditions,
					),
					shared_context: mkArm("shared_context", 70, true, n, conditions),
				};
				expect(compareEconomicsArms(arms).deltas.temporary_worker.impact).toBe(
					n > 64 ? "pending" : "helped",
				);
				if (n > 64) {
					expect(
						compareEconomicsArms({
							...arms,
							solo: { ...arm, strategy: "solo" },
						}).deltas.shared_context.impact,
					).toBe("pending");
				}
			}
		}
	});
	test("never double counts parent/child usage, pool wrappers, or repeated recovery trace mentions", () => {
		const poolId = "pool-1";
		const opParent = "op-parent-1";
		const opChild = "op-child-1";
		const traces: WorkerWideEvent[] = [
			makeTrace({
				turnId: "turn-root",
				taskId: "task-root",
				parentTaskId: null,
				inferences: 1,
				operations: [
					{
						operationId: opParent,
						parentOperationId: poolId,
						kind: "model",
						attempted: true,
						guardPassed: "yes",
						reportedActual: 2,
						ledgerResource: "tokens",
						ledgerState: "settled",
						ledgerMaximum: 2,
						ledgerSpent: 2,
						ledgerHeld: 0,
						ledgerReleased: 0,
						ledgerInvalid: false,
						evidencePresent: true,
						effectStatus: "verified",
					},
				],
			}),
			makeTrace({
				turnId: "turn-child-crash",
				taskId: "task-child",
				parentTaskId: "task-root",
				agentId: "agent-peer",
				inferences: 1,
				operations: [
					{
						operationId: opChild,
						parentOperationId: poolId,
						kind: "model",
						attempted: true,
						guardPassed: "yes",
						reportedActual: null,
						ledgerResource: "tokens",
						ledgerState: "pending",
						ledgerMaximum: 3,
						ledgerSpent: null,
						ledgerHeld: 3,
						ledgerReleased: 0,
						ledgerInvalid: false,
						evidencePresent: false,
						effectStatus: "pending_unknown",
					},
				],
			}),
			makeTrace({
				turnId: "turn-child-recover",
				taskId: "task-child",
				parentTaskId: "task-root",
				agentId: "agent-peer",
				inferences: 0,
				recovery: true,
				lookupDurationMs: 4,
				lookups: [
					{
						operationId: opChild,
						status: "verified",
						actual: 3,
						durationMs: 4,
					},
				],
				operations: [
					{
						operationId: opChild,
						parentOperationId: poolId,
						kind: "recovery",
						attempted: true,
						guardPassed: "yes",
						reportedActual: 3,
						ledgerResource: "tokens",
						ledgerState: "settled",
						ledgerMaximum: 3,
						ledgerSpent: 3,
						ledgerHeld: 0,
						ledgerReleased: 0,
						ledgerInvalid: false,
						evidencePresent: true,
						effectStatus: "verified",
					},
				],
			}),
		];

		const ledgerRows: LedgerOperationRow[] = [
			makeLedgerRow({
				operationId: poolId,
				state: "pool",
				maximum: 10,
				spent: null,
				held: 5,
				allocated: 5,
				taskId: null,
				capability: null,
				evidencePresent: false,
			}),
			makeLedgerRow({
				operationId: opParent,
				parentId: poolId,
				maximum: 2,
				spent: 2,
				held: 0,
				taskId: "task-root",
				parentTaskId: null,
			}),
			makeLedgerRow({
				operationId: opChild,
				parentId: poolId,
				maximum: 3,
				spent: 3,
				held: 0,
				taskId: "task-child",
				parentTaskId: "task-root",
				agentId: "agent-peer",
			}),
		];

		const balances: LedgerBalanceRow[] = [
			{
				kind: "person",
				resource: "tokens",
				ceiling: 12,
				reserved: 5,
				spent: 5,
				available: 2,
			},
		];

		const report = buildArmEconomicsReport({
			strategy: "persistent_specialist",
			conditions: BASE_CONDITIONS,
			rootTaskId: "task-root",
			traces,
			ledgerRows,
			balances,
			verifiedOutcome: {
				verified: true,
				grade: "passed",
				usefulArtifacts: 1,
				artifactVersion: "v1",
				reason: "verified",
			},
		});

		expect(report.costs.status).toBe("known");
		expect(report.costs.totalCost).toBe(5);
		expect(report.costs.parentSettledCost).toBe(2);
		expect(report.costs.childSettledCost).toBe(3);
		expect(report.costs.held).toBe(5);
		expect(report.costs.costPerVerifiedOutcome).toBe(5);
		expect(report.costs.doubleCountCheck).toEqual({
			distinctLedgerOperations: 3,
			distinctNonPoolOperations: 2,
			traceOperationMentions: 3,
			poolRowsExcludedFromSpent: 1,
			parentPlusChildEqualsTotal: true,
			balanceSpentMatchesLedger: true,
			balanceHeldMatchesLedger: true,
		});
		expect(report.recovery.recoveryTurns).toBe(1);
		expect(report.recovery.recoveredOperations).toBe(1);
		expect(report.recovery.recoveryCost).toBe(3);
		expect(report.duplicateWork.repeatedOperationsInTraces).toBe(1);
	});

	test("recovery costs keep units separate and repeated reads identify the later task", () => {
		const report = buildArmEconomicsReport({
			strategy: "temporary_worker",
			conditions: BASE_CONDITIONS,
			rootTaskId: "task-root",
			traces: ["task-root", "task-child"].map((taskId, i) =>
				makeTrace({
					taskId,
					turnId: `turn-${i}`,
					recovery: true,
					lookups: [
						{
							operationId: taskId,
							status: "verified",
							actual: 1,
							durationMs: 1,
						},
					],
					toolCalls: [
						{
							operationId: taskId,
							name: "report.read",
							kind: "tool",
							status: "succeeded",
							durationMs: 1,
							maximum: 1,
							actual: 1,
							guardPassed: "yes",
							evidencePresent: true,
							artifactPresent: false,
							checkDiscrepancy: null,
						},
					],
				}),
			),
			ledgerRows: [
				makeLedgerRow({ operationId: "task-root" }),
				makeLedgerRow({
					operationId: "task-child",
					taskId: "task-child",
					resource: "toolCalls",
				}),
			],
			verifiedOutcome: mkArm("solo", 1, true, 1).verifiedOutcome,
		});
		expect(report.recovery.recoveredOperations).toBe(2);
		expect(report.recovery.recoveryCost).toBe(1);
		expect(report.duplicateWork.duplicateToolCalls).toBe(0);
		expect(report.duplicateWork.repeatedCalls).toBe(1);
		expect(report.duplicateWork.duplicateCallSignatures).toEqual([
			"task-child:report.read",
		]);
	});

	test("a verified cancellation releases the reserve without a charge", () => {
		const operationId = "cancelled";
		for (const invalid of [false, true]) {
			const report = buildArmEconomicsReport({
				strategy: "solo",
				conditions: BASE_CONDITIONS,
				rootTaskId: "task-root",
				traces: [
					makeTrace({
						recovery: true,
						lookups: [
							{ operationId, status: "verified", actual: 0, durationMs: 1 },
						],
						operations: [
							{
								operationId,
								parentOperationId: null,
								kind: "model",
								attempted: true,
								guardPassed: "yes",
								reportedActual: null,
								ledgerResource: "tokens",
								ledgerState: "pending",
								ledgerMaximum: 1,
								ledgerSpent: null,
								ledgerHeld: 1,
								ledgerReleased: 0,
								ledgerInvalid: false,
								evidencePresent: false,
								effectStatus: "pending_unknown",
							},
						],
					}),
				],
				ledgerRows: [
					makeLedgerRow({
						operationId,
						state: "cancelled",
						spent: null,
						released: 1,
						invalid,
					}),
				],
				verifiedOutcome: {
					verified: false,
					grade: "failed",
					usefulArtifacts: 0,
					artifactVersion: null,
					reason: "cancelled",
				},
			});
			expect(report.costs.totalCost).toBe(invalid ? null : 0);
			expect(report.recovery.recoveryCost).toBe(invalid ? null : 0);
			expect(report.costs.unknownOperationIds).toEqual(
				invalid ? [operationId] : [],
			);
		}
	});

	test("unknown cost stays unknown for pending, started, invalid, or missing-ledger operations", () => {
		const report = buildArmEconomicsReport({
			strategy: "solo",
			conditions: BASE_CONDITIONS,
			rootTaskId: "task-root",
			traces: [
				makeTrace({
					turnId: "turn-unknown",
					operations: [
						{
							operationId: "op-settled",
							parentOperationId: null,
							kind: "model",
							attempted: true,
							guardPassed: "yes",
							reportedActual: 2,
							ledgerResource: "tokens",
							ledgerState: "settled",
							ledgerMaximum: 2,
							ledgerSpent: 2,
							ledgerHeld: 0,
							ledgerReleased: 0,
							ledgerInvalid: false,
							evidencePresent: true,
							effectStatus: "verified",
						},
						{
							operationId: "op-pending",
							parentOperationId: null,
							kind: "model",
							attempted: true,
							guardPassed: "yes",
							reportedActual: null,
							ledgerResource: "tokens",
							ledgerState: "pending",
							ledgerMaximum: 4,
							ledgerSpent: null,
							ledgerHeld: 4,
							ledgerReleased: 0,
							ledgerInvalid: false,
							evidencePresent: false,
							effectStatus: "pending_unknown",
						},
					],
				}),
			],
			ledgerRows: [
				makeLedgerRow({ operationId: "op-settled", maximum: 2, spent: 2 }),
				makeLedgerRow({
					operationId: "op-pending",
					state: "pending",
					maximum: 4,
					spent: null,
					held: 4,
					evidencePresent: false,
				}),
			],
			verifiedOutcome: {
				verified: true,
				grade: "passed",
				usefulArtifacts: 1,
				artifactVersion: "v1",
				reason: "verified",
			},
		});

		expect(report.costs.status).toBe("unknown");
		expect(report.costs.totalCost).toBeNull();
		expect(report.costs.costPerVerifiedOutcome).toBeNull();
		expect(report.costs.knownSettledCost).toBe(2);
		expect(report.costs.unknownHeldMaximum).toBe(4);
		expect(report.costs.unknownOperationIds).toEqual(["op-pending"]);
		expect(report.recovery.reconciledCleanly).toBe(false);
		expect(report.cache.status).toBe("unknown");
		expect(report.cache.hitRatio).toBeNull();
	});

	test("detects delegation hurting and rejects unmatched access or budgets fail-closed", () => {
		const pending = buildArmEconomicsReport({
			strategy: "solo",
			conditions: BASE_CONDITIONS,
			rootTaskId: "task-root",
			traces: [],
			ledgerRows: [],
			verifiedOutcome: {
				verified: false,
				grade: "pending",
				usefulArtifacts: 0,
				artifactVersion: null,
				reason: "no proof",
			},
		});
		expect(pending.costs.totalCost).toBeNull();
		expect(pending.costs.withinCeiling).toBeNull();
		expect(pending.recovery.reconciledCleanly).toBe(false);
		for (const state of ["pool", "closed"] as const) {
			const onlyPool = buildArmEconomicsReport({
				strategy: "solo",
				conditions: BASE_CONDITIONS,
				rootTaskId: "task-root",
				traces: [],
				ledgerRows: [
					makeLedgerRow({
						operationId: "wrapper",
						state,
						spent: null,
						held: state === "pool" ? 1 : 0,
						released: state === "closed" ? 1 : 0,
					}),
				],
				verifiedOutcome: pending.verifiedOutcome,
			});
			expect(onlyPool.costs.totalCost).toBeNull();
			expect(onlyPool.recovery.reconciledCleanly).toBe(false);
		}
		const arms = {
			solo: mkArm("solo", 4, true, 2),
			temporary_worker: mkArm("temporary_worker", 3, true, 2),
			persistent_specialist: mkArm("persistent_specialist", 5, true, 2),
			shared_context: mkArm("shared_context", 4, true, 2),
		};
		const delta = (
			temporary_worker = arms.temporary_worker,
			solo = arms.solo,
		) =>
			compareEconomicsArms({ ...arms, solo, temporary_worker }).deltas
				.temporary_worker;
		const ceiling = BASE_CONDITIONS.budget;
		const over = mkArm("temporary_worker", ceiling + 1, true, 2);
		const invalidSolo = mkArm("solo", ceiling + 1, false, 2);
		expect(delta(over, mkArm("solo", 4, false, 2)).impact).toBe("hurt");
		expect(delta(arms.temporary_worker, invalidSolo).impact).toBe("pending");
		expect(delta(over, invalidSolo).reasons).toEqual(
			expect.arrayContaining([
				"solo_budget_exceeded",
				"strategy_budget_exceeded",
			]),
		);
		expect(
			delta(
				mkArm("temporary_worker", ceiling, true, 2),
				mkArm("solo", ceiling, false, 2),
			).impact,
		).toBe("helped");
		expect(delta(mkArm("temporary_worker", 4, true, 2)).impact).toBe("neutral");
		const cheap = arms.temporary_worker;
		const fewer = delta(cheap, mkArm("solo", 8, true, 2, BASE_CONDITIONS, 2));
		expect(fewer.reasons).toContain("lower_cost_per_verified_outcome");
		expect(fewer.impact).toBe("hurt");
		expect(fewer.reasons).toContain("fewer_useful_artifacts");
		const improved = delta(cheap, {
			...arms.solo,
			toolFailures: { ...arms.solo.toolFailures, malformedDecisions: 1 },
		});
		expect(improved.impact).toBe("helped");
		expect(improved.reasons).toContain("fewer_malformed_decisions");
		for (const [candidate, regression] of [
			[
				{
					...cheap,
					toolFailures: { ...cheap.toolFailures, malformedDecisions: 1 },
				},
				"extra_malformed_decisions",
			],
			[
				{ ...cheap, toolFailures: { ...cheap.toolFailures, policyDenials: 1 } },
				"extra_policy_denials",
			],
			[
				mkArm("temporary_worker", 3, true, 5),
				"coordination_inference_overhead",
			],
			[
				{ ...cheap, toolFailures: { ...cheap.toolFailures, totalFailures: 1 } },
				"extra_tool_failures",
			],
			[
				{
					...cheap,
					duplicateWork: { ...cheap.duplicateWork, repeatedCalls: 1 },
				},
				"extra_duplicate_work",
			],
		] as const) {
			const mixed = delta(candidate);
			expect(mixed.impact).toBe("hurt");
			expect(mixed.reasons).toContain(regression);
			expect(mixed.reasons).toContain("lower_cost_per_verified_outcome");
		}
		expect(
			compareEconomicsArms({ ...arms, solo: pending }).deltas.temporary_worker
				.impact,
		).toBe("pending");
		expect(
			compareEconomicsArms({
				...arms,
				temporary_worker: { ...pending, strategy: "temporary_worker" },
			}).deltas.temporary_worker.impact,
		).toBe("pending");
		const missingTrace = buildArmEconomicsReport({
			strategy: "temporary_worker",
			conditions: BASE_CONDITIONS,
			rootTaskId: "task-root",
			traces: [],
			ledgerRows: [makeLedgerRow({ operationId: "op-untraced" })],
			verifiedOutcome: arms.solo.verifiedOutcome,
		});
		expect(missingTrace.costs.totalCost).toBe(1);
		expect(missingTrace.recovery.reconciledCleanly).toBe(false);
		expect(
			compareEconomicsArms({ ...arms, temporary_worker: missingTrace }).deltas
				.temporary_worker.impact,
		).toBe("pending");
		const comparison = compareEconomicsArms({
			solo: mkArm("solo", 4, true, 2),
			temporary_worker: mkArm("temporary_worker", 6, true, 4),
			persistent_specialist: mkArm("persistent_specialist", 5, false, 5),
			shared_context: mkArm("shared_context", 3, true, 2),
		});

		expect(comparison.schema).toBe(ECONOMICS_COMPARISON_SCHEMA);
		expect(comparison.deltas.temporary_worker.impact).toBe("hurt");
		expect(comparison.deltas.temporary_worker.delegationHurt).toBe(true);
		expect(comparison.deltas.temporary_worker.costPerVerifiedOutcomeDelta).toBe(
			2,
		);
		expect(comparison.deltas.temporary_worker.reasons).toContain(
			"higher_cost_per_verified_outcome",
		);

		expect(comparison.deltas.persistent_specialist.impact).toBe("hurt");
		expect(comparison.deltas.persistent_specialist.delegationHurt).toBe(true);
		expect(comparison.deltas.persistent_specialist.reasons).toContain(
			"regressed_verified_outcome",
		);

		// A gain in shared_context cannot mask or offset delegation hurting elsewhere.
		expect(comparison.deltas.shared_context.impact).toBe("helped");
		expect(comparison.deltas.shared_context.delegationHurt).toBe(false);
		expect(comparison.unsupportedPaths).toEqual([...DEFAULT_UNSUPPORTED_PATHS]);
		expect(
			comparison.unsupportedPaths.every((p) => p.status === "pending"),
		).toBe(true);

		expect(() =>
			compareEconomicsArms({
				solo: mkArm("solo", 4, true, 2),
				temporary_worker: mkArm("temporary_worker", 4, true, 2, {
					...BASE_CONDITIONS,
					budget: 99,
				}),
				persistent_specialist: mkArm("persistent_specialist", 4, true, 2),
				shared_context: mkArm("shared_context", 4, true, 2),
			}),
		).toThrow("Matched conditions violation");
	});

	test("keeps comparison pending when any arm cost is unknown, and tracks partial cache and tool execution errors", () => {
		const unknownArm = buildArmEconomicsReport({
			strategy: "temporary_worker",
			conditions: BASE_CONDITIONS,
			rootTaskId: "task-root",
			traces: [
				makeTrace({
					turnId: "turn-known-cache",
					cache: { status: "known", uncached: 100, read: 50, written: 50 },
					toolCalls: [
						{
							operationId: "op-tool-err",
							name: "report.read",
							kind: "tool",
							status: "error",
							durationMs: 3,
							maximum: 1,
							actual: null,
							guardPassed: "yes",
							evidencePresent: false,
							artifactPresent: false,
							checkDiscrepancy: null,
						},
					],
				}),
				makeTrace({
					turnId: "turn-unknown-cache",
					cache: {
						status: "unknown",
						uncached: null,
						read: null,
						written: null,
					},
				}),
			],
			ledgerRows: [
				makeLedgerRow({
					operationId: "op-started",
					state: "started",
					maximum: 3,
					spent: null,
					held: 3,
					evidencePresent: false,
				}),
			],
			verifiedOutcome: {
				verified: true,
				grade: "passed",
				usefulArtifacts: 1,
				artifactVersion: "v1",
				reason: "verified",
			},
		});

		expect(unknownArm.cache.status).toBe("partial");
		expect(unknownArm.cache.hitRatio).toBeNull();
		expect(unknownArm.toolFailures.failed).toBe(1);
		expect(unknownArm.toolFailures.errors).toBe(1);
		expect(unknownArm.costs.status).toBe("unknown");
		expect(unknownArm.costs.totalCost).toBeNull();

		const knownArm = (strategy: EconomicsStrategy) =>
			buildArmEconomicsReport({
				strategy,
				conditions: BASE_CONDITIONS,
				rootTaskId: "task-root",
				traces: [makeTrace()],
				ledgerRows: [
					makeLedgerRow({
						operationId: `op-${strategy}`,
						maximum: 4,
						spent: 4,
					}),
				],
				verifiedOutcome: {
					verified: true,
					grade: "passed",
					usefulArtifacts: 1,
					artifactVersion: "v1",
					reason: "verified",
				},
			});

		const compared = compareEconomicsArms({
			solo: knownArm("solo"),
			temporary_worker: unknownArm,
			persistent_specialist: knownArm("persistent_specialist"),
			shared_context: knownArm("shared_context"),
		});
		expect(compared.deltas.temporary_worker.impact).toBe("pending");
		expect(compared.deltas.temporary_worker.costDelta).toBeNull();
		expect(
			compared.deltas.temporary_worker.costPerVerifiedOutcomeDelta,
		).toBeNull();
		expect(compared.deltas.temporary_worker.reasons).toContain(
			"unknown_cost_prevents_efficiency_claim",
		);
	});
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"PA-11/12/27 A32/A48 local synthetic economics replay",
	() => {
		test("compares solo, temporary workers, persistent specialists, and shared context with matched access and budgets", async () => {
			const comparison = await runEconomicsComparison({
				variant: "baseline",
				budget: 12,
				childShare: 4,
				cacheMode: "unknown",
			});

			expect(comparison.schema).toBe(ECONOMICS_COMPARISON_SCHEMA);
			expect(comparison.armOrder).toEqual([...ECONOMICS_STRATEGIES]);

			for (const strategy of ECONOMICS_STRATEGIES) {
				const arm = comparison.arms[strategy];
				expect({
					strategy,
					verified: arm.verifiedOutcome.verified,
					reason: arm.verifiedOutcome.reason,
					grade: arm.verifiedOutcome.grade,
				}).toEqual({
					strategy,
					verified: true,
					reason: "verified_decision_artifact",
					grade: "passed",
				});
				expect(arm.usefulOutput.usefulArtifacts).toBe(1);
				expect(arm.costs.status).toBe("known");
				expect(arm.costs.totalCost).not.toBeNull();
				expect(arm.costs.costPerVerifiedOutcome).toBe(arm.costs.totalCost);
				expect(arm.costs.held).toBe(0);
				expect(arm.costs.withinCeiling).toBe(true);
				expect(arm.costs.doubleCountCheck.parentPlusChildEqualsTotal).toBe(
					true,
				);
				expect(arm.costs.doubleCountCheck.balanceSpentMatchesLedger).toBe(true);
				expect(arm.costs.doubleCountCheck.balanceHeldMatchesLedger).toBe(true);
				expect(arm.reconciliation.missingInLedger).toEqual([]);
				expect(arm.reconciliation.missingInTraces).toEqual([]);
				expect(arm.reconciliation.mismatches).toEqual([]);
				expect(arm.reconciliation.traceSinkFailures).toBe(0);
				expect(arm.recovery.reconciledCleanly).toBe(true);
				// Without host telemetry injection, cache stays honestly unknown.
				expect(arm.cache.status).toBe("unknown");
				expect(arm.cache.hitRatio).toBeNull();
				expect(arm.latency.turns).toBeGreaterThanOrEqual(1);
				expect(arm.latency.summedTurnMs).toBeGreaterThanOrEqual(0);
			}

			for (const arm of [
				comparison.arms.solo,
				comparison.arms.temporary_worker,
				comparison.arms.persistent_specialist,
			]) {
				expect(arm.toolFailures.byTool["report.read"]).toMatchObject({
					total: 1,
					succeeded: 1,
				});
			}
			// Verify parent/child cost attribution without double counting.
			expect(comparison.arms.solo.costs.parentSettledCost).toBe(5);
			expect(comparison.arms.solo.costs.childSettledCost).toBe(0);

			expect(comparison.arms.temporary_worker.costs.parentSettledCost).toBe(7);
			expect(comparison.arms.temporary_worker.costs.childSettledCost).toBe(1);
			expect(comparison.arms.temporary_worker.costs.totalCost).toBe(8);

			expect(
				comparison.arms.persistent_specialist.costs.parentSettledCost,
			).toBe(8);
			expect(comparison.arms.persistent_specialist.costs.childSettledCost).toBe(
				1,
			);
			expect(comparison.arms.persistent_specialist.costs.totalCost).toBe(9);

			expect(comparison.arms.shared_context.costs.parentSettledCost).toBe(6);
			expect(comparison.arms.shared_context.costs.childSettledCost).toBe(0);
			expect(comparison.arms.shared_context.costs.totalCost).toBe(6);

			// On a single-fact lookup, coordination overhead makes delegation hurt vs solo.
			expect(comparison.deltas.temporary_worker.impact).toBe("hurt");
			expect(comparison.deltas.temporary_worker.delegationHurt).toBe(true);
			expect(
				comparison.deltas.temporary_worker.costPerVerifiedOutcomeDelta,
			).toBe(3);
			expect(comparison.deltas.persistent_specialist.impact).toBe("hurt");
			expect(comparison.deltas.persistent_specialist.delegationHurt).toBe(true);
			expect(
				comparison.deltas.persistent_specialist.costPerVerifiedOutcomeDelta,
			).toBe(4);

			// Unsupported paths are explicitly marked pending.
			expect(comparison.unsupportedPaths.length).toBeGreaterThan(0);
			expect(
				comparison.unsupportedPaths.every((p) => p.status === "pending"),
			).toBe(true);
		}, 30_000);

		test("delegation hurts verified outcome under a tight matched shared budget (A32/A48)", async () => {
			const comparison = await runEconomicsComparison({
				variant: "delegation_hurts_budget",
				budget: 4,
				childShare: 2,
			});

			// Solo finishes verified publication within the 4-token ceiling.
			expect(comparison.arms.solo.verifiedOutcome.verified).toBe(true);
			expect(comparison.arms.solo.costs.totalCost).toBe(4);
			expect(comparison.arms.solo.costs.withinCeiling).toBe(true);

			// Temporary worker and persistent specialist exhaust the shared budget before publishing.
			for (const strategy of [
				"temporary_worker",
				"persistent_specialist",
			] as const) {
				const arm = comparison.arms[strategy];
				expect(arm.verifiedOutcome.verified).toBe(false);
				expect(arm.costs.withinCeiling).toBe(true);
				expect(arm.costs.costPerVerifiedOutcome).toBeNull();
				expect(arm.costs.doubleCountCheck.balanceSpentMatchesLedger).toBe(true);

				const delta = comparison.deltas[strategy];
				expect(delta.impact).toBe("hurt");
				expect(delta.delegationHurt).toBe(true);
				expect(delta.reasons).toContain("regressed_verified_outcome");
			}
		}, 30_000);

		test("reports tool failures, policy denials, duplicate work, and injected cache telemetry", async () => {
			const { arms } = await runEconomicsComparison({
				variant: "tool_failure_duplicate_work",
				budget: 16,
				cacheMode: "synthetic_telemetry",
			});

			for (const arm of Object.values(arms)) {
				expect(arm.verifiedOutcome.verified).toBe(true);
				expect(arm.costs.status).toBe("known");
				expect(arm.recovery.reconciledCleanly).toBe(true);
				expect(arm.toolFailures.policyDenials).toBeGreaterThan(0);
				expect(arm.duplicateWork.repeatedCalls).toBeGreaterThan(0);
			}
			const report = arms.solo;
			expect(report.toolFailures.totalFailures).toBe(
				report.toolFailures.failed,
			);
			expect(report.toolFailures.policyDenials).toBeGreaterThanOrEqual(1);
			expect(report.duplicateWork.duplicateToolCalls).toBeGreaterThanOrEqual(1);
			expect(report.duplicateWork.duplicateReads).toBeGreaterThanOrEqual(1);
			expect(report.duplicateWork.repeatedCalls).toBe(1);
			expect(report.duplicateWork.recoveryInferences).toBe(0);
			expect(report.cache.status).toBe("known");
			expect(report.cache.occupied).toBeGreaterThan(0);
			expect(report.cache.hitRatio).not.toBeNull();
			expect(report.costs.doubleCountCheck.balanceSpentMatchesLedger).toBe(
				true,
			);
		}, 30_000);

		test("a one-unit ceiling bounds the default share before any delegation", async () => {
			const shares: number[] = [];
			const arm = await runEconomicsArm("temporary_worker", {
				budget: 1,
				modelFactory(request) {
					shares.push(request.childShare);
					return defaultModelFactory(request);
				},
			});
			expect(shares).toEqual([1, 1]);
			expect(arm.verifiedOutcome.verified).toBe(false);
			expect(arm.costs.totalCost).toBe(1);
			expect(arm.costs.childSettledCost).toBe(0);
			expect(arm.costs.held).toBe(0);
		}, 15000);

		test("a resumed root cannot hide child uncertainty or budget exhaustion", async () => {
			for (const mode of ["uncertain", "budget"]) {
				const arm = await runEconomicsArm("temporary_worker", {
					modelFactory(req) {
						if (req.role !== "temporary_worker_child")
							return defaultModelFactory(req);
						if (mode === "budget")
							return {
								...defaultModelFactory(req),
								levels: new Map([["default", req.childShare + 1]]),
							};
						return scripted(() => {
							throw Error("lost child reply");
						});
					},
				});
				expect(arm.verifiedOutcome.grade).toBe(
					mode === "uncertain" ? "pending" : "failed",
				);
				expect(arm.verifiedOutcome.reason).toContain(mode);
			}
		}, 30000);
		test("supports custom model injection contract without modifying shared runtime files", async () => {
			const seenRoles: string[] = [];
			const arm = await runEconomicsArm("solo", {
				budget: 12,
				modelFactory: ({ role }) => {
					seenRoles.push(role);
					let step = 0;
					return scripted((c) => {
						step++;
						if (step === 1) {
							return call("report.read", {
								report: c.assignment.inputs.report,
							});
						}
						if (step === 2) {
							return call("publish", {
								citation: c.assignment.inputs.report,
								assertion: "East",
							});
						}
						return wait;
					});
				},
			});

			expect(seenRoles).toEqual(["solo"]);
			expect(arm.verifiedOutcome.verified).toBe(true);
			expect(arm.costs.totalCost).toBe(5);
			expect(arm.costs.doubleCountCheck.balanceSpentMatchesLedger).toBe(true);
		}, 15_000);

		test("unknown cost stays unknown until verified recovery settles without double counting", async () => {
			const { beforeRecovery, afterMissingLookup, afterRecovery } =
				await runUnknownCostAndRecoveryScenario({ budget: 12 });

			// Turn 1: pending unknown operation keeps totalCost and costPerVerifiedOutcome null.
			expect(beforeRecovery.verifiedOutcome.verified).toBe(false);
			expect(beforeRecovery.costs.status).toBe("unknown");
			expect(beforeRecovery.costs.totalCost).toBeNull();
			expect(beforeRecovery.costs.costPerVerifiedOutcome).toBeNull();
			expect(beforeRecovery.costs.unknownHeldMaximum).toBe(2);
			expect(beforeRecovery.costs.unknownOperationIds).toHaveLength(1);
			expect(beforeRecovery.recovery.pendingUnknownCount).toBe(1);
			expect(beforeRecovery.recovery.reconciledCleanly).toBe(false);

			// Turn 2: missing-evidence lookup keeps cost unknown and does not retry model work.
			expect(afterMissingLookup.costs.status).toBe("unknown");
			expect(afterMissingLookup.costs.totalCost).toBeNull();
			expect(afterMissingLookup.recovery.recoveryTurns).toBe(1);
			expect(afterMissingLookup.recovery.missingEvidenceLookups).toBe(1);
			expect(afterMissingLookup.recovery.verifiedLookups).toBe(0);

			// Turn 3: verified lookup settles the pending operation once and completes verified publication.
			expect(afterRecovery.verifiedOutcome.verified).toBe(true);
			expect(afterRecovery.costs.status).toBe("known");
			expect(afterRecovery.costs.totalCost).toBe(6);
			expect(afterRecovery.costs.held).toBe(0);
			expect(afterRecovery.costs.costPerVerifiedOutcome).toBe(6);
			expect(afterRecovery.recovery.recoveryTurns).toBe(2);
			expect(afterRecovery.recovery.recoveredOperations).toBe(1);
			expect(afterRecovery.recovery.verifiedLookups).toBe(1);
			expect(afterRecovery.recovery.reconciledCleanly).toBe(true);
			expect(afterRecovery.recovery.recoveryCost).toBe(1);
			// The pending operation appeared across multiple traces yet is counted once in billing.
			expect(
				afterRecovery.costs.doubleCountCheck.traceOperationMentions,
			).toBeGreaterThan(
				afterRecovery.costs.doubleCountCheck.distinctNonPoolOperations,
			);
			expect(
				afterRecovery.costs.doubleCountCheck.balanceSpentMatchesLedger,
			).toBe(true);
			expect(
				afterRecovery.costs.doubleCountCheck.balanceHeldMatchesLedger,
			).toBe(true);
		}, 20_000);

		test("real PostgreSQL Billing.pool parent + child receipts never double count", async () => {
			const report = await runPoolParentChildBillingScenario();

			expect(report.costs.status).toBe("known");
			expect(report.costs.totalCost).toBe(5);
			expect(report.costs.held).toBe(0);
			expect(report.costs.doubleCountCheck.poolRowsExcludedFromSpent).toBe(1);
			expect(report.costs.doubleCountCheck.distinctLedgerOperations).toBe(3);
			expect(report.costs.doubleCountCheck.distinctNonPoolOperations).toBe(2);
			expect(report.costs.doubleCountCheck.balanceSpentMatchesLedger).toBe(
				true,
			);
			expect(report.costs.doubleCountCheck.balanceHeldMatchesLedger).toBe(true);
		}, 15_000);
	},
);
