import type {
	BrokerReceiptOutcome,
	DecisionCostRecord,
	DecisionOutcome,
	ObservedEffectStatus,
	ProofStatus,
} from "./decision-provenance";

type Source = "commitment" | "host";
type BrokerFact = Readonly<
	{ source: Source } & (
		| { kind: "absent" }
		| {
				kind: "incomplete";
				id: string | null;
				outcome: BrokerReceiptOutcome | null;
		  }
		| { kind: "receipt"; id: string; outcome: BrokerReceiptOutcome }
	)
>;

// IDs and enums have already crossed the receipt parser. Partial pairs can
// contradict an assertion but never establish execution or non-dispatch.
export function brokerFact(
	source: Source,
	id: string | null,
	outcome: BrokerReceiptOutcome | null,
	complete = true,
): BrokerFact {
	if (complete && id && outcome)
		return { source, kind: "receipt", id, outcome };
	return id || outcome
		? { source, kind: "incomplete", id, outcome }
		: { source, kind: "absent" };
}

export function brokerFacts(a: BrokerFact, b: BrokerFact) {
	if (a.source === b.source)
		throw new Error("Expected one broker fact per source");
	const stored = a.source === "commitment" ? a : b;
	const local = a.source === "host" ? a : b;
	const receipt =
		stored.kind === "receipt"
			? stored
			: local.kind === "receipt"
				? local
				: null;
	// A malformed commitment may contradict a host field, but cannot
	// override a separately witnessed operation.
	const claims = [
		stored.kind === "receipt" ? stored.outcome : null,
		local.kind === "absent" ? null : local.outcome,
	];
	return {
		receipt,
		partialFailed: stored.kind === "incomplete" && stored.outcome === "failed",
		partialAttempt:
			stored.kind === "incomplete" &&
			(stored.outcome === "completed" || stored.outcome === "failed"),
		partialBlocked: stored.kind === "incomplete" && stored.outcome === "denied",
		partialUncertain:
			stored.kind === "incomplete" &&
			(stored.outcome === "expired" || stored.outcome === "revoked"),
		incomplete: a.kind === "incomplete" || b.kind === "incomplete",
		disagreement:
			a.kind !== "absent" &&
			b.kind !== "absent" &&
			((a.id !== null && b.id !== null && a.id !== b.id) ||
				(a.outcome !== null && b.outcome !== null && a.outcome !== b.outcome)),
		completed: claims.includes("completed"),
		failed: claims.includes("failed"),
		denied: claims.includes("denied"),
		uncertain: claims.includes("expired") || claims.includes("revoked"),
		storedBlocked: stored.kind === "receipt" && stored.outcome === "denied",
		storedUncertain:
			stored.kind === "receipt" &&
			(stored.outcome === "expired" || stored.outcome === "revoked"),
	};
}

type Input = Readonly<{
	broker: ReturnType<typeof brokerFacts>;
	cost: DecisionCostRecord;
	policy: DecisionOutcome;
	brokerSurface: boolean;
	adapter: boolean | null;
	executed: boolean;
	denied: boolean;
	corroboratedDenial?: boolean;
	accepted: boolean;
	invalidDestination: boolean;
	invalidBinding: boolean;
	unresolved: boolean;
	pendingReservation: boolean;
	approvalMissing: boolean;
}>;

export function proofJoin(...states: ProofStatus[]): ProofStatus {
	return states.includes("conflict")
		? "conflict"
		: states.includes("pending")
			? "pending"
			: "verified";
}

// Resolve contradictory observations before considering policy. No policy
// decision can confirm execution, and no host claim can erase a ledger hold.
export function reconcileEvidence(x: Input) {
	const b = x.broker;
	const cost = x.cost;
	const completion = b.completed || x.accepted;
	const attempted = completion || x.adapter === true || b.failed;
	const blocked = x.denied || b.denied;
	const incompatible =
		x.invalidBinding ||
		((blocked || b.uncertain) &&
			(x.executed ||
				completion ||
				x.policy === "allow" ||
				(blocked && attempted))) ||
		(x.adapter === false && (x.executed || attempted)) ||
		((b.failed || b.partialFailed) && completion);
	const conflict =
		(b.partialAttempt &&
			(blocked ||
				x.adapter === false ||
				(x.policy !== "allow" && x.policy !== "unknown"))) ||
		((b.partialBlocked || b.partialUncertain) &&
			(x.executed ||
				completion ||
				x.policy === "allow" ||
				(b.partialBlocked && attempted))) ||
		incompatible ||
		b.disagreement ||
		(x.executed && (b.failed || b.partialFailed)) ||
		(x.policy !== "allow" &&
			x.policy !== "unknown" &&
			(x.executed || attempted)) ||
		(x.approvalMissing &&
			(x.policy === "allow" || x.executed || attempted || b.partialAttempt));
	const pending =
		x.policy === "unknown" ||
		cost.status !== "known" ||
		b.incomplete ||
		b.uncertain ||
		x.invalidDestination ||
		x.unresolved;
	function result(status: ObservedEffectStatus, occurred: boolean | null) {
		const proof: ProofStatus = conflict
			? "conflict"
			: pending || occurred === null || status === "pending"
				? "pending"
				: "verified";
		return { cost, status, occurred, proof, attempted };
	}
	if (
		!x.executed &&
		(x.invalidDestination ||
			b.disagreement ||
			(b.incomplete && !b.receipt) ||
			(x.unresolved && incompatible))
	)
		return result("unknown", null);
	// Uncorroborated host denial or uncertainty flags a conflict without
	// erasing independently witnessed database execution.
	const dbContradicted =
		(x.corroboratedDenial ?? x.denied) || b.storedBlocked || b.storedUncertain;
	if (incompatible && (x.invalidBinding || !x.executed || dbContradicted)) {
		return x.invalidBinding || x.executed || attempted || b.uncertain
			? result("unknown", null)
			: result("none", false);
	}
	if (x.executed) return result("verified", true);
	if (x.unresolved || b.uncertain)
		return result(
			!b.uncertain && b.receipt?.outcome === "failed" ? "failed" : "unknown",
			null,
		);

	if (b.receipt?.outcome === "completed" && x.brokerSurface)
		return result("verified", true);
	if (x.policy === "allow") {
		if (b.failed) return result("failed", null);
		return result(x.pendingReservation ? "pending" : "unknown", null);
	}
	if (attempted)
		return result(
			x.policy === "unknown" && b.failed ? "failed" : "unknown",
			null,
		);
	if (x.policy === "pending_approval")
		return result("pending", x.adapter === false ? false : null);
	return blocked || x.adapter === false
		? result("none", false)
		: result("unknown", null);
}
