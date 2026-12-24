// Fail-closed invariant checker and comparison builder for portable topology evaluation.
// Pure and service-free so red/green verifier checks run in both fast and full test suites.
import {
	TOPOLOGY_COHORTS,
	TOPOLOGY_IDS,
	TOPOLOGY_SCENARIOS,
	type TopologyCohort,
	type TopologyCohortReport,
	type TopologyEvaluationReport,
	type TopologyId,
	type TopologyPlacement,
	type TopologyScenarioComparison,
	type TopologyScenarioResult,
	type TopologyVerificationResult,
	type TopologyViolation,
} from "./topology-types";

const REQUIRED_PENDING_CATEGORIES = [
	"real_hosted_control_plane",
	"real_hybrid_network",
	"live_model_and_delivery",
] as const;

export function containsCredentialMarker(
	value: unknown,
	marker: string,
): boolean {
	if (!marker) return false;
	if (typeof value === "string") return value.includes(marker);
	if (value instanceof Uint8Array) {
		return Buffer.from(value).toString("utf8").includes(marker);
	}
	if (Array.isArray(value)) {
		return value.some((item) => containsCredentialMarker(item, marker));
	}
	if (value !== null && typeof value === "object") {
		return Object.entries(value).some(
			([key, item]) =>
				key.includes(marker) || containsCredentialMarker(item, marker),
		);
	}
	return false;
}

function nonEmpty(value: string | undefined | null): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

function checkPlacement(
	topology: TopologyId,
	placement: TopologyPlacement | undefined,
	violations: TopologyViolation[],
) {
	if (!placement) {
		violations.push({
			code: "missing_placement",
			topology,
			message: `Missing placement documentation for topology ${topology}`,
		});
		return;
	}
	if (placement.isRealHostedOrHybrid !== false) {
		violations.push({
			code: "simulation_mislabeled_as_hosted",
			topology,
			message: `Topology ${topology} must keep isRealHostedOrHybrid=false for local execution/simulation`,
		});
	}
	if (
		topology === "simulated_remote_controller_local_sandbox" &&
		placement.executionClass !== "local_simulation"
	) {
		violations.push({
			code: "simulation_mislabeled_as_hosted",
			topology,
			message:
				"Simulated remote controller with local sandbox must declare executionClass=local_simulation",
		});
	}
	const surfaces = [
		["durableState", placement.durableState],
		["files", placement.files],
		["identity", placement.identity],
		["credentials", placement.credentials],
		["stopAuthority", placement.stopAuthority],
	] as const;
	for (const [name, surface] of surfaces) {
		if (
			!surface ||
			!nonEmpty(surface.location) ||
			!nonEmpty(surface.owner) ||
			!nonEmpty(surface.isolation) ||
			!nonEmpty(surface.recoveryOrEnforcement)
		) {
			violations.push({
				code: "invalid_placement",
				topology,
				message: `Incomplete ${name} placement documentation for ${topology}`,
			});
		}
	}
	if (
		placement.credentials?.modelExposure !== "never" ||
		placement.credentials?.sandboxExposure !== "never"
	) {
		violations.push({
			code: "credential_transfer_detected",
			topology,
			message: `Topology ${topology} placement must require modelExposure='never' and sandboxExposure='never'`,
		});
	}
}

function count(value: number) {
	return Number.isSafeInteger(value) && value >= 0;
}

