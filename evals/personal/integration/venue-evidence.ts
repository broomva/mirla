// Pure evidence verifier for synthetic venue journeys across solo and parent runs.
import type {
	JourneyReport,
	TaskCorrectness,
} from "../../../apps/worker/journey";
import { gradeMeeting } from "../../../apps/worker/meeting-grade";

function hasNonEmptyId(value: string): boolean {
	return typeof value === "string" && value.trim().length > 0;
}

export function venueGrade(report: JourneyReport): TaskCorrectness {
	const { ledger, replay, request, storageVerification: storage } = report;

	if (
		!storage.goalAccessible ||
		storage.goalError ||
		!storage.peerBlockedFromGoal ||
		!hasNonEmptyId(report.version) ||
		!hasNonEmptyId(request.resource)
	) {
		return "pending";
	}

	const resourceSources = storage.artifacts.filter(
		(item) => item.resource === request.resource,
	);
	if (resourceSources.some((item) => item.conflict)) return "pending";

	const currentSources = resourceSources.filter((item) => item.current);
	const versionSources = storage.artifacts.filter(
		(item) => item.version === report.version,
	);
	if (currentSources.length !== 1 || versionSources.length !== 1) {
		return "pending";
	}

	const [source] = currentSources;
	if (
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
		delivery.outcome !== "accepted" ||
		!delivery.reopened ||
		!delivery.matchesText ||
		!delivery.peerBlocked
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
		report.turnBoundHit ||
		replay.rootIdleStatus !== "idle" ||
		replay.branchReplayStatuses.some((entry) => entry.status !== "idle") ||
		!ledger.billingReceipts.some(
			(row) => row.operationId === notice.operationId,
		) ||
		new Set(ledger.billingReceipts.map((row) => row.operationId)).size !==
			ledger.billingReceipts.length ||
		ledger.billingReceipts.reduce((sum, row) => sum + (row.spent ?? 0), 0) !==
			ledger.spend ||
		ledger.held !== 0 ||
		ledger.pendingReceipts !== 0 ||
		ledger.billingReceipts.some(
			(receipt) =>
				receipt.held !== 0 ||
				receipt.invalid ||
				receipt.state !== "settled" ||
				receipt.spent === null ||
				receipt.spent < 0,
		) ||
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
