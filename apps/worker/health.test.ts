import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { SQL } from "bun";
import { Billing } from "../../packages/billing";
import { Events, envelope } from "../../packages/commitments/events";
import { Goals } from "../../packages/commitments/goals";
import type { Execution } from "../../packages/identity";
import {
	composeSupervisorEvents,
	createOperationalHealthObserver,
	type HealthProbeData,
	recoveryFor,
} from "./health";
import type { HealthChildConfig } from "./health-child";
import {
	captureIdleCounters,
	probePostgresHealth as rawProbe,
} from "./health-postgres";
import { createWorker } from "./index";
import { createSupervisor, type SupervisorSnapshot } from "./supervisor";
import { spawnSupervisorChild } from "./supervisor-process";

const childEntry = `${import.meta.dir}/health-child.ts`;

function makeHealthySupervisorSnapshot(
	mandates: SupervisorSnapshot["mandates"] = {
		primary: {
			cleanupPending: false,
			id: "primary",
			state: "idle",
			spawns: 1,
			restarts: 0,
			dispatches: 1,
			wakes: 0,
			timerWakes: 0,
			providerRetries: 0,
			consecutiveFailures: 0,
			lastStatus: "idle",
			nextTimerAt: null,
			nextRetryAt: null,
			backoffWaits: [],
		},
	},
): SupervisorSnapshot {
	const values = Object.values(mandates);
	return {
		status: "running",
		cycles: 1,
		active: values.filter((m) => m.state === "running").length,
		spawns: values.reduce((sum, m) => sum + m.spawns, 0),
		restarts: values.reduce((sum, m) => sum + m.restarts, 0),
		dispatches: values.reduce((sum, m) => sum + m.dispatches, 0),
		wakes: values.reduce((sum, m) => sum + m.wakes, 0),
		timerWakes: values.reduce((sum, m) => sum + m.timerWakes, 0),
		providerRetries: values.reduce((sum, m) => sum + m.providerRetries, 0),
		mandates,
	};
}

function makeHealthyProbe(nowMs: number): HealthProbeData {
	return {
		observedAt: nowMs,
		requiredEvidencePresent: { approvals: true, uncertainOperations: true },
		sources: [
			{
				sourceId: "calendar-main",
				mandateId: "primary",
				connected: true,
				grantActive: true,
				subscriptionActive: true,
				lastCheckedAt: nowMs,
				gapCount: 0,
			},
		],
		dependencies: [
			{
				name: "postgres",
				kind: "database",
				status: "ok",
				observedAt: nowMs,
			},
			{
				name: "provider",
				kind: "provider",
				status: "ok",
				observedAt: nowMs,
			},
		],
		authorities: [
			{
				entityKey: "goal-1:exec-1",
				mandateId: "primary",
				goalId: "goal-1",
				valid: true,
				observedAt: nowMs,
				expiresAt: nowMs + 3_600_000,
			},
		],
		approvals: [],
		uncertainOperations: [],
		budgets: [
			{
				entityKey: "person:owner",
				ownerKind: "person",
				resource: "tokens",
				ceiling: 1_000,
				reserved: 0,
				spent: 10,
				available: 990,
				observedAt: nowMs,
				goalId: "goal-1",
			},
		],
		idleModelSpend: 0,
		unsolicitedNotices: 0,
		protectedDetailsWithheld: false,
	};
}

