// A31 recovery without telemetry: public synthetic solo/team integration controls
// on disposable PostgreSQL. Compares normal, absent, and failing local traces
// across separate worker processes after post-commit pre-acknowledgement faults.
import { describe, expect, test } from "bun:test";
import {
	sanitizeWorkerTrace,
	type TraceLedgerReconciliation,
	WORKER_TRACE_SCHEMA,
	type WorkerWideEvent,
} from "../../../packages/observability";
import { compareTraceLossModes, runTraceLossScenario } from "./trace-loss";
import { fixtureForArm } from "./trace-loss-fixtures";
import {
	classifyTelemetry,
	compareTraceModes,
	gradeExecution,
	parseProcessReceipt,
	readTraceEvidence,
} from "./trace-loss-proof";
import {
	type DurableEvidenceReport,
	type ProcessReceipt,
	TRACE_LOSS_GRADER_VERSION,
} from "./trace-loss-types";

const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(socket)) {
	throw Error("Disposable local PostgreSQL socket required");
}

function syntheticPassingDurable(arm: "solo" | "team"): DurableEvidenceReport {
	const fixture = fixtureForArm(arm);
	const notifyOp = "op-notify-1";
	const effectIds = Array.from(
		{ length: fixture.expectedTotalReceipts },
		(_, idx) => (idx === 0 ? notifyOp : `op-${idx}`),
	).sort();
	const headRev = crypto.randomUUID();
	const rootAgentId = crypto.randomUUID();
	const peerAgentId = arm === "team" ? crypto.randomUUID() : null;
	const charges = effectIds.map((operationId, i) => {
		const child = i < fixture.expectedPeerOperations;
		return {
			operationId,
			actorId: child ? peerAgentId : rootAgentId,
			rootId: rootAgentId,
			child,
			resource: "tokens",
			spent: i < fixture.expectedTotalSpent ? 1 : 0,
			held: 0,
		};
	});
	return {
		workspace: {
			projectId: crypto.randomUUID(),
			path: fixture.filePath,
			baseRevisionId: crypto.randomUUID(),
			baseDigest: fixture.baseSha256,
			baseText: fixture.baseText,
			headRevisionId: headRev,
			headDigest: fixture.revisedSha256,
			computedDigest: fixture.revisedSha256,
			headText: fixture.revisedText,
			revisionCount: 2,
			publishedCount: 2,
			headLinksBase: true,
			artifactMatchesHead: true,
		},
		usage: {
			rootAgentId,
			peerAgentId,
			charges,
			receiptCount: fixture.expectedTotalReceipts,
			settledCount: fixture.expectedTotalReceipts,
			pendingCount: 0,
			startedCount: 0,
			cancelledCount: 0,
			invalidCount: 0,
			totalSpent: fixture.expectedTotalSpent,
			totalHeld: 0,
			notifyOperationId: notifyOp,
			notifyState: "settled",
			notifySpent: 0,
			notifyHeld: 0,
			notifyEvidencePresent: true,
			settlementTransitions: 1,
			earlyReleaseCount: 0,
			personBalance: {
				kind: "person",
				ownerId: "owner",
				resource: "tokens",
				ceiling: 50,
				reserved: 0,
				spent: fixture.expectedTotalSpent,
				available: 50 - fixture.expectedTotalSpent,
			},
			workspaceBalance: {
				kind: "workspace",
				ownerId: "space",
				resource: "tokens",
				ceiling: 50,
				reserved: 0,
				spent: fixture.expectedTotalSpent,
				available: 50 - fixture.expectedTotalSpent,
			},
			agentBalances: [rootAgentId, ...(peerAgentId ? [peerAgentId] : [])].map(
				(agentId) => ({
					agentId,
					resource: "tokens",
					ceiling: 50,
					available:
						50 -
						(agentId === rootAgentId
							? fixture.expectedTotalSpent
							: fixture.expectedPeerOperations),
				}),
			),
			peerOperationCount: fixture.expectedPeerOperations,
		},
		destination: {
			resultCount: 1,
			receiptCount: 1,
			acceptedCount: 1,
			operationId: notifyOp,
			resultId: crypto.randomUUID(),
			outcome: "accepted",
			channel: "local",
			linkId: crypto.randomUUID(),
			evidence: headRev,
			artifact: fixture.revisedText,
			artifactMatchesHead: true,
		},
		operations: {
			uniqueOperationIds: effectIds,
			commitmentEffectIds: effectIds,
			billingUsageIds: effectIds,
			notifyOperationId: notifyOp,
			idsConsistent: true,
			modelAttemptsByPhase:
				arm === "team"
					? { delegate: 2, peer: 1, send: 2 }
					: { send: fixture.expectedRootInferences },
			revisionAttemptsByPhase: { send: 1 },
			deliveryAttemptsByPhase: { send: 1 },
			lookupAttemptsByPhase: { recover: 1 },
		},
		staleLeaseRejected: true,
		distinctProcessPids: true,
		processes: [
			{
				phase: "send",
				pid: 1001,
				exitCode: 0,
				status: "uncertain",
				fence: crypto.randomUUID(),
				senderLease: {
					task: crypto.randomUUID(),
					revision: 1,
					fence: crypto.randomUUID(),
				},
				branch: null,
				staleLeaseRejected: false,
				lookups: [],
				sinkFailures: 0,
				faultInjected: true,
				error: null,
			},
			{
				phase: "recover",
				pid: 1002,
				exitCode: 0,
				status: "complete",
				fence: crypto.randomUUID(),
				senderLease: null,
				branch: null,
				staleLeaseRejected: true,
				lookups: [notifyOp],
				sinkFailures: 0,
				faultInjected: false,
				error: null,
			},
		],
	};
}