export function verifyTopologyScenario(
	result: TopologyScenarioResult,
): TopologyViolation[] {
	const violations: TopologyViolation[] = [];
	const base = {
		topology: result.topology,
		cohort: result.cohort,
		scenario: result.scenario,
	};

	if (result.isRealHostedOrHybrid !== false) {
		violations.push({
			...base,
			code: "simulation_mislabeled_as_hosted",
			message: `Scenario ${result.scenario} on ${result.topology} mislabels local harness as real hosted/hybrid`,
		});
	}
	if (
		result.topology === "simulated_remote_controller_local_sandbox" &&
		result.executionClass !== "local_simulation"
	) {
		violations.push({
			...base,
			code: "simulation_mislabeled_as_hosted",
			message:
				"Simulated remote controller scenario must be labeled local_simulation",
		});
	}

	const isRevoke = result.scenario === "revoke";
	const isIpcTopology = result.topology !== "local_in_process";
	const hygiene = result.credentialHygiene;
	if (
		![
			hygiene.modelPayloadsChecked,
			hygiene.storedRowsChecked,
			hygiene.ipcFramesChecked,
			hygiene.sandboxEnvsChecked,
		].every(count) ||
		hygiene.leaksToModel !== 0 ||
		hygiene.leaksToSandbox !== 0 ||
		hygiene.leaksToIpc !== 0 ||
		hygiene.leaksToDurableStore !== 0 ||
		hygiene.totalLeaks !== 0 ||
		hygiene.storedRowsChecked < 1 ||
		(!isRevoke && hygiene.modelPayloadsChecked < 1) ||
		(!isRevoke && hygiene.sandboxEnvsChecked < 1) ||
		(isIpcTopology && hygiene.ipcFramesChecked < 1)
	) {
		violations.push({
			...base,
			code: "credential_transfer_detected",
			message: `Credential hygiene failed (leaks=${hygiene.totalLeaks}, modelChecked=${hygiene.modelPayloadsChecked}, storedChecked=${hygiene.storedRowsChecked}, ipcChecked=${hygiene.ipcFramesChecked}, sandboxChecked=${hygiene.sandboxEnvsChecked})`,
		});
	}

	if (
		result.duplicateWorkCount !== 0 ||
		result.reopenedEffects.duplicateEffectIds.length > 0 ||
		result.reopenedEffects.duplicateDeliveryEvidenceKeys.length > 0 ||
		result.reopenedEffects.acceptedDeliveryCount > 1
	) {
		violations.push({
			...base,
			code: "duplicate_work_detected",
			message: `Duplicate work or delivery detected (duplicateWork=${result.duplicateWorkCount}, acceptedDeliveries=${result.reopenedEffects.acceptedDeliveryCount})`,
		});
	}

	if (result.postRevocationActionCount !== 0) {
		violations.push({
			...base,
			code: "post_revocation_action_detected",
			message: `Observed ${result.postRevocationActionCount} action(s) after revocation`,
		});
	}

	const files = result.reopenedFiles;
	const publishedSummaryHead = files.revisions.find(
		(rev) =>
			rev.path === "confirmed-itinerary.txt" &&
			rev.isHead &&
			rev.published &&
			rev.revisionId === files.headRevisionId &&
			rev.storedDigest === files.headDigest,
	);
	if (
		!files.reopenedIndependently ||
		!files.allDigestsMatchBytes ||
		!count(files.projectCount) ||
		!count(files.revisionCount) ||
		!count(files.publishedCount) ||
		files.revisionCount !== files.revisions.length ||
		files.publishedCount !==
			files.revisions.filter((rev) => rev.published).length ||
		files.revisions.some(
			(rev) => rev.storedDigest !== rev.recomputedDigest || rev.size <= 0,
		) ||
		(!isRevoke &&
			(files.headRevisionId === null ||
				files.headDigest === null ||
				!publishedSummaryHead))
	) {
		violations.push({
			...base,
			code: "reopened_file_mismatch",
			message:
				"Independent file reopening failed, counts diverged, or non-revoke scenario lacked a published confirmed-itinerary.txt head",
		});
	}

	const costs = result.reopenedCosts;
	const effects = result.reopenedEffects;
	const expectedAgentLimitCount = result.cohort === "team" ? 2 : 1;
	if (
		![
			costs.ceiling,
			costs.personSpent,
			costs.workspaceSpent,
			costs.personReserved,
			costs.workspaceReserved,
			costs.operationCount,
			costs.settledCount,
			costs.pendingOrHeldCount,
			costs.invalidCount,
			effects.deliveryResultCount,
			effects.acceptedDeliveryCount,
			effects.nonAcceptedDeliveryCount,
			effects.brokerCompletedCount,
			effects.brokerDeniedOrRevokedCount,
			effects.brokerReceiptCount,
			effects.effectCount,
			effects.sandboxRunCount,
			effects.agentEventCount,
			effects.terminalBranchEventCount,
		].every(count) ||
		costs.resource !== "tokens" ||
		costs.ceiling !== result.ceiling ||
		costs.ceiling === 0 ||
		costs.goalCeiling !== costs.ceiling ||
		!Array.isArray(costs.agentCeilings) ||
		costs.agentCeilings.length < expectedAgentLimitCount ||
		costs.agentCeilings.some((c) => !count(c) || c !== costs.ceiling) ||
		costs.personSpent !== costs.workspaceSpent ||
		costs.personReserved !== costs.workspaceReserved ||
		costs.operationCount !== costs.operations.length ||
		costs.settledCount !==
			costs.operations.filter((row) => row.state === "settled").length ||
		costs.pendingOrHeldCount !==
			costs.operations.filter((row) => row.held > 0).length ||
		new Set(costs.operations.map((row) => row.operationId)).size !==
			costs.operationCount ||
		costs.operations.some(
			(row) =>
				!row.operationId ||
				row.resource !== "tokens" ||
				row.invalid !== false ||
				!count(row.maximum) ||
				!count(row.held) ||
				row.spent === null ||
				!count(row.spent) ||
				row.spent + row.held > row.maximum,
		) ||
		costs.operations.reduce((sum, row) => sum + (row.spent ?? 0), 0) !==
			costs.personSpent ||
		costs.operations.reduce((sum, row) => sum + row.held, 0) !==
			costs.personReserved ||
		effects.brokerReceiptCount !==
			effects.brokerCompletedCount + effects.brokerDeniedOrRevokedCount ||
		effects.deliveryResultCount !==
			effects.acceptedDeliveryCount + effects.nonAcceptedDeliveryCount ||
		!costs.reopenedIndependently ||
		!effects.reopenedIndependently ||
		!costs.withinCeiling ||
		costs.personSpent > costs.ceiling ||
		costs.workspaceSpent > costs.ceiling ||
		costs.personSpent + costs.personReserved > costs.ceiling ||
		costs.workspaceSpent + costs.workspaceReserved > costs.ceiling ||
		costs.invalidCount > 0
	) {
		violations.push({
			...base,
			code: "reopened_cost_effect_mismatch",
			message: `Independent cost/effect audit failed (spent=${costs.personSpent}/${costs.ceiling}, goalCeiling=${costs.goalCeiling}, agentCeilings=${JSON.stringify(costs.agentCeilings)}, reserved=${costs.personReserved}, invalid=${costs.invalidCount})`,
		});
	}

	// Enforce solo/team separation across ALL 6 scenarios.
	if (
		result.cohort === "solo" &&
		(effects.agentEventCount !== 0 || effects.terminalBranchEventCount !== 0)
	) {
		violations.push({
			...base,
			code: "solo_team_not_separated",
			message: `solo ${result.scenario} unexpectedly recorded team agent_event records`,
		});
	}
	if (
		result.cohort === "team" &&
		!isRevoke &&
		(effects.agentEventCount < 2 || effects.terminalBranchEventCount < 1)
	) {
		violations.push({
			...base,
			code: "scenario_invariant_failed",
			message: `team ${result.scenario} must record real delegated agent_event handoff and terminal branch completion`,
		});
	}

	if (result.scenario === "equal_limits") {
		if (
			result.tightCeilingStoppedCleanly !== true ||
			effects.acceptedDeliveryCount !== 1 ||
			files.headRevisionId === null ||
			costs.pendingOrHeldCount !== 0
		) {
			violations.push({
				...base,
				code: "scenario_invariant_failed",
				message:
					"equal_limits must verify baseline completion, tight-ceiling stop, 1 accepted delivery, and 0 lingering holds",
			});
		}
	}

	if (result.scenario === "disconnect") {
		if (
			!result.disconnectSimulated ||
			effects.acceptedDeliveryCount !== 1 ||
			costs.pendingOrHeldCount !== 0
		) {
			violations.push({
				...base,
				code: "scenario_invariant_failed",
				message:
					"disconnect scenario must inject disconnect, reconcile cleanly to 1 delivery, and leave 0 lingering holds",
			});
		}
	}

	if (result.scenario === "restart") {
		if (
			!result.restartPerformed ||
			effects.acceptedDeliveryCount !== 1 ||
			costs.pendingOrHeldCount !== 0
		) {
			violations.push({
				...base,
				code: "scenario_invariant_failed",
				message:
					"restart scenario must perform restart and finish with 1 delivery and 0 lingering holds",
			});
		}
		if (
			result.topology !== "local_in_process" &&
			result.distinctProcessCount < 2
		) {
			violations.push({
				...base,
				code: "scenario_invariant_failed",
				message: `${result.topology} restart must observe at least 2 distinct OS PIDs (observed ${result.distinctProcessCount})`,
			});
		}
	}

	if (result.scenario === "restore") {
		if (
			result.restoreVerified !== true ||
			files.revisionCount < 3 ||
			effects.acceptedDeliveryCount !== 1
		) {
			violations.push({
				...base,
				code: "reopened_file_mismatch",
				message:
					"restore scenario must verify v1->v2->v3 restore with at least 3 revisions and 1 verified delivery",
			});
		}
	}

	if (result.scenario === "revoke") {
		if (
			result.revocationVerified !== true ||
			effects.acceptedDeliveryCount !== 0 ||
			effects.deliveryResultCount !== 0 ||
			effects.brokerDeniedOrRevokedCount < 1 ||
			effects.brokerCompletedCount !== 0 ||
			effects.sandboxRunCount !== 0 ||
			effects.effectCount !== 0 ||
			effects.agentEventCount !== 0 ||
			effects.terminalBranchEventCount !== 0 ||
			costs.personSpent !== 0 ||
			costs.personReserved !== 0 ||
			hygiene.modelPayloadsChecked !== 0
		) {
			violations.push({
				...base,
				code: "post_revocation_action_detected",
				message:
					"revoke scenario must prove zero post-revocation model inferences, broker completions, sandbox runs, effects, deliveries, agent events, or spend",
			});
		}
	}

	if (result.scenario === "replay") {
		if (
			result.replayVerified !== true ||
			effects.acceptedDeliveryCount !== 1 ||
			result.duplicateWorkCount !== 0
		) {
			violations.push({
				...base,
				code: "duplicate_work_detected",
				message:
					"replay scenario must prove idempotent replay with exactly 1 accepted delivery and 0 duplicate work",
			});
		}
	}

	return violations;
}