describe("Operational health — service-free contracts and red/green controls", () => {
	test("validates bounds, exposes wiring hooks, and registers no heartbeats or schedules", () => {
		expect(() =>
			createOperationalHealthObserver({ scope: "solo", maxRestarts: 99 }),
		).toThrow(RangeError);
		expect(() =>
			createOperationalHealthObserver({ scope: "solo", maxProbeMs: 1 }),
		).toThrow(RangeError);
		const seen: string[] = [];
		const health = createOperationalHealthObserver({ scope: "solo" });
		const composed = composeSupervisorEvents(
			health.onSupervisorEvent,
			(e) => seen.push(e.type),
			() => {
				throw Error("observer error must stay isolated");
			},
		);
		composed({ type: "started", at: 1000 });
		expect(seen).toEqual(["started"]);
	});

	test("healthy idle passes cleanly with elapsed proof kept explicitly pending", async () => {
		const nowMs = 1_780_000_000_000;
		const health = createOperationalHealthObserver({
			scope: "solo",
			clock: () => new Date(nowMs),
		});
		health.recordProcessSignal("primary", {
			pid: 4242,
			alive: true,
			lastSeenAt: nowMs,
			phase: "idle",
		});

		const snap = await health.observe({
			scopeId: "solo-healthy",
			supervisor: makeHealthySupervisorSnapshot(),
			probe: makeHealthyProbe(nowMs),
		});

		expect(snap.scope).toBe("solo");
		expect(snap.overallStatus).toBe("healthy_idle");
		expect(snap.evidenceState).toBe("present");
		expect(snap.activeFindings).toHaveLength(0);
		expect(snap.blockedWork).toHaveLength(0);
		expect(snap.invariants.zeroIdleModelSpend).toBe(true);
		expect(snap.invariants.noUnsolicitedNotices).toBe(true);
		expect(snap.invariants.boundedRestartsRespected).toBe(true);
		expect(snap.invariants.deduplicatedLocalStatus).toBe(true);
		expect(snap.invariants.expiredAccessBlocked).toBe(true);
		expect(snap.invariants.noPaidHeartbeatOrSchedule).toBe(true);
		expect(snap.shortIdle.horizon).toBe("short");
		expect(snap.shortIdle.status).toBe("pending");
		expect(snap.elapsedIdle.horizon).toBe("elapsed");
		expect(snap.elapsedIdle.status).toBe("pending");
		expect(snap.pendingProofs).toContain(
			"elapsed_24h_observation_not_executed",
		);
	});

	test("red/green control: stale evidence refuses healthy_idle and recovers when refreshed", async () => {
		let nowMs = 1_780_000_000_000;
		const health = createOperationalHealthObserver({
			scope: "solo",
			clock: () => new Date(nowMs),
			processFreshnessMs: 1_000,
			sourceFreshnessMs: 1_000,
			dependencyFreshnessMs: 1_000,
		});
		health.recordProcessSignal("primary", {
			pid: 4242,
			alive: true,
			lastSeenAt: nowMs,
			phase: "idle",
		});

		// Advance clock past freshness bounds without refreshing signals -> RED/STALE
		nowMs += 5_000;
		const staleProbe = makeHealthyProbe(nowMs - 5_000);
		const staleSnap = await health.observe({
			scopeId: "solo-stale",
			supervisor: makeHealthySupervisorSnapshot(),
			probe: staleProbe,
		});
		expect(staleSnap.overallStatus).toBe("degraded");
		expect(staleSnap.evidenceState).toBe("stale");
		expect(staleSnap.evidenceGaps.some((g) => g.surface === "process")).toBe(
			true,
		);
		expect(staleSnap.evidenceGaps.some((g) => g.surface === "source")).toBe(
			true,
		);
		expect(staleSnap.evidenceGaps.some((g) => g.surface === "dependency")).toBe(
			true,
		);

		// Refresh signals -> GREEN
		health.recordProcessSignal("primary", {
			pid: 4242,
			alive: true,
			lastSeenAt: nowMs,
			phase: "idle",
		});
		const freshSnap = await health.observe({
			scopeId: "solo-stale",
			supervisor: makeHealthySupervisorSnapshot(),
			probe: makeHealthyProbe(nowMs),
		});
		expect(freshSnap.overallStatus).toBe("healthy_idle");
		expect(freshSnap.evidenceState).toBe("present");
		expect(freshSnap.evidenceGaps).toHaveLength(0);
	});

	test("red/green control: missing evidence stays incomplete/pending and never falsely resolves findings", async () => {
		const nowMs = 1_780_000_000_000;
		const health = createOperationalHealthObserver({
			scope: "solo",
			clock: () => new Date(nowMs),
		});

		// Omitted probe -> incomplete with explicit pending proofs
		const missingSnap = await health.observe({
			scopeId: "solo-missing",
			supervisor: makeHealthySupervisorSnapshot(),
			probe: null,
		});
		expect(missingSnap.overallStatus).toBe("incomplete");
		expect(missingSnap.evidenceState).toBe("missing");
		expect(missingSnap.pendingProofs).toContain("operational_probe_missing");

		// Inject a disconnected source, then simulate a failing probe: finding must NOT clear!
		const faultProbe = makeHealthyProbe(nowMs);
		const faultSnap = await health.observe({
			scopeId: "solo-missing",
			supervisor: makeHealthySupervisorSnapshot(),
			probe: {
				...faultProbe,
				sources: [
					{
						sourceId: "calendar-main",
						mandateId: "primary",
						connected: false,
						grantActive: true,
						subscriptionActive: true,
						lastCheckedAt: nowMs,
					},
				],
			},
		});
		expect(faultSnap.activeFindings).toHaveLength(1);
		expect(faultSnap.activeFindings[0].condition).toBe("disconnected_source");

		const failedProbeSnap = await health.observe({
			scopeId: "solo-missing",
			supervisor: makeHealthySupervisorSnapshot(),
			probe: () => {
				throw Error("local probe read timeout");
			},
		});
		expect(failedProbeSnap.evidenceState).toBe("missing");
		expect(failedProbeSnap.activeFindings).toHaveLength(1);
		expect(failedProbeSnap.activeFindings[0].evidenceState).toBe("missing");

		// Supply fresh healthy evidence -> finding resolves cleanly
		health.recordProcessSignal("primary", {
			pid: 4242,
			alive: true,
			lastSeenAt: nowMs,
			phase: "idle",
		});
		const recoveredSnap = await health.observe({
			scopeId: "solo-missing",
			supervisor: makeHealthySupervisorSnapshot(),
			probe: makeHealthyProbe(nowMs),
		});
		expect(recoveredSnap.overallStatus).toBe("healthy_idle");
		expect(recoveredSnap.activeFindings).toHaveLength(0);
	});

	test("all 6 faults inject separately, produce safe recovery actions, deduplicate local status, and recover", async () => {
		let nowMs = 1_780_000_000_000;
		const health = createOperationalHealthObserver({
			scope: "solo",
			clock: () => new Date(nowMs),
			maxRestarts: 2,
			approvalOverdueMs: 1_000,
		});
		const scopeId = "solo-faults";
		const healthySup = () => {
			health.recordProcessSignal("primary", {
				pid: 1001,
				alive: true,
				lastSeenAt: nowMs,
				phase: "idle",
			});
			return makeHealthySupervisorSnapshot();
		};

		// 1. lost_worker (bounded respawn -> then exhausted ceiling)
		const lostSup = makeHealthySupervisorSnapshot({
			primary: {
				...makeHealthySupervisorSnapshot().mandates.primary,
				state: "backoff",
				restarts: 1,
				lastStatus: "child_lost",
			},
		});
		health.recordProcessSignal("primary", {
			pid: 1001,
			alive: false,
			lastSeenAt: nowMs,
			phase: "exit",
		});
		const lost1 = await health.observe({
			scopeId,
			supervisor: lostSup,
			probe: makeHealthyProbe(nowMs),
		});
		expect(lost1.activeFindings[0].observations).toBe(1);
		const lost2 = await health.observe({
			scopeId,
			supervisor: lostSup,
			probe: makeHealthyProbe(nowMs),
		});
		expect(lost2.activeFindings).toHaveLength(1);
		expect(lost2.activeFindings[0].condition).toBe("lost_worker");
		expect(lost2.activeFindings[0].observations).toBe(2);
		expect(lost2.activeFindings[0].recovery.code).toBe(
			"bounded_respawn_after_lease_reconcile",
		);
		expect(lost2.activeFindings[0].recovery.safeAutomatic).toBe(true);
		expect(
			lost2.recentTransitions.filter((t) => t.transition === "opened"),
		).toHaveLength(1);

		// Exhausted restarts -> refuses automatic respawn (bounded restarts enforced!)
		const exhaustedSup = makeHealthySupervisorSnapshot({
			primary: {
				...makeHealthySupervisorSnapshot().mandates.primary,
				state: "exhausted",
				restarts: 2,
				lastStatus: "exhausted",
			},
		});
		const exhaustedSnap = await health.observe({
			scopeId,
			supervisor: exhaustedSup,
			probe: makeHealthyProbe(nowMs),
		});
		expect(exhaustedSnap.activeFindings[0].recovery.code).toBe(
			"park_and_require_operator_inspection",
		);

		// Recover lost_worker
		nowMs += 100;
		const rec1 = await health.observe({
			scopeId,
			supervisor: healthySup(),
			probe: makeHealthyProbe(nowMs),
		});
		expect(rec1.overallStatus).toBe("healthy_idle");

		// 2. disconnected_source
		const discSnap = await health.observe({
			scopeId,
			supervisor: healthySup(),
			probe: {
				...makeHealthyProbe(nowMs),
				sources: [
					{
						sourceId: "calendar-main",
						mandateId: "primary",
						connected: false,
						grantActive: false,
						subscriptionActive: true,
						lastCheckedAt: nowMs,
					},
				],
			},
		});
		expect(discSnap.activeFindings).toHaveLength(1);
		expect(discSnap.activeFindings[0].condition).toBe("disconnected_source");
		expect(discSnap.activeFindings[0].recovery.code).toBe(
			"pause_source_reads_and_reverify_grant",
		);
		expect(discSnap.blockedWork).toHaveLength(1);
		nowMs += 100;
		expect(
			(
				await health.observe({
					scopeId,
					supervisor: healthySup(),
					probe: makeHealthyProbe(nowMs),
				})
			).overallStatus,
		).toBe("healthy_idle");

		// 3. expired_authority (no bypass of expired access)
		const expSnap = await health.observe({
			scopeId,
			supervisor: healthySup(),
			probe: {
				...makeHealthyProbe(nowMs),
				protectedDetailsWithheld: true,
				authorities: [
					{
						entityKey: "goal-1:exec-1",
						mandateId: "primary",
						goalId: "goal-1",
						valid: false,
						observedAt: nowMs,
						expiresAt: nowMs - 500,
						reason: "expired_session",
						protectedDetailsWithheld: true,
					},
				],
			},
		});
		expect(expSnap.activeFindings).toHaveLength(1);
		expect(expSnap.activeFindings[0].ageMs).toBe(0);
		expect(expSnap.blockedWork[0]).toMatchObject({
			sinceAt: nowMs - 500,
			ageMs: 500,
		});
		expect(expSnap.activeFindings[0].condition).toBe("expired_authority");
		expect(expSnap.activeFindings[0].recovery.code).toBe(
			"halt_work_and_request_fresh_grant",
		);
		expect(expSnap.invariants.expiredAccessBlocked).toBe(true);

		nowMs += 100;
		expect(
			(
				await health.observe({
					scopeId,
					supervisor: healthySup(),
					probe: makeHealthyProbe(nowMs),
				})
			).overallStatus,
		).toBe("healthy_idle");

		// 4. overdue_approval (in-window waiting stays healthy; past window triggers overdue_approval)
		const inWindowSnap = await health.observe({
			scopeId,
			supervisor: healthySup(),
			probe: {
				...makeHealthyProbe(nowMs),
				approvals: [
					{
						entityKey: "owner-decision:batch-1",
						mandateId: "primary",
						goalId: "goal-1",
						requestedAt: nowMs - 200,
						pending: true,
					},
				],
			},
		});
		expect(inWindowSnap.overallStatus).toBe("healthy_idle");
		expect(inWindowSnap.activeFindings).toHaveLength(0);

		const overdueSnap = await health.observe({
			scopeId,
			supervisor: healthySup(),
			probe: {
				...makeHealthyProbe(nowMs),
				approvals: [
					{
						entityKey: "owner-decision:batch-1",
						mandateId: "primary",
						goalId: "goal-1",
						requestedAt: nowMs - 5_000,
						pending: true,
					},
				],
			},
		});
		expect(overdueSnap.activeFindings).toHaveLength(1);
		expect(overdueSnap.activeFindings[0].condition).toBe("overdue_approval");
		expect(overdueSnap.activeFindings[0].recovery.code).toBe(
			"hold_blocked_work_until_explicit_decision",
		);
		expect(
			overdueSnap.activeFindings[0].recovery.maySendUnsolicitedNotice,
		).toBe(false);
		expect(overdueSnap.invariants.noUnsolicitedNotices).toBe(true);

		nowMs += 100;
		expect(
			(
				await health.observe({
					scopeId,
					supervisor: healthySup(),
					probe: makeHealthyProbe(nowMs),
				})
			).overallStatus,
		).toBe("healthy_idle");

		// 5. uncertain_operation (refuses blind retry until receipt reconciled)
		const uncertainSnap = await health.observe({
			scopeId,
			supervisor: healthySup(),
			probe: {
				...makeHealthyProbe(nowMs),
				uncertainOperations: [
					{
						operationId: "op-uncertain-1",
						mandateId: "primary",
						goalId: "goal-1",
						state: "pending",
						resource: "tokens",
						held: 50,
						observedAt: nowMs,
					},
				],
			},
		});
		expect(uncertainSnap.activeFindings).toHaveLength(1);
		expect(uncertainSnap.activeFindings[0].condition).toBe(
			"uncertain_operation",
		);
		expect(uncertainSnap.activeFindings[0].recovery.code).toBe(
			"reconcile_receipt_before_retry",
		);

		nowMs += 100;
		expect(
			(
				await health.observe({
					scopeId,
					supervisor: healthySup(),
					probe: makeHealthyProbe(nowMs),
				})
			).overallStatus,
		).toBe("healthy_idle");

		// 6. depleted_budget
		const budgetSnap = await health.observe({
			scopeId,
			supervisor: healthySup(),
			probe: {
				...makeHealthyProbe(nowMs),
				budgets: [
					{
						entityKey: "person:owner",
						ownerKind: "person",
						resource: "tokens",
						ceiling: 1_000,
						reserved: 0,
						spent: 1_000,
						available: 0,
						observedAt: nowMs,
						goalId: "goal-1",
					},
				],
			},
		});
		expect(budgetSnap.activeFindings).toHaveLength(1);
		expect(budgetSnap.activeFindings[0].condition).toBe("depleted_budget");
		expect(budgetSnap.activeFindings[0].recovery.code).toBe(
			"pause_autonomous_spend_and_allow_inspection",
		);
		expect(budgetSnap.activeFindings[0].recovery.maySpendTokens).toBe(false);
		nowMs += 100;
		expect(
			(
				await health.observe({
					scopeId,
					supervisor: healthySup(),
					probe: makeHealthyProbe(nowMs),
				})
			).overallStatus,
		).toBe("healthy_idle");

		// Verify every recovery invariant statically across all 6 conditions
		for (const condition of [
			"lost_worker",
			"disconnected_source",
			"expired_authority",
			"overdue_approval",
			"uncertain_operation",
			"depleted_budget",
		] as const) {
			const action = recoveryFor(condition);
			expect(action.maySpendTokens).toBe(false);
			expect(action.maySendUnsolicitedNotice).toBe(false);
			expect(action.mayBypassAuthority).toBe(false);
		}
	});

	test("red/green controls: short idle and elapsed idle stay strictly separate", async () => {
		const health = createOperationalHealthObserver({ scope: "solo" });
		const supervisor = createSupervisor({
			enabled: true,
			onEvent: health.onSupervisorEvent,
		});
		supervisor.register({
			id: "idle-mandate",
			open() {
				return {
					async dispatch() {
						return { status: "idle" };
					},
					async next() {
						return [];
					},
				};
			},
		});
		await supervisor.start();
		await supervisor.request("idle-mandate");
		await supervisor.waitFor(
			(s) =>
				s.mandates["idle-mandate"].dispatches >= 1 &&
				s.mandates["idle-mandate"].state === "idle",
			5_000,
		);

		try {
			// Green short idle control
			const shortGreen = await health.measureShortIdle({
				scopeId: "solo-horizons",
				durationMs: 60,
				supervisor,
				readCounters: () => ({
					modelSpend: 0,
					unsolicitedNotices: 0,
					dbWrites: 0,
				}),
			});
			expect(shortGreen.horizon).toBe("short");
			expect(shortGreen.status).toBe("passed");
			expect(shortGreen.modelSpendDelta).toBe(0);
			for (const patch of [
				{ scope: "team" as const },
				{ scopeId: "another-goal" },
				{ observedAt: Date.now() + 60000 },
				{ observedAt: 0 },
			]) {
				const snap = await health.observe({
					scopeId: "solo-horizons",
					supervisor: () => supervisor.snapshot(),
					probe: {
						...makeHealthyProbe(Date.now()),
						idleModelSpend: null,
						unsolicitedNotices: null,
					},
					shortIdle: { ...shortGreen, ...patch },
				});
				expect(snap.shortIdle.status).toBe("pending");
				expect(snap.invariants.zeroIdleModelSpend).toBeNull();
			}
			expect(shortGreen.unsolicitedNoticesDelta).toBe(0);
			if (!shortGreen.supervisorIdle) throw Error("Missing idle measurement");
			for (const [status, patch] of [
				["failed", { dbWritesDelta: 1 }],
				["failed", { restartsDelta: 1 }],
				["failed", { failureReasons: ["reported"] }],
				["failed", { modelSpendDelta: 2, dbWritesDelta: null }],
				[
					"failed",
					{ supervisorIdle: { ...shortGreen.supervisorIdle, busyLoop: true } },
				],
				["pending", { dbWritesDelta: null }],
				["pending", { modelSpendDelta: -1 }],
				["pending", { unsolicitedNoticesDelta: NaN }],
				["pending", { missingProofs: ["missing"] }],
				["pending", { supervisorIdle: null }],
			] as const) {
				const checked = await health.observe({
					scopeId: "solo-horizons",
					supervisor: () => supervisor.snapshot(),
					probe: {
						...makeHealthyProbe(Date.now()),
						idleModelSpend: null,
						unsolicitedNotices: null,
					},
					shortIdle: { ...shortGreen, ...patch },
				});
				expect(checked.shortIdle.status).toBe(status);
				expect(checked.invariants.zeroIdleModelSpend).not.toBe(true);
				expect(checked.overallStatus).not.toBe("healthy_idle");
				expect(checked.elapsedIdle.status).toBe("pending");
			}
			expect(shortGreen.restartsDelta).toBe(0);

			// Short pass MUST NOT promote elapsed idle from pending
			const snapWithShortOnly = await health.observe({
				scopeId: "solo-horizons",
				supervisor: () => supervisor.snapshot(),
				probe: makeHealthyProbe(Date.now()),
				shortIdle: shortGreen,
			});
			expect(snapWithShortOnly.shortIdle.status).toBe("passed");
			const invalidProbe = await health.observe({
				scopeId: "solo-horizons",
				supervisor: () => supervisor.snapshot(),
				probe: { ...makeHealthyProbe(Date.now()), idleModelSpend: -1 },
				shortIdle: shortGreen,
			});
			expect(invalidProbe.invariants.zeroIdleModelSpend).toBeNull();
			expect(invalidProbe.overallStatus).toBe("incomplete");
			const malformed = await health.observe({
				scopeId: "solo-horizons",
				supervisor: () => supervisor.snapshot(),
				probe: makeHealthyProbe(Date.now()),
				shortIdle: {
					...shortGreen,
					modelSpendDelta: -1,
					unsolicitedNoticesDelta: NaN,
				},
			});
			expect(malformed.invariants.zeroIdleModelSpend).toBeNull();
			expect(malformed.invariants.noUnsolicitedNotices).toBeNull();
			expect(snapWithShortOnly.elapsedIdle.status).toBe("pending");
			expect(snapWithShortOnly.pendingProofs).toContain(
				"elapsed_24h_observation_not_executed",
			);

			// Red short idle control: injected model spend + unsolicited notice
			let readStep = 0;
			const shortRed = await health.measureShortIdle({
				scopeId: "solo-horizons",
				durationMs: 50,
				supervisor,
				readCounters: () => {
					readStep++;
					return readStep === 1
						? { modelSpend: 0, unsolicitedNotices: 0, dbWrites: 0 }
						: { modelSpend: 5, unsolicitedNotices: 1, dbWrites: 2 };
				},
			});
			expect(shortRed.status).toBe("failed");
			const staleFailure = await health.observe({
				scopeId: "solo-horizons",
				supervisor: () => supervisor.snapshot(),
				probe: makeHealthyProbe(Date.now()),
				shortIdle: { ...shortRed, observedAt: 0 },
			});
			expect(staleFailure.overallStatus).toBe("unhealthy");
			expect(staleFailure.evidenceGaps).toContainEqual(
				expect.objectContaining({
					surface: "short_idle",
					state: "stale",
					ageMs: expect.any(Number),
				}),
			);
			expect(staleFailure.shortIdle.modelSpendDelta).toBe(5);
			expect(staleFailure.invariants.noUnsolicitedNotices).toBe(false);
			expect(shortRed.failureReasons).toContain(
				"short_idle_model_spend_nonzero",
			);
			expect(shortRed.failureReasons).toContain(
				"short_idle_unsolicited_notices_nonzero",
			);
			expect(shortRed.failureReasons).toContain("short_idle_db_writes_nonzero");
			for (const dbWrites of [undefined, Number.NaN, -1]) {
				const incomplete = await health.measureShortIdle({
					scopeId: "solo-horizons",
					durationMs: 50,
					supervisor,
					readCounters: () => ({
						modelSpend: 0,
						unsolicitedNotices: 0,
						dbWrites,
					}),
				});
				expect(incomplete.status).toBe("pending");
			}
		} finally {
			await supervisor.stop();
		}
	});
});

// Real local runtime tests over disposable PostgreSQL + real child processes.
// Synthetic SOLO and Synthetic TEAM are strictly separate suites and scopes.
const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !socket.startsWith("/")) {
	throw Error("Local disposable PostgreSQL socket required");
}