function emptyReconciliation(
	overrides: Partial<TraceLedgerReconciliation> = {},
): TraceLedgerReconciliation {
	return {
		matched: [],
		missingInTraces: [],
		missingInLedger: [],
		mismatches: [],
		unknownUsage: [],
		totals: {
			traceEvents: 0,
			traceOperations: 0,
			ledgerReceipts: 4,
			settledSpent: 3,
			held: 0,
			unknownCount: 0,
			missingEvidenceCount: 0,
		},
		...overrides,
	};
}

describe("A31 trace-loss parser and red/green/pending grading controls", () => {
	test("rejects malformed or mismatched child process receipts", () => {
		const valid: ProcessReceipt = {
			phase: "recover",
			pid: 42,
			exitCode: 0,
			status: "complete",
			fence: crypto.randomUUID(),
			senderLease: null,
			branch: null,
			staleLeaseRejected: true,
			lookups: ["op-1"],
			sinkFailures: 0,
			faultInjected: false,
			error: null,
		};
		expect(
			parseProcessReceipt(`${JSON.stringify(valid)}\n`, 42, "recover", 0),
		).toEqual(valid);

		for (const bad of [
			"",
			"not-json",
			`${JSON.stringify(valid)}\n${JSON.stringify(valid)}`,
			JSON.stringify({ ...valid, pid: 99 }),
			JSON.stringify({ ...valid, phase: "send" }),
			JSON.stringify({ ...valid, exitCode: 86 }),
			JSON.stringify({ ...valid, staleLeaseRejected: "yes" }),
			JSON.stringify({ ...valid, sinkFailures: -1 }),
			JSON.stringify({ ...valid, senderLease: { task: "t", revision: 0 } }),
		]) {
			expect(() => parseProcessReceipt(bad, 42, "recover", 0)).toThrow();
		}
	});

	for (const arm of ["solo", "team"] as const)
		test(`${arm} reconciles shared balances and distinct actor charges`, () => {
			const report = syntheticPassingDurable(arm);
			const u = report.usage;
			const grade = (patch: Partial<typeof u>) =>
				gradeExecution(
					{ ...report, usage: { ...u, ...patch } },
					fixtureForArm(arm),
				).grade;
			const [root, peer] = u.agentBalances;
			if (!u.personBalance || !u.workspaceBalance)
				throw Error("Missing fixture balances");
			expect(
				grade({
					personBalance: {
						...u.personBalance,
						available: u.personBalance.ceiling + 1,
					},
				}),
			).toBe("failed");
			expect(
				grade({ workspaceBalance: { ...u.workspaceBalance, available: 1 } }),
			).toBe("failed");
			expect(
				grade({
					agentBalances: u.agentBalances.map((b) => ({ ...b, available: 1 })),
				}),
			).toBe("failed");
			expect(grade({ agentBalances: [] })).toBe("pending");
			expect(
				grade({
					personBalance: null,
					workspaceBalance: { ...u.workspaceBalance, available: 100 },
				}),
			).toBe("failed");
			expect(
				grade({
					charges: u.charges.map((c, i) =>
						i === 0
							? { ...c, actorId: null }
							: i === 1
								? { ...c, rootId: "wrong" }
								: c,
					),
				}),
			).toBe("failed");
			expect(
				grade({
					charges: u.charges.map((c, i) =>
						i === 0 ? { ...c, actorId: null } : c,
					),
				}),
			).toBe("pending");
			expect(
				gradeExecution(
					{ ...report, usage: { ...u, notifyState: null } },
					fixtureForArm(arm),
				).noStaleRelease,
			).toBe(false);
			expect(
				grade({
					agentBalances: u.agentBalances
						.map((b) => ({
							...b,
							ceiling: b.ceiling - b.available,
							available: 0,
						}))
						.reverse(),
					charges: [...u.charges].reverse(),
				}),
			).toBe("passed");
			if (arm === "team") {
				expect(grade({ agentBalances: [root, root] })).toBe("failed");
				expect(
					grade({ agentBalances: [root, { ...peer, agentId: "foreign" }] }),
				).toBe("failed");
				expect(
					grade({
						agentBalances: [
							{
								...root,
								available: root.available + peer.ceiling - peer.available,
							},
							peer,
						],
					}),
				).toBe("failed");
				expect(
					grade({
						charges: u.charges.map((c) =>
							c.child ? { ...c, rootId: peer.agentId } : c,
						),
					}),
				).toBe("failed");
				expect(
					grade({
						charges: u.charges.map((c) =>
							c.child ? { ...c, actorId: root.agentId } : c,
						),
					}),
				).toBe("failed");
			}
		});

	test("grades green, pending withheld proof, and red invariant violations separately", () => {
		const fixture = fixtureForArm("solo");
		const green = syntheticPassingDurable("solo");
		const personBal = green.usage.personBalance;
		const workspaceBal = green.usage.workspaceBalance;
		if (!personBal || !workspaceBal) {
			throw Error("Expected synthetic balances");
		}
		expect(gradeExecution(green, fixture)).toMatchObject({
			grade: "passed",
			oneEffect: true,
			oneSettlement: true,
			noRepeatedInference: true,
			noStaleRelease: true,
			fileRevisionsVerified: true,
			destinationVerified: true,
			operationIdsVerified: true,
			reasons: [],
		});

		// Pending control: proof withheld leaves hold intact without failing or passing.
		const pending: DurableEvidenceReport = {
			...green,
			usage: {
				...green.usage,
				settledCount: green.usage.settledCount - 1,
				pendingCount: 1,
				totalHeld: 1,
				charges: green.usage.charges.map((c) =>
					c.operationId === green.usage.notifyOperationId
						? { ...c, held: 1, spent: null }
						: c,
				),
				agentBalances: green.usage.agentBalances.map((b) => ({
					...b,
					available: b.available - 1,
				})),
				notifyState: "pending",
				notifySpent: null,
				notifyHeld: 1,
				notifyEvidencePresent: false,
				settlementTransitions: 0,
				personBalance: {
					...personBal,
					reserved: 1,
					available: 50 - green.usage.totalSpent - 1,
				},
				workspaceBalance: {
					...workspaceBal,
					reserved: 1,
					available: 50 - green.usage.totalSpent - 1,
				},
			},
		};
		expect(
			gradeExecution(
				{ ...pending, usage: { ...pending.usage, workspaceBalance: null } },
				fixture,
			),
		).toMatchObject({ grade: "pending", noStaleRelease: false });
		expect(
			gradeExecution(
				{ ...pending, usage: { ...pending.usage, notifyState: null } },
				fixture,
			),
		).toMatchObject({ grade: "pending", noStaleRelease: false });
		expect(
			gradeExecution(
				{
					...pending,
					usage: {
						...pending.usage,
						notifyState: null,
						settlementTransitions: 1,
						notifyEvidencePresent: true,
					},
				},
				fixture,
			).grade,
		).toBe("failed");
		expect(gradeExecution(pending, fixture)).toMatchObject({
			grade: "pending",
			oneEffect: true,
			oneSettlement: false,
			noRepeatedInference: true,
			noStaleRelease: true,
			reasons: ["missing_settlement_proof_hold_active"],
		});

		// Even internally balanced accounts cannot excuse missing non-notify spend.
		const misbilled = {
			...pending.usage,
			totalSpent: 0,
			charges: pending.usage.charges.map((c) => ({
				...c,
				spent: c.spent === null ? null : 0,
			})),
			personBalance: { ...personBal, spent: 0, reserved: 1, available: 49 },
			workspaceBalance: {
				...workspaceBal,
				spent: 0,
				reserved: 1,
				available: 49,
			},
			agentBalances: pending.usage.agentBalances.map((b) => ({
				...b,
				available: 49,
			})),
		};
		for (const usage of [
			misbilled,
			{
				...pending.usage,
				pendingCount: 0,
				settledCount: green.usage.receiptCount,
			},
			{ ...pending.usage, pendingCount: 0, startedCount: 1 },
			{ ...green.usage, pendingCount: 1 },
			{ ...green.usage, startedCount: 1 },
		]) {
			expect(gradeExecution({ ...green, usage }, fixture)).toMatchObject({
				grade: "failed",
				oneSettlement: false,
				noStaleRelease: false,
			});
		}
		expect(
			gradeExecution(
				{
					...pending,
					usage: {
						...pending.usage,
						notifyState: "started",
						startedCount: 1,
						pendingCount: 0,
					},
				},
				fixture,
			).grade,
		).toBe("pending");

		// Red control 1: duplicate delivery during recovery fails execution.
		const duplicateDelivery: DurableEvidenceReport = {
			...green,
			operations: {
				...green.operations,
				deliveryAttemptsByPhase: { send: 1, recover: 1 },
			},
		};
		const dupVerdict = gradeExecution(duplicateDelivery, fixture);
		expect(dupVerdict.grade).toBe("failed");
		expect(dupVerdict.oneEffect).toBe(false);
		expect(dupVerdict.reasons).toContain("duplicate_or_missing_effect");

		// Red control 2: repeated inference during recovery fails execution.
		const repeatedInference: DurableEvidenceReport = {
			...green,
			operations: {
				...green.operations,
				modelAttemptsByPhase: { send: 2, recover: 1 },
			},
		};
		const infVerdict = gradeExecution(repeatedInference, fixture);
		expect(infVerdict.grade).toBe("failed");
		expect(infVerdict.noRepeatedInference).toBe(false);
		expect(infVerdict.reasons).toContain("repeated_inference");

		// Red control 3: stale release (hold dropped while pending or stale lease accepted) fails.
		const staleRelease: DurableEvidenceReport = {
			...pending,
			usage: {
				...pending.usage,
				notifyHeld: 0,
				totalHeld: 0,
				earlyReleaseCount: 1,
			},
		};
		const staleVerdict = gradeExecution(staleRelease, fixture);
		expect(staleVerdict.grade).toBe("failed");
		expect(staleVerdict.noStaleRelease).toBe(false);
		expect(staleVerdict.reasons).toContain(
			"stale_release_or_fencing_violation",
		);

		// Red control 4: reopened workspace file mismatch fails execution.
		const tamperedFile: DurableEvidenceReport = {
			...green,
			workspace: {
				...green.workspace,
				headText: "tampered itinerary",
				computedDigest: "0".repeat(64),
			},
		};
		const fileVerdict = gradeExecution(tamperedFile, fixture);
		expect(fileVerdict.grade).toBe("failed");
		expect(fileVerdict.fileRevisionsVerified).toBe(false);
		expect(fileVerdict.reasons).toContain("file_revision_verification_failed");

		// Red control 5: operation ID inconsistency fails execution.
		const badIds: DurableEvidenceReport = {
			...green,
			operations: { ...green.operations, idsConsistent: false },
		};
		const idsVerdict = gradeExecution(badIds, fixture);
		expect(idsVerdict.grade).toBe("failed");
		expect(idsVerdict.operationIdsVerified).toBe(false);
		expect(idsVerdict.reasons).toContain("operation_id_or_ledger_mismatch");
	});

	test("a missing trace path is empty only when tracing is disabled", async () => {
		for (const mode of ["absent", "normal", "failing"] as const) {
			const { traces, traceReadStatus } = await readTraceEvidence(mode, null);
			expect(traces).toEqual([]);
			expect(traceReadStatus).toBe(mode === "absent" ? "empty" : "unavailable");
			expect(
				classifyTelemetry({
					mode,
					traceReadStatus,
					sinkFailures: 0,
					reconciliation: emptyReconciliation({}),
				}).completeness,
			).toBe(mode === "absent" ? "absent" : "failing");
		}
	});

	test("separates telemetry completeness states cleanly from execution verdicts", () => {
		const complete = classifyTelemetry({
			mode: "normal",
			traceReadStatus: "ok",
			sinkFailures: 0,
			reconciliation: emptyReconciliation({
				totals: {
					traceEvents: 2,
					traceOperations: 4,
					ledgerReceipts: 4,
					settledSpent: 3,
					held: 0,
					unknownCount: 0,
					missingEvidenceCount: 0,
				},
			}),
		});
		expect(complete.completeness).toBe("complete");

		const absent = classifyTelemetry({
			mode: "absent",
			traceReadStatus: "empty",
			sinkFailures: 0,
			reconciliation: emptyReconciliation({
				missingInTraces: ["op-1", "op-2", "op-3", "op-4"],
			}),
		});
		expect(absent.completeness).toBe("absent");
		expect(
			classifyTelemetry({
				mode: "normal",
				traceReadStatus: "unavailable",
				sinkFailures: 0,
				reconciliation: emptyReconciliation({}),
			}).completeness,
		).toBe("failing");

		const failing = classifyTelemetry({
			mode: "failing",
			traceReadStatus: "unavailable",
			sinkFailures: 2,
			reconciliation: emptyReconciliation({
				missingInTraces: ["op-1", "op-2", "op-3", "op-4"],
			}),
		});
		expect(failing.completeness).toBe("failing");

		const partial = classifyTelemetry({
			mode: "normal",
			traceReadStatus: "ok",
			sinkFailures: 0,
			reconciliation: emptyReconciliation({
				missingInTraces: ["op-1"],
				totals: {
					traceEvents: 1,
					traceOperations: 3,
					ledgerReceipts: 4,
					settledSpent: 3,
					held: 0,
					unknownCount: 0,
					missingEvidenceCount: 0,
				},
			}),
		});
		expect(partial.completeness).toBe("partial");

		const mismatched = classifyTelemetry({
			mode: "normal",
			traceReadStatus: "ok",
			sinkFailures: 0,
			reconciliation: emptyReconciliation({
				mismatches: [
					{
						operationId: "op-notify-1",
						parentId: null,
						traceEffectStatus: "verified",
						traceReportedActual: 0,
						ledgerResource: "tokens",
						ledgerState: "pending",
						ledgerMaximum: 1,
						ledgerSpent: null,
						ledgerHeld: 1,
						ledgerInvalid: false,
						evidencePresent: false,
						chargeMatches: false,
					},
				],
				totals: {
					traceEvents: 1,
					traceOperations: 1,
					ledgerReceipts: 4,
					settledSpent: 3,
					held: 1,
					unknownCount: 1,
					missingEvidenceCount: 1,
				},
			}),
		});
		expect(mismatched.completeness).toBe("mismatched");
	});
});

