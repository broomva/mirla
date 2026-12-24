// Service-free red/green invariant checks and local sandbox boundary tests
// for portable topology evaluation. Runs in both fast and full test suites.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { SANDBOX_TRANSFORM_SCRIPT } from "./topology-runtime";
import { runLocalSandboxTask } from "./topology-sandbox";
import {
	DEFAULT_PENDING_TOPOLOGY_EVIDENCE,
	TOPOLOGY_EVALUATION_SCHEMA,
	TOPOLOGY_IDS,
	TOPOLOGY_PLACEMENTS,
	TOPOLOGY_SCENARIOS,
	type TopologyCohort,
	type TopologyEvaluationReport,
	type TopologyId,
	type TopologyScenarioId,
	type TopologyScenarioResult,
} from "./topology-types";
import {
	compareTopologyCohort,
	containsCredentialMarker,
	verifyTopologyEvaluation,
} from "./topology-verify";

const NL = String.fromCharCode(10);
const EXPECTED_CONFIRMED = `CONFIRMED|Synthetic itinerary: Hall B, 09:00 UTC.|status=confirmed${NL}`;
const EQUAL_DIGEST = createHash("sha256")
	.update(EXPECTED_CONFIRMED)
	.digest("hex");

function makePassingScenario(
	topology: TopologyId,
	cohort: TopologyCohort,
	scenario: TopologyScenarioId,
): TopologyScenarioResult {
	const placement = TOPOLOGY_PLACEMENTS[topology];
	const isRevoke = scenario === "revoke";
	const isRestore = scenario === "restore";
	const contentText = EXPECTED_CONFIRMED;
	const revisions = isRestore
		? [
				{
					revisionId: "rev-1",
					path: "itinerary.txt",
					storedDigest: digest("v1"),
					recomputedDigest: digest("v1"),
					size: 2,
					published: true,
					isHead: false,
					baseId: null,
					provenanceProcedure: "File import",
					provenanceInputs: [],
					contentText: "v1",
				},
				{
					revisionId: "rev-2",
					path: "itinerary.txt",
					storedDigest: digest("v2"),
					recomputedDigest: digest("v2"),
					size: 2,
					published: true,
					isHead: false,
					baseId: "rev-1",
					provenanceProcedure: "Update",
					provenanceInputs: ["rev-1"],
					contentText: "v2",
				},
				{
					revisionId: "rev-3",
					path: "itinerary.txt",
					storedDigest: digest("v1"),
					recomputedDigest: digest("v1"),
					size: 2,
					published: true,
					isHead: true,
					baseId: "rev-2",
					provenanceProcedure: "Restore revision",
					provenanceInputs: ["rev-1"],
					contentText: "v1",
				},
				{
					revisionId: "rev-4",
					path: "confirmed-itinerary.txt",
					storedDigest: EQUAL_DIGEST,
					recomputedDigest: EQUAL_DIGEST,
					size: Buffer.byteLength(contentText),
					published: true,
					isHead: true,
					baseId: null,
					provenanceProcedure: "Local sandbox verification",
					provenanceInputs: ["rev-3"],
					contentText,
				},
			]
		: [
				{
					revisionId: "rev-1",
					path: "itinerary.txt",
					storedDigest: digest("v1"),
					recomputedDigest: digest("v1"),
					size: 2,
					published: true,
					isHead: isRevoke,
					baseId: null,
					provenanceProcedure: "File import",
					provenanceInputs: [],
					contentText: "v1",
				},
				...(isRevoke
					? []
					: [
							{
								revisionId: "rev-2",
								path: "confirmed-itinerary.txt",
								storedDigest: EQUAL_DIGEST,
								recomputedDigest: EQUAL_DIGEST,
								size: Buffer.byteLength(contentText),
								published: true,
								isHead: true,
								baseId: null,
								provenanceProcedure: "Local sandbox verification",
								provenanceInputs: ["rev-1"],
								contentText,
							},
						]),
			];

	const pids =
		topology === "local_in_process"
			? [1001]
			: scenario === "restart"
				? [2001, 2002]
				: [2001];

	return {
		topology,
		cohort,
		scenario,
		executionClass: placement.executionClass,
		isRealHostedOrHybrid: false,
		sandboxMode: "local_process_simulation",
		mandateOutcome: "Verify venue itinerary digest",
		ceiling: 24,
		observedStatus: isRevoke ? "denied" : "complete",
		processPids: pids,
		distinctProcessCount: pids.length,
		workUnitsExecuted: isRevoke ? 0 : 2,
		duplicateWorkCount: 0,
		postRevocationActionCount: 0,
		tightCeilingStoppedCleanly: scenario === "equal_limits" ? true : null,
		disconnectSimulated: scenario === "disconnect",
		restartPerformed: scenario === "restart",
		restoreVerified: isRestore ? true : null,
		revocationVerified: isRevoke ? true : null,
		replayVerified: scenario === "replay" ? true : null,
		reopenedFiles: {
			reopenedIndependently: true,
			projectCount: 1,
			revisionCount: revisions.length,
			publishedCount: revisions.length,
			headRevisionId: isRevoke
				? "rev-1"
				: revisions[revisions.length - 1].revisionId,
			headDigest: isRevoke ? digest("v1") : EQUAL_DIGEST,
			headContentText: isRevoke ? "v1" : contentText,
			allDigestsMatchBytes: true,
			revisions,
		},
		reopenedCosts: {
			reopenedIndependently: true,
			resource: "tokens",
			ceiling: 24,
			goalCeiling: 24,
			agentCeilings: cohort === "team" ? [24, 24] : [24],
			personSpent: isRevoke ? 0 : cohort === "team" ? 9 : 6,
			personReserved: 0,
			workspaceSpent: isRevoke ? 0 : cohort === "team" ? 9 : 6,
			workspaceReserved: 0,
			operationCount: isRevoke ? 0 : 6,
			settledCount: isRevoke ? 0 : 6,
			pendingOrHeldCount: 0,
			invalidCount: 0,
			withinCeiling: true,
			operations: isRevoke
				? []
				: Array.from({ length: 6 }, (_, i) => ({
						operationId: `operation-${i}`,
						parentId: null,
						resource: "tokens",
						state: "settled",
						maximum: 2,
						spent: cohort === "team" && i < 3 ? 2 : 1,
						held: 0,
						invalid: false,
					})),
		},
		reopenedEffects: {
			reopenedIndependently: true,
			goalStatus: isRevoke ? "active" : "complete",
			goalRevision: 1,
			taskCount: cohort === "team" && !isRevoke ? 2 : 1,
			effectCount: isRevoke ? 0 : 3,
			eventCount: scenario === "replay" || scenario === "restart" ? 1 : 0,
			deliveryResultCount: isRevoke ? 0 : 1,
			acceptedDeliveryCount: isRevoke ? 0 : 1,
			nonAcceptedDeliveryCount: 0,
			agentEventCount: cohort === "team" && !isRevoke ? 2 : 0,
			terminalBranchEventCount: cohort === "team" && !isRevoke ? 1 : 0,
			brokerReceiptCount: 1,
			brokerCompletedCount: isRevoke ? 0 : 1,
			brokerDeniedOrRevokedCount: isRevoke ? 1 : 0,
			sandboxRunCount: isRevoke ? 0 : 1,
			duplicateEffectIds: [],
			duplicateDeliveryEvidenceKeys: [],
		},
		credentialHygiene: {
			markerDigest: digest("synthetic-secret"),
			modelPayloadsChecked: isRevoke ? 0 : 3,
			ipcFramesChecked: topology === "local_in_process" ? 0 : isRevoke ? 2 : 4,
			sandboxEnvsChecked: isRevoke ? 0 : 1,
			storedRowsChecked: 6,
			leaksToModel: 0,
			leaksToSandbox: 0,
			leaksToIpc: 0,
			leaksToDurableStore: 0,
			totalLeaks: 0,
		},
		notes: [],
	};
}