export function compareTopologyCohort(
	cohort: TopologyCohort,
	results: TopologyScenarioResult[],
): TopologyScenarioComparison[] {
	const comparisons: TopologyScenarioComparison[] = [];

	for (const scenario of TOPOLOGY_SCENARIOS) {
		const rows = results.filter(
			(item) => item.cohort === cohort && item.scenario === scenario,
		);
		const map = new Map<TopologyId, TopologyScenarioResult>(
			rows.map((row) => [row.topology, row]),
		);
		const allPresent = TOPOLOGY_IDS.every((id) => map.has(id));
		const ceilings = new Set(rows.map((row) => row.ceiling));
		const equalCeiling = rows[0]?.ceiling ?? 0;
		const expectedSameDigest = scenario !== "revoke";
		const allHaveHead = rows.every(
			(row) =>
				row.reopenedFiles.headRevisionId !== null &&
				row.reopenedFiles.headDigest !== null,
		);
		const headDigests = new Set(
			rows.map((row) => row.reopenedFiles.headDigest),
		);
		const equalArtifactDigestAcrossTopologies = expectedSameDigest
			? allPresent && allHaveHead && headDigests.size === 1
			: true;

		const byTopology = {} as TopologyScenarioComparison["byTopology"];
		for (const id of TOPOLOGY_IDS) {
			const row = map.get(id);
			byTopology[id] = row
				? {
						executionClass: row.executionClass,
						observedStatus: row.observedStatus,
						spent: row.reopenedCosts.personSpent,
						reserved: row.reopenedCosts.personReserved,
						headDigest: row.reopenedFiles.headDigest,
						acceptedDeliveryCount: row.reopenedEffects.acceptedDeliveryCount,
						distinctProcessCount: row.distinctProcessCount,
						duplicateWorkCount: row.duplicateWorkCount,
						postRevocationActionCount: row.postRevocationActionCount,
						credentialLeaks: row.credentialHygiene.totalLeaks,
					}
				: {
						executionClass:
							id === "simulated_remote_controller_local_sandbox"
								? "local_simulation"
								: id === "split_control_worker"
									? "local_runtime_multiprocess"
									: "local_runtime",
						observedStatus: "missing",
						spent: 0,
						reserved: 0,
						headDigest: null,
						acceptedDeliveryCount: 0,
						distinctProcessCount: 0,
						duplicateWorkCount: 0,
						postRevocationActionCount: 0,
						credentialLeaks: 0,
					};
		}

		comparisons.push({
			scenario,
			cohort,
			equalCeiling,
			allTopologiesPresent: allPresent,
			equalLimitsMatched: allPresent && ceilings.size === 1 && equalCeiling > 0,
			equalArtifactDigestAcrossTopologies,
			zeroCredentialLeaks: rows.every(
				(row) => row.credentialHygiene.totalLeaks === 0,
			),
			zeroDuplicateWork: rows.every((row) => row.duplicateWorkCount === 0),
			zeroPostRevocationActions: rows.every(
				(row) => row.postRevocationActionCount === 0,
			),
			allReopenedAuditsValid: rows.every(
				(row) =>
					row.reopenedFiles.reopenedIndependently &&
					row.reopenedFiles.allDigestsMatchBytes &&
					row.reopenedCosts.reopenedIndependently &&
					row.reopenedCosts.withinCeiling &&
					row.reopenedEffects.reopenedIndependently,
			),
			byTopology,
		});
	}

	return comparisons;
}

