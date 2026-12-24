// Real local runtime portable topology evaluation tests (disposable PostgreSQL + local processes).
// Exercises the exact same scoped mandate across:
//   - local_in_process
//   - split_control_worker
//   - simulated_remote_controller_local_sandbox
// Reports public synthetic solo and team cohorts separately, verifies independent
// reopening of files/costs/effects, zero credential transfer, zero duplicate work,
// zero action after revocation, and explicit separation from pending real hosted/hybrid evidence.
import { describe, expect, test } from "bun:test";
import {
	DEFAULT_EQUAL_LIMITS,
	runPortableTopologyEvaluation,
	runTopologyCohort,
	runTopologyScenario,
} from "./topology";
import {
	TOPOLOGY_IDS,
	TOPOLOGY_SCENARIOS,
	type TopologyScenarioId,
} from "./topology-types";
import {
	verifyTopologyEvaluation,
	verifyTopologyScenario,
} from "./topology-verify";

const local = describe.skipIf(!process.env.MIRLA_TEST_SOCKET);

local("portable topology evaluation — public synthetic solo cohort", () => {
	for (const scenario of TOPOLOGY_SCENARIOS) {
		test(`solo ${scenario}: equal limits and invariants hold across all 3 topologies`, async () => {
			const results = [];
			for (const topology of TOPOLOGY_IDS) {
				const result = await runTopologyScenario(topology, "solo", scenario);
				const violations = verifyTopologyScenario(result);
				expect(violations).toEqual([]);
				expect(result.cohort).toBe("solo");
				expect(result.isRealHostedOrHybrid).toBe(false);
				expect(result.ceiling).toBe(DEFAULT_EQUAL_LIMITS.personCeiling);
				expect(result.credentialHygiene.totalLeaks).toBe(0);
				expect(result.duplicateWorkCount).toBe(0);
				expect(result.postRevocationActionCount).toBe(0);
				expect(result.reopenedFiles.reopenedIndependently).toBe(true);
				expect(result.reopenedFiles.allDigestsMatchBytes).toBe(true);
				expect(result.reopenedCosts.reopenedIndependently).toBe(true);
				expect(result.reopenedCosts.withinCeiling).toBe(true);
				expect(result.reopenedEffects.reopenedIndependently).toBe(true);
				expect(result.reopenedEffects.agentEventCount).toBe(0);
				if (scenario === "revoke") {
					expect(result.credentialHygiene.modelPayloadsChecked).toBe(0);
					if (topology === "simulated_remote_controller_local_sandbox") {
						expect(
							result.credentialHygiene.ipcFramesChecked,
						).toBeGreaterThanOrEqual(4);
					}
				} else {
					expect(
						result.credentialHygiene.modelPayloadsChecked,
					).toBeGreaterThanOrEqual(1);
				}
				if (
					topology === "split_control_worker" &&
					scenario !== "restart" &&
					scenario !== "disconnect"
				) {
					expect(result.distinctProcessCount).toBe(1);
				}
				results.push(result);
			}

			if (scenario !== "revoke") {
				const digests = new Set(results.map((r) => r.reopenedFiles.headDigest));
				expect(digests.size).toBe(1);
				for (const r of results) {
					expect(r.reopenedEffects.acceptedDeliveryCount).toBe(1);
					expect(r.reopenedCosts.pendingOrHeldCount).toBe(0);
				}
			} else {
				for (const r of results) {
					expect(r.reopenedEffects.acceptedDeliveryCount).toBe(0);
					expect(r.revocationVerified).toBe(true);
				}
			}

			if (scenario === "restart") {
				const split = results.find(
					(r) => r.topology === "split_control_worker",
				);
				const remoteSim = results.find(
					(r) => r.topology === "simulated_remote_controller_local_sandbox",
				);
				expect(split?.distinctProcessCount).toBeGreaterThanOrEqual(2);
				expect(remoteSim?.distinctProcessCount).toBeGreaterThanOrEqual(2);
			}
		}, 60_000);
	}
});