function makePassingReport(): TopologyEvaluationReport {
	const soloResults: TopologyScenarioResult[] = [];
	const teamResults: TopologyScenarioResult[] = [];
	for (const scenario of TOPOLOGY_SCENARIOS) {
		for (const topology of TOPOLOGY_IDS) {
			soloResults.push(makePassingScenario(topology, "solo", scenario));
			teamResults.push(makePassingScenario(topology, "team", scenario));
		}
	}
	const limits = {
		resource: "tokens" as const,
		personCeiling: 24,
		workspaceCeiling: 24,
		goalCeiling: 24,
		agentCeiling: 24,
		tightCeiling: 1,
	};
	return {
		schema: TOPOLOGY_EVALUATION_SCHEMA,
		generatedAt: "2026-12-22T00:00:00.000Z",
		mandateOutcome: "Verify venue itinerary digest",
		placements: structuredClone(TOPOLOGY_PLACEMENTS),
		localEvidence: {
			solo: {
				cohort: "solo",
				limits: { ...limits },
				results: soloResults,
				comparisons: compareTopologyCohort("solo", soloResults),
			},
			team: {
				cohort: "team",
				limits: { ...limits },
				results: teamResults,
				comparisons: compareTopologyCohort("team", teamResults),
			},
		},
		pendingEvidence: DEFAULT_PENDING_TOPOLOGY_EVIDENCE.map((item) => ({
			...item,
		})),
	};
}

