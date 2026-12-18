import type { FindingModel } from "../../../apps/worker/findings";
import { brief, checkPlan, initialPlan } from "./replan-grade";
import { runUpdates } from "./standing-updates";

export function runReplan(model: FindingModel) {
	const { venue, meeting } = JSON.parse(initialPlan);
	const move = (time: string) =>
		JSON.stringify({ venue: "Cedar", meeting: `2027-01-12T${time}-06:00` });
	return runUpdates(model, {
		brief,
		success: "Reopened feasible itinerary",
		subject: "venue",
		initial: initialPlan,
		seed: JSON.stringify({ venue, meeting }),
		updates: [move("12:00"), move("11:45")],
	}).then((rows) =>
		rows.map(({ assertion, otherEffects, ...row }) => {
			const update = JSON.parse(assertion);
			const checks =
				row.outcome === "published" ? checkPlan(row.artifact, update) : null;
			return {
				...row,
				update,
				bookings: otherEffects,
				checks,
				grade:
					checks === null ? "pending" : checks.feasible ? "passed" : "failed",
			};
		}),
	);
}