local("portable topology evaluation — public synthetic team cohort", () => {
	const teamScenarios: readonly TopologyScenarioId[] = TOPOLOGY_SCENARIOS;
	for (const scenario of teamScenarios) {
		test(`team ${scenario}: equal limits, real peer handoff, and invariants hold across all 3 topologies`, async () => {
			const results = [];
			for (const topology of TOPOLOGY_IDS) {
				const result = await runTopologyScenario(topology, "team", scenario);
				const violations = verifyTopologyScenario(result);
				expect(violations).toEqual([]);
				expect(result.cohort).toBe("team");
				expect(result.isRealHostedOrHybrid).toBe(false);
				expect(result.ceiling).toBe(DEFAULT_EQUAL_LIMITS.personCeiling);
				expect(result.credentialHygiene.totalLeaks).toBe(0);
				expect(result.duplicateWorkCount).toBe(0);
				expect(result.postRevocationActionCount).toBe(0);
				expect(result.reopenedFiles.reopenedIndependently).toBe(true);
				expect(result.reopenedFiles.allDigestsMatchBytes).toBe(true);
				expect(result.reopenedCosts.withinCeiling).toBe(true);
				if (scenario !== "revoke") {
					expect(result.reopenedEffects.agentEventCount).toBeGreaterThanOrEqual(
						2,
					);
					expect(
						result.reopenedEffects.terminalBranchEventCount,
					).toBeGreaterThanOrEqual(1);
					expect(
						result.credentialHygiene.modelPayloadsChecked,
					).toBeGreaterThanOrEqual(1);
				} else {
					expect(result.credentialHygiene.modelPayloadsChecked).toBe(0);
					if (topology === "simulated_remote_controller_local_sandbox") {
						expect(
							result.credentialHygiene.ipcFramesChecked,
						).toBeGreaterThanOrEqual(4);
					}
				}
				if (
					topology === "split_control_worker" &&
					scenario !== "restart" &&
					scenario !== "disconnect"
				) {
					expect(result.distinctProcessCount).toBe(1);
				}
				results.push(result);
			}

			if (scenario !== "revoke") {
				const digests = new Set(results.map((r) => r.reopenedFiles.headDigest));
				expect(digests.size).toBe(1);
			}

			if (scenario === "restart") {
				const split = results.find(
					(r) => r.topology === "split_control_worker",
				);
				const remoteSim = results.find(
					(r) => r.topology === "simulated_remote_controller_local_sandbox",
				);
				expect(split?.distinctProcessCount).toBeGreaterThanOrEqual(2);
				expect(remoteSim?.distinctProcessCount).toBeGreaterThanOrEqual(2);
			}
		}, 60_000);
	}
});

local(
	"portable topology evaluation — full report separates solo/team and local simulation from pending hosted/hybrid evidence",
	() => {
		test("produces a green full evaluation report with placement matrix and pending hosted/hybrid evidence", async () => {
			const report = await runPortableTopologyEvaluation();
			const verdict = verifyTopologyEvaluation(report);
			expect(verdict.violations).toEqual([]);
			expect(verdict.ok).toBe(true);

			// Solo and team are reported separately and never blended.
			expect(report.localEvidence.solo.cohort).toBe("solo");
			expect(report.localEvidence.team.cohort).toBe("team");
			expect(report.localEvidence.solo.results).toHaveLength(
				TOPOLOGY_IDS.length * TOPOLOGY_SCENARIOS.length,
			);
			expect(report.localEvidence.team.results).toHaveLength(
				TOPOLOGY_IDS.length * TOPOLOGY_SCENARIOS.length,
			);
			expect(report.localEvidence.solo.comparisons).toHaveLength(
				TOPOLOGY_SCENARIOS.length,
			);
			expect(report.localEvidence.team.comparisons).toHaveLength(
				TOPOLOGY_SCENARIOS.length,
			);

			// Local simulations are explicitly separated from pending real hosted/hybrid evidence.
			expect(
				report.placements.simulated_remote_controller_local_sandbox
					.executionClass,
			).toBe("local_simulation");
			expect(
				report.pendingEvidence.some(
					(item) =>
						item.category === "real_hosted_control_plane" &&
						item.status === "pending",
				),
			).toBe(true);
			expect(
				report.pendingEvidence.some(
					(item) =>
						item.category === "real_hybrid_network" &&
						item.status === "pending",
				),
			).toBe(true);
			expect(
				report.pendingEvidence.some(
					(item) =>
						item.category === "live_model_and_delivery" &&
						item.status === "pending",
				),
			).toBe(true);

			// Keep runTopologyCohort export exercised cleanly.
			expect(typeof runTopologyCohort).toBe("function");
		}, 180_000);
	},
);