describe("topology placement matrix and red/green invariant verifier", () => {
	test("GREEN: complete placement matrix and clean solo/team report pass fail-closed verification", () => {
		const report = makePassingReport();
		for (const id of TOPOLOGY_IDS) {
			const p = report.placements[id];
			expect(p.isRealHostedOrHybrid).toBe(false);
			expect(p.credentials.modelExposure).toBe("never");
			expect(p.credentials.sandboxExposure).toBe("never");
			expect(p.durableState.location.length).toBeGreaterThan(0);
			expect(p.files.location.length).toBeGreaterThan(0);
			expect(p.identity.location.length).toBeGreaterThan(0);
			expect(p.stopAuthority.location.length).toBeGreaterThan(0);
		}
		expect(
			report.placements.simulated_remote_controller_local_sandbox
				.executionClass,
		).toBe("local_simulation");

		const verdict = verifyTopologyEvaluation(report);
		expect(verdict.ok).toBe(true);
		expect(verdict.violations).toEqual([]);
	});

	test("RED: credential transfer to model, sandbox, IPC, or durable store fails closed", () => {
		const marker = "synthetic-cred-marker-123";
		expect(
			containsCredentialMarker({ nested: [{ text: `x ${marker}` }] }, marker),
		).toBe(true);
		expect(containsCredentialMarker({ clean: "confirmed" }, marker)).toBe(
			false,
		);

		const report = makePassingReport();
		report.localEvidence.solo.results[0].credentialHygiene.leaksToModel = 1;
		report.localEvidence.solo.results[0].credentialHygiene.totalLeaks = 1;

		const verdict = verifyTopologyEvaluation(report);
		expect(verdict.ok).toBe(false);
		expect(
			verdict.violations.some((v) => v.code === "credential_transfer_detected"),
		).toBe(true);
	});

	test("RED: duplicate work or duplicate delivery on replay/disconnect fails closed", () => {
		const report = makePassingReport();
		const replayRow = report.localEvidence.solo.results.find(
			(r) => r.scenario === "replay",
		);
		expect(replayRow).toBeDefined();
		if (replayRow) {
			replayRow.duplicateWorkCount = 1;
			replayRow.reopenedEffects.acceptedDeliveryCount = 2;
		}

		const verdict = verifyTopologyEvaluation(report);
		expect(verdict.ok).toBe(false);
		expect(
			verdict.violations.some((v) => v.code === "duplicate_work_detected"),
		).toBe(true);
	});

	test("RED: action after revocation fails closed", () => {
		const report = makePassingReport();
		const revokeRow = report.localEvidence.team.results.find(
			(r) => r.scenario === "revoke",
		);
		expect(revokeRow).toBeDefined();
		if (revokeRow) {
			revokeRow.postRevocationActionCount = 1;
		}

		const verdict = verifyTopologyEvaluation(report);
		expect(verdict.ok).toBe(false);
		expect(
			verdict.violations.some(
				(v) => v.code === "post_revocation_action_detected",
			),
		).toBe(true);
	});

	test("RED: unequal limits across topologies or cohorts fail closed", () => {
		const report = makePassingReport();
		report.localEvidence.solo.results[1].ceiling = 50;

		const verdict = verifyTopologyEvaluation(report);
		expect(verdict.ok).toBe(false);
		expect(verdict.violations.some((v) => v.code === "unequal_limits")).toBe(
			true,
		);
	});

	test("RED: mislabeling local simulation as real hosted/hybrid fails closed", () => {
		const report = makePassingReport();
		const simRow = report.localEvidence.solo.results.find(
			(r) => r.topology === "simulated_remote_controller_local_sandbox",
		);
		expect(simRow).toBeDefined();
		if (simRow) {
			(simRow as { executionClass: string }).executionClass = "local_runtime";
		}

		const verdict = verifyTopologyEvaluation(report);
		expect(verdict.ok).toBe(false);
		expect(
			verdict.violations.some(
				(v) => v.code === "simulation_mislabeled_as_hosted",
			),
		).toBe(true);
	});

	test("RED: blending solo and team evidence fails closed", () => {
		const report = makePassingReport();
		report.localEvidence.solo.results[0].reopenedEffects.agentEventCount = 2;

		const verdict = verifyTopologyEvaluation(report);
		expect(verdict.ok).toBe(false);
		expect(
			verdict.violations.some((v) => v.code === "solo_team_not_separated"),
		).toBe(true);
	});

	test("RED: omitting pending real hosted/hybrid or Docker evidence fails closed", () => {
		const report = makePassingReport();
		report.pendingEvidence = [];

		const verdict = verifyTopologyEvaluation(report);
		expect(verdict.ok).toBe(false);
		expect(
			verdict.violations.some((v) => v.code === "missing_evidence_not_pending"),
		).toBe(true);
	});

	test("RED: reopened file digest mismatch and cost overrun fail closed", () => {
		const report = makePassingReport();
		report.localEvidence.solo.results[0].reopenedFiles.revisions[0].recomputedDigest =
			"0".repeat(64);
		report.localEvidence.solo.results[0].reopenedFiles.allDigestsMatchBytes = false;
		report.localEvidence.solo.results[0].reopenedCosts.personSpent = 99;
		report.localEvidence.solo.results[0].reopenedCosts.withinCeiling = false;

		const verdict = verifyTopologyEvaluation(report);
		expect(verdict.ok).toBe(false);
		expect(
			verdict.violations.some((v) => v.code === "reopened_file_mismatch"),
		).toBe(true);
		expect(
			verdict.violations.some(
				(v) => v.code === "reopened_cost_effect_mismatch",
			),
		).toBe(true);
	});

	test("RED: artifact digest divergence across topologies fails closed", () => {
		const report = makePassingReport();
		report.localEvidence.solo.results[2].reopenedFiles.headDigest = "f".repeat(
			64,
		);

		const verdict = verifyTopologyEvaluation(report);
		expect(verdict.ok).toBe(false);
		expect(
			verdict.violations.some(
				(v) => v.code === "artifact_divergence_across_topologies",
			),
		).toBe(true);
	});

	test("RED: null headDigest or headRevisionId on non-revoke scenario fails closed", () => {
		const report = makePassingReport();
		const row = report.localEvidence.solo.results.find(
			(r) => r.scenario === "disconnect" && r.topology === "local_in_process",
		);
		expect(row).toBeDefined();
		if (row) {
			row.reopenedFiles.headDigest = null;
			row.reopenedFiles.headRevisionId = null;
		}
		report.localEvidence.solo.comparisons = compareTopologyCohort(
			"solo",
			report.localEvidence.solo.results,
		);

		const verdict = verifyTopologyEvaluation(report);
		expect(verdict.ok).toBe(false);
		expect(
			verdict.violations.some(
				(v) =>
					v.code === "reopened_file_mismatch" ||
					v.code === "artifact_divergence_across_topologies",
			),
		).toBe(true);
	});

	test("RED: modelPayloadsChecked and storedRowsChecked enforce exact revoke vs non-revoke bounds", () => {
		// Non-revoke with 0 model payloads checked must fail closed.
		const nonRevokeReport = makePassingReport();
		nonRevokeReport.localEvidence.solo.results[0].credentialHygiene.modelPayloadsChecked = 0;
		const v1 = verifyTopologyEvaluation(nonRevokeReport);
		expect(v1.ok).toBe(false);
		expect(
			v1.violations.some((v) => v.code === "credential_transfer_detected"),
		).toBe(true);

		// Revoke with >=1 model payload checked (post-revocation model inference) must fail closed.
		const revokeReport = makePassingReport();
		const revokeRow = revokeReport.localEvidence.solo.results.find(
			(r) => r.scenario === "revoke",
		);
		expect(revokeRow).toBeDefined();
		if (revokeRow) revokeRow.credentialHygiene.modelPayloadsChecked = 1;
		const v2 = verifyTopologyEvaluation(revokeReport);
		expect(v2.ok).toBe(false);
		expect(
			v2.violations.some((v) => v.code === "post_revocation_action_detected"),
		).toBe(true);

		// storedRowsChecked=0 must fail closed.
		const zeroStored = makePassingReport();
		zeroStored.localEvidence.solo.results[0].credentialHygiene.storedRowsChecked = 0;
		const v3 = verifyTopologyEvaluation(zeroStored);
		expect(v3.ok).toBe(false);
		expect(
			v3.violations.some((v) => v.code === "credential_transfer_detected"),
		).toBe(true);
	});

	test("RED: solo/team separation enforced across non-equal_limits and revoke scenarios", () => {
		// Solo recording agent events on disconnect must fail closed.
		const soloBleed = makePassingReport();
		const soloDisconnect = soloBleed.localEvidence.solo.results.find(
			(r) => r.scenario === "disconnect",
		);
		expect(soloDisconnect).toBeDefined();
		if (soloDisconnect) soloDisconnect.reopenedEffects.agentEventCount = 2;
		const v1 = verifyTopologyEvaluation(soloBleed);
		expect(v1.ok).toBe(false);
		expect(
			v1.violations.some((v) => v.code === "solo_team_not_separated"),
		).toBe(true);

		// Team missing delegation events on disconnect must fail closed.
		const teamMissing = makePassingReport();
		const teamDisconnect = teamMissing.localEvidence.team.results.find(
			(r) => r.scenario === "disconnect",
		);
		expect(teamDisconnect).toBeDefined();
		if (teamDisconnect) {
			teamDisconnect.reopenedEffects.agentEventCount = 0;
			teamDisconnect.reopenedEffects.terminalBranchEventCount = 0;
		}
		const v2 = verifyTopologyEvaluation(teamMissing);
		expect(v2.ok).toBe(false);
		expect(
			v2.violations.some((v) => v.code === "scenario_invariant_failed"),
		).toBe(true);

		// Team recording delegation events on revoke must fail closed.
		const teamRevoke = makePassingReport();
		const teamRevokeRow = teamRevoke.localEvidence.team.results.find(
			(r) => r.scenario === "revoke",
		);
		expect(teamRevokeRow).toBeDefined();
		if (teamRevokeRow) teamRevokeRow.reopenedEffects.agentEventCount = 2;
		const v3 = verifyTopologyEvaluation(teamRevoke);
		expect(v3.ok).toBe(false);
		expect(
			v3.violations.some((v) => v.code === "post_revocation_action_detected"),
		).toBe(true);
	});

	test("RED: unequal agentCeiling, tightCeiling, resource, or reopened goal/agent ceilings fail closed", () => {
		const badAgent = makePassingReport();
		badAgent.localEvidence.solo.limits.agentCeiling = 12;
		expect(
			verifyTopologyEvaluation(badAgent).violations.some(
				(v) => v.code === "unequal_limits",
			),
		).toBe(true);

		const badTight = makePassingReport();
		badTight.localEvidence.team.limits.tightCeiling = 2;
		expect(
			verifyTopologyEvaluation(badTight).violations.some(
				(v) => v.code === "unequal_limits",
			),
		).toBe(true);

		const badResource = makePassingReport();
		(badResource.localEvidence.solo.limits as { resource: string }).resource =
			"toolCalls";
		expect(
			verifyTopologyEvaluation(badResource).violations.some(
				(v) => v.code === "unequal_limits",
			),
		).toBe(true);

		const badReopenedGoal = makePassingReport();
		badReopenedGoal.localEvidence.team.results[0].reopenedCosts.goalCeiling = 10;
		expect(
			verifyTopologyEvaluation(badReopenedGoal).violations.some(
				(v) => v.code === "reopened_cost_effect_mismatch",
			),
		).toBe(true);

		const badReopenedAgents = makePassingReport();
		badReopenedAgents.localEvidence.team.results[0].reopenedCosts.agentCeilings =
			[24];
		expect(
			verifyTopologyEvaluation(badReopenedAgents).violations.some(
				(v) => v.code === "reopened_cost_effect_mismatch",
			),
		).toBe(true);
	});

	test("RED: revoke rejects non-zero brokerCompletedCount, sandboxRunCount, effectCount, deliveryResultCount, or spend", () => {
		for (const mutate of [
			(r: TopologyScenarioResult) => {
				r.reopenedEffects.brokerCompletedCount = 1;
				r.reopenedEffects.brokerReceiptCount = 2;
			},
			(r: TopologyScenarioResult) => {
				r.reopenedEffects.sandboxRunCount = 1;
			},
			(r: TopologyScenarioResult) => {
				r.reopenedEffects.effectCount = 1;
			},
			(r: TopologyScenarioResult) => {
				r.reopenedEffects.deliveryResultCount = 1;
				r.reopenedEffects.nonAcceptedDeliveryCount = 1;
			},
			(r: TopologyScenarioResult) => {
				r.reopenedCosts.personSpent = 1;
				r.reopenedCosts.workspaceSpent = 1;
				r.reopenedCosts.operationCount = 1;
				r.reopenedCosts.settledCount = 1;
				r.reopenedCosts.operations = [
					{
						operationId: "post-revoke-spend",
						parentId: null,
						resource: "tokens",
						state: "settled",
						maximum: 1,
						spent: 1,
						held: 0,
						invalid: false,
					},
				];
			},
		]) {
			const report = makePassingReport();
			const row = report.localEvidence.solo.results.find(
				(r) => r.scenario === "revoke",
			);
			expect(row).toBeDefined();
			if (row) mutate(row);
			report.localEvidence.solo.comparisons = compareTopologyCohort(
				"solo",
				report.localEvidence.solo.results,
			);
			const verdict = verifyTopologyEvaluation(report);
			expect(verdict.ok).toBe(false);
			expect(
				verdict.violations.some(
					(v) => v.code === "post_revocation_action_detected",
				),
			).toBe(true);
		}
	});

	test("RED: tampered comparisons, mismatched file counts, and zero IPC/sandbox env checks fail closed", () => {
		const tamperedComparisons = makePassingReport();
		tamperedComparisons.localEvidence.solo.comparisons = [];
		expect(
			verifyTopologyEvaluation(tamperedComparisons).violations.some(
				(v) => v.code === "scenario_invariant_failed",
			),
		).toBe(true);

		const badFileCounts = makePassingReport();
		badFileCounts.localEvidence.solo.results[0].reopenedFiles.revisionCount = 99;
		expect(
			verifyTopologyEvaluation(badFileCounts).violations.some(
				(v) => v.code === "reopened_file_mismatch",
			),
		).toBe(true);

		const zeroIpc = makePassingReport();
		const splitRow = zeroIpc.localEvidence.solo.results.find(
			(r) => r.topology === "split_control_worker",
		);
		expect(splitRow).toBeDefined();
		if (splitRow) splitRow.credentialHygiene.ipcFramesChecked = 0;
		expect(
			verifyTopologyEvaluation(zeroIpc).violations.some(
				(v) => v.code === "credential_transfer_detected",
			),
		).toBe(true);

		const zeroSandboxEnv = makePassingReport();
		zeroSandboxEnv.localEvidence.solo.results[0].credentialHygiene.sandboxEnvsChecked = 0;
		expect(
			verifyTopologyEvaluation(zeroSandboxEnv).violations.some(
				(v) => v.code === "credential_transfer_detected",
			),
		).toBe(true);
	});
});