async function createTempDatabase(
	admin: SQL,
	prefix: string,
	migrations: readonly string[],
) {
	const database = `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`;
	await admin`create database ${admin(database)}`.simple();
	const db = new SQL({
		path: socket,
		database,
		username: "synthetic",
		port: 5432,
	});
	for (const rel of migrations) {
		await db.file(`${import.meta.dir}/${rel}`);
	}
	return { database, db };
}

async function installWriteAuditTrigger(db: SQL, tableName: string) {
	await db
		.unsafe(`
		create table if not exists ${tableName} (relation text not null);
		create or replace function ${tableName}_fn() returns trigger language plpgsql as $$
		begin insert into ${tableName} values(tg_table_name); return null; end $$;
		do $$ declare rel text; begin
		for rel in select tablename from pg_tables where schemaname='public' and tablename<>'${tableName}' loop
			execute format('drop trigger if exists ${tableName}_write on %I', rel);
			execute format('create trigger ${tableName}_write after insert or update or delete on %I for each row execute function ${tableName}_fn()', rel);
		end loop; end $$;
	`)
		.simple();
}

const SOLO_MIGRATIONS = [
	"../../packages/identity/migrations/001_identity.sql",
	"../../packages/billing/migrations/002_billing.sql",
	"../../packages/commitments/goals/migrations/005_goals.sql",
	"../../packages/commitments/events/migrations/007_events.sql",
	"../../packages/commitments/goals/migrations/008_event_order.sql",
	"migrations/012_worker.sql",
	"../../packages/delivery/migrations/015_delivery.sql",
	"migrations/022_discovery.sql",
	"migrations/023_owner_decision.sql",
	"migrations/024_owner_resolution.sql",
] as const;

const TEAM_MIGRATIONS = [
	"../../packages/identity/migrations/001_identity.sql",
	"../../packages/billing/migrations/002_billing.sql",
	"../../packages/commitments/goals/migrations/005_goals.sql",
	"../../packages/commitments/events/migrations/007_events.sql",
	"../../packages/commitments/goals/migrations/008_event_order.sql",
	"../../packages/agents/migrations/011_agents.sql",
	"migrations/012_worker.sql",
	"../../packages/agents/migrations/014_agent_limits.sql",
	"../../packages/delivery/migrations/015_delivery.sql",
	"../../packages/agents/migrations/016_handoffs.sql",
	"migrations/022_discovery.sql",
	"migrations/023_owner_decision.sql",
	"migrations/024_owner_resolution.sql",
	"../../packages/delivery/migrations/025_attention.sql",
	"../../packages/delivery/migrations/026_backoff.sql",
	"../../packages/delivery/migrations/027_topics.sql",
	"migrations/028_discovery_delivery.sql",
] as const;

async function seedIdentityBase(
	db: SQL,
	personId: string,
	workspaceId: string,
	goalId: string,
	sourceId: string,
	options?: { expiresAt?: string; sessionExpiresAt?: string },
) {
	const expiresAt = options?.expiresAt ?? "2099-01-01T00:00:00Z";
	const sessionExpiresAt = options?.sessionExpiresAt ?? "2099-01-01T00:00:00Z";
	const sessionId = `sess_${crypto.randomUUID()}`;
	await db`insert into "user"(id, name, email, "emailVerified", "updatedAt") values(${personId}, 'Synthetic Owner', ${`${personId}@example.invalid`}, true, now()) on conflict do nothing`;
	await db`insert into "session"(id, "expiresAt", token, "updatedAt", "userId") values(${sessionId}, ${sessionExpiresAt}, ${`tok_${crypto.randomUUID()}`}, now(), ${personId})`;
	await db`insert into identity_person(person_id, work, notify, initiative, paused) values(${personId}, true, true, true, false) on conflict do nothing`;
	await db`insert into identity_workspace(workspace_id, work, notify, initiative) values(${workspaceId}, true, true, true) on conflict do nothing`;
	await db`insert into identity_member(person_id, workspace_id, role) values(${personId}, ${workspaceId}, 'owner') on conflict do nothing`;
	await db`insert into identity_goal(person_id, workspace_id, goal_id, state, work, notify, initiative, expires_at) values(${personId}, ${workspaceId}, ${goalId}, 'active', true, true, true, ${expiresAt})`;
	await db`insert into identity_source(person_id, workspace_id, goal_id, source_id, active) values(${personId}, ${workspaceId}, ${goalId}, ${sourceId}, true)`;

	const [auth] = await db`
		select a.revision, s.revision as source_revision
		from identity_authority a
		join identity_source s using (person_id, workspace_id, goal_id)
		where a.person_id=${personId} and a.workspace_id=${workspaceId}
		  and a.goal_id=${goalId} and s.source_id=${sourceId}
	`;
	const directExecId = crypto.randomUUID();
	const sourceExecId = crypto.randomUUID();
	const directRev = String(auth.revision);
	const sourceRev = `${directRev}/${auth.source_revision}`;

	await db`insert into identity_execution(execution_id, person_id, workspace_id, goal_id, source_id, grant_revision, session_id)
		values(${directExecId}, ${personId}, ${workspaceId}, ${goalId}, null, ${directRev}, ${sessionId})`;
	await db`insert into identity_execution(execution_id, person_id, workspace_id, goal_id, source_id, grant_revision, session_id)
		values(${sourceExecId}, ${personId}, ${workspaceId}, ${goalId}, ${sourceId}, ${sourceRev}, ${sessionId})`;

	const direct: Execution = {
		executionId: directExecId,
		personId,
		workspaceId,
		goalId,
		sourceId: null,
		grantRevision: directRev,
	};
	const source: Execution = {
		executionId: sourceExecId,
		personId,
		workspaceId,
		goalId,
		sourceId,
		grantRevision: sourceRev,
	};
	return { sessionId, direct, source };
}

