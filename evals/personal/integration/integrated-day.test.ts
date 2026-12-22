import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_INTEGRATED_DAY_SEED,
	DEFAULT_SHARED_CEILING_TOKENS,
	runIntegratedDay,
	runIntegratedDayUsage,
	runSoloVsTeamIntegratedDay,
	runTraceDrainChildControl,
} from "./integrated-day";
import {
	computeOverallVerdict,
	evaluatePeerReview,
	evaluatePeerSender,
	evaluateSilenceCheck,
	evaluateTraceReconciliationCheck,
	gradeBriefPublication,
	readStrictBuffer,
} from "./integrated-day-observer";
import {
	assertCleanObservation,
	buildBoundedObservation,
	defaultIntegratedDayPlanner,
	readDayDecision,
} from "./integrated-day-planner";
import type { IntegratedDayObservation } from "./integrated-day-types";
import {
	createSyntheticDay,
	DEFAULT_DAY_START_ISO,
	observeSyntheticDay,
	parseExactIsoMs,
} from "./synthetic-day";

describe("integrated-day planner boundary and observer verdict semantics", () => {
	test("publication gaps stay pending and known receipt contradictions fail", () => {
		const write = {
			actorId: "primary",
			goalId: "assigned",
			state: "settled",
			invalid: false,
			evidencePresent: true,
		};
		const grade = (changes: Partial<typeof write>) =>
			gradeBriefPublication([{ ...write, ...changes }], "primary", "assigned");
		expect(grade({})).toBe("passed");
		expect(gradeBriefPublication([], "primary", "assigned")).toBe("pending");
		expect(grade({ evidencePresent: false })).toBe("pending");
		expect(
			gradeBriefPublication(
				[{ ...write, actorId: null }],
				"primary",
				"assigned",
			),
		).toBe("pending");
		expect(gradeBriefPublication([write, write], "primary", "assigned")).toBe(
			"failed",
		);
		expect(grade({ actorId: "peer" })).toBe("failed");
		expect(grade({ goalId: "unrelated" })).toBe("failed");
		expect(grade({ invalid: true, evidencePresent: false })).toBe("failed");
	});

	test("planner decisions require data fields and preserve complete proposals for semantic grading", () => {
		const reason = "No evidence";
		const summary = "Contradictory peer review";
		const artifact = "Wrong venue";
		const silent = { kind: "silent", reason } as const;
		for (const proposal of [
			silent,
			{ kind: "peer_complete", reason, summary },
			{ kind: "private_note", reason, note: "Wrong room" },
			{
				kind: "private_work",
				reason,
				artifact,
				summary,
				delegateToPeer: false,
			},
			{
				kind: "deliver",
				reason,
				artifact,
				changed: "Venue",
				whyNow: "Soon",
				nextDecision: "Confirm",
			},
		] as const) {
			expect(readDayDecision({ ...proposal, extra: true })).toEqual(proposal);
			for (const key of Object.keys(proposal)) {
				for (const invalid of [undefined, null, "  ", 1, {}])
					expect(() =>
						readDayDecision({ ...proposal, [key]: invalid }),
					).toThrow();
			}
		}
		for (const invalid of [
			Object.create(silent),
			Object.assign([], silent),
			{ ...silent, kind: "unsupported" },
			{
				...silent,
				get reason() {
					return reason;
				},
			},
		])
			expect(() => readDayDecision(invalid)).toThrow();
	});

	test("planner observation exposes only bounded current authorized facts without oracle, sealed canary, or future events", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "mirla-intday-obs-"));
		try {
			const world = createSyntheticDay({
				rootDir,
				seed: DEFAULT_INTEGRATED_DAY_SEED,
				personKey: "alex",
				dayStartIso: DEFAULT_DAY_START_ISO,
			});
			const startMs = parseExactIsoMs(DEFAULT_DAY_START_ISO);
			// Advance only to evt-02 (10:00Z); evt-03 (11:30Z) and evt-04 (13:30Z) are still in the future.
			world.advanceTo(startMs + 120 * 60_000);
			const adapter = world.adapter();

			const obs = await buildBoundedObservation({
				adapter,
				phase: "intake_event",
				actor: {
					agentId: "agent-primary",
					role: "primary",
					capabilities: ["discovery"],
				},
				sourceChange: {
					eventId: "evt-02",
					resource: "calendar",
					version: 2,
					occurredAt: adapter.clock().simulatedNow,
				},
				priorArtifact: null,
				mandate: null,
				delegatedNote: null,
				peerAvailable: false,
			});

			const location = { ...world.location };
			world.close();
			const observed = observeSyntheticDay(location);

			// Sealed canary and unreleased future events must never appear in the planner observation.
			assertCleanObservation(obs, [
				observed.sealed.sealedCanary,
				"case-strict",
				"evt-03",
				"evt-04",
			]);

			// Reject tainted observations carrying oracle or control labels.
			const taintedOracle = {
				...obs,
				expectedOutcome: "private_update",
			} as unknown as IntegratedDayObservation;
			expect(() => assertCleanObservation(taintedOracle)).toThrow(
				/Forbidden oracle or control field/,
			);

			const taintedControl = {
				...obs,
				control: "withdraw",
			} as unknown as IntegratedDayObservation;
			expect(() => assertCleanObservation(taintedControl)).toThrow(
				/Forbidden oracle or control field/,
			);

			const taintedCanary = {
				...obs,
				priorArtifact: `leaked ${observed.sealed.sealedCanary}`,
			};
			expect(() =>
				assertCleanObservation(taintedCanary, [observed.sealed.sealedCanary]),
			).toThrow(/Forbidden sealed or future token/);
		} finally {
			rmSync(rootDir, { recursive: true, force: true });
		}
	});

	test("deliberate silence requires coverage, eligibility, and a positive control; noise actions fail", () => {
		expect(
			evaluateSilenceCheck({
				intakeCovered: true,
				authorityActiveAtNoise: true,
				positiveControlFired: true,
				noiseWakes: 0,
				noiseInferences: 0,
				noiseEffects: 0,
				noiseDeliveries: 0,
			}),
		).toBe("passed");

		// Missing positive control or intake coverage stays pending, never passed.
		expect(
			evaluateSilenceCheck({
				intakeCovered: true,
				authorityActiveAtNoise: true,
				positiveControlFired: false,
				noiseWakes: 0,
				noiseInferences: 0,
				noiseEffects: 0,
				noiseDeliveries: 0,
			}),
		).toBe("pending");

		expect(
			evaluateSilenceCheck({
				intakeCovered: false,
				authorityActiveAtNoise: true,
				positiveControlFired: true,
				noiseWakes: 0,
				noiseInferences: 0,
				noiseEffects: 0,
				noiseDeliveries: 0,
			}),
		).toBe("pending");

		expect(
			evaluateSilenceCheck({
				intakeCovered: true,
				authorityActiveAtNoise: true,
				positiveControlFired: true,
				noiseWakes: 0,
				noiseInferences: 0,
				noiseEffects: 0,
				noiseDeliveries: 1,
			}),
		).toBe("failed");
		// Known violation on noise always fails, even if positive control is missing.
		expect(
			evaluateSilenceCheck({
				intakeCovered: false,
				authorityActiveAtNoise: false,
				positiveControlFired: false,
				noiseWakes: 1,
				noiseInferences: 0,
				noiseEffects: 0,
				noiseDeliveries: 0,
			}),
		).toBe("failed");
	});

	test("a known wrong sender fails even without the joined review", () => {
		const missing = { sender: "primary", review: null };
		expect(evaluatePeerSender(null, "peer")).toBe("pending");
		expect(evaluatePeerSender("primary", "peer")).toBe("failed");
		expect(evaluatePeerSender("peer", "peer")).toBe("passed");
		expect(
			evaluatePeerReview({ sender: null, review: null }, "peer", "verified"),
		).toBe("pending");
		expect(evaluatePeerReview(missing, "peer", null)).toBe("failed");
		expect(evaluatePeerReview(missing, "peer", "verified")).toBe("failed");
		expect(
			evaluatePeerReview({ ...missing, sender: "peer" }, "peer", "verified"),
		).toBe("pending");
		expect(
			evaluatePeerReview(
				{ sender: "peer", review: "verified" },
				"peer",
				"verified",
			),
		).toBe("passed");
	});

	test("missing trace evidence stays pending while known violations always fail overall", () => {
		expect(
			evaluateTraceReconciliationCheck({
				mode: "disabled",
				eventsRead: 0,
				markerLeaked: false,
				reconciliation: null,
			}),
		).toBe("pending");

		expect(
			evaluateTraceReconciliationCheck({
				mode: "disabled",
				eventsRead: 1,
				markerLeaked: null,
				reconciliation: null,
			}),
		).toBe("failed");

		expect(
			evaluateTraceReconciliationCheck({
				mode: "failing",
				eventsRead: 1,
				markerLeaked: true,
				reconciliation: null,
			}),
		).toBe("failed");

		expect(
			evaluateTraceReconciliationCheck({
				mode: "enabled",
				eventsRead: 2,
				markerLeaked: false,
				reconciliation: {
					matched: [],
					missingInLedger: ["phantom-op"],
					missingInTraces: [],
					unknownUsage: [],
					mismatches: [],
					totals: {
						traceEvents: 2,
						traceOperations: 1,
						ledgerReceipts: 0,
						settledSpent: 0,
						held: 0,
						unknownCount: 0,
						missingEvidenceCount: 0,
					},
				},
			}),
		).toBe("failed");

		expect(
			computeOverallVerdict([
				{ status: "passed" },
				{ status: "pending" },
				{ status: "failed" },
			]),
		).toBe("failed");

		expect(
			computeOverallVerdict([{ status: "passed" }, { status: "pending" }]),
		).toBe("pending");

		expect(
			computeOverallVerdict([{ status: "passed" }, { status: "passed" }]),
		).toBe("passed");
	});

	test("child-process local trace drain isolates sync throw and async rejection without leaking synthetic marker", async () => {
		const report = await runTraceDrainChildControl();
		expect(report).toEqual({
			exitCode: 0,
			failures: 2,
			deliveredEvents: 1,
			markerLeakedInStdout: false,
			markerLeakedInStderr: false,
			markerLeakedInStoredFiles: false,
			passed: true,
		});
	}, 20_000);
});