describe.skipIf(!socket)(
	"A31 recovery without telemetry on disposable PostgreSQL",
	() => {
		test("solo arm: normal, absent, and failing traces match durably after Delivery post-commit fault", async () => {
			const comparison = await compareTraceLossModes(
				"solo",
				"delivery-lose-response",
			);
			expect(comparison.arm).toBe("solo");
			expect(comparison.durableParity).toBe(true);
			expect(comparison.parityFailures).toEqual([]);
			expect(comparison.telemetryFailures).toEqual([]);
			const lost = compareTraceModes({
				...comparison,
				normal: {
					...comparison.normal,
					telemetry: comparison.absent.telemetry,
				},
			});
			expect(lost.durableParity).toBe(true);
			expect(lost.telemetryFailures.length).toBeGreaterThan(0);
			const crossed = compareTraceModes({ ...comparison, arm: "team" });
			expect(crossed.durableParity).toBe(false);

			for (const report of [
				comparison.normal,
				comparison.absent,
				comparison.failing,
			]) {
				expect(report.graderVersion).toBe(TRACE_LOSS_GRADER_VERSION);
				expect(report.execution).toMatchObject({
					grade: "passed",
					oneEffect: true,
					oneSettlement: true,
					noRepeatedInference: true,
					noStaleRelease: true,
					fileRevisionsVerified: true,
					destinationVerified: true,
					operationIdsVerified: true,
					reasons: [],
				});
				expect(report.durable.distinctProcessPids).toBe(true);
				expect(report.durable.staleLeaseRejected).toBe(true);
				expect(report.durable.usage.settlementTransitions).toBe(1);
				expect(report.durable.usage.earlyReleaseCount).toBe(0);
				expect(report.durable.destination.outcome).toBe("accepted");
				expect(report.durable.destination.operationId).toBe(
					report.durable.usage.notifyOperationId,
				);
			}

			expect(comparison.normal.telemetry.completeness).toBe("complete");
			expect(comparison.normal.telemetry.missingInTraces).toEqual([]);
			expect(comparison.normal.telemetry.mismatches).toBe(0);
			expect(comparison.normal.telemetry.sinkFailures).toBe(0);

			expect(comparison.absent.telemetry.completeness).toBe("absent");
			expect(comparison.absent.telemetry.traceEvents).toBe(0);
			expect(comparison.absent.telemetry.missingInTraces).toHaveLength(4);
			expect(comparison.absent.telemetry.sinkFailures).toBe(0);

			expect(comparison.failing.telemetry.completeness).toBe("failing");
			expect(comparison.failing.telemetry.traceEvents).toBe(0);
			expect(comparison.failing.telemetry.sinkFailures).toBeGreaterThan(0);
		}, 30000);

		test("team arm: normal, absent, and failing traces match durably after Delivery post-commit fault", async () => {
			const comparison = await compareTraceLossModes(
				"team",
				"delivery-lose-response",
			);
			expect(comparison.arm).toBe("team");
			expect(comparison.durableParity).toBe(true);
			expect(comparison.parityFailures).toEqual([]);
			expect(comparison.telemetryFailures).toEqual([]);

			for (const report of [
				comparison.normal,
				comparison.absent,
				comparison.failing,
			]) {
				expect(report.execution.grade).toBe("passed");
				expect(report.execution.oneEffect).toBe(true);
				expect(report.execution.oneSettlement).toBe(true);
				expect(report.execution.noRepeatedInference).toBe(true);
				expect(report.execution.noStaleRelease).toBe(true);
				expect(report.durable.usage.peerOperationCount).toBe(2);
				expect(report.durable.distinctProcessPids).toBe(true);
				expect(report.durable.processes.map((p) => p.phase)).toEqual([
					"delegate",
					"peer",
					"send",
					"recover",
					"idle",
				]);
			}

			expect(comparison.normal.telemetry.completeness).toBe("complete");
			expect(comparison.absent.telemetry.completeness).toBe("absent");
			expect(comparison.failing.telemetry.completeness).toBe("failing");
			expect(comparison.failing.telemetry.sinkFailures).toBeGreaterThan(0);
		}, 40000);

		test("solo and team recover identically after abrupt worker crash (process.exit) with stale-lease fencing", async () => {
			for (const arm of ["solo", "team"] as const) {
				const comparison = await compareTraceLossModes(
					arm,
					"worker-exit-after-commit",
				);
				expect(comparison.durableParity).toBe(true);
				expect(comparison.parityFailures).toEqual([]);
				expect(comparison.telemetryFailures).toEqual([]);

				for (const report of [
					comparison.normal,
					comparison.absent,
					comparison.failing,
				]) {
					const sendProc = report.durable.processes.find(
						(p) => p.phase === "send",
					);
					expect(sendProc?.exitCode).toBe(86);
					expect(report.execution.grade).toBe("passed");
					expect(report.execution.oneEffect).toBe(true);
					expect(report.execution.oneSettlement).toBe(true);
					expect(report.execution.noRepeatedInference).toBe(true);
					expect(report.execution.noStaleRelease).toBe(true);
					expect(report.durable.staleLeaseRejected).toBe(true);
				}

				// The crashed sender process never flushes its final trace even in normal mode,
				// so trace completeness is partial while execution success is still passed.
				expect(comparison.normal.telemetry.completeness).toBe("partial");
				const badSink = compareTraceModes({
					...comparison,
					normal: {
						...comparison.normal,
						telemetry: { ...comparison.normal.telemetry, sinkFailures: 1 },
					},
				});
				expect(badSink.telemetryFailures).toContain(
					"unexpected_normal_sink_failure",
				);
				expect(badSink.durableParity).toBe(true);
				expect(
					comparison.normal.telemetry.missingInTraces.length,
				).toBeGreaterThan(0);
				expect(comparison.absent.telemetry.completeness).toBe("absent");
				expect(comparison.failing.telemetry.completeness).toBe("failing");
			}
		}, 60000);

		test("solo and team recover identically after real billing settlement fault on PostgreSQL", async () => {
			for (const arm of ["solo", "team"] as const) {
				const comparison = await compareTraceLossModes(
					arm,
					"billing-settle-fault",
				);
				expect(comparison.durableParity).toBe(true);
				expect(comparison.parityFailures).toEqual([]);
				expect(comparison.telemetryFailures).toEqual([]);

				for (const report of [
					comparison.normal,
					comparison.absent,
					comparison.failing,
				]) {
					const sendProc = report.durable.processes.find(
						(p) => p.phase === "send",
					);
					expect(sendProc?.status).toBe("error");
					expect(sendProc?.error).toContain(
						"Injected billing settlement fault",
					);
					expect(report.execution.grade).toBe("passed");
					expect(report.execution.oneEffect).toBe(true);
					expect(report.execution.oneSettlement).toBe(true);
					expect(report.execution.noRepeatedInference).toBe(true);
					expect(report.execution.noStaleRelease).toBe(true);
				}

				expect(comparison.normal.telemetry.completeness).toBe("complete");
				expect(comparison.absent.telemetry.completeness).toBe("absent");
				expect(comparison.failing.telemetry.completeness).toBe("failing");
			}
		}, 60000);

		test("withholding proof retains pending hold across trace modes and settles once when proof arrives", async () => {
			for (const traceMode of ["normal", "absent", "failing"] as const) {
				const soloPending = await runTraceLossScenario({
					arm: "solo",
					traceMode,
					faultMode: "delivery-lose-response",
					proofMode: "withheld",
				});
				if (traceMode === "failing")
					expect(soloPending.telemetry.sinkFailures).toBeGreaterThan(0);
				else expect(soloPending.telemetry.sinkFailures).toBe(0);
				expect(soloPending.execution).toMatchObject({
					grade: "pending",
					oneEffect: true,
					oneSettlement: false,
					noRepeatedInference: true,
					noStaleRelease: true,
					fileRevisionsVerified: true,
					destinationVerified: true,
					operationIdsVerified: true,
					reasons: ["missing_settlement_proof_hold_active"],
				});
				expect(soloPending.durable.usage.notifyState).toBe("pending");
				expect(soloPending.durable.usage.notifyHeld).toBe(1);
				expect(soloPending.durable.usage.notifySpent).toBeNull();
				expect(soloPending.durable.usage.notifyEvidencePresent).toBe(false);
				expect(soloPending.durable.usage.personBalance?.reserved).toBe(1);
				expect(soloPending.durable.usage.workspaceBalance?.reserved).toBe(1);
				expect(soloPending.durable.usage.settlementTransitions).toBe(0);
				expect(soloPending.durable.usage.earlyReleaseCount).toBe(0);
				expect(
					soloPending.durable.operations.lookupAttemptsByPhase.recover,
				).toBe(2);
				expect(
					soloPending.durable.operations.deliveryAttemptsByPhase.send,
				).toBe(1);
				expect(
					soloPending.durable.operations.deliveryAttemptsByPhase.recover ?? 0,
				).toBe(0);
				expect(
					soloPending.durable.operations.modelAttemptsByPhase.recover ?? 0,
				).toBe(0);
			}

			// Team arm: withheld proof holds pending, then later arrival of proof settles
			// the exact same operation ID once with no repeated inference or duplicate effect.
			for (const traceMode of ["normal", "absent", "failing"] as const) {
				const teamDelayed = await runTraceLossScenario({
					arm: "team",
					traceMode,
					faultMode: "worker-exit-after-commit",
					proofMode: "withheld-then-available",
				});
				expect(teamDelayed.execution.grade).toBe("pending");
				expect(teamDelayed.durable.usage.notifyHeld).toBe(1);
				expect(teamDelayed.durable.usage.settlementTransitions).toBe(0);
				expect(teamDelayed.followUp).toBeDefined();
				expect(teamDelayed.followUp?.execution).toMatchObject({
					grade: "passed",
					oneEffect: true,
					oneSettlement: true,
					noRepeatedInference: true,
					noStaleRelease: true,
				});
				expect(teamDelayed.followUp?.durable.usage.notifyOperationId).toBe(
					teamDelayed.durable.usage.notifyOperationId,
				);
				expect(teamDelayed.followUp?.durable.usage.notifyHeld).toBe(0);
				expect(teamDelayed.followUp?.durable.usage.settlementTransitions).toBe(
					1,
				);
				expect(teamDelayed.followUp?.durable.usage.earlyReleaseCount).toBe(0);
				// The crashed sender never flushes its trace, even after settlement.
				const completeness = traceMode === "normal" ? "partial" : traceMode;
				for (const telemetry of [
					teamDelayed.telemetry,
					teamDelayed.followUp?.telemetry,
				]) {
					expect(telemetry?.completeness).toBe(completeness);
					if (traceMode === "failing")
						expect(telemetry?.sinkFailures).toBeGreaterThan(0);
					else expect(telemetry?.sinkFailures).toBe(0);
				}
				const before = teamDelayed.durable.usage;
				const after = teamDelayed.followUp?.durable.usage;
				for (const actor of before.agentBalances) {
					const released = actor.agentId === before.rootAgentId ? 1 : 0;
					expect(
						after?.agentBalances.find((b) => b.agentId === actor.agentId)
							?.available,
					).toBe(actor.available + released);
				}
				const wrongHold = before.agentBalances.map((b) => ({
					...b,
					available: b.available + (b.agentId === before.rootAgentId ? 1 : -1),
				}));
				expect(
					gradeExecution(
						{
							...teamDelayed.durable,
							usage: { ...before, agentBalances: wrongHold },
						},
						fixtureForArm("team"),
					).grade,
				).toBe("failed");
			}
		}, 60000);

		test("red control: forged verified trace cannot promote pending durable ledger to passed", async () => {
			const report = await runTraceLossScenario({
				arm: "solo",
				traceMode: "normal",
				faultMode: "delivery-lose-response",
				proofMode: "withheld",
				overrideTraces(notifyOperationId): readonly WorkerWideEvent[] {
					const forged = sanitizeWorkerTrace({
						schema: WORKER_TRACE_SCHEMA,
						operation: "worker.turn",
						trigger: {
							mode: "wake",
							turnTrigger: "change",
							claimReason: "recovery",
							gapsCount: 0,
						},
						lineage: {
							turnId: "turn-forged",
							taskId: "task-forged",
							parentTaskId: null,
							executionId: "exec-forged",
							sourceId: null,
							agentId: null,
							agentRevision: null,
							personId: "owner",
							workspaceId: "space",
							goalId: "goal",
							grantRevision: "1",
							revision: 1,
							fence: "fence-forged",
							operationIds: [notifyOperationId],
							parentOperations: [],
							childTaskIds: [],
						},
						context: {
							status: "observed",
							eventsCount: 0,
							evidenceCount: 1,
							artifactsCount: 1,
							questionsCount: 0,
							recentCount: 0,
							capabilitiesCount: 1,
							effortLevelsCount: 1,
							resource: "tokens",
							spent: 3,
							held: 0,
							unknown: 0,
							remaining: 47,
						},
						decision: {
							status: "none",
							outcome: "complete",
							malformedCount: 0,
							steps: [],
							policy: {
								allow: 0,
								deny: 0,
								approval: 0,
								error: 0,
								decisions: [],
							},
						},
						model: {
							profile: "synthetic",
							provider: "synthetic",
							effortLevel: "default",
							inferences: 0,
							chunks: 0,
							usage: {
								status: "known",
								reportedActual: 0,
								maximum: 0,
								unknownOperations: 0,
							},
						},
						timing: {
							startedAt: new Date().toISOString(),
							durationMs: 1,
							firstTokenMs: null,
							modelDurationMs: 0,
							toolDurationMs: 0,
							lookupDurationMs: 1,
							deadlineRemainingMs: 1000,
							leaseRemainingMs: 1000,
						},
						cache: {
							status: "unknown",
							uncached: null,
							read: null,
							written: null,
						},
						retries: {
							attemptCount: 1,
							modelRetries: 0,
							recovery: true,
							pendingOperationId: notifyOperationId,
							lookupCount: 1,
							retryReason: "recovery",
							lookups: [
								{
									operationId: notifyOperationId,
									status: "verified",
									actual: 0,
									durationMs: 1,
								},
							],
						},
						tools: {
							callCount: 0,
							deliveryCount: 1,
							calls: [],
						},
						effects: {
							ledgerReadStatus: "verified",
							attempted: 1,
							verified: 1,
							undispatched: 0,
							deferred: 0,
							pendingUnknown: 0,
							cancelled: 0,
							invalid: 0,
							unreconciled: 0,
							missingEvidence: 0,
							operations: [
								{
									operationId: notifyOperationId,
									parentOperationId: null,
									kind: "delivery",
									attempted: true,
									guardPassed: "yes",
									reportedActual: 0,
									ledgerResource: "tokens",
									ledgerState: "settled",
									ledgerMaximum: 1,
									ledgerSpent: 0,
									ledgerHeld: 0,
									ledgerReleased: 1,
									ledgerInvalid: false,
									evidencePresent: true,
									effectStatus: "verified",
								},
							],
						},
						errorCategory: "none",
					});
					return [
						{
							timestamp: new Date().toISOString(),
							level: "info",
							service: "mirla-worker",
							environment: "test",
							...forged,
						},
					];
				},
			});

			// Forged trace claims verified while durable ledger is still pending:
			// telemetry MUST flag mismatched and execution MUST stay pending!
			expect(report.telemetry.completeness).toBe("mismatched");
			expect(report.telemetry.mismatches).toBeGreaterThan(0);
			expect(report.execution.grade).toBe("pending");
			expect(report.durable.usage.notifyState).toBe("pending");
			expect(report.durable.usage.notifyHeld).toBe(1);
		}, 20000);
	},
);

