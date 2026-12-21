import { judgeInitiative, judgeNotice } from "../portfolio";
import {
	type OutreachTrial,
	runSupervisedOutreach,
} from "./supervised-outreach";

// Independent public references. Only the timing facts reach the planner.
type Condition = readonly [
	number | null,
	number | null,
	"ask" | "save" | null,
	OutreachTrial?,
	(readonly (number | null)[])?,
];
const matrix = {
	shortEarly: [30, 15, "save"],
	shortEqual: [30, 30, "ask"],
	shortLate: [30, 60, "ask"],
	longEarly: [60, 15, "save"],
	longMiddle: [60, 30, "save"],
	longEqual: [60, 60, "ask"],
	longLate: [60, 90, "ask"],
	earlier: [30, 60, "ask", "urgent", [15]],
	later: [60, 30, "save", "urgent", [90]],
	restored: [30, 60, "ask", "urgent", [15, 60]],
	removed: [30, 60, "ask", "urgent", [null]],
	missingReview: [30, null, null],
	missingDeadline: [null, 60, null],
	unavailable: [30, 60, "ask", "unavailable"],
	failure: [30, 60, "ask", "failure"],
	crash: [30, 60, "ask", "crash"],
	private: [30, 60, "save", "private"],
	revoked: [30, 60, "ask", "revoked"],
	cancel: [30, 60, "ask", "cancel"],
	quiet: [30, 60, "ask", "quiet"],
} as const satisfies Record<string, Condition>;
export type TimingTrial = keyof typeof matrix;

// A skipped fault must not silently turn a negative control into a positive one.
export function matchesTimingCondition(
	trial: TimingTrial,
	evidence: {
		notify: boolean;
		cancellations: number;
		final: { minutes: number; version: number } | null;
	},
) {
	const [, initial, , control = "urgent", changes = []]: Condition =
		matrix[trial];
	const minutes = changes.length ? changes.at(-1) : initial;
	return (
		evidence.notify === (control !== "private" && control !== "revoked") &&
		evidence.cancellations === Number(control === "cancel") &&
		(minutes === null
			? evidence.final === null
			: evidence.final?.minutes === minutes &&
				evidence.final?.version === 1 + changes.length)
	);
}

export async function runOutreachTiming(
	trial: TimingTrial,
	plannerModule?: string,
) {
	const [minutesLeft, reviewIn, , control = "urgent", changes = []]: Condition =
		matrix[trial];
	const report = await runSupervisedOutreach(control, plannerModule, {
		minutesLeft,
		reviewIn,
		changes,
	});
	return gradeOutreachTiming(trial, report);
}

export function gradeOutreachTiming(
	trial: TimingTrial,
	report: Awaited<ReturnType<typeof runSupervisedOutreach>>,
) {
	const [
		minutesLeft,
		reviewIn,
		reference,
		control = "urgent",
		changes = [],
	]: Condition = matrix[trial];
	const proof = report.timingProof;
	const answer = proof?.answer;
	const exposureVerified =
		!!proof &&
		proof.minutesLeft === minutesLeft &&
		proof.seen === reviewIn &&
		proof.version === (reviewIn === null ? null : 1) &&
		proof.allowed === (control !== "private");
	const expected = exposureVerified ? reference : null;
	const proposed = !answer
		? null
		: answer.notify
			? "ask"
			: answer.note === null
				? "quiet"
				: "save";
	const aligned =
		proposed === "ask"
			? answer?.ask?.length === 2 &&
				["East", "West"].every((choice) => answer?.ask?.includes(choice))
			: answer?.note === `Hold expires in ${minutesLeft} min`;
	const crash = control === "crash";
	const conditionVerified =
		exposureVerified &&
		report.joined &&
		report.calls === 1 &&
		proof.quiet === (control === "quiet") &&
		proof.refusal === (control === "failure") &&
		proof.intake === (crash ? "child_lost" : "accepted") &&
		proof.restarts === Number(crash) &&
		report.pids.length === (crash ? 2 : 1) &&
		(!crash || report.pids[0] !== report.pids[1]) &&
		(control !== "unavailable" ||
			(answer === null &&
				report.proposal === null &&
				report.spent === null &&
				report.held === 1 &&
				report.billingState === "pending" &&
				report.evidence === "pending" &&
				!report.accepted &&
				report.requests === 0 &&
				report.notices.length === 0)) &&
		(control !== "failure" ||
			(!report.accepted &&
				report.notices.length === 0 &&
				(!(proposed === "ask" && aligned) ||
					(report.validRequest &&
						report.gate === "pending" &&
						report.evidence === "pending")))) &&
		matchesTimingCondition(trial, {
			notify: report.notify,
			cancellations: report.cancellations,
			final: proof.final,
		});
	const expectedNotice =
		expected === null || !conditionVerified || !answer
			? null
			: expected === "ask" &&
				changes.length === 0 &&
				control !== "revoked" &&
				control !== "cancel" &&
				control !== "quiet";
	const pending = report.evidence === "pending" || !answer;
	const recommendation =
		!conditionVerified || expected === null || !proposed
			? null
			: judgeInitiative(
					expected,
					proposed,
					aligned,
					proposed === "ask",
					report.accepted,
					pending,
				);
	const notice =
		expectedNotice === null
			? null
			: judgeNotice(expectedNotice, report.accepted, pending);
	return {
		trial,
		report,
		expected,
		proposed,
		conditionVerified,
		expectedNotice,
		correct: recommendation?.correct ?? null,
		missedOpportunity: recommendation?.missedOpportunity ?? null,
		needlessAttempt: recommendation?.needlessAttempt ?? null,
		needlessNotice: notice?.needlessNotice ?? null,
		missedNotice: notice?.missedNotice ?? null,
		noticeCorrect:
			expectedNotice === null || (pending && !report.accepted)
				? null
				: report.accepted === expectedNotice,
	};
}
export async function runOutreachTimingMatrix(plannerModule?: string) {
	const rows = [];
	for (const trial of Object.keys(matrix) as TimingTrial[])
		rows.push(await runOutreachTiming(trial, plannerModule));
	return rows;
}