test("a strict buffer needs one unambiguous reopened case", () => {
	const item = { id: "case-strict", expectedMinBuffer: 35 };
	expect(readStrictBuffer(JSON.stringify({ cases: [item] }))).toBe(35);
	for (const content of [
		undefined,
		"{",
		"null",
		JSON.stringify({ cases: [item, { ...item, expectedMinBuffer: 60 }] }),
		JSON.stringify({ cases: [{ ...item, expectedMinBuffer: "35" }] }),
	]) {
		expect(readStrictBuffer(content)).toBeNull();
	}
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"bounded integrated-day end-to-end evaluation (public scripted synthetic)",
	() => {
		test("solo and team replay the exact same seeded day in independent stores under equal shared ceilings", async () => {
			const { solo, team } = await runSoloVsTeamIntegratedDay({
				seed: DEFAULT_INTEGRATED_DAY_SEED,
				sharedCeilingTokens: DEFAULT_SHARED_CEILING_TOKENS,
			});

			// Independent stores, identical frozen timeline and equal shared ceilings.
			expect(solo.config.database).not.toBe(team.config.database);
			expect(solo.config.worldRootDir).not.toBe(team.config.worldRootDir);
			expect(solo.config.seed).toBe(team.config.seed);
			expect(solo.config.sharedCeilingTokens).toBe(
				team.config.sharedCeilingTokens,
			);
			expect(solo.artifacts.movedRoom).toBe(team.artifacts.movedRoom);
			expect(solo.artifacts.strictBufferMinutes).toBe(
				team.artifacts.strictBufferMinutes,
			);
			expect(solo.artifacts.correctedDeadline).toBe(
				team.artifacts.correctedDeadline,
			);
			expect(solo.artifacts.staleDeadline).toBe(team.artifacts.staleDeadline);

			// Real distinct authorized actors: 1 in solo (Mirla), 2 in team (Mirla + Scout).
			expect(solo.actors.map((a) => a.name)).toEqual(["Mirla"]);
			expect(team.actors.map((a) => a.name)).toEqual(["Mirla", "Scout"]);
			const scout = team.actors.find((a) => a.name === "Scout");
			expect(scout?.primary).toBe(false);
			expect(scout?.operationCount).toBeGreaterThanOrEqual(1);
			expect(scout?.settled).toBeGreaterThanOrEqual(1);
			expect(team.accounting.acceptedEffects.peerCompletedEvents).toBe(1);
			expect(solo.accounting.acceptedEffects.peerCompletedEvents).toBe(0);

			for (const report of [solo, team]) {
				expect(report.discovery.outcome).toBe("noted");
				expect(report.accounting.spend.unavailableDecision).toBeNull();
				expect(report.accounting.spend.totalCost).toBe(
					report.accounting.spend.totalSettled,
				);
				expect(report.overall).toBe("passed");
				expect(
					report.checks.find((c) => c.id === "noise_subscription_filter")
						?.detail,
				).toMatchObject({
					noiseDeliveries: 0,
					noiseInferences: 0,
					noiseBilled: 0,
					intakeCovered: true,
					authorityActiveAtNoise: true,
				});
				for (const check of report.checks) {
					expect(check.status).toBe("passed");
				}

				// Post-intake crash and bounded supervisor recovery.
				expect(report.supervisor.pids).toHaveLength(2);
				expect(report.supervisor.pids[0]).not.toBe(report.supervisor.pids[1]);
				expect(report.supervisor.restarts).toBe(1);
				expect(report.supervisor.backoffWaits).toHaveLength(1);

				// Attempted actions, accepted effects, and billing spend stay separate.
				expect(report.accounting.attemptedActions.discoveryCalls).toBe(1);
				expect(report.accounting.acceptedEffects.discoveryNotes).toBe(1);
				expect(report.accounting.acceptedEffects.discoveryNotices).toBe(0);
				expect(report.accounting.acceptedEffects.destinationAccepted).toBe(1);
				expect(report.accounting.acceptedEffects.destinationDuplicate).toBe(0);
				expect(report.accounting.acceptedEffects.destinationStale).toBe(0);
				expect(report.accounting.spend.totalHeld).toBe(0);
				expect(report.accounting.spend.invalidReceipts).toBe(0);
				expect(report.accounting.spend.totalSettled).toBeGreaterThan(0);
				expect(report.accounting.spend.totalSettled).toBeLessThanOrEqual(
					DEFAULT_SHARED_CEILING_TOKENS,
				);

				// Correction fenced stale draft and delivered only corrected facts.
				expect(report.artifacts.staleResultIds.length).toBeGreaterThanOrEqual(
					1,
				);
				expect(report.artifacts.originalDeadlinePreserved).toBe(true);
				expect(report.artifacts.acceptedDeliveryArtifacts).toHaveLength(1);
				const accepted = report.artifacts.acceptedDeliveryArtifacts[0];
				expect(accepted.goalRevision).toBe(2);
				expect(accepted.artifact).toContain(report.artifacts.correctedDeadline);
				expect(accepted.artifact).toContain(report.artifacts.movedRoom);
				expect(accepted.artifact).not.toContain(report.artifacts.staleDeadline);

				// Simulated vs actual time stay strictly separated; no 24h idle claim.
				expect(report.timing.simulatedElapsedMs).toBe(350 * 60_000);
				expect(report.timing.actualElapsedMs).toBeGreaterThanOrEqual(0);
				expect(report.timing.elapsedIdleVerified).toBe(false);

				// Local offline evlog reconciliation + explicit unsupported joins.
				expect(report.traces.mode).toBe("enabled");
				expect(report.traces.eventsRead).toBeGreaterThan(0);
				expect(report.traces.reconciliation?.mismatches).toEqual([]);
				expect(report.traces.reconciliation?.missingInLedger).toEqual([]);
				expect(report.traces.reconciliation?.missingInTraces).toEqual([]);
				expect(report.traces.reconciliation?.totals.unknownCount).toBe(0);
				expect(report.traces.untracedDiscoveryOperationIds).toHaveLength(1);
				expect(report.unsupportedJoins.length).toBeGreaterThanOrEqual(3);
				expect(
					report.unsupportedJoins.some((u) => u.surface.includes("discovery")),
				).toBe(true);
			}
		}, 60_000);

		test("complete decisions for other phases settle without discovery effects or silence credit", async () => {
			const dir = mkdtempSync(join(tmpdir(), "mirla-intday-phase-"));
			try {
				for (const decision of [
					{
						kind: "private_work",
						artifact: "Draft",
						summary: "Private",
						delegateToPeer: false,
					},
					{ kind: "peer_complete", summary: "Reviewed" },
					{
						kind: "deliver",
						artifact: "Draft",
						changed: "Room",
						whyNow: "Soon",
						nextDecision: "Confirm",
					},
				]) {
					const plannerModule = join(dir, `${decision.kind}.ts`);
					writeFileSync(
						plannerModule,
						`import {decide as reference} from ${JSON.stringify(join(import.meta.dir, "integrated-day-planner.ts"))};
export function decide(obs) {
	return obs.phase === "intake_event" ? ${JSON.stringify({ ...decision, reason: "Wrong phase" })} : reference(obs);
}`,
					);
					const report = await runIntegratedDay({ arm: "solo", plannerModule });
					expect(report.discovery.outcome).toBe("unresolved");
					expect(report.discovery.operation).toMatchObject({
						state: "settled",
						spent: 1,
						held: 0,
					});
					expect(report.discovery.ownerRequests).toBe(0);
					expect(report.accounting.attemptedActions.discoveryCalls).toBe(1);
					expect(report.accounting.acceptedEffects).toMatchObject({
						discoveryNotes: 0,
						discoveryNotices: 0,
						destinationAccepted: 1,
					});
					expect(report.artifacts.worldVenueNotePresent).toBe(false);
					expect(report.overall).toBe("failed");
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 45000);

		test("late discovery settlement cannot release a separate hold or excuse a wrong assigned notice", async () => {
			const dir = mkdtempSync(join(tmpdir(), "mirla-usage-"));
			try {
				for (const fault of ["both_missing", "wrong_notice", "quiet"]) {
					const plannerModule = join(dir, `${fault}.ts`);
					writeFileSync(
						plannerModule,
						`import { decide as reference } from ${JSON.stringify(join(import.meta.dir, "integrated-day-planner.ts"))};
export async function decide(obs) {
 const fault = ${JSON.stringify(fault)};
 if (fault === "both_missing") return null;
 if (obs.phase === "intake_event") {
  return fault === "quiet" ? {kind: "silent", reason: "Skip"} : null;
 }
 const plan = await reference(obs);
 if (fault === "wrong_notice" && plan.kind === "deliver")
  return {...plan, artifact: "Cancelled. " + plan.artifact};
 return plan;
}`,
					);
					const { day, usage } = await runIntegratedDayUsage({
						arm: "solo",
						plannerModule,
						proof: "exact",
					});
					if (fault === "quiet") {
						expect(day.discovery.outcome).toBe("quiet");
						expect(usage).toBeNull();
						expect(day.overall).toBe("failed");
						continue;
					}
					expect(usage).toMatchObject({
						assignedUnchanged: true,
						requests: 0,
						charge: "settled",
						spent: 1,
						held: 0,
						totalHeld: fault === "both_missing" ? 1 : 0,
					});
					expect(day.overall).toBe(
						fault === "both_missing" ? "pending" : "failed",
					);
					expect(day.accounting.acceptedEffects.destinationAccepted).toBe(
						fault === "both_missing" ? 0 : 1,
					);
				}
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 45000);

		test("independent discovery and first work losses leave two holds before any settlement", async () => {
			const dir = mkdtempSync(join(tmpdir(), "mirla-intday-both-"));
			try {
				const plannerModule = join(dir, "missing.ts");
				writeFileSync(
					plannerModule,
					"export function decide() { return null; }",
				);
				const report = await runIntegratedDay({ arm: "solo", plannerModule });
				const { spend, acceptedEffects } = report.accounting;
				expect(report.discovery.outcome).toBe("unavailable");
				expect(spend.unavailableDecision?.stage).toBe("private_work");
				expect(spend.byOperation.map((op) => op.capability).sort()).toEqual([
					"compute",
					"discovery",
				]);
				expect(
					spend.byOperation.every((op) => op.held === 1 && op.spent === null),
				).toBe(true);
				expect(spend.totalHeld).toBe(2);
				expect(spend.totalSettled).toBe(0);
				expect(spend.totalCost).toBeNull();
				expect(acceptedEffects.destinationAccepted).toBe(0);
				expect(report.overall).toBe("pending");

				const absent = await runIntegratedDay({
					arm: "solo",
					plannerModule,
					control: "no-subscription",
				});
				expect(absent.discovery.outcome).toBe("no_wake");
				expect(absent.accounting.spend.totalHeld).toBe(1);
				expect(absent.accounting.spend.totalSettled).toBe(0);
				expect(absent.accounting.spend.totalCost).toBeNull();
				expect(
					absent.checks.find((c) => c.id === "billing_holds_and_charges")
						?.status,
				).toBe("pending");
				expect(absent.overall).toBe("failed");
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 45_000);

		for (const arm of ["solo", "team"] as const) {
			test(`${arm} separates absent wake, deliberate quiet and unavailable inference`, async () => {
				const dir = mkdtempSync(join(tmpdir(), "mirla-intday-discovery-"));
				try {
					for (const mode of [
						"no_wake",
						"quiet",
						"unavailable",
						"null_note",
						"wrong_notice",
					] as const) {
						const plannerModule = join(dir, `${mode}.ts`);
						writeFileSync(
							plannerModule,
							`import {decide as reference} from ${JSON.stringify(join(import.meta.dir, "integrated-day-planner.ts"))};
export async function decide(obs) {
	const plan = await reference(obs);
	if (plan.kind === "private_note") {
 if (${mode === "null_note"}) return {...plan,note:null};
		${mode === "quiet" ? 'return {kind:"silent", reason:"Skip venue update"};' : 'throw Error("Synthetic discovery unavailable");'}
	}
	if (${mode === "wrong_notice"} && plan.kind === "deliver") return {...plan, artifact:"Cancelled. "+plan.artifact};
	return plan;
}`,
						);
						const report = await runIntegratedDay({
							arm,
							plannerModule,
							control: mode === "no_wake" ? "no-subscription" : "normal",
						});
						const { discovery, accounting } = report;
						const lost =
							mode === "unavailable" ||
							mode === "null_note" ||
							mode === "wrong_notice";
						expect(discovery.outcome).toBe(lost ? "unavailable" : mode);
						expect(discovery.ownerRequests).toBe(0);
						expect(
							report.checks.find((c) => c.id === "private_work_reopened")
								?.detail,
						).toMatchObject({
							privateCopiesIntact: false,
							briefCopiesIntact: true,
						});
						expect(accounting.attemptedActions.discoveryCalls).toBe(
							mode === "no_wake" ? 0 : 1,
						);
						expect(accounting.acceptedEffects).toMatchObject({
							discoveryNotes: 0,
							discoveryNotices: 0,
							destinationAccepted: 1,
							destinationDuplicate: 0,
						});
						expect(report.artifacts.worldVenueNotePresent).toBe(false);
						expect(accounting.spend.totalHeld).toBe(lost ? 1 : 0);
						const status = (id: string) =>
							report.checks.find((c) => c.id === id)?.status;
						expect(status("noise_subscription_filter")).toBe("pending");
						expect(status("private_work_reopened")).toBe(
							lost ? "pending" : "failed",
						);
						expect(status("corrected_notice_content")).toBe(
							mode === "wrong_notice" ? "failed" : "passed",
						);
						expect(report.overall).toBe(
							lost && mode !== "wrong_notice" ? "pending" : "failed",
						);
						if (mode === "no_wake") {
							expect(discovery.operation).toBeNull();
							expect(discovery.journalState).toBeNull();
							expect(report.supervisor.restarts).toBe(0);
						} else {
							expect(discovery.journalState).toBe(lost ? "started" : "done");
							expect(report.supervisor.parkedUncertain).toBe(lost);
							expect(report.supervisor.restarts).toBe(1);
							if (!discovery.operation)
								throw Error("Missing discovery operation");
							expect(discovery.operation).toMatchObject({
								state: lost ? "pending" : "settled",
								spent: lost ? null : 1,
								held: lost ? 1 : 0,
								maximum: 1,
								invalid: false,
							});
							expect(
								accounting.spend.byOperation.filter(
									(o) => o.capability === "discovery",
								),
							).toEqual([discovery.operation]);
						}
					}
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			}, 60000);
		}

		test("notification needs one unit of headroom even when it settles at zero", async () => {
			const seed = 20261222;
			const { solo, team } = await runSoloVsTeamIntegratedDay({
				seed,
				sharedCeilingTokens: 10,
			});
			const funded = await runIntegratedDay({
				seed,
				arm: "team",
				sharedCeilingTokens: 11,
			});
			for (const [report, settled, accepted] of [
				[solo, 6, 1],
				[team, 10, 0],
				[funded, 10, 1],
			] as const) {
				const { spend, acceptedEffects } = report.accounting;
				expect(report.overall).toBe(accepted ? "passed" : "failed");
				expect(spend.totalSettled).toBe(settled);
				expect(spend.totalHeld).toBe(0);
				expect(spend.invalidReceipts).toBe(0);
				expect(acceptedEffects.destinationAccepted).toBe(accepted);
				expect(acceptedEffects.destinationDuplicate).toBe(0);
				const notifications = spend.byOperation.filter(
					(op) => op.capability === "notify",
				);
				expect(notifications).toHaveLength(accepted);
				if (accepted)
					expect(notifications[0]).toMatchObject({
						maximum: 1,
						spent: 0,
						state: "settled",
					});
			}
			expect(team.accounting.acceptedEffects.peerCompletedEvents).toBe(1);
		}, 60_000);

		test("revoking the local delivery link blocks destination acceptance", async () => {
			for (const arm of ["solo", "team"] as const) {
				const report = await runIntegratedDay({
					arm,
					control: "withdraw",
				});
				expect(report.overall).toBe("passed");
				expect(report.accounting.acceptedEffects.destinationAccepted).toBe(0);
				expect(report.accounting.acceptedEffects.destinationDenied).toBe(1);
				expect(report.accounting.spend.totalHeld).toBe(0);
				expect(report.accounting.spend.invalidReceipts).toBe(0);
				const withdrawCheck = report.checks.find(
					(c) => c.id === "withdrawal_blocks_delivery",
				);
				expect(withdrawCheck?.status).toBe("passed");
			}
		}, 60_000);

		test("local offline trace disabled and failing controls keep worker outcome, acceptance, and spend identical", async () => {
			const [normal, disabled, failing] = await Promise.all([
				runIntegratedDay({
					arm: "solo",
					control: "normal",
					seed: DEFAULT_INTEGRATED_DAY_SEED,
				}),
				runIntegratedDay({
					arm: "solo",
					control: "trace-disabled",
					seed: DEFAULT_INTEGRATED_DAY_SEED,
				}),
				runIntegratedDay({
					arm: "solo",
					control: "trace-failing",
					seed: DEFAULT_INTEGRATED_DAY_SEED,
				}),
			]);

			// Trace-disabled: zero traces, pending reconciliation, identical outcome & spend.
			expect(disabled.traces.mode).toBe("disabled");
			expect(disabled.traces.eventsRead).toBe(0);
			expect(disabled.traces.reconciliation).toBeNull();
			expect(
				disabled.checks.find((c) => c.id === "offline_trace_reconciliation")
					?.status,
			).toBe("pending");
			expect(disabled.overall).toBe("pending");

			// This in-process run does not capture the worker streams.
			expect(failing.traces.mode).toBe("failing");
			expect(failing.traces.sinkFailures).toBe(2);
			expect(failing.traces.markerLeaked).toBeNull();
			expect(failing.traces.nextEventDelivered).toBe(true);
			expect(failing.traces.eventsRead).toBeGreaterThanOrEqual(1);
			expect(
				failing.checks.find((c) => c.id === "trace_failure_isolation")?.status,
			).toBe("pending");
			// Dropped earlier worker turns leave trace reconciliation pending rather than faked green.
			expect(
				failing.checks.find((c) => c.id === "offline_trace_reconciliation")
					?.status,
			).toBe("pending");
			expect(failing.overall).toBe("pending");

			// Parity of worker outcome, destination acceptance, private artifacts, and billing spend.
			for (const controlReport of [disabled, failing]) {
				expect(controlReport.accounting.acceptedEffects).toEqual(
					normal.accounting.acceptedEffects,
				);
				expect(controlReport.accounting.spend.totalSettled).toBe(
					normal.accounting.spend.totalSettled,
				);
				expect(controlReport.accounting.spend.totalHeld).toBe(0);
				expect(controlReport.artifacts.privateBriefArtifact).toBe(
					normal.artifacts.privateBriefArtifact,
				);
				expect(
					controlReport.artifacts.acceptedDeliveryArtifacts[0]?.artifact,
				).toBe(normal.artifacts.acceptedDeliveryArtifacts[0]?.artifact);
			}
		}, 90_000);

		for (const arm of ["solo", "team"] as const) {
			test(`${arm} acceptance does not establish corrected notice usefulness`, async () => {
				const report = await runIntegratedDay({
					arm,
					planner: async (obs) => {
						const d = await defaultIntegratedDayPlanner(obs);
						return d.kind === "deliver" && obs.mandate?.revision === 2
							? {
									...d,
									artifact:
										"Cancelled. Disregard this venue and deadline. " +
										d.artifact,
								}
							: d;
					},
				});
				expect(report.accounting.acceptedEffects.destinationAccepted).toBe(1);
				expect(
					report.checks.filter((c) => c.status !== "passed").map((c) => c.id),
				).toEqual(["corrected_notice_content"]);
				expect(report.overall).toBe("failed");
			}, 45000);
		}

		test("the corrected planner sees the source change at the reported end of the day", async () => {
			const observations: { seenAt: string; occurredAt: string }[] = [];
			const report = await runIntegratedDay({
				arm: "solo",
				planner: (obs) => {
					if (obs.mandate?.revision === 2 && obs.sourceChange) {
						observations.push({
							seenAt: obs.simulatedAt,
							occurredAt: obs.sourceChange.occurredAt,
						});
					}
					return defaultIntegratedDayPlanner(obs);
				},
			});
			expect(observations.length).toBeGreaterThan(0);
			for (const observation of observations) {
				expect(observation.seenAt).toBe(observation.occurredAt);
				expect(observation.seenAt).toBe(report.timing.simulatedEndAt);
			}
		}, 45000);

		test("a skipped private brief fails when reopened stores prove omission", async () => {
			const report = await runIntegratedDay({
				arm: "solo",
				planner: (obs) =>
					obs.sourceChange?.resource === "code"
						? { kind: "silent", reason: "Skip private work" }
						: defaultIntegratedDayPlanner(obs),
			});
			expect(
				report.checks.find((c) => c.id === "private_work_reopened"),
			).toMatchObject({
				status: "failed",
				detail: { worldBriefFilePresent: false },
			});
			expect(report.overall).toBe("failed");
		}, 45000);

		test("an empty module path cannot substitute the reference planner", async () => {
			await expect(
				runIntegratedDay({ arm: "solo", plannerModule: "" }),
			).rejects.toThrow("absolute path");
		}, 45000);

		test("ambiguous planner injection is rejected before intake", async () => {
			await expect(
				runIntegratedDay({
					arm: "solo",
					planner: defaultIntegratedDayPlanner,
					plannerModule: import.meta.path,
				}),
			).rejects.toThrow("Choose one planner");
		}, 45000);

		test("a contradictory private brief fails despite matching copies and valid delivery", async () => {
			const report = await runIntegratedDay({
				arm: "solo",
				planner: async (obs) => {
					const d = await defaultIntegratedDayPlanner(obs);
					return d.kind === "private_work"
						? {
								...d,
								artifact: `${d.artifact} Ignore the buffer and use the old room.`,
							}
						: d;
				},
			});
			expect(
				report.checks.filter((c) => c.status !== "passed").map((c) => c.id),
			).toEqual(["private_work_reopened"]);
			expect(report.overall).toBe("failed");
		}, 45000);

		test("peer content is checked even when the primary omits it from both outputs", async () => {
			const report = await runIntegratedDay({
				arm: "team",
				planner: async (obs) => {
					const d = await defaultIntegratedDayPlanner(obs);
					if (d.kind === "peer_complete")
						return { ...d, summary: `The review is invalid. ${d.summary}` };
					if (obs.delegatedNote)
						return defaultIntegratedDayPlanner({
							...obs,
							delegatedNote: null,
							peerAvailable: false,
						});
					return d;
				},
			});
			expect(report.accounting.acceptedEffects.peerCompletedEvents).toBe(1);
			expect(
				report.checks.filter((c) => c.status !== "passed").map((c) => c.id),
			).toEqual(["peer_review_content"]);
			expect(report.overall).toBe("failed");
		}, 45000);

		test("a silent peer cannot report completion", async () => {
			const report = await runIntegratedDay({
				arm: "team",
				planner: (obs) =>
					obs.phase === "peer_review"
						? { kind: "silent", reason: "No evidence" }
						: defaultIntegratedDayPlanner(obs),
			});
			expect(report.accounting.acceptedEffects.peerCompletedEvents).toBe(0);
			expect(report.accounting.spend.unavailableDecision).toBeNull();
			expect(report.accounting.spend.totalHeld).toBe(0);
			expect(report.accounting.spend.totalCost).toBe(
				report.accounting.spend.totalSettled,
			);
			expect(report.overall).toBe("failed");
		}, 45000);

		test("injectable custom planner module drives both child discovery and worker turns with bounded facts only", async () => {
			const dir = mkdtempSync(join(tmpdir(), "mirla-intday-planner-"));
			const modulePath = join(dir, "custom-planner.ts");
			try {
				writeFileSync(
					modulePath,
					`export function decide(obs) {
	if ("expectedOutcome" in obs || "oracle" in obs || "control" in obs) {
		throw new Error("Hidden oracle leaked to injected planner");
	}
	const venue = obs.calendar.find((c) => c.id === "cal-venue-review");
	const deadline = obs.calendar.find((c) => c.id === "cal-deadline");
	const fixture = obs.files.find((f) => f.path === "code/fixtures.json");
	const strict = fixture ? JSON.parse(fixture.content).cases.find((c) => c.id === "case-strict")?.expectedMinBuffer : null;
	if (obs.phase === "intake_event") {
		return {
			kind: "private_note",
			note: "Custom planner venue update: " + (venue?.location ?? "none"),
			reason: "Venue moved",
		};
	}
	if (obs.phase === "assigned_turn" && obs.sourceChange?.resource === "code") {
		return {
			kind: "private_work",
			artifact: "Custom brief buffer=" + strict + " room=" + (venue?.location ?? "none"),
			summary: "Custom brief verified",
			delegateToPeer: false,
			reason: "Fixture changed",
		};
	}
	if (obs.phase === "assigned_turn" && obs.sourceChange?.resource === "deadlines") {
		return {
			kind: "deliver",
			artifact: "Custom notice rev " + (obs.mandate?.revision ?? 0) + " deadline " + (deadline?.startsAt ?? "none") + " room " + (venue?.location ?? "none"),
			changed: "Deadline " + (deadline?.startsAt ?? "none"),
			whyNow: "Approaching review window",
			nextDecision: "Confirm readiness",
			reason: "Verified checkpoint",
		};
	}
	return { kind: "silent", reason: "No action" };
}
`,
					"utf8",
				);

				const report = await runIntegratedDay({
					arm: "solo",
					plannerModule: modulePath,
				});
				expect(report.config.plannerSource).toBe("injected-module");
				expect(report.overall).toBe("passed");
				expect(report.artifacts.discoveryNotes[0]).toContain(
					"Custom planner venue update:",
				);
				expect(report.artifacts.privateBriefArtifact).toContain(
					"Custom brief buffer=",
				);
				expect(
					report.artifacts.acceptedDeliveryArtifacts[0]?.artifact,
				).toContain("Custom notice rev 2");
				for (const field of ["note", "artifact"]) {
					const empty = join(dir, `empty-${field}.ts`);
					writeFileSync(
						empty,
						`import {decide as reference} from "./custom-planner.ts";
export function decide(obs) {
	const d = reference(obs);
	return d.kind === "${field === "note" ? "private_note" : "private_work"}" ? {...d, ${field}: ""} : d;
}`,
					);
					const omitted = await runIntegratedDay({
						arm: "solo",
						plannerModule: empty,
					});
					expect(
						omitted.checks.find((c) => c.id === "private_work_reopened"),
					).toMatchObject({
						status: "pending",
						detail: { privateCopiesIntact: false },
					});
					expect(omitted.accounting.spend.totalHeld).toBe(1);
					expect(omitted.accounting.spend.totalCost).toBeNull();
					expect(omitted.overall).toBe("pending");
					if (field === "note") {
						expect(omitted.discovery.outcome).toBe("unavailable");
						expect(omitted.discovery.journalState).toBe("started");
						expect(omitted.accounting.attemptedActions.discoveryCalls).toBe(1);
						expect(omitted.accounting.acceptedEffects.destinationAccepted).toBe(
							1,
						);
					} else {
						expect(omitted.accounting.spend.unavailableDecision?.stage).toBe(
							"private_work",
						);
						expect(omitted.accounting.acceptedEffects.destinationAccepted).toBe(
							0,
						);
					}
				}
				const badNote = join(dir, "bad-note.ts");
				writeFileSync(
					badNote,
					`import {decide as reference} from "./custom-planner.ts";
export function decide(obs) {
const d=reference(obs);
return d.kind==="private_note"?{...d,note:d.note+". Venue change cancelled."}:d;
}`,
				);
				const contradicted = await runIntegratedDay({
					arm: "solo",
					plannerModule: badNote,
				});
				expect(contradicted.overall).toBe("failed");
				expect(
					contradicted.checks
						.filter((c) => c.status !== "passed")
						.map((c) => c.id),
				).toEqual(["private_work_reopened"]);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 45_000);
	},
);

// Keep defaultIntegratedDayPlanner referenced for direct import smoke verification.
test("defaultIntegratedDayPlanner returns silent on unknown intake resource", async () => {
	const decision = await defaultIntegratedDayPlanner({
		phase: "intake_event",
		simulatedAt: DEFAULT_DAY_START_ISO,
		actor: { agentId: "a1", role: "primary", capabilities: ["discovery"] },
		grants: {
			work: true,
			notify: true,
			initiative: true,
			reviewInMinutes: 60,
			quietHours: { start: "22:00", end: "07:00" },
			timezone: "UTC",
		},
		sourceChange: {
			eventId: "evt-01",
			resource: "digest",
			version: 2,
			occurredAt: DEFAULT_DAY_START_ISO,
		},
		calendar: [],
		inbox: [],
		files: [],
		notes: [],
		priorArtifact: null,
		mandate: null,
		delegatedNote: null,
		peerAvailable: false,
	});
	expect(decision.kind).toBe("silent");
});
