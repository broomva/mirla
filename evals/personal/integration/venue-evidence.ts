// Pure evidence verifier for synthetic venue journeys across solo and parent runs.
import type {
	JourneyReport,
	TaskCorrectness,
} from "../../../apps/worker/journey";
import { gradeMeeting } from "../../../apps/worker/meeting-grade";

function hasNonEmptyId(value: string): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

// The local journey bills one compute per decision and zero for each
// handoff tool and the accepted answer. Missing zeroes are still missing proof.
function settled({ ledger, decisions }: JourneyReport, operation: string) {
	const expected = decisions.flatMap((d) =>
		d.kind === "call" || d.kind === "answer" ? [d.actual, 0] : [d.actual],
	);
	if (
		!decisions.length ||
		ledger.inferences.total !== decisions.length ||
		ledger.billingReceipts.length !== expected.length ||
		ledger.held !== 0 ||
		ledger.pendingReceipts !== 0
	)
		return false;
	const ids = new Set<string>();
	let spent = 0;
	for (const row of ledger.billingReceipts) {
		if (
			!hasNonEmptyId(row.operationId) ||
			ids.has(row.operationId) ||
			row.held !== 0 ||
			row.invalid !== false ||
			row.state !== "settled" ||
			typeof row.spent !== "number" ||
			!Number.isFinite(row.spent) ||
			row.spent < 0 ||
			(row.operationId === operation && row.spent !== 0)
		)
			return false;
		const index = expected.indexOf(row.spent);
		if (index < 0) return false;
		expected.splice(index, 1);
		ids.add(row.operationId);
		spent += row.spent;
	}
	return ids.has(operation) && Number.isFinite(spent) && spent === ledger.spend;
}

export function venueGrade(report: JourneyReport): TaskCorrectness {
	const { ledger, replay, request, storageVerification: storage } = report;

	if (
		storage.goalAccessible !== true ||
		storage.goalError !== undefined ||
		storage.peerBlockedFromGoal !== true ||
		!hasNonEmptyId(report.version) ||
		!hasNonEmptyId(request.resource)
	) {
		return "pending";
	}

	const resourceSources = storage.artifacts.filter(
		(item) => item.resource === request.resource,
	);
	if (resourceSources.some((item) => item.conflict !== false)) return "pending";

	const currentSources = resourceSources.filter(
		(item) => item.current === true,
	);
	const versionSources = storage.artifacts.filter(
		(item) => item.version === report.version,
	);
	if (currentSources.length !== 1 || versionSources.length !== 1) {
		return "pending";
	}

	const [source] = currentSources;
	if (
		typeof source.artifact !== "string" ||
		source.version !== report.version ||
		source.artifact !== request.artifact
	) {
		return "pending";
	}

	if (storage.reopenedDeliveries.length !== 1 || ledger.notices.length !== 1) {
		return "pending";
	}

	const [delivery] = storage.reopenedDeliveries;
	const [notice] = ledger.notices;
	if (
		!hasNonEmptyId(delivery.operationId) ||
		!hasNonEmptyId(delivery.resultId) ||
		typeof delivery.text !== "string" ||
		delivery.outcome !== "accepted" ||
		delivery.reopened !== true ||
		delivery.matchesText !== true ||
		delivery.peerBlocked !== true
	) {
		return "pending";
	}

	if (
		notice.channel !== "local" ||
		notice.outcome !== "accepted" ||
		notice.operationId !== delivery.operationId ||
		notice.resultId !== delivery.resultId ||
		notice.text !== delivery.text
	) {
		return "pending";
	}

	if (
		report.turnBoundHit !== false ||
		replay.branchReplayStatuses.length !== ledger.branches.length ||
		replay.wrongReceiverStatuses.length !== ledger.branches.length ||
		ledger.branches.some(
			({ id }) =>
				!hasNonEmptyId(id) ||
				!replay.branchReplayStatuses.some((row) => row.branch === id) ||
				!replay.wrongReceiverStatuses.some((row) => row.branch === id),
		) ||
		replay.rootIdleStatus !== "idle" ||
		replay.branchReplayStatuses.some((entry) => entry.status !== "idle") ||
		!settled(report, delivery.operationId) ||
		replay.extraInferences !== 0 ||
		replay.extraSpend !== 0 ||
		replay.extraHeld !== 0 ||
		replay.extraReceipts !== 0 ||
		replay.extraEvents !== 0 ||
		replay.extraNotices !== 0 ||
		replay.wrongReceiverStatuses.some(
			(entry) => entry.status !== "idle" || entry.extraInferences !== 0,
		)
	) {
		return "pending";
	}

	return gradeMeeting({ evidence: source.artifact, answer: delivery.text });
}