describe.skipIf(!socket)(
	"Operational health — synthetic SOLO real local runtime (disposable PostgreSQL + child processes)",
	() => {
		let admin: SQL;

		beforeAll(() => {
			admin = new SQL({
				path: socket,
				database: "postgres",
				username: "synthetic",
				port: 5432,
			});
		});

		afterAll(async () => {
			await admin.close();
		});

		test("solo healthy idle: read-only observation produces zero DB writes, zero model spend, zero notices, short passed, elapsed pending", async () => {
			const { database, db } = await createTempDatabase(
				admin,
				"health_solo_idle",
				SOLO_MIGRATIONS,
			);
			const key = randomBytes(32);
			const hex = key.toString("hex");
			const goalId = `solo-goal-${crypto.randomUUID().slice(0, 8)}`;
			const { direct, source } = await seedIdentityBase(
				db,
				"solo-owner",
				"solo-space",
				goalId,
				"calendar-solo",
			);
			const billing = new Billing(db);
			await billing.setLimit("person", direct.personId, "tokens", 500);
			await billing.setLimit("workspace", direct.workspaceId, "tokens", 500);

			const health = createOperationalHealthObserver({
				scope: "solo",
				maxRestarts: 2,
			});
			const supervisor = createSupervisor({
				enabled: true,
				maxRestarts: 2,
				onEvent: health.onSupervisorEvent,
			});
			const spawnedPids: number[] = [];
			supervisor.register({
				id: "solo-primary",
				async open(attempt) {
					const cfg: HealthChildConfig = {
						database,
						mandateId: "solo-primary",
						direct,
						source,
						hex,
						attempt,
						leaseMs: 5_000,
						behavior: "healthy-idle",
					};
					const child = await spawnSupervisorChild({
						onProcessSignal: health.processHook("solo-primary"),
						entry: childEntry,
						env: {
							PATH: process.env.PATH,
							MIRLA_TEST_SOCKET: socket,
							MIRLA_SUPERVISOR_CONFIG: JSON.stringify(cfg),
						},
					});
					spawnedPids.push(child.pid);

					return child;
				},
			});

			try {
				await supervisor.start();
				await supervisor.request("solo-primary");
				await supervisor.waitFor(
					(s) =>
						s.mandates["solo-primary"].dispatches >= 1 &&
						s.mandates["solo-primary"].state === "idle",
					10_000,
				);

				await installWriteAuditTrigger(db, "health_idle_writes");
				const before = await captureIdleCounters(
					db,
					direct,
					"health_idle_writes",
				);

				const shortIdle = await health.measureShortIdle({
					scopeId: goalId,
					durationMs: 120,
					supervisor,
					readCounters: () =>
						captureIdleCounters(db, direct, "health_idle_writes"),
				});

				const incomplete = await health.observe({
					scopeId: goalId,
					supervisor: () => supervisor.snapshot(),
					probe: () => rawProbe({ db, scope: "solo", direct, source }),
				});
				expect(incomplete.overallStatus).toBe("incomplete");
				expect(
					incomplete.dependencies.find((d) => d.kind === "provider")?.status,
				).toBe("missing");
				// Repeated pull-only health observations must write zero rows to PostgreSQL
				const snap1 = await health.observe({
					scopeId: goalId,
					supervisor: () => supervisor.snapshot(),
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source,
							mandateId: "solo-primary",
						}),
					shortIdle,
				});
				const snap2 = await health.observe({
					scopeId: goalId,
					supervisor: () => supervisor.snapshot(),
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source,
							mandateId: "solo-primary",
						}),
					shortIdle,
				});

				const after = await captureIdleCounters(
					db,
					direct,
					"health_idle_writes",
				);

				expect(spawnedPids).toHaveLength(1);
				expect(before.dbWrites).not.toBeNull();
				expect(after.dbWrites).not.toBeNull();
				expect((after.dbWrites ?? 0) - (before.dbWrites ?? 0)).toBe(0);
				expect(after.modelSpend - before.modelSpend).toBe(0);
				expect(after.unsolicitedNotices).toBe(0);
				expect(before.unsolicitedNotices).toBe(0);
				expect(shortIdle.horizon).toBe("short");
				expect(shortIdle.status).toBe("passed");
				expect(snap1.overallStatus).toBe("healthy_idle");
				expect(snap2.overallStatus).toBe("healthy_idle");
				expect(snap2.activeFindings).toHaveLength(0);
				expect(snap2.invariants.zeroIdleModelSpend).toBe(true);
				expect(snap2.invariants.noUnsolicitedNotices).toBe(true);
				expect(snap2.invariants.boundedRestartsRespected).toBe(true);
				expect(snap2.elapsedIdle.horizon).toBe("elapsed");
				expect(snap2.elapsedIdle.status).toBe("pending");
			} finally {
				await supervisor.stop();
				await db.close();
				await admin`drop database if exists ${admin(database)} with (force)`.simple();
			}
		}, 20_000);

		test("solo lost_worker: real child loss recovers within bounded restarts, and exhaustion parks at maxRestarts", async () => {
			const { database, db } = await createTempDatabase(
				admin,
				"health_solo_lost",
				SOLO_MIGRATIONS,
			);
			const key = randomBytes(32);
			const hex = key.toString("hex");
			const goalId = `solo-lost-${crypto.randomUUID().slice(0, 8)}`;
			const { direct, source } = await seedIdentityBase(
				db,
				"solo-owner",
				"solo-space",
				goalId,
				"calendar-solo",
			);
			const billing = new Billing(db);
			await billing.setLimit("person", direct.personId, "tokens", 500);
			await billing.setLimit("workspace", direct.workspaceId, "tokens", 500);

			// Part A: crash once, bounded restart recovers autonomously
			const healthA = createOperationalHealthObserver({
				scope: "solo",
				maxRestarts: 2,
			});
			const supA = createSupervisor({
				enabled: true,
				maxRestarts: 2,
				baseBackoffMs: 25,
				maxBackoffMs: 100,
				onEvent: healthA.onSupervisorEvent,
			});
			const pidsA: number[] = [];
			supA.register({
				id: "solo-crash-once",
				async open(attempt) {
					const cfg: HealthChildConfig = {
						database,
						mandateId: "solo-crash-once",
						direct,
						source,
						hex,
						attempt,
						leaseMs: 5_000,
						behavior: "crash-once-then-recover",
					};
					const child = await spawnSupervisorChild({
						onProcessSignal: healthA.processHook("solo-crash-once"),
						entry: childEntry,
						env: {
							PATH: process.env.PATH,
							MIRLA_TEST_SOCKET: socket,
							MIRLA_SUPERVISOR_CONFIG: JSON.stringify(cfg),
						},
					});
					pidsA.push(child.pid);

					return child;
				},
			});

			// Part B: always crash -> stops at maxRestarts = 2
			const healthB = createOperationalHealthObserver({
				scope: "solo",
				maxRestarts: 2,
			});
			const supB = createSupervisor({
				enabled: true,
				maxRestarts: 2,
				baseBackoffMs: 20,
				maxBackoffMs: 60,
				onEvent: healthB.onSupervisorEvent,
			});
			supB.register({
				id: "solo-always-crash",
				async open(attempt) {
					const cfg: HealthChildConfig = {
						database,
						mandateId: "solo-always-crash",
						direct,
						source,
						hex,
						attempt,
						leaseMs: 5_000,
						behavior: "always-crash",
					};
					return spawnSupervisorChild({
						entry: childEntry,
						env: {
							PATH: process.env.PATH,
							MIRLA_TEST_SOCKET: socket,
							MIRLA_SUPERVISOR_CONFIG: JSON.stringify(cfg),
						},
					});
				},
			});

			try {
				await supA.start();
				await supA.request("solo-crash-once");
				await supA.waitFor(
					(s) =>
						s.mandates["solo-crash-once"].restarts === 1 &&
						s.mandates["solo-crash-once"].state === "idle",
					10_000,
				);
				expect(pidsA).toHaveLength(2);
				expect(pidsA[0]).not.toBe(pidsA[1]);
				const recoveredSnap = await healthA.observe({
					scopeId: `${goalId}-a`,
					supervisor: () => supA.snapshot(),
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source,
							mandateId: "solo-crash-once",
						}),
				});
				expect(recoveredSnap.overallStatus).toBe("healthy_idle");
				expect(recoveredSnap.processes[0].restarts).toBe(1);
				expect(recoveredSnap.invariants.boundedRestartsRespected).toBe(true);

				await supB.start();
				await supB.request("solo-always-crash");
				await supB.waitFor(
					(s) => s.mandates["solo-always-crash"].state === "exhausted",
					10_000,
				);
				const exhaustedSnap = await healthB.observe({
					scopeId: `${goalId}-b`,
					supervisor: () => supB.snapshot(),
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source,
							mandateId: "solo-always-crash",
						}),
				});
				expect(exhaustedSnap.overallStatus).toBe("unhealthy");
				expect(exhaustedSnap.processes[0].restarts).toBe(2);
				expect(exhaustedSnap.invariants.boundedRestartsRespected).toBe(true);
				expect(exhaustedSnap.activeFindings[0].condition).toBe("lost_worker");
				expect(exhaustedSnap.activeFindings[0].recovery.code).toBe(
					"park_and_require_operator_inspection",
				);
			} finally {
				await supA.stop();
				await supB.stop();
				await db.close();
				await admin`drop database if exists ${admin(database)} with (force)`.simple();
			}
		}, 25_000);

		test("solo disconnected_source, expired_authority, overdue_approval, uncertain_operation, depleted_budget each inject and recover separately", async () => {
			const { database, db } = await createTempDatabase(
				admin,
				"health_solo_faults",
				SOLO_MIGRATIONS,
			);
			const key = randomBytes(32);
			const goalId = `solo-f-${crypto.randomUUID().slice(0, 8)}`;
			const { sessionId, direct, source } = await seedIdentityBase(
				db,
				"solo-owner",
				"solo-space",
				goalId,
				"calendar-solo",
			);
			// Also add an unrelated second source to verify isolation on disconnect
			await db`insert into identity_source(person_id, workspace_id, goal_id, source_id, active) values(${direct.personId}, ${direct.workspaceId}, ${goalId}, 'notes-unrelated', true)`;

			const billing = new Billing(db);
			await billing.setLimit("person", direct.personId, "tokens", 100);
			await billing.setLimit("workspace", direct.workspaceId, "tokens", 100);

			const health = createOperationalHealthObserver({
				scope: "solo",
				approvalOverdueMs: 500,
			});
			const supSnap = makeHealthySupervisorSnapshot();
			health.recordProcessSignal("primary", {
				pid: process.pid,
				alive: true,
				lastSeenAt: Date.now(),
				phase: "idle",
			});

			try {
				// --- 1. Disconnected source (inject & recover) ---
				await db`update identity_source set active=false where person_id=${direct.personId} and workspace_id=${direct.workspaceId} and goal_id=${goalId} and source_id='calendar-solo'`;
				const discSnap = await health.observe({
					scopeId: goalId,
					supervisor: supSnap,
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source: null,
							mandateId: "primary",
						}),
				});
				expect(
					discSnap.activeFindings.some(
						(f) => f.condition === "disconnected_source",
					),
				).toBe(true);
				expect(
					discSnap.sources.find((s) => s.sourceId === "calendar-solo")
						?.grantActive,
				).toBe(false);
				expect(
					discSnap.sources.find((s) => s.sourceId === "notes-unrelated")
						?.grantActive,
				).toBe(true);

				await db`update identity_source set active=true where person_id=${direct.personId} and workspace_id=${direct.workspaceId} and goal_id=${goalId} and source_id='calendar-solo'`;
				const [refreshedSrc] = await db`
					select a.revision, s.revision as source_revision
					from identity_authority a
					join identity_source s using (person_id, workspace_id, goal_id)
					where a.person_id=${direct.personId} and a.workspace_id=${direct.workspaceId}
					  and a.goal_id=${goalId} and s.source_id='calendar-solo'
				`;
				const recoveredSourceExec: Execution = {
					...source,
					executionId: crypto.randomUUID(),
					grantRevision: `${refreshedSrc.revision}/${refreshedSrc.source_revision}`,
				};
				await db`insert into identity_execution(execution_id, person_id, workspace_id, goal_id, source_id, grant_revision, session_id)
					values(${recoveredSourceExec.executionId}, ${direct.personId}, ${direct.workspaceId}, ${goalId}, 'calendar-solo', ${recoveredSourceExec.grantRevision}, ${sessionId})`;

				const afterDiscRecover = await health.observe({
					scopeId: goalId,
					supervisor: supSnap,
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source: recoveredSourceExec,
							mandateId: "primary",
						}),
				});
				expect(afterDiscRecover.overallStatus).toBe("healthy_idle");

				// --- 2. Expired authority (inject, verify NO bypass, & recover) ---
				const soloGoals = new Goals(db);
				await soloGoals.create(
					direct,
					{
						outcome: "Hold private schedule",
						success: "Verified",
						audience: "Owner",
						stop: "Done",
						inputs: {},
						capabilities: ["calendar.read"],
					},
					new Date("2099-01-01T00:00:00Z"),
					"tokens",
					50,
				);
				await db`update "session" set "expiresAt" = clock_timestamp() - interval '5 minutes' where id=${sessionId}`;
				const expSnap = await health.observe({
					scopeId: goalId,
					supervisor: supSnap,
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source: recoveredSourceExec,
							mandateId: "primary",
						}),
				});
				expect(expSnap.overallStatus).toBe("unhealthy");
				expect(
					expSnap.activeFindings.some(
						(f) => f.condition === "expired_authority",
					),
				).toBe(true);
				expect(expSnap.invariants.expiredAccessBlocked).toBe(true);

				// Verify real worker denies dispatch with expired session (no bypass, zero model spend!)
				let modelCalled = false;
				const expiredWorker = createWorker(
					{
						db,
						clock: () => new Date(),
						key: () => key,
						leaseMs: 5_000,
						start() {
							modelCalled = true;
							throw Error("Must never invoke model when authority is expired");
						},
					},
					direct,
					recoveredSourceExec,
				);
				const deniedDispatch = await expiredWorker.dispatch(
					new AbortController().signal,
					"request",
				);
				expect(deniedDispatch.status).toBe("denied");
				expect(modelCalled).toBe(false);

				// Guarded recovery also refuses bypass
				const expFinding = expSnap.activeFindings.find(
					(f) => f.condition === "expired_authority",
				);
				if (!expFinding) throw Error("Expected expired_authority finding");

				// Restore valid session -> recover to healthy_idle
				await db`update "session" set "expiresAt" = '2099-01-01T00:00:00Z' where id=${sessionId}`;
				const afterExpRecover = await health.observe({
					scopeId: goalId,
					supervisor: supSnap,
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source: recoveredSourceExec,
							mandateId: "primary",
						}),
				});
				expect(afterExpRecover.overallStatus).toBe("healthy_idle");

				// --- 3. Overdue approval (undated owner decision, synthetic age -> resolve) ---
				const events = new Events(
					db,
					() => key,
					() => new Date(),
				);
				await events.book(recoveredSourceExec, {
					key: "disc-approval",
					kind: "discovery",
					resource: "inbox",
					cursor: 0,
					reason: "Watch inbox",
					expiresAt: new Date("2099-01-01T00:00:00Z"),
					revision: null,
				});
				const change = {
					id: "evt-1",
					resource: "inbox",
					version: 1,
					occurredAt: new Date(Date.now() - 10_000),
					parent: null,
				};
				const sig = createHmac("sha256", key)
					.update(envelope(recoveredSourceExec, change))
					.digest();
				await events.ingest(recoveredSourceExec, change, sig);
				const claimed = await events.discover(recoveredSourceExec);
				if (!claimed) throw Error("Expected claimed discovery batch");
				await db`insert into worker_discovery(batch, checked_at, revision, version, state)
					values(${claimed.batch}, clock_timestamp() - interval '10 seconds', 'evt-1', 1, 'ready')`;
				await db`insert into worker_owner_decision(batch, owner_id, revision, question, choices)
					values(${claimed.batch}, ${direct.personId}, 'evt-1', 'PRIVATE_QUESTION_MUST_NOT_APPEAR', '["approve","dismiss"]'::jsonb)`;

				const pending = await probePostgresHealth({
					db,
					scope: "solo",
					direct,
					source: recoveredSourceExec,
					mandateId: "primary",
				});
				expect(pending.approvals).toHaveLength(1);
				expect(pending.approvals?.[0]?.requestedAt).toBeNull();
				const undated = await health.observe({
					scopeId: goalId,
					supervisor: supSnap,
					probe: pending,
				});
				expect(undated.pendingProofs).toContain(
					`approval_timestamp_missing:owner-decision:${claimed.batch}`,
				);
				expect(
					undated.activeFindings.some(
						(f) => f.condition === "overdue_approval",
					),
				).toBe(false);

				// A separate synthetic timestamp exercises the dated approval contract.
				const overdueSnap = await health.observe({
					scopeId: goalId,
					supervisor: supSnap,
					probe: {
						...pending,
						approvals: pending.approvals?.map((a) => ({
							...a,
							requestedAt: Date.now() - 10000,
						})),
					},
				});
				const overdueFinding = overdueSnap.activeFindings.find(
					(f) => f.condition === "overdue_approval",
				);
				expect(overdueFinding).toBeDefined();
				expect(overdueFinding?.recovery.code).toBe(
					"hold_blocked_work_until_explicit_decision",
				);
				// Verify private question text was never leaked into health output!
				expect(JSON.stringify(overdueSnap)).not.toContain(
					"PRIVATE_QUESTION_MUST_NOT_APPEAR",
				);
				expect(overdueSnap.invariants.noUnsolicitedNotices).toBe(true);

				// Record explicit owner resolution -> recovers cleanly
				await db`insert into worker_owner_resolution(batch, revision, choice)
					values(${claimed.batch}, 'evt-1', 'approve')`;
				const afterApprovalRecover = await health.observe({
					scopeId: goalId,
					supervisor: supSnap,
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source: recoveredSourceExec,
							mandateId: "primary",
						}),
				});
				expect(afterApprovalRecover.overallStatus).toBe("healthy_idle");

				// --- 4. Uncertain operation (real pending billing receipt -> reconcile) ---
				const opId = `solo-uncertain-${crypto.randomUUID()}`;
				await billing.reserve(direct, {
					operationId: opId,
					resource: "tokens",
					maximum: 20,
				});
				await billing.start(direct, opId);
				await billing.settle(direct, opId, {
					resource: "tokens",
					actual: null,
				});

				const uncertainSnap = await health.observe({
					scopeId: goalId,
					supervisor: supSnap,
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source: recoveredSourceExec,
							mandateId: "primary",
						}),
				});
				const uncFinding = uncertainSnap.activeFindings.find(
					(f) => f.condition === "uncertain_operation",
				);
				if (!uncFinding) throw Error("Expected uncertain_operation finding");
				expect(uncFinding.recovery.code).toBe("reconcile_receipt_before_retry");
				expect(uncFinding.ageMs).toBeNull();
				expect(
					uncertainSnap.blockedWork.find((b) => b.entityKey === opId)?.sinceAt,
				).toBeNull();

				// Reconcile after independent receipt check -> recovers
				await billing.reconcile(direct, opId, {
					resource: "tokens",
					actual: 10,
				});
				const afterUncertainRecover = await health.observe({
					scopeId: goalId,
					supervisor: supSnap,
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source: recoveredSourceExec,
							mandateId: "primary",
							baselineModelSpend: 10,
						}),
				});
				expect(afterUncertainRecover.overallStatus).toBe("healthy_idle");

				// --- 5. Depleted budget (exhaust remaining 90 tokens -> inspect works -> raise ceiling) ---
				const spendOp = `solo-spend-${crypto.randomUUID()}`;
				await billing.reserve(direct, {
					operationId: spendOp,
					resource: "tokens",
					maximum: 90,
				});
				await billing.start(direct, spendOp);
				await billing.settle(direct, spendOp, {
					resource: "tokens",
					actual: 90,
				});

				const depletedSnap = await health.observe({
					scopeId: goalId,
					supervisor: supSnap,
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source: recoveredSourceExec,
							mandateId: "primary",
							baselineModelSpend: 100,
						}),
				});
				expect(
					depletedSnap.activeFindings.some(
						(f) => f.condition === "depleted_budget",
					),
				).toBe(true);
				expect(depletedSnap.invariants.noUnsolicitedNotices).toBe(true);

				// Raise person + workspace ceilings -> recovers without notice burst
				await billing.setLimit("person", direct.personId, "tokens", 500);
				await billing.setLimit("workspace", direct.workspaceId, "tokens", 500);
				const afterBudgetRecover = await health.observe({
					scopeId: goalId,
					supervisor: supSnap,
					probe: () =>
						probePostgresHealth({
							db,
							scope: "solo",
							direct,
							source: recoveredSourceExec,
							mandateId: "primary",
							baselineModelSpend: 100,
						}),
				});
				expect(afterBudgetRecover.overallStatus).toBe("healthy_idle");
				expect(afterBudgetRecover.invariants.noUnsolicitedNotices).toBe(true);
				await events.book(recoveredSourceExec, {
					key: "other",
					kind: "discovery",
					resource: "calendar",
					cursor: 0,
					reason: "Observe calendar",
					expiresAt: new Date("2099-01-01T00:00:00Z"),
					revision: null,
				});
				async function ingest(resource: string, version: number) {
					const next = {
						...change,
						resource,
						version,
						id: `${resource}-${version}`,
					};
					await events.ingest(
						recoveredSourceExec,
						next,
						createHmac("sha256", key)
							.update(envelope(recoveredSourceExec, next))
							.digest(),
					);
				}
				const readGap = () =>
					health.observe({
						scopeId: goalId,
						supervisor: supSnap,
						probe: () =>
							probePostgresHealth({
								db,
								scope: "solo",
								direct,
								source: recoveredSourceExec,
								mandateId: "primary",
								baselineModelSpend: 100,
							}),
					});
				await ingest("calendar", 1);
				await ingest("inbox", 3);
				const gap = await readGap();
				expect(
					gap.sources.find((s) => s.sourceId === "calendar-solo")?.gapCount,
				).toBe(1);
				expect(gap.overallStatus).toBe("degraded");
				await ingest("inbox", 2);
				expect((await readGap()).overallStatus).toBe("healthy_idle");
				await db`update identity_goal set work=false where person_id=${direct.personId} and workspace_id=${direct.workspaceId} and goal_id=${goalId}`;
				const [disabled] =
					await db`select revision from identity_authority where person_id=${direct.personId} and workspace_id=${direct.workspaceId} and goal_id=${goalId}`;
				const current = {
					...direct,
					executionId: crypto.randomUUID(),
					grantRevision: String(disabled.revision),
				};
				await db`insert into identity_execution(execution_id,person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
					values(${current.executionId},${direct.personId},${direct.workspaceId},${goalId},null,${current.grantRevision},${sessionId})`;
				const denied = await probePostgresHealth({
					db,
					scope: "solo",
					direct: current,
				});
				expect(denied.authorities?.[0]?.reason).toBe("authority_work_disabled");
				expect(denied.protectedDetailsWithheld).toBe(true);
			} finally {
				await db.close();
				await admin`drop database if exists ${admin(database)} with (force)`.simple();
			}
		}, 25_000);
	},
);