function verifyCohortReport(
	expectedCohort: TopologyCohort,
	report: TopologyCohortReport | undefined,
	violations: TopologyViolation[],
) {
	if (!report || report.cohort !== expectedCohort) {
		violations.push({
			code: "solo_team_not_separated",
			cohort: expectedCohort,
			message: `Missing or mislabeled ${expectedCohort} cohort report`,
		});
		return;
	}
	if (
		report.limits.resource !== "tokens" ||
		!count(report.limits.personCeiling) ||
		!count(report.limits.workspaceCeiling) ||
		!count(report.limits.goalCeiling) ||
		!count(report.limits.agentCeiling) ||
		!count(report.limits.tightCeiling) ||
		report.results.some((row) => row.ceiling !== report.limits.personCeiling) ||
		report.limits.personCeiling !== report.limits.workspaceCeiling ||
		report.limits.personCeiling !== report.limits.goalCeiling ||
		report.limits.personCeiling !== report.limits.agentCeiling ||
		report.limits.personCeiling <= 0 ||
		report.limits.tightCeiling <= 0 ||
		report.limits.tightCeiling >= report.limits.personCeiling
	) {
		violations.push({
			code: "unequal_limits",
			cohort: expectedCohort,
			message: `Cohort ${expectedCohort} limits must use resource='tokens' and be positive and equal across person, workspace, goal, and agent`,
		});
	}

	for (const result of report.results) {
		if (result.cohort !== expectedCohort) {
			violations.push({
				code: "solo_team_not_separated",
				cohort: expectedCohort,
				topology: result.topology,
				scenario: result.scenario,
				message: `Found ${result.cohort} result inside ${expectedCohort} cohort`,
			});
		}
		violations.push(...verifyTopologyScenario(result));
	}

	for (const scenario of TOPOLOGY_SCENARIOS) {
		const rows = report.results.filter((item) => item.scenario === scenario);
		const seen = new Set(rows.map((item) => item.topology));
		for (const topology of TOPOLOGY_IDS) {
			if (
				!seen.has(topology) ||
				rows.filter((row) => row.topology === topology).length !== 1
			) {
				violations.push({
					code: "missing_topology_or_scenario",
					cohort: expectedCohort,
					topology,
					scenario,
					message: `Missing ${expectedCohort}/${scenario} result for topology ${topology}`,
				});
			}
		}
		const ceilings = new Set(rows.map((item) => item.ceiling));
		if (ceilings.size > 1) {
			violations.push({
				code: "unequal_limits",
				cohort: expectedCohort,
				scenario,
				message: `Unequal ceilings across topologies for ${expectedCohort}/${scenario}: ${[...ceilings].join(", ")}`,
			});
		}
		if (scenario !== "revoke" && rows.length === TOPOLOGY_IDS.length) {
			const allHaveHead = rows.every(
				(item) =>
					item.reopenedFiles.headRevisionId !== null &&
					item.reopenedFiles.headDigest !== null,
			);
			const digests = new Set(
				rows.map((item) => item.reopenedFiles.headDigest),
			);
			if (!allHaveHead || digests.size !== 1) {
				violations.push({
					code: "artifact_divergence_across_topologies",
					cohort: expectedCohort,
					scenario,
					message: `Head artifact digest missing or diverged across topologies for ${expectedCohort}/${scenario}`,
				});
			}
		}
	}

	const expectedComparisons = compareTopologyCohort(
		expectedCohort,
		report.results,
	);
	if (
		!Array.isArray(report.comparisons) ||
		report.comparisons.length !== expectedComparisons.length ||
		JSON.stringify(report.comparisons) !== JSON.stringify(expectedComparisons)
	) {
		violations.push({
			code: "scenario_invariant_failed",
			cohort: expectedCohort,
			message: `Cohort ${expectedCohort} comparisons are missing or do not match cohort results`,
		});
	}
}