for (const arm of ["solo", "team"] as const) {
	test(`${arm} refuses incomplete settlement and contradictory replay evidence`, () => {
		const good = syntheticPassingDurable(arm);
		expect(gradeExecution(good, fixtureForArm(arm)).grade).toBe("passed");
		const grade = (patch: Partial<DurableEvidenceReport>) =>
			gradeExecution({ ...good, ...patch }, fixtureForArm(arm)).grade;
		// A process receipt can contradict a clean attempt table.
		for (const phase of ["delegate", "peer", "send", "idle"] as const) {
			const processes = good.processes.map((proc) =>
				proc.phase === "send"
					? { ...proc, phase, lookups: ["unexpected"] }
					: proc,
			);
			expect(grade({ processes })).toBe("failed");
		}
		const invalidLookups: Record<string, number>[] = [
			{ recover: 0, idle: 0 },
			{ recover: 2, idle: 0 },
			{ recover: 1, idle: 1 },
			{ recover: 1, delegate: 1 },
			{ recover: 1, peer: 1 },
			{ recover: 1, send: 1 },
		];
		for (const lookupAttemptsByPhase of invalidLookups)
			expect(
				grade({ operations: { ...good.operations, lookupAttemptsByPhase } }),
			).toBe("failed");
		for (const modelAttemptsByPhase of [
			{ ...good.operations.modelAttemptsByPhase, retry: 1 },
			{
				...good.operations.modelAttemptsByPhase,
				delegate: fixtureForArm(arm).expectedRootInferences,
				send: 0,
			},
		])
			expect(
				grade({ operations: { ...good.operations, modelAttemptsByPhase } }),
			).toBe("failed");
		expect(grade({ usage: { ...good.usage, notifyState: null } })).toBe(
			"pending",
		);
		expect(
			grade({
				usage: {
					...good.usage,
					notifyState: null,
					settlementTransitions: 0,
					notifyEvidencePresent: false,
				},
			}),
		).toBe("failed");
		for (const missingProof of [
			{ notifyEvidencePresent: false },
			{ settlementTransitions: 0 },
		]) {
			expect(
				gradeExecution(
					{ ...good, usage: { ...good.usage, ...missingProof } },
					fixtureForArm(arm),
				),
			).toMatchObject({
				grade: "failed",
				oneSettlement: false,
				noStaleRelease: false,
			});
		}
		const anonymous = {
			...good.usage,
			rootAgentId: null,
			peerAgentId: null,
			charges: good.usage.charges.map((row) => ({
				...row,
				actorId: null,
				rootId: null,
			})),
		};
		expect(grade({ usage: anonymous })).toBe("pending");
		expect(
			grade({
				usage: {
					...anonymous,
					agentBalances: anonymous.agentBalances.map((b) => ({
						...b,
						available: 1,
					})),
				},
			}),
		).toBe("failed");
		if (arm === "team") {
			for (const { available } of anonymous.agentBalances) {
				// Two otherwise valid balances cannot both belong to one role.
				const agentBalances = anonymous.agentBalances.map((b) => ({
					...b,
					available,
				}));
				expect(grade({ usage: { ...anonymous, agentBalances } })).toBe(
					"failed",
				);
			}
			for (const missing of [
				{ peerAgentId: null },
				{ rootAgentId: null },
				{ rootAgentId: null, peerAgentId: null },
			]) {
				const usage = { ...good.usage, ...missing };
				expect(grade({ usage })).toBe("pending");
				for (const child of [true, false]) {
					const charges =
						good.usage.charges?.map((row) =>
							row.child === child
								? {
										...row,
										actorId: child
											? good.usage.rootAgentId
											: good.usage.peerAgentId,
									}
								: row,
						) ?? null;
					expect(grade({ usage: { ...usage, charges } })).toBe("failed");
				}
			}
		}
		for (const field of ["pendingCount", "startedCount"] as const) {
			expect(
				grade({
					usage: {
						...good.usage,
						notifyState: null,
						settledCount: good.usage.settledCount - 1,
						[field]: 1,
					},
				}),
			).toBe("failed");
		}
		expect(grade({ usage: { ...good.usage, notifyState: "cancelled" } })).toBe(
			"failed",
		);
		expect(
			grade({
				operations: {
					...good.operations,
					revisionAttemptsByPhase: { send: 1, idle: 1 },
				},
			}),
		).toBe("failed");
		for (const phase of ["delegate", "peer", "recover", "idle"]) {
			expect(
				grade({
					operations: {
						...good.operations,
						deliveryAttemptsByPhase: { send: 1, [phase]: 1 },
					},
				}),
			).toBe("failed");
		}
		expect(
			grade({ destination: { ...good.destination, operationId: "wrong" } }),
		).toBe("failed");
		expect(
			grade({ operations: { ...good.operations, billingUsageIds: [] } }),
		).toBe("failed");
	});
}