describe.skipIf(!socket)(
	"Operational health — synthetic TEAM real local runtime (disposable PostgreSQL + primary & teammate)",
	() => {
		let admin: SQL;

		beforeAll(() => {
			admin = new SQL({
				path: socket,
				database: "postgres",
				username: "synthetic",
				port: 5432,
			});
		});

		afterAll(async () => {
			await admin.close();
		});

		async function seedTeamFixture(db: SQL, goalId: string) {
			const personId = "team-owner";
			const workspaceId = "team-space";
			const sourceId = "calendar-team";
			const { sessionId, direct, source } = await seedIdentityBase(
				db,
				personId,
				workspaceId,
				goalId,
				sourceId,
			);

			// Primary agent is enrolled automatically by agent_enroll trigger on identity_person
			const [primaryAgent] = await db`
				select agent_id::text as id, revision::text as revision
				from agent_identity where person_id=${personId} and name='Mirla'
			`;
			const [teammateAgent] = await db`
				insert into agent_identity(person_id, name, responsibility, initiative, state)
				values(${personId}, 'Researcher', 'Track schedule dependencies', true, 'active')
				returning agent_id::text as id, revision::text as revision
			`;

			// Assign primary agent to direct + source executions
			await db`insert into agent_assignment(execution_id, person_id, agent_id, agent_revision)
				values(${direct.executionId}, ${personId}, ${primaryAgent.id}::uuid, ${primaryAgent.revision}::uuid)`;
			await db`insert into agent_assignment(execution_id, person_id, agent_id, agent_revision)
				values(${source.executionId}, ${personId}, ${primaryAgent.id}::uuid, ${primaryAgent.revision}::uuid)`;

			// Create teammate execution
			const peerExecId = crypto.randomUUID();
			await db`insert into identity_execution(execution_id, person_id, workspace_id, goal_id, source_id, grant_revision, session_id)
				values(${peerExecId}, ${personId}, ${workspaceId}, ${goalId}, null, ${direct.grantRevision}, ${sessionId})`;
			await db`insert into agent_assignment(execution_id, person_id, agent_id, agent_revision)
				values(${peerExecId}, ${personId}, ${teammateAgent.id}::uuid, ${teammateAgent.revision}::uuid)`;

			const primaryExec: Execution = {
				...direct,
				agentId: primaryAgent.id,
				agentRevision: primaryAgent.revision,
			};
			const sourceExec: Execution = {
				...source,
				agentId: primaryAgent.id,
				agentRevision: primaryAgent.revision,
			};
			const peerExec: Execution = {
				...direct,
				executionId: peerExecId,
				agentId: teammateAgent.id,
				agentRevision: teammateAgent.revision,
			};

			const billing = new Billing(db);
			await billing.setLimit("person", personId, "tokens", 1_000);
			await billing.setLimit("workspace", workspaceId, "tokens", 1_000);
			await db`insert into agent_limit(agent_id, resource, ceiling) values(${primaryAgent.id}::uuid, 'tokens', 500)`;
			await db`insert into agent_limit(agent_id, resource, ceiling) values(${teammateAgent.id}::uuid, 'tokens', 100)`;

			const goals = new Goals(db);
			const rootTaskId = await goals.create(
				primaryExec,
				{
					outcome: "Keep team itinerary coherent",
					success: "Verified shared plan",
					audience: "Owner",
					stop: "Confirmed",
					inputs: { city: "Bogota" },
					capabilities: ["calendar.read"],
				},
				new Date("2099-01-01T00:00:00Z"),
				"tokens",
				200,
			);
			const [goalRow] =
				await db`select goal::text as goal from commitment_task where id=${rootTaskId}::uuid`;
			// Park root task in waiting so healthy-idle measurement exercises zero model spend.
			await db`update commitment_task set state='waiting' where id=${rootTaskId}::uuid`;

			// Give teammate its own active idle mandate scope for child-process lifecycle testing.
			const peerGoalId = `${goalId}-peer`;
			await db`insert into identity_goal(person_id, workspace_id, goal_id, state, work, notify, initiative, expires_at)
				values(${personId}, ${workspaceId}, ${peerGoalId}, 'active', true, true, true, '2099-01-01T00:00:00Z')`;
			const [peerAuth] = await db`
				select revision from identity_authority
				where person_id=${personId} and workspace_id=${workspaceId} and goal_id=${peerGoalId}
			`;
			const peerWorkerExecId = crypto.randomUUID();
			await db`insert into identity_execution(execution_id, person_id, workspace_id, goal_id, source_id, grant_revision, session_id)
				values(${peerWorkerExecId}, ${personId}, ${workspaceId}, ${peerGoalId}, null, ${String(peerAuth.revision)}, ${sessionId})`;
			await db`insert into agent_assignment(execution_id, person_id, agent_id, agent_revision)
				values(${peerWorkerExecId}, ${personId}, ${teammateAgent.id}::uuid, ${teammateAgent.revision}::uuid)`;
			const peerWorkerExec: Execution = {
				executionId: peerWorkerExecId,
				personId,
				workspaceId,
				goalId: peerGoalId,
				sourceId: null,
				grantRevision: String(peerAuth.revision),
				agentId: teammateAgent.id,
				agentRevision: teammateAgent.revision,
			};

			// Create a delegated teammate branch task
			const [branch] = await db`
				insert into commitment_task(goal, parent, revision, assignment, share, state, reason)
				values(${goalRow.goal}::uuid, ${rootTaskId}::uuid, 1,
				       '{"outcome":"Verify venue","stop":"Verified","inputs":{},"capabilities":["calendar.read"]}'::jsonb,
				       100, 'waiting', 'delegated')
				returning id::text as id
			`;
			await db`
				insert into agent_task(task, agent_id, root_id, sender, receiver)
				values(${branch.id}::uuid, ${teammateAgent.id}::uuid, ${primaryAgent.id}::uuid, ${primaryAgent.id}::uuid, ${teammateAgent.id}::uuid)
			`;

			return {
				sessionId,
				primaryExec,
				sourceExec,
				peerExec,
				peerWorkerExec,
				primaryAgentId: primaryAgent.id as string,
				teammateAgentId: teammateAgent.id as string,
				rootTaskId,
				branchTaskId: branch.id as string,
				billing,
			};
		}

		test("team healthy idle + all 6 team faults injected and recovered separately (strictly separate from solo)", async () => {
			const { database, db } = await createTempDatabase(
				admin,
				"health_team_runtime",
				TEAM_MIGRATIONS,
			);
			const goalId = `team-goal-${crypto.randomUUID().slice(0, 8)}`;
			const key = randomBytes(32);
			const hex = key.toString("hex");
			const team = await seedTeamFixture(db, goalId);

			const health = createOperationalHealthObserver({
				scope: "team",
				maxRestarts: 2,
				approvalOverdueMs: 500,
			});

			const supervisor = createSupervisor({
				enabled: true,
				maxRestarts: 2,
				baseBackoffMs: 25,
				maxBackoffMs: 100,
				onEvent: health.onSupervisorEvent,
			});

			const teammatePids: number[] = [];
			supervisor.register({
				id: "team-primary",
				async open(attempt) {
					const cfg: HealthChildConfig = {
						database,
						mandateId: "team-primary",
						direct: team.primaryExec,
						source: team.sourceExec,
						hex,
						attempt,
						leaseMs: 5_000,
						behavior: "healthy-idle",
					};
					const child = await spawnSupervisorChild({
						onProcessSignal: health.processHook("team-primary"),
						entry: childEntry,
						env: {
							PATH: process.env.PATH,
							MIRLA_TEST_SOCKET: socket,
							MIRLA_SUPERVISOR_CONFIG: JSON.stringify(cfg),
						},
					});

					return child;
				},
			});
			supervisor.register({
				id: "team-researcher",
				async open(attempt) {
					const cfg: HealthChildConfig = {
						database,
						mandateId: "team-researcher",
						direct: team.peerWorkerExec,
						source: null,
						hex,
						attempt,
						leaseMs: 5_000,
						behavior: "crash-once-then-recover",
					};
					const child = await spawnSupervisorChild({
						onProcessSignal: health.processHook("team-researcher"),
						entry: childEntry,
						env: {
							PATH: process.env.PATH,
							MIRLA_TEST_SOCKET: socket,
							MIRLA_SUPERVISOR_CONFIG: JSON.stringify(cfg),
						},
					});
					teammatePids.push(child.pid);

					return child;
				},
			});

			try {
				await supervisor.start();

				// --- 1. Team lost_worker on teammate child -> bounded restart recovers while primary stays healthy ---
				await supervisor.request("team-primary");
				await supervisor.request("team-researcher");
				await supervisor.waitFor(
					(s) =>
						s.mandates["team-primary"].state === "idle" &&
						s.mandates["team-primary"].dispatches >= 1 &&
						s.mandates["team-researcher"].restarts === 1 &&
						s.mandates["team-researcher"].state === "idle",
					10_000,
				);
				expect(teammatePids).toHaveLength(2);
				expect(teammatePids[0]).not.toBe(teammatePids[1]);

				// Verify team healthy idle + zero DB writes + short passed + elapsed pending
				await installWriteAuditTrigger(db, "team_idle_writes");
				const beforeIdle = await captureIdleCounters(
					db,
					team.primaryExec,
					"team_idle_writes",
				);
				const shortIdle = await health.measureShortIdle({
					scopeId: goalId,
					durationMs: 100,
					supervisor,
					readCounters: () =>
						captureIdleCounters(db, team.primaryExec, "team_idle_writes"),
				});
				await expect(
					probePostgresHealth({
						db,
						scope: "solo",
						direct: team.primaryExec,
						peer: team.peerExec,
					}),
				).rejects.toThrow("Solo health cannot include a teammate");
				const healthyTeamSnap = await health.observe({
					scopeId: goalId,
					supervisor: () => supervisor.snapshot(),
					probe: () =>
						probePostgresHealth({
							db,
							scope: "team",
							direct: team.primaryExec,
							source: team.sourceExec,
							peer: team.peerExec,
							mandateId: "team-primary",
						}),
					shortIdle,
				});
				const afterIdle = await captureIdleCounters(
					db,
					team.primaryExec,
					"team_idle_writes",
				);

				expect(healthyTeamSnap.scope).toBe("team");
				expect(healthyTeamSnap.overallStatus).toBe("healthy_idle");
				expect(shortIdle.status).toBe("passed");
				expect(healthyTeamSnap.elapsedIdle.status).toBe("pending");
				expect(beforeIdle.dbWrites).not.toBeNull();
				expect(afterIdle.dbWrites).not.toBeNull();
				expect((afterIdle.dbWrites ?? 0) - (beforeIdle.dbWrites ?? 0)).toBe(0);
				expect(afterIdle.modelSpend - beforeIdle.modelSpend).toBe(0);
				expect(afterIdle.unsolicitedNotices).toBe(0);
				expect(beforeIdle.unsolicitedNotices).toBe(0);

				// --- 2. Team disconnected_source ---
				const discTeamSnap = await health.observe({
					scopeId: goalId,
					supervisor: () => supervisor.snapshot(),
					probe: () =>
						probePostgresHealth({
							db,
							scope: "team",
							direct: team.primaryExec,
							source: team.sourceExec,
							peer: team.peerExec,
							sourceConnected: false,
							mandateId: "team-primary",
						}),
				});
				expect(
					discTeamSnap.activeFindings.some(
						(f) => f.condition === "disconnected_source",
					),
				).toBe(true);
				expect(
					(
						await health.observe({
							scopeId: goalId,
							supervisor: () => supervisor.snapshot(),
							probe: () =>
								probePostgresHealth({
									db,
									scope: "team",
									direct: team.primaryExec,
									source: team.sourceExec,
									peer: team.peerExec,
									sourceConnected: true,
									mandateId: "team-primary",
								}),
						})
					).overallStatus,
				).toBe("healthy_idle");

				// --- 3. Team expired_authority (pause teammate -> detected, zero bypass -> reactivate & re-pin) ---
				await db`update agent_identity set state='paused' where agent_id=${team.teammateAgentId}::uuid`;
				const pausedPeerSnap = await health.observe({
					scopeId: goalId,
					supervisor: () => supervisor.snapshot(),
					probe: () =>
						probePostgresHealth({
							db,
							scope: "team",
							direct: team.primaryExec,
							source: team.sourceExec,
							peer: team.peerExec,
							mandateId: "team-researcher",
						}),
				});
				expect(
					pausedPeerSnap.activeFindings.some(
						(f) => f.condition === "expired_authority",
					),
				).toBe(true);
				expect(pausedPeerSnap.invariants.expiredAccessBlocked).toBe(true);
				expect(
					pausedPeerSnap.dependencies.find((d) => d.kind === "teammate")
						?.status,
				).toBe("unavailable");

				// Reactivate teammate with fresh agent_assignment revision
				const [reactivated] = await db`
					update agent_identity set state='active'
					where agent_id=${team.teammateAgentId}::uuid
					returning revision::text as revision
				`;
				const freshPeerExecId = crypto.randomUUID();
				await db`insert into identity_execution(execution_id, person_id, workspace_id, goal_id, source_id, grant_revision, session_id)
					values(${freshPeerExecId}, ${team.primaryExec.personId}, ${team.primaryExec.workspaceId}, ${goalId}, null, ${team.primaryExec.grantRevision}, ${team.sessionId})`;
				await db`insert into agent_assignment(execution_id, person_id, agent_id, agent_revision)
					values(${freshPeerExecId}, ${team.primaryExec.personId}, ${team.teammateAgentId}::uuid, ${reactivated.revision}::uuid)`;
				const freshPeerExec: Execution = {
					...team.peerExec,
					executionId: freshPeerExecId,
					agentRevision: reactivated.revision,
				};
				expect(
					(
						await health.observe({
							scopeId: goalId,
							supervisor: () => supervisor.snapshot(),
							probe: () =>
								probePostgresHealth({
									db,
									scope: "team",
									direct: team.primaryExec,
									source: team.sourceExec,
									peer: freshPeerExec,
									mandateId: "team-researcher",
								}),
						})
					).overallStatus,
				).toBe("healthy_idle");

				// --- 4. Team overdue_approval (delegate fresh branch after reactivation -> approval.requested past expires_at -> resolve) ---
				const [teamGoalRow] =
					await db`select goal::text as goal from commitment_task where id=${team.rootTaskId}::uuid`;
				const [activeBranch] = await db`
					insert into commitment_task(goal, parent, revision, assignment, share, state, reason)
					values(${teamGoalRow.goal}::uuid, ${team.rootTaskId}::uuid, 1,
					       '{"outcome":"Verify venue post-reactivation","stop":"Verified","inputs":{},"capabilities":["calendar.read"]}'::jsonb,
					       100, 'waiting', 'delegated')
					returning id::text as id
				`;
				await db`
					insert into agent_task(task, agent_id, root_id, sender, receiver)
					values(${activeBranch.id}::uuid, ${team.teammateAgentId}::uuid, ${team.primaryAgentId}::uuid, ${team.primaryAgentId}::uuid, ${team.teammateAgentId}::uuid)
				`;

				const [delegationEvent] = await db`
					insert into agent_event(owner_id, sender, recipient, branch, revision, correlation, cause, kind, request_id, request, expires_at)
					values(${team.primaryExec.personId}, ${team.primaryAgentId}::uuid, ${team.teammateAgentId}::uuid,
					       ${activeBranch.id}::uuid, 1, ${team.rootTaskId}::uuid, null,
					       'delegation.requested', 'req-1', '{"task":"verify"}'::jsonb, '2099-01-01T00:00:00Z')
					returning id::text as id
				`;
				await db`
					insert into agent_event(owner_id, sender, recipient, branch, revision, correlation, cause, kind, request_id, request, expires_at)
					values(${team.primaryExec.personId}, ${team.teammateAgentId}::uuid, ${team.primaryAgentId}::uuid,
					       ${activeBranch.id}::uuid, 1, ${team.rootTaskId}::uuid, ${delegationEvent.id}::uuid,
					       'approval.requested', 'appr-1', '{"action":"hold"}'::jsonb, clock_timestamp() - interval '10 seconds')
				`;

				const teamApprovalProbe = await probePostgresHealth({
					db,
					scope: "team",
					direct: team.primaryExec,
					source: team.sourceExec,
					peer: freshPeerExec,
					mandateId: "team-researcher",
				});
				expect(teamApprovalProbe.approvals).toHaveLength(1);
				const teamApprovalSnap = await health.observe({
					scopeId: goalId,
					supervisor: () => supervisor.snapshot(),
					probe: teamApprovalProbe,
				});
				expect(teamApprovalProbe.approvals?.[0].requestedAt).toBeNull();
				expect(teamApprovalSnap.evidenceGaps.map((g) => g.surface)).toContain(
					"approval",
				);
				expect(
					teamApprovalSnap.activeFindings.map((f) => f.condition),
				).toContain("overdue_approval");
				expect(teamApprovalSnap.invariants.noUnsolicitedNotices).toBe(true);

				// Finalize branch completion -> resolves overdue_approval
				await db`
					insert into agent_event(owner_id, sender, recipient, branch, revision, correlation, cause, kind, request_id, request, expires_at, finalized)
					values(${team.primaryExec.personId}, ${team.teammateAgentId}::uuid, ${team.primaryAgentId}::uuid,
					       ${activeBranch.id}::uuid, 1, ${team.rootTaskId}::uuid, ${delegationEvent.id}::uuid,
					       'work.completed', 'done-1', '{"status":"ok"}'::jsonb, '2099-01-01T00:00:00Z', true)
				`;
				expect(
					(
						await health.observe({
							scopeId: goalId,
							supervisor: () => supervisor.snapshot(),
							probe: () =>
								probePostgresHealth({
									db,
									scope: "team",
									direct: team.primaryExec,
									source: team.sourceExec,
									peer: freshPeerExec,
									mandateId: "team-researcher",
								}),
						})
					).overallStatus,
				).toBe("healthy_idle");

				// --- 5. Team uncertain_operation (pending receipt linked to teammate branch -> settle) ---
				const teamOpId = `team-op-${crypto.randomUUID()}`;
				await team.billing.reserve(freshPeerExec, {
					operationId: teamOpId,
					resource: "tokens",
					maximum: 40,
				});
				await team.billing.start(freshPeerExec, teamOpId);
				await team.billing.settle(freshPeerExec, teamOpId, {
					resource: "tokens",
					actual: null,
				});
				await db`insert into commitment_effect(operation_id, task, revision, capability)
					values(${teamOpId}, ${activeBranch.id}::uuid, 1, 'calendar.read')`;

				const teamUncSnap = await health.observe({
					scopeId: goalId,
					supervisor: () => supervisor.snapshot(),
					probe: () =>
						probePostgresHealth({
							db,
							scope: "team",
							direct: team.primaryExec,
							source: team.sourceExec,
							peer: freshPeerExec,
							mandateId: "team-researcher",
						}),
				});
				expect(
					teamUncSnap.activeFindings.some(
						(f) =>
							f.condition === "uncertain_operation" &&
							f.agentId === team.teammateAgentId,
					),
				).toBe(true);
				await team.billing.reconcile(freshPeerExec, teamOpId, {
					resource: "tokens",
					actual: 40,
				});
				expect(
					(
						await health.observe({
							scopeId: goalId,
							supervisor: () => supervisor.snapshot(),
							probe: () =>
								probePostgresHealth({
									db,
									scope: "team",
									direct: team.primaryExec,
									source: team.sourceExec,
									peer: freshPeerExec,
									mandateId: "team-researcher",
									baselineModelSpend: 40,
								}),
						})
					).overallStatus,
				).toBe("healthy_idle");

				// --- 6. Team depleted_budget (exhaust teammate's 100-token agent_limit via branch effect) ---
				const teamSpendOp = `team-spend-${crypto.randomUUID()}`;
				await team.billing.reserve(freshPeerExec, {
					operationId: teamSpendOp,
					resource: "tokens",
					maximum: 60,
				});
				await team.billing.start(freshPeerExec, teamSpendOp);
				await team.billing.settle(freshPeerExec, teamSpendOp, {
					resource: "tokens",
					actual: 60,
				});
				await db`insert into commitment_effect(operation_id, task, revision, capability)
					values(${teamSpendOp}, ${activeBranch.id}::uuid, 1, 'calendar.read')`;

				const teamBudgetSnap = await health.observe({
					scopeId: goalId,
					supervisor: () => supervisor.snapshot(),
					probe: () =>
						probePostgresHealth({
							db,
							scope: "team",
							direct: team.primaryExec,
							source: team.sourceExec,
							peer: freshPeerExec,
							mandateId: "team-researcher",
							baselineModelSpend: 100,
						}),
				});
				expect(
					teamBudgetSnap.activeFindings.some(
						(f) =>
							f.condition === "depleted_budget" &&
							f.agentId === team.teammateAgentId,
					),
				).toBe(true);

				// Raise teammate limit -> recovers to healthy_idle
				await db`update agent_limit set ceiling=500 where agent_id=${team.teammateAgentId}::uuid and resource='tokens'`;
				const afterTeamBudgetRecover = await health.observe({
					scopeId: goalId,
					supervisor: () => supervisor.snapshot(),
					probe: () =>
						probePostgresHealth({
							db,
							scope: "team",
							direct: team.primaryExec,
							source: team.sourceExec,
							peer: freshPeerExec,
							mandateId: "team-researcher",
							baselineModelSpend: 100,
						}),
				});
				expect(afterTeamBudgetRecover.overallStatus).toBe("healthy_idle");
				expect(afterTeamBudgetRecover.elapsedIdle.status).toBe("pending");
				const primaryOp = crypto.randomUUID();
				await team.billing.reserve(team.primaryExec, {
					operationId: primaryOp,
					resource: "tokens",
					maximum: 1,
				});
				await team.billing.start(team.primaryExec, primaryOp);
				await db`insert into commitment_effect(operation_id,task,revision,capability) values(${primaryOp},${team.rootTaskId}::uuid,1,'calendar.read')`;
				const inspectTeam = () =>
					probePostgresHealth({
						db,
						scope: "team",
						direct: team.primaryExec,
						source: team.sourceExec,
						peer: freshPeerExec,
						mandateId: "team-primary",
					});
				expect(
					(await inspectTeam()).uncertainOperations?.find(
						(op) => op.operationId === primaryOp,
					)?.agentId,
				).toBe(team.primaryAgentId);
				const inFlight = await inspectTeam();
				expect(
					inFlight.uncertainOperations?.find(
						(op) => op.operationId === primaryOp,
					)?.observedAt,
				).toBeNull();
				const delayed = createOperationalHealthObserver({
					scope: "team",
					uncertainAgeMs: 60000,
				});
				const incompleteStart = await delayed.observe({
					scopeId: goalId,
					supervisor: supervisor.snapshot(),
					probe: inFlight,
				});
				expect(
					incompleteStart.activeFindings.some(
						(f) =>
							f.entityKey === primaryOp &&
							f.condition === "uncertain_operation" &&
							f.ageMs === null,
					),
				).toBe(true);
				await team.billing.settle(team.primaryExec, primaryOp, {
					resource: "tokens",
					actual: 0,
				});
				await db`alter table delivery_discovery_receipt rename to unavailable_discovery_receipt`;
				expect((await inspectTeam()).unsolicitedNotices).toBeNull();
				expect(
					(await captureIdleCounters(db, team.primaryExec)).unsolicitedNotices,
				).toBeNull();
				await db`alter table unavailable_discovery_receipt rename to delivery_discovery_receipt`;
				await db`alter table delivery_receipt rename to unavailable_receipt`;
				expect(
					(await captureIdleCounters(db, team.primaryExec)).unsolicitedNotices,
				).toBeNull();
				await db`alter table worker_owner_resolution rename to unavailable_resolution`;
				expect((await inspectTeam()).requiredEvidencePresent?.approvals).toBe(
					false,
				);
			} finally {
				await supervisor.stop();
				await db.close();
				await admin`drop database if exists ${admin(database)} with (force)`.simple();
			}
		}, 30_000);
	},
);

