// Disposable PostgreSQL synthetic controls for assigned-turn and peer-review
// inference loss in the bounded integrated-day harness. Public synthetic only.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIntegratedDay } from "./integrated-day";
import { gradeMissingDelivery } from "./integrated-day-observer";
import {
	INTEGRATED_DAY_GRADER_VERSION,
	type IntegratedDayArm,
	type IntegratedDayObservation,
	type IntegratedDayReport,
} from "./integrated-day-types";

interface PlannerInvocation {
	readonly phase: IntegratedDayObservation["phase"];
	readonly actorRole: IntegratedDayObservation["actor"]["role"];
	readonly resource: string | null;
	readonly revision: number | null;

	readonly threw: boolean;
	readonly decisionKind: string | null;
}

interface LossControlConfig {
	readonly throwOnFirstPeerReview?: boolean;
	readonly throwOnFirstCorrectedDeadline?: boolean;
	readonly silentPeerReview?: boolean;
	readonly wrongVenueNote?: boolean;
}

function writeWrappedPlannerModule(
	dir: string,
	name: string,
	config: LossControlConfig,
): { readonly modulePath: string; readonly logPath: string } {
	const modulePath = join(dir, `${name}.ts`);
	const logPath = join(dir, `${name}.jsonl`);
	const referencePath = join(import.meta.dir, "integrated-day-planner.ts");
	const source = `import { appendFileSync } from "node:fs";
import { defaultIntegratedDayPlanner } from ${JSON.stringify(referencePath)};

const logPath = ${JSON.stringify(logPath)};
const cfg = ${JSON.stringify(config)};
let peerReviewCount = 0;
let correctedDeadlineCount = 0;

function record(obs, threw, decisionKind) {
	appendFileSync(
		logPath,
		\`\${JSON.stringify({
			phase: obs.phase,
			actorRole: obs.actor.role,
			resource: obs.sourceChange?.resource ?? null,
			revision: obs.mandate?.revision ?? null,
			threw,
			decisionKind,
		})}\\n\`,
		"utf8",
	);
}

export async function decide(obs) {
	if (obs.phase === "peer_review") {
		peerReviewCount++;
		if (cfg.throwOnFirstPeerReview && peerReviewCount === 1) {
			record(obs, true, null);
			throw new Error("Synthetic peer_review inference lost");
		}
		if (cfg.silentPeerReview) {
			const silent = { kind: "silent", reason: "No evidence" };
			record(obs, false, silent.kind);
			return silent;
		}
	}
	if (
		obs.phase === "assigned_turn" &&
		obs.sourceChange?.resource === "deadlines" &&
		obs.mandate?.revision === 2
	) {
		correctedDeadlineCount++;
		if (cfg.throwOnFirstCorrectedDeadline && correctedDeadlineCount === 1) {
			record(obs, true, null);
			throw new Error("Synthetic corrected deadline inference lost");
		}
	}
	const plan = await defaultIntegratedDayPlanner(obs);
	if (
		cfg.wrongVenueNote &&
		obs.phase === "intake_event" &&
		plan.kind === "private_note"
	) {
		const wrong = {
			...plan,
			note: "Itinerary updated: wrong venue Wrong Room 999.",
		};
		record(obs, false, wrong.kind);
		return wrong;
	}
	record(obs, false, plan.kind);
	return plan;
}
`;
	writeFileSync(modulePath, source, "utf8");
	return { modulePath, logPath };
}

function readInvocationLog(logPath: string): PlannerInvocation[] {
	const raw = readFileSync(logPath, "utf8").trim();
	if (!raw) return [];
	return raw
		.split(/\r?\n/)
		.map((line) => JSON.parse(line) as PlannerInvocation);
}

function checkStatus(report: IntegratedDayReport, id: string) {
	return report.checks.find((c) => c.id === id)?.status;
}

function assertUsablePartialBase(
	report: IntegratedDayReport,
	arm: IntegratedDayArm,
) {
	expect(report.graderVersion).toBe(INTEGRATED_DAY_GRADER_VERSION);
	expect(report.config.arm).toBe(arm);
	expect(report.config.plannerSource).toBe("injected-module");
	expect(report.discovery.outcome).toBe("noted");
	expect(report.supervisor.restarts).toBe(1);
	expect(report.supervisor.parkedUncertain).toBe(false);
	expect(report.artifacts.worldVenueNotePresent).toBe(true);
	expect(report.artifacts.originalDeadlinePreserved).toBe(true);
	expect(report.actors.map((a) => a.name)).toEqual(
		arm === "team" ? ["Mirla", "Scout"] : ["Mirla"],
	);
	expect(checkStatus(report, "noise_subscription_filter")).toBe("passed");
	expect(checkStatus(report, "signed_intake_and_supervisor_recovery")).toBe(
		"passed",
	);
}