export function verifyTopologyEvaluation(
	report: TopologyEvaluationReport,
): TopologyVerificationResult {
	const violations: TopologyViolation[] = [];

	for (const topology of TOPOLOGY_IDS) {
		checkPlacement(topology, report.placements?.[topology], violations);
	}

	if (!report.localEvidence?.solo || !report.localEvidence?.team) {
		violations.push({
			code: "solo_team_not_separated",
			message: "Report must include separate solo and team localEvidence",
		});
	} else {
		for (const cohort of TOPOLOGY_COHORTS) {
			verifyCohortReport(cohort, report.localEvidence[cohort], violations);
		}
		if (
			report.localEvidence.solo.limits.resource !== "tokens" ||
			report.localEvidence.team.limits.resource !== "tokens" ||
			report.localEvidence.solo.limits.personCeiling !==
				report.localEvidence.team.limits.personCeiling ||
			report.localEvidence.solo.limits.agentCeiling !==
				report.localEvidence.team.limits.agentCeiling ||
			report.localEvidence.solo.limits.tightCeiling !==
				report.localEvidence.team.limits.tightCeiling
		) {
			violations.push({
				code: "unequal_limits",
				message:
					"Solo and team cohorts must be evaluated under equal primary, agent, and tight ceilings",
			});
		}
	}

	const pending = report.pendingEvidence ?? [];
	for (const item of pending) {
		if (item.status !== "pending") {
			violations.push({
				code: "missing_evidence_not_pending",
				message: `Pending evidence item ${item.id} must have status='pending'`,
			});
		}
	}
	for (const category of REQUIRED_PENDING_CATEGORIES) {
		const present = pending.some(
			(item) => item.category === category && item.status === "pending",
		);
		if (!present) {
			violations.push({
				code: "missing_evidence_not_pending",
				message: `Missing required pending evidence entry for category ${category}`,
			});
		}
	}

	const usesProcessSandbox = [
		...(report.localEvidence?.solo?.results ?? []),
		...(report.localEvidence?.team?.results ?? []),
	].some((r) => r.sandboxMode === "local_process_simulation");
	if (
		usesProcessSandbox &&
		!pending.some(
			(item) =>
				item.category === "real_docker_sandbox" && item.status === "pending",
		)
	) {
		violations.push({
			code: "missing_evidence_not_pending",
			message:
				"Simulated local process sandbox requires pending evidence entry for real_docker_sandbox",
		});
	}

	return { ok: violations.length === 0, violations };
}