function probePostgresHealth(config: Parameters<typeof rawProbe>[0]) {
	return rawProbe({
		sourceConnected: true,
		baselineNotices: 0,
		baselineModelSpend: 0,
		providerDependency: { status: "ok", observedAt: Date.now() },
		...config,
	});
}

test("incomplete observations preserve unresolved faults and discard diagnostics", async () => {
	const now = Date.now();
	const health = createOperationalHealthObserver({
		scope: "solo",
		clock: () => new Date(now),
	});
	const prior = health.processHook("primary"),
		current = health.processHook("primary");
	prior({ phase: "startup", alive: true, pid: 1, lastSeenAt: now });
	current({ phase: "startup", alive: true, pid: 2, lastSeenAt: now });
	prior({ phase: "exit", alive: false, pid: 1, lastSeenAt: now });
	const request = {
		scopeId: "one",
		supervisor: makeHealthySupervisorSnapshot(),
	};
	const probe = makeHealthyProbe(now);
	const bad = await health.observe({
		...request,
		probe: {
			...probe,
			sources: probe.sources?.map((s) => ({
				...s,
				connected: false,
				detail: "PRIVATE_MARKER",
			})),
		},
	});
	expect(bad.activeFindings.map((f) => f.condition)).toEqual([
		"disconnected_source",
	]);
	expect(JSON.stringify(bad)).not.toContain("PRIVATE_MARKER");
	for (const sample of [
		{ ...probe, observedAt: now + 1 },
		{ ...probe, observedAt: now - 90000 },
		{ ...probe, sources: null, budgets: [] },
		{
			...probe,
			sources: null,
			budgets: probe.budgets?.map((b) => ({ ...b, available: Number.NaN })),
		},
		{
			...probe,
			sources: null,
			authorities: probe.authorities?.map((a) => ({ ...a, observedAt: null })),
		},
		() => {
			throw Error("PRIVATE_MARKER");
		},
	]) {
		const snap = await health.observe({ ...request, probe: sample });
		expect(snap.evidenceState).not.toBe("present");
		expect(snap.activeFindings).toHaveLength(1);
		expect(
			snap.blockedWork.some(
				(b) =>
					b.condition === "disconnected_source" &&
					b.evidenceState === "missing",
			),
		).toBe(true);
		expect(JSON.stringify(snap)).not.toContain("PRIVATE_MARKER");
	}
	expect((await health.observe({ ...request, probe })).overallStatus).toBe(
		"healthy_idle",
	);
	await expect(
		health.observe({ ...request, scopeId: "two", probe }),
	).rejects.toThrow("separate health observer");
});