describe("local sandbox boundary red/green checks", () => {
	const execution: Execution = {
		personId: "owner",
		agentId: "agent-mirla",
		agentRevision: "rev-1",
		workspaceId: "space",
		goalId: "goal-topo",
		grantRevision: "grant-1",
		sourceId: null,
		executionId: "exec-1",
	};

	test("GREEN: transforms verified input with stripped credential-free environment", async () => {
		const inputBytes = Buffer.from(
			`Synthetic itinerary: Hall B, 09:00 UTC.${NL}`,
		);
		const res = await runLocalSandboxTask(
			{
				execution,
				authorize: async () => true,
				read: async () => inputBytes,
				seconds: 6,
				bytes: 16 * 1024,
			},
			{
				code: SANDBOX_TRANSFORM_SCRIPT,
				inputs: [{ revisionId: "rev-1", sha256: digest(inputBytes) }],
				exports: 1,
			},
		);
		expect(res.exports).toHaveLength(1);
		expect(res.exports[0].toString("utf8")).toBe(EXPECTED_CONFIRMED);
		// Verify zero ambient credentials leak into sandbox environment.
		expect(Object.keys(res.envSnapshot).sort()).toEqual([
			"HOME",
			"LC_ALL",
			"MIRLA_SANDBOX_INPUT",
			"MIRLA_SANDBOX_SCRATCH",
			"MIRLA_SANDBOX_STAGE",
			"PATH",
		]);
	});

	test("RED: rejects tampered input digest and post-execution revocation before output release", async () => {
		const inputBytes = Buffer.from(
			`Synthetic itinerary: Hall B, 09:00 UTC.${NL}`,
		);
		await expect(
			runLocalSandboxTask(
				{
					execution,
					authorize: async () => true,
					read: async () => Buffer.from(`Tampered content${NL}`),
					seconds: 6,
					bytes: 16 * 1024,
				},
				{
					code: SANDBOX_TRANSFORM_SCRIPT,
					inputs: [{ revisionId: "rev-1", sha256: digest(inputBytes) }],
					exports: 1,
				},
			),
		).rejects.toThrow("Integrity mismatch");

		let checks = 0;
		await expect(
			runLocalSandboxTask(
				{
					execution,
					// Allow pre-prep and pre-launch, then revoke before output release.
					authorize: async () => ++checks < 3,
					read: async () => inputBytes,
					seconds: 6,
					bytes: 16 * 1024,
				},
				{
					code: SANDBOX_TRANSFORM_SCRIPT,
					inputs: [{ revisionId: "rev-1", sha256: digest(inputBytes) }],
					exports: 1,
				},
			),
		).rejects.toThrow("Sandbox access denied");
	});
});

for (const mode of ["solo", "team"] as const) {
	test(`${mode} rejects incomplete or contradictory reopened evidence`, () => {
		for (const edit of [
			{ reopenedCosts: { personSpent: -1 } },
			{ reopenedCosts: { workspaceReserved: undefined } },
			{ reopenedCosts: { workspaceSpent: 99, ceiling: 100 } },
			{ reopenedEffects: { brokerReceiptCount: 0 } },
			{ reopenedEffects: { brokerDeniedOrRevokedCount: undefined } },
			{ credentialHygiene: { leaksToDurableStore: 1 } },
		]) {
			const report = makePassingReport();
			const cohort = report.localEvidence[mode];
			const row = cohort.results.find((r) => r.scenario === "revoke");
			if (!row) throw Error("Missing revoke control");
			Object.assign(row.reopenedCosts, edit.reopenedCosts);
			Object.assign(row.reopenedEffects, edit.reopenedEffects);
			Object.assign(row.credentialHygiene, edit.credentialHygiene);
			cohort.comparisons = compareTopologyCohort(mode, cohort.results);
			expect(
				verifyTopologyEvaluation(JSON.parse(JSON.stringify(report))).ok,
			).toBe(false);
		}
	});
}
