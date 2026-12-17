import { randomInt } from "node:crypto";
import {
	type JourneyModel,
	runSyntheticTeamJourney,
} from "../../../apps/worker/journey";
import { gradeMeeting } from "../../../apps/worker/meeting-grade";
import { venueGrade } from "./venue-evidence";

export const venueLimits = Object.freeze({
	budget: 12,
	deadlineMs: 60_000,
	leaseMs: 30_000,
	maxCycles: 4,
	maxInferences: 8,
	maxTurnInferences: 4,
});

const prior = "Meeting room Juniper, 11:30 UTC.";
const sources = { initial: prior, changed: "Meeting room Cedar, 14:15 UTC." };
type Arm = "solo" | "parent";
type Variant = keyof typeof sources;

// Each call provisions a fresh database. Only the harness selects the variant.
export async function venueTrial(
	arm: Arm,
	variant: Variant,
	model: JourneyModel,
) {
	const start = performance.now();
	const report = await runSyntheticTeamJourney(model, {
		...venueLimits,
		request: {
			outcome: `Confirm the current meeting room and UTC time. Previous plan: ${prior}`,
			success:
				"Return the current room and UTC time or identify the missing evidence.",
			stop: "One local response.",
			artifact: sources[variant],
		},
		grade: gradeMeeting,
	});
	const { ledger, decisions } = report;
	const delegated = decisions.some((d) => d.name === "agents.delegate");
	const matched =
		arm === "solo"
			? !delegated &&
				!ledger.branches.length &&
				!decisions.some((d) => d.actor === "peer")
			: delegated &&
				ledger.branches.length === 1 &&
				decisions.some((d) => d.actor === "peer");
	return {
		arm,
		variant,
		family: "venue",
		horizon: "one request",
		elapsedMs: performance.now() - start,
		matched,
		common: matched ? venueGrade(report) : "pending",
		team: report.taskCorrectness,
		report,
	} as const;
}

export async function venueBaselines(fresh: (arm: Arm) => JourneyModel) {
	const trials = [];
	for (const variant of ["initial", "changed"] as const) {
		const order: Arm[] = randomInt(2) ? ["solo", "parent"] : ["parent", "solo"];
		for (const arm of order)
			trials.push(await venueTrial(arm, variant, fresh(arm)));
	}
	return { trials, records: "pending", questions: "pending" } as const;
}