function observeLocalHealth(now: number, maxFindings = 128) {
	const health = createOperationalHealthObserver({
		scope: "solo",
		maxFindings,
		clock: () => new Date(now),
	});
	health.recordProcessSignal("primary", {
		pid: 1,
		alive: true,
		lastSeenAt: now,
	});
	return (probe: HealthProbeData) =>
		health.observe({
			scopeId: "scope",
			supervisor: makeHealthySupervisorSnapshot(),
			probe,
		});
}

test("known idle activity and contradictory balances prevent healthy status", async () => {
	const now = Date.now();
	const observe = observeLocalHealth(now);
	const base = makeHealthyProbe(now);
	for (const patch of [{ idleModelSpend: 1 }, { unsolicitedNotices: 1 }]) {
		const snap = await observe({ ...base, ...patch });
		expect(snap.overallStatus).toBe("unhealthy");
		expect([
			snap.invariants.zeroIdleModelSpend,
			snap.invariants.noUnsolicitedNotices,
		]).toContain(false);
	}
	for (const patch of [
		{ spent: -1, available: 1001 },
		{ available: 1001 },
		{ available: 989 },
		{ reserved: -1, available: 991 },
		{ ceiling: 999 },
	]) {
		const snap = await observe({
			...base,
			budgets: base.budgets?.map((b) => ({ ...b, ...patch })),
		});
		expect(snap.evidenceGaps.some((g) => g.surface === "budget")).toBe(true);
		expect(snap.overallStatus).toBe("incomplete");
	}
	const exhausted = await observe({
		...base,
		budgets: base.budgets?.map((b) => ({ ...b, available: 0, reserved: 990 })),
	});
	expect(exhausted.evidenceState).toBe("present");
	expect(exhausted.activeFindings[0].condition).toBe("depleted_budget");
	expect((await observe(base)).overallStatus).toBe("healthy_idle");
});

test("source failures still block work when other source evidence is missing", async () => {
	const now = Date.now();
	const base = makeHealthyProbe(now);
	for (const patch of [
		{ connected: null, grantActive: false },
		{ connected: false, grantActive: null },
		{ connected: false, gapCount: -1 },
		{ connected: false, lastCheckedAt: null },
	]) {
		const observe = observeLocalHealth(now);
		const snap = await observe({
			...base,
			sources: base.sources?.map((s) => ({ ...s, ...patch })),
		});
		expect(snap.overallStatus).toBe("unhealthy");
		expect(snap.evidenceState).toBe("missing");
		expect(snap.activeFindings).toMatchObject([
			{ condition: "disconnected_source", severity: "critical" },
		]);
		expect(snap.blockedWork).toMatchObject([
			{ condition: "disconnected_source" },
		]);
		expect((await observe(base)).overallStatus).toBe("healthy_idle");
	}
});

test("invalid source gap counts cannot prove healthy idle", async () => {
	const now = Date.now();
	const base = makeHealthyProbe(now);
	const observe = observeLocalHealth(now);
	for (const gapCount of [
		-1,
		0.5,
		NaN,
		Infinity,
		Number.MAX_SAFE_INTEGER + 1,
	]) {
		const snap = await observe({
			...base,
			sources: base.sources?.map((s) => ({ ...s, gapCount })),
		});
		expect(snap.overallStatus).toBe("incomplete");
		expect(snap.pendingProofs).toContain(
			"source_gap_count_invalid:calendar-main",
		);
	}
	expect((await observe(base)).overallStatus).toBe("healthy_idle");
});

test("partial inventories cannot resolve absent entities", async () => {
	const now = Date.now();
	const observe = observeLocalHealth(now);
	const base = makeHealthyProbe(now);
	const partial = { ...base, requiredEvidencePresent: {} };
	const observed = await observe({
		...base,
		sources: base.sources?.map((s) => ({
			...s,
			sourceId: "travel",
			connected: false,
		})),
		budgets: base.budgets?.map((b) => ({
			...b,
			entityKey: "workspace:two",
			spent: 1000,
			available: 0,
		})),
		authorities: base.authorities?.map((a) => ({
			...a,
			entityKey: "peer",
			valid: false,
		})),
		approvals: [
			{ entityKey: "request", requestedAt: now - 600000, pending: true },
		],
		uncertainOperations: [
			{ operationId: "op", state: "pending", observedAt: now },
		],
	});
	expect(observed.activeFindings).toHaveLength(5);
	for (const sample of [
		partial,
		{ ...partial, requiredEvidencePresent: { sources: false } },
	]) {
		const snap = await observe(sample);
		expect(snap.activeFindings).toHaveLength(5);
		expect(snap.evidenceState).toBe("missing");
		expect(
			snap.recentTransitions.some((t) => t.transition === "resolved"),
		).toBe(false);
	}
	const complete = await observe({
		...base,
		requiredEvidencePresent: {
			authority: true,
			budgets: true,
			approvals: true,
			uncertainOperations: true,
		},
	});
	expect(complete.activeFindings.map((f) => f.entityKey)).toEqual(["travel"]);
	const restored = await observe({
		...base,
		sources: base.sources?.map((s) => ({ ...s, sourceId: "travel" })),
	});
	expect(restored.overallStatus).toBe("healthy_idle");
	expect(
		restored.recentTransitions.filter((t) => t.transition === "resolved"),
	).toHaveLength(5);
});

test("capacity pressure cannot evict a missing source", async () => {
	const now = Date.now();
	const observe = observeLocalHealth(now, 1);
	const base = makeHealthyProbe(now);
	const disconnected = (sourceId: string) => ({
		...base,
		sources: base.sources?.map((s) => ({ ...s, sourceId, connected: false })),
	});
	await observe(disconnected("travel"));
	const full = await observe(disconnected("calendar-main"));
	expect(full.pendingProofs).toContain("finding_capacity_reached");
	expect((await observe(base)).activeFindings.map((f) => f.entityKey)).toEqual([
		"travel",
	]);
	const complete = await observe({
		...base,
		requiredEvidencePresent: { sources: true },
	});
	expect(complete.overallStatus).toBe("healthy_idle");
});

test("partial evidence preserves known faults and independently marks gaps", async () => {
	const now = Date.now(),
		base = makeHealthyProbe(now);
	for (const timestamp of [null, -1, NaN, now + 1]) {
		const snap = await observeLocalHealth(now)({
			...base,
			requiredEvidencePresent: {
				process: false,
				authority: false,
				approvals: false,
				budgets: false,
				uncertainOperations: false,
			},
			sources: base.sources?.map((s) => ({
				...s,
				subscriptionActive: false,
				lastCheckedAt: timestamp,
			})),
			authorities: [{ entityKey: "scope", observedAt: now, valid: false }],
			approvals: [
				{
					entityKey: "request",
					requestedAt: timestamp,
					expiresAt: now,
					pending: true,
				},
			],
			uncertainOperations: [
				{ operationId: "op", observedAt: timestamp, state: "started" },
			],
			budgets: base.budgets?.map((b) => ({
				...b,
				available: 0,
				spent: b.ceiling,
			})),
		});
		expect(snap.overallStatus).toBe("unhealthy");
		expect(snap.activeFindings.map((f) => f.condition).sort()).toEqual([
			"depleted_budget",
			"expired_authority",
			"overdue_approval",
			"uncertain_operation",
		]);
		for (const key of ["scope", "calendar-main", "op", "request"])
			expect(snap.evidenceGaps.some((g) => g.entityKey === key)).toBe(true);
	}
});

test("retire recovered findings before admitting new critical faults at capacity", async () => {
	const now = Date.now(),
		base = makeHealthyProbe(now),
		observe = observeLocalHealth(now, 1);
	const warning = { entityKey: "late", requestedAt: 1, pending: true };
	await observe({ ...base, approvals: [warning] });
	const fault = {
		entityKey: "expired",
		requestedAt: now,
		expiresAt: now,
		pending: true,
	};
	const snap = await observe({ ...base, approvals: [fault] });
	expect(snap.activeFindings.map((f) => f.entityKey)).toEqual(["expired"]);
	expect(snap.evidenceGaps).toEqual([]);
	const priority = await observeLocalHealth(
		now,
		1,
	)({ ...base, approvals: [warning, warning, fault] });
	expect(priority.activeFindings.map((f) => f.entityKey)).toEqual(["expired"]);
	expect(priority.pendingProofs).toContain("finding_capacity_reached");
});