function assertSinglePendingComputeHold(
	report: IntegratedDayReport,
	expectedActorId: string,
) {
	const { spend } = report.accounting;
	const pendingOps = spend.byOperation.filter(
		(op) => op.state === "pending" || op.spent === null || op.held > 0,
	);
	expect(pendingOps).toHaveLength(1);
	const heldOp = pendingOps[0];
	expect(heldOp).toMatchObject({
		capability: "compute",
		actorId: expectedActorId,
		state: "pending",
		spent: null,
		held: 1,
		maximum: 1,
		invalid: false,
		evidencePresent: false,
	});

	const settledOps = spend.byOperation.filter((op) => op.state === "settled");
	expect(settledOps.length).toBeGreaterThan(0);
	for (const op of settledOps) {
		expect(op.spent).not.toBeNull();
		expect(op.held).toBe(0);
	}
	const knownSettledSum = settledOps.reduce(
		(sum, op) => sum + (op.spent ?? 0),
		0,
	);
	expect(spend.totalSettled).toBe(knownSettledSum);
	expect(spend.totalHeld).toBe(1);
	expect(spend.totalSettled + spend.totalHeld).toBeLessThanOrEqual(
		report.config.sharedCeilingTokens,
	);
	expect(spend.invalidReceipts).toBe(0);

	// Reopened trace-ledger reconciliation keeps the unknown hold separate from known settled spend.
	const reconciliation = report.traces.reconciliation;
	expect(reconciliation).not.toBeNull();
	if (!reconciliation) throw new Error("Expected trace reconciliation");
	expect(reconciliation.mismatches).toEqual([]);
	expect(reconciliation.missingInLedger).toEqual([]);
	expect(reconciliation.missingInTraces).toEqual([]);
	expect(reconciliation.unknownUsage).toEqual([
		{
			operationId: heldOp.operationId,
			ledgerState: "pending",
			ledgerSpent: null,
			ledgerHeld: 1,
			evidencePresent: false,
		},
	]);
	expect(
		reconciliation.matched.find(
			(entry) => entry.operationId === heldOp.operationId,
		),
	).toMatchObject({
		traceEffectStatus: "pending_unknown",
		ledgerState: "pending",
		ledgerSpent: null,
		ledgerHeld: 1,
		evidencePresent: false,
		chargeMatches: true,
	});
	const assignedIds = new Set(report.traces.assignedOperationIds);
	const assignedSettled = settledOps
		.filter((op) => assignedIds.has(op.operationId))
		.reduce((sum, op) => sum + (op.spent ?? 0), 0);
	expect(reconciliation.totals.settledSpent).toBe(assignedSettled);
	expect(reconciliation.totals.held).toBe(1);
	expect(reconciliation.totals.unknownCount).toBe(1);
	expect(reconciliation.totals.missingEvidenceCount).toBe(1);
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"integrated day missing decisions",
	() => {
		for (const [arm, stage] of [
			["team", "peer_review"],
			["solo", "corrected_delivery"],
			["team", "corrected_delivery"],
			["team", "silent"],
		] as const) {
			for (const wrongVenueNote of stage === "silent"
				? [false]
				: [false, true]) {
				test(`${arm} ${stage} with ${wrongVenueNote ? "incorrect" : "correct"} venue note`, async () => {
					const dir = mkdtempSync(join(tmpdir(), "mirla-intday-loss-"));
					try {
						const peerLost = stage === "peer_review";
						const corrected = stage === "corrected_delivery";
						const { modulePath, logPath } = writeWrappedPlannerModule(
							dir,
							"planner",
							{
								throwOnFirstPeerReview: peerLost,
								throwOnFirstCorrectedDeadline: corrected,
								silentPeerReview: stage === "silent",
								wrongVenueNote,
							},
						);
						const report = await runIntegratedDay({
							arm,
							plannerModule: modulePath,
						});
						assertUsablePartialBase(report, arm);
						const log = readInvocationLog(logPath);
						const { attemptedActions, acceptedEffects, spend } =
							report.accounting;
						const status = (id: string) => checkStatus(report, id);
						expect(
							log
								.filter((e) => e.phase === "intake_event")
								.map((e) => e.decisionKind),
						).toEqual(["private_note"]);
						const privateCalls = log.filter(
							(e) => e.phase === "assigned_turn" && e.resource !== "deadlines",
						);
						expect(privateCalls).toHaveLength(
							arm === "solo" ? 2 : corrected ? 5 : 3,
						);
						const peerCalls = log.filter((e) => e.phase === "peer_review");
						expect(peerCalls).toHaveLength(arm === "team" ? 1 : 0);
						if (arm === "team")
							expect(peerCalls[0]).toMatchObject({
								actorRole: "peer",
								threw: peerLost,
							});
						expect(attemptedActions).toMatchObject({
							discoveryCalls: 1,
							peerModelInferences: peerCalls.length,
							primaryModelInferences: log.filter(
								(e) => e.phase === "assigned_turn",
							).length,
							deliveryAttempts: Number(stage === "silent"),
						});
						expect(acceptedEffects).toMatchObject({
							discoveryNotes: 1,
							discoveryNotices: 0,
							peerCompletedEvents: Number(arm === "team" && corrected),
							destinationAccepted: Number(stage === "silent"),
							destinationDuplicate: 0,
							destinationStale: 0,
						});
						expect(report.artifacts.acceptedDeliveryArtifacts).toHaveLength(
							Number(stage === "silent"),
						);
						if (stage === "silent") {
							expect(peerCalls[0].decisionKind).toBe("silent");
							expect(spend.unavailableDecision).toBeNull();
							expect(spend.totalHeld).toBe(0);
							expect(status("billing_holds_and_charges")).toBe("passed");
							expect(status("distinct_authorized_actors")).toBe("failed");
							expect(report.overall).toBe("failed");
							return;
						}
						expect(log.filter((e) => e.threw)).toHaveLength(1);
						expect(log.at(-1)?.threw).toBe(true);
						expect(
							log
								.filter((e) => e.resource === "deadlines")
								.map((e) => e.revision),
						).toEqual(corrected ? [1, 2] : []);
						expect(report.artifacts.staleResultIds).toHaveLength(
							corrected ? 1 : 0,
						);
						const actor = report.actors.find((a) => a.primary === corrected);
						if (!actor) throw Error("Missing expected actor");
						expect(actor.held).toBe(1);
						assertSinglePendingComputeHold(report, actor.actorId);
						expect(spend.totalCost).toBeNull();
						expect(spend.unavailableDecision).toEqual({
							stage,
							operationId:
								spend.byOperation.find((op) => op.held === 1)?.operationId ??
								"",
						});
						for (const id of [
							"corrected_notice_content",
							"destination_acceptance_and_no_duplicates",
							"shared_resource_ceiling",
							"billing_holds_and_charges",
							"offline_trace_reconciliation",
						])
							expect(status(id)).toBe("pending");
						const prior = peerLost ? "pending" : "passed";
						expect(status("distinct_authorized_actors")).toBe(prior);
						if (arm === "team")
							expect(status("peer_review_content")).toBe(prior);
						expect(
							report.checks.find(
								(c) => c.id === "correction_preserves_unreleased_draft",
							),
						).toMatchObject({
							status: prior,
							detail: {
								goalRevision: 2,
								staleAccepted: false,
								originalDeadlinePreserved: true,
							},
						});
						expect(
							report.checks.find((c) => c.id === "private_work_reopened"),
						).toMatchObject({
							status: wrongVenueNote ? "failed" : prior,
							detail: { venueNoteHasRoom: !wrongVenueNote },
						});
						expect(
							report.checks
								.filter((c) => c.status === "failed")
								.map((c) => c.id),
						).toEqual(wrongVenueNote ? ["private_work_reopened"] : []);
						expect(report.overall).toBe(wrongVenueNote ? "failed" : "pending");
					} finally {
						rmSync(dir, { recursive: true, force: true });
					}
				}, 45000);
			}
		}
	},
);

test("lost decisions cannot justify a stray draft, retry or denied receipt", () => {
	expect(gradeMissingDelivery("peer_review", [], 0, 0)).toBe("pending");
	expect(gradeMissingDelivery("peer_review", [1], 0, 0)).toBe("failed");
	expect(gradeMissingDelivery("corrected_delivery", [1], 0, 0)).toBe("pending");
	expect(gradeMissingDelivery("corrected_delivery", [1, 1], 0, 0)).toBe(
		"failed",
	);
	expect(gradeMissingDelivery("corrected_delivery", [1], 1, 0)).toBe("failed");
	expect(gradeMissingDelivery("corrected_delivery", [1], 0, 1)).toBe("failed");
});