test("inactive supervisor and missing process signals never establish healthy idle", async () => {
	const now = Date.now(),
		base = makeHealthyProbe(now),
		sup = makeHealthySupervisorSnapshot();
	for (const state of ["backoff", "exhausted", "stopped", "idle"] as const) {
		const health = createOperationalHealthObserver({
			scope: "solo",
			clock: () => new Date(now),
		});
		const supervisor = makeHealthySupervisorSnapshot({
			primary: { ...sup.mandates.primary, state, spawns: 0 },
		});
		const snap = await health.observe({
			scopeId: "scope",
			supervisor:
				state === "idle" ? { ...supervisor, status: "stopped" } : supervisor,
			probe: base,
		});
		expect(snap.evidenceGaps.map((g) => g.surface)).toContain("process");
		expect(snap.overallStatus).not.toBe("healthy_idle");
	}
	expect(
		(
			await observeLocalHealth(now)({
				...base,
				requiredEvidencePresent: { process: false },
			})
		).overallStatus,
	).toBe("incomplete");
});

test("undated and stale samples preserve faults without crediting idle zeros", async () => {
	const now = Date.now(),
		base = makeHealthyProbe(now);
	for (const observedAt of [undefined, now + 1, now - 90000]) {
		const observe = observeLocalHealth(now);
		const fault = await observe({
			...base,
			observedAt,
			idleModelSpend: 1,
			authorities: [{ entityKey: "denied", valid: false, observedAt: now }],
		});
		expect(fault.activeFindings.map((f) => f.condition)).toContain(
			"expired_authority",
		);
		expect(fault.invariants.zeroIdleModelSpend).toBe(false);
		expect(fault.invariants.noUnsolicitedNotices).toBeNull();
		expect(fault.overallStatus).toBe("unhealthy");
	}
});

test("stopped, empty and exhausted supervisors cannot establish short idle", async () => {
	const health = createOperationalHealthObserver({ scope: "solo" });
	const sup = makeHealthySupervisorSnapshot();
	for (const snapshot of [
		{ ...sup, status: "stopped" as const },
		makeHealthySupervisorSnapshot({}),
		makeHealthySupervisorSnapshot({
			primary: { ...sup.mandates.primary, state: "exhausted" },
		}),
	]) {
		const receipt = await health.measureShortIdle({
			scopeId: "goal",
			durationMs: 50,
			supervisor: {
				snapshot: () => snapshot,
				measureIdle: async () => {
					throw Error("unexpected measurement");
				},
			},
			readCounters: () => ({
				modelSpend: 0,
				unsolicitedNotices: 0,
				dbWrites: 0,
			}),
		});
		expect(receipt.status).toBe("pending");
		expect(receipt.evidenceState).toBe("missing");
	}
});

test("session events cannot revive a child after its exit", async () => {
	const now = Date.now(),
		health = createOperationalHealthObserver({
			scope: "solo",
			clock: () => new Date(now),
		});
	const input = {
		scopeId: "scope",
		supervisor: makeHealthySupervisorSnapshot(),
		probe: makeHealthyProbe(now),
	};
	const signal = health.processHook("primary");
	signal({ phase: "startup", pid: 7, alive: true, lastSeenAt: now });
	signal({ phase: "exit", pid: 7, alive: false, lastSeenAt: now });
	signal({ phase: "dispatch", pid: 7, alive: true, lastSeenAt: now });
	for (const type of ["intake", "mandate_opened", "dispatch_done"] as const) {
		health.onSupervisorEvent({ type, mandateId: "primary", at: now });
		const snap = await health.observe(input);
		expect(snap.processes[0].alive).toBe(false);
		expect(snap.activeFindings.map((f) => f.condition)).toContain(
			"lost_worker",
		);
	}
	health.processHook("primary")({
		phase: "startup",
		pid: 8,
		alive: true,
		lastSeenAt: now,
	});
	expect((await health.observe(input)).overallStatus).toBe("healthy_idle");
});

test("idle requires evidence of both spend and notices", async () => {
	const now = Date.now(),
		base = makeHealthyProbe(now);
	for (const patch of [
		{ idleModelSpend: null },
		{ unsolicitedNotices: null },
	]) {
		const snap = await observeLocalHealth(now)({ ...base, ...patch });
		expect(snap.overallStatus).toBe("incomplete");
		expect(snap.evidenceState).toBe("missing");
	}
});

test("independent gaps leave only unresolved entities blocked", async () => {
	const now = Date.now(),
		base = makeHealthyProbe(now),
		observe = observeLocalHealth(now);
	const approvals = ["resolved", "unknown"].map((entityKey) => ({
		entityKey,
		pending: true,
		requestedAt: now,
		expiresAt: now,
	}));
	const before = await observe({
		...base,
		approvals,
		sources: base.sources?.map((s) => ({ ...s, connected: false })),
	});
	expect(before.activeFindings).toHaveLength(3);
	const after = await observe({
		...base,
		approvals: [{ entityKey: "unknown", pending: true, requestedAt: null }],
		uncertainOperations: [
			{ operationId: "started", observedAt: null, state: "started" },
		],
	});
	expect(after.activeFindings.map((f) => f.entityKey).sort()).toEqual([
		"started",
		"unknown",
	]);
	expect(after.blockedWork.map((b) => b.entityKey).sort()).toEqual([
		"started",
		"unknown",
	]);
	expect((await observe(base)).overallStatus).toBe("healthy_idle");
});

test("undated authority and budget faults remain critical with missing evidence", async () => {
	const now = Date.now(),
		base = makeHealthyProbe(now);
	const snap = await observeLocalHealth(now)({
		...base,
		authorities: [{ entityKey: "owner", valid: false, observedAt: null }],
		budgets: base.budgets?.map((b) => ({
			...b,
			spent: b.ceiling,
			available: 0,
			observedAt: null,
		})),
	});
	expect(snap.overallStatus).toBe("unhealthy");
	for (const rows of [snap.activeFindings, snap.blockedWork]) {
		expect(rows.map((row) => row.evidenceState)).toEqual([
			"missing",
			"missing",
		]);
		expect(rows.map((row) => row.ageMs)).toEqual([null, null]);
	}
});

test("critical findings preserve stale evidence and never publish invalid block times", async () => {
	const now = Date.now(),
		base = makeHealthyProbe(now);
	for (const observedAt of [now - 90000, now + 1, -1, Number.NaN]) {
		const expected = observedAt === now - 90000 ? "stale" : "missing";
		const observe = observeLocalHealth(now);
		const snap = await observe({
			...base,
			authorities: [
				{
					entityKey: "owner",
					valid: false,
					observedAt,
					expiresAt: now + 10000,
				},
			],
			budgets: base.budgets?.map((b) => ({
				...b,
				spent: b.ceiling,
				available: 0,
				observedAt,
			})),
			dependencies: base.dependencies?.map((d) => ({
				...d,
				status: "unavailable",
				observedAt,
			})),
		});
		expect(snap.overallStatus).toBe("unhealthy");
		expect(snap.evidenceState).toBe(expected);
		for (const surface of ["authority", "budget", "dependency"])
			expect(
				snap.evidenceGaps.some(
					(g) => g.surface === surface && g.state === expected,
				),
			).toBe(true);
		expect(snap.blockedWork.map((b) => b.sinceAt)).toEqual(
			expected === "missing" ? [null, null] : [observedAt, observedAt],
		);
		const retained = await observe({
			...base,
			authorities: null,
			budgets: null,
		});
		expect(retained.activeFindings.map((f) => f.ageMs)).toEqual([null, null]);
		expect(retained.blockedWork.map((b) => b.ageMs)).toEqual([null, null]);
	}
});

test("bounded idle probes keep missing evidence pending and observed spend failed", async () => {
	const health = createOperationalHealthObserver({
		scope: "solo",
		maxProbeMs: 20,
	});
	const input = {
		scopeId: "scope",
		durationMs: 50,
		supervisor: {
			snapshot: () => makeHealthySupervisorSnapshot(),
			measureIdle: () => new Promise<never>(() => {}),
		},
	};
	const stalled = await health.measureShortIdle({
		...input,
		readCounters: () => new Promise<never>(() => {}),
	});
	expect(stalled.status).toBe("pending");
	expect(stalled.modelSpendDelta).toBeNull();
	expect(stalled.unsolicitedNoticesDelta).toBeNull();
	for (const initial of [-1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1, 1]) {
		let first = true;
		const invalid = await health.measureShortIdle({
			...input,
			readCounters: () => {
				const count = first ? initial : 0;
				first = false;
				return {
					modelSpend: count,
					unsolicitedNotices: count,
					dbWrites: count,
				};
			},
		});
		expect(invalid.status).toBe("pending");
		expect(invalid.failureReasons).toEqual([]);
		expect(invalid.modelSpendDelta).toBeNull();
		expect(invalid.unsolicitedNoticesDelta).toBeNull();
		expect(invalid.dbWritesDelta).toBeNull();
	}
	let spend = 0;
	const partial = await health.measureShortIdle({
		...input,
		readCounters: () => ({
			modelSpend: spend++,
			unsolicitedNotices: 0,
			dbWrites: 0,
		}),
	});
	expect(partial.status).toBe("failed");
	expect(partial.modelSpendDelta).toBe(1);
	expect(partial.evidenceState).toBe("missing");
	const rejected = await health.measureShortIdle({
		...input,
		readCounters: () => {
			throw Error("PRIVATE_MARKER");
		},
	});
	expect(rejected.status).toBe("pending");
	expect(JSON.stringify(rejected)).not.toContain("PRIVATE_MARKER");
});

test("invalid expiration cannot clear an unresolved authority or approval", async () => {
	const now = Date.now(),
		base = makeHealthyProbe(now);
	for (const expiresAt of [NaN, Infinity, -1]) {
		const observe = observeLocalHealth(now);
		const sample = (expiry: number) => ({
			...base,
			authorities: [
				{ entityKey: "owner", valid: true, observedAt: now, expiresAt: expiry },
			],
			approvals: [
				{
					entityKey: "request",
					pending: true,
					requestedAt: now,
					expiresAt: expiry,
				},
			],
		});
		expect((await observe(sample(now))).activeFindings).toHaveLength(2);
		const invalid = await observe(sample(expiresAt));
		expect(invalid.activeFindings).toHaveLength(2);
		expect(invalid.evidenceState).toBe("missing");
		expect((await observe(sample(now + 10000))).overallStatus).toBe(
			"healthy_idle",
		);
	}
});

test("a stale source remains observed and repeated rows produce one block", async () => {
	const now = Date.now();
	const observe = observeLocalHealth(now);
	const base = makeHealthyProbe(now);
	if (!base.sources?.[0]) throw Error("Missing source fixture");
	const source = {
		...base.sources[0],
		connected: false,
		subscriptionActive: true,
	};
	const blocked = await observe({
		...base,
		sources: [{ ...source, subscriptionActive: false }, source],
	});
	expect(blocked.blockedWork).toHaveLength(1);
	expect(blocked.activeFindings).toHaveLength(1);
	const stale = await observe({
		...base,
		sources: [{ ...source, connected: true, lastCheckedAt: now - 86400000 }],
	});
	expect(
		stale.evidenceGaps
			.filter((g) => g.surface === "source")
			.map((g) => g.state),
	).toEqual(["stale"]);
	expect(stale.blockedWork).toHaveLength(1);
	expect(stale.activeFindings).toHaveLength(1);
	expect(stale.activeFindings[0]?.evidenceState).toBe("stale");
	expect(stale.blockedWork[0]?.evidenceState).toBe("stale");
	expect(stale.blockedWork[0]?.ageMs).toBeNull();
});

test("invalid direct counters cannot prove idle or activity", async () => {
	const now = Date.now();
	const observe = observeLocalHealth(now);
	const base = makeHealthyProbe(now);
	for (const value of [-1, NaN, 0.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
		const snap = await observe({
			...base,
			idleModelSpend: value,
			unsolicitedNotices: value,
		});
		expect(snap.overallStatus).toBe("incomplete");
		expect(snap.evidenceState).toBe("missing");
		expect(snap.invariants.zeroIdleModelSpend).toBeNull();
		expect(snap.invariants.noUnsolicitedNotices).toBeNull();
	}
	const staleInvalid = await observe({
		...base,
		observedAt: now - 90000,
		idleModelSpend: -1,
	});
	expect(staleInvalid.evidenceGaps).toContainEqual(
		expect.objectContaining({ surface: "short_idle", state: "missing" }),
	);
	const mixed = await observe({
		...base,
		idleModelSpend: NaN,
		unsolicitedNotices: 1,
	});
	expect(mixed.overallStatus).toBe("unhealthy");
	expect(mixed.invariants.zeroIdleModelSpend).toBeNull();
	expect(mixed.invariants.noUnsolicitedNotices).toBe(false);
});

test("child startup respects process capacity occupied by direct signals", () => {
	const health = createOperationalHealthObserver({
		scope: "solo",
		maxEvents: 1,
	});
	const signal = {
		pid: 1,
		alive: true,
		lastSeenAt: Date.now(),
		phase: "startup" as const,
	};
	expect(() => health.processHook("  ")).toThrow("Invalid mandateId");
	health.recordProcessSignal("primary", signal);
	expect(() => health.processHook("other")(signal)).not.toThrow();
	expect(() => health.processHook("primary")(signal)).not.toThrow();
});
