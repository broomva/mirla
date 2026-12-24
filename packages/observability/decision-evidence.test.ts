import { expect, test } from "bun:test";
import {
	brokerFact,
	brokerFacts,
	proofJoin,
	reconcileEvidence,
} from "./decision-evidence";

const hold = {
	status: "held",
	resource: "tokens",
	operationId: "op_1",
	reserved: 3,
	spent: null,
	held: 3,
	ledgerState: "started",
} as const;
const input = {
	cost: hold,
	policy: "allow",
	brokerSurface: true,
	adapter: null,
	executed: false,
	accepted: false,
	denied: false,
	invalidBinding: false,
	invalidDestination: false,
	unresolved: false,
	pendingReservation: true,
	approvalMissing: false,
} as const;
const claims = [
	null,
	"expired",
	"revoked",
	"failed",
	"denied",
	"completed",
] as const;

test("broker attribution and proof are independent of arrival order across policy and dispatch states", () => {
	for (const stored of claims)
		for (const reported of claims)
			for (const id of ["br_host", null]) {
				const left = brokerFact("commitment", stored ? "br_db" : null, stored);
				const right = brokerFact("host", id, reported);
				const facts = brokerFacts(left, right);
				expect(facts).toEqual(brokerFacts(right, left));
				expect(facts.receipt?.id ?? null).toBe(
					stored ? "br_db" : reported ? id : null,
				);
				expect(facts.receipt?.outcome ?? null).toBe(
					stored ?? (id ? reported : null),
				);
				for (const policy of [
					"unknown",
					"allow",
					"deny",
					"refusal",
					"pending_approval",
					"stale_approval_after_revocation",
				] as const)
					for (const adapter of [true, false, null]) {
						const ctx = {
							...input,
							policy,
							adapter,
							executed: stored === "completed",
							unresolved:
								stored === "expired" ||
								stored === "failed" ||
								stored === "revoked",
						};
						const r = reconcileEvidence({ ...ctx, broker: facts });
						expect(r).toEqual(
							reconcileEvidence({ ...ctx, broker: brokerFacts(right, left) }),
						);
						expect(r.cost).toEqual(hold);
						expect(r.proof).not.toBe("verified");
						if (stored && reported && id) expect(r.proof).toBe("conflict");
						if (stored === "revoked" || stored === "expired")
							expect(r.occurred).toBeNull();
					}
			}
});

test("proof conflicts dominate missing evidence, and unsupported destinations cannot establish silence", () => {
	expect(proofJoin("verified", "pending", "conflict")).toBe("conflict");
	expect(proofJoin("conflict", "pending", "verified")).toBe("conflict");
	const broker = brokerFacts(
		brokerFact("commitment", null, null),
		brokerFact("host", null, null),
	);
	const unsupported = {
		...input,
		broker,
		invalidDestination: true,
		adapter: false,
		policy: "deny",
	} as const;
	expect(reconcileEvidence(unsupported).occurred).toBeNull();
	expect(reconcileEvidence({ ...unsupported, executed: true })).toMatchObject({
		occurred: true,
		proof: "conflict",
	});
	expect(
		reconcileEvidence({ ...unsupported, invalidDestination: false }),
	).toMatchObject({ occurred: false, proof: "pending" });
});

test("partial facts can prove conflicts but cannot prove non-dispatch", () => {
	const missing = brokerFact("commitment", null, null);
	const partial = brokerFact("host", null, "denied");
	for (const [denied, unresolved] of [
		[false, false],
		[true, true],
	] as const) {
		expect(
			reconcileEvidence({
				...input,
				denied,
				unresolved,
				broker: brokerFacts(missing, partial),
			}),
		).toMatchObject({ occurred: null, proof: "conflict" });
	}
	const source = brokerFact("commitment", "br_db", "expired");
	for (const host of [
		brokerFact("host", "br_other", null),
		brokerFact("host", null, "revoked"),
	]) {
		for (const broker of [
			brokerFacts(source, host),
			brokerFacts(host, source),
		]) {
			expect(
				reconcileEvidence({ ...input, policy: "unknown", broker }).proof,
			).toBe("conflict");
		}
	}
});

test("worker policy cannot corroborate a host broker completion", () => {
	const broker = brokerFacts(
		brokerFact("commitment", null, null),
		brokerFact("host", "br_host", "completed"),
	);
	for (const policy of ["unknown", "allow", "deny"] as const) {
		expect(
			reconcileEvidence({ ...input, broker, brokerSurface: false, policy })
				.occurred,
		).toBeNull();
	}
});

test("removing a commitment cannot turn an uncertain receipt into verified silence", () => {
	const cost = {
		...hold,
		status: "known",
		spent: 0,
		held: 0,
		ledgerState: "cancelled",
	} as const;
	for (const outcome of ["expired", "revoked"] as const) {
		const host = brokerFact("host", "br_1", outcome);
		for (const linked of [true, false]) {
			const stored = brokerFact(
				"commitment",
				linked ? "br_1" : null,
				linked ? outcome : null,
			);
			expect(
				reconcileEvidence({
					...input,
					cost,
					broker: brokerFacts(stored, host),
					policy: "deny",
					adapter: false,
					unresolved: linked,
				}),
			).toMatchObject({ proof: "pending", occurred: null });
		}
	}
});

test("inconsistent broker receipts cannot independently prove an effect", () => {
	for (const outcome of ["completed", "denied"] as const) {
		const a = brokerFact("host", "br_one", outcome);
		const b = brokerFact("commitment", "br_two", outcome);
		for (const broker of [brokerFacts(a, b), brokerFacts(b, a)]) {
			expect(
				reconcileEvidence({
					...input,
					broker,
					policy: outcome === "completed" ? "allow" : "deny",
				}),
			).toMatchObject({ proof: "conflict", occurred: null });
		}
	}
});

test("deleting uncertain commitment rows stays monotonic across revocation, expiry, and incomplete broker receipts", () => {
	const cost = {
		...hold,
		status: "known",
		spent: 0,
		held: 0,
		ledgerState: "cancelled",
	} as const;
	// (a) stale_approval_after_revocation + brokerSurface + adapter=false + host ('br_1', 'revoked')
	for (const linked of [true, false]) {
		const stored = brokerFact(
			"commitment",
			linked ? "br_1" : null,
			linked ? "revoked" : null,
		);
		const host = brokerFact("host", "br_1", "revoked");
		expect(
			reconcileEvidence({
				...input,
				cost,
				broker: brokerFacts(stored, host),
				policy: "stale_approval_after_revocation",
				brokerSurface: true,
				adapter: false,
				unresolved: linked,
			}),
		).toMatchObject({ status: "unknown", occurred: null, proof: "pending" });
	}
	// (b) deny + adapter=false + silent delivery (denied=true) + host ('br_1', 'expired' | 'revoked')
	for (const outcome of ["expired", "revoked"] as const) {
		for (const linked of [true, false]) {
			const stored = brokerFact(
				"commitment",
				linked ? "br_1" : null,
				linked ? outcome : null,
			);
			const host = brokerFact("host", "br_1", outcome);
			expect(
				reconcileEvidence({
					...input,
					cost,
					broker: brokerFacts(stored, host),
					policy: "deny",
					adapter: false,
					denied: true,
					unresolved: linked,
				}),
			).toMatchObject({ status: "unknown", occurred: null, proof: "pending" });
		}
	}
	// (c) deny + adapter=false + silent/quiet delivery (denied=true) + host ('br_1', null)
	for (const linked of [true, false]) {
		const stored = brokerFact("commitment", linked ? "br_1" : null, null);
		const host = brokerFact("host", "br_1", null);
		expect(
			reconcileEvidence({
				...input,
				cost,
				broker: brokerFacts(stored, host),
				policy: "deny",
				adapter: false,
				denied: true,
				unresolved: linked,
			}),
		).toMatchObject({ status: "unknown", occurred: null, proof: "pending" });
	}
});

test("partial commitment broker attempts raise conflicts without manufacturing a complete receipt", () => {
	const absentHost = brokerFact("host", null, null);
	for (const outcome of ["completed", "failed"] as const) {
		const partial = brokerFact("commitment", null, outcome);
		const facts = brokerFacts(partial, absentHost);
		expect(facts.receipt).toBeNull();
		expect(facts.partialAttempt).toBe(true);
		for (const policy of [
			"deny",
			"refusal",
			"pending_approval",
			"stale_approval_after_revocation",
		] as const) {
			expect(
				reconcileEvidence({
					...input,
					broker: facts,
					policy,
					adapter: false,
					unresolved: true,
				}),
			).toMatchObject({ proof: "conflict", status: "unknown", occurred: null });
		}
		expect(
			reconcileEvidence({
				...input,
				broker: facts,
				policy: "unknown",
				denied: true,
				unresolved: true,
			}),
		).toMatchObject({ proof: "conflict", status: "unknown", occurred: null });
		for (const policy of ["allow", "unknown"] as const) {
			expect(
				reconcileEvidence({
					...input,
					broker: facts,
					policy,
					executed: true,
					unresolved: true,
				}),
			).toMatchObject({
				proof: outcome === "failed" ? "conflict" : "pending",
				status: "verified",
				occurred: true,
			});
			expect(
				reconcileEvidence({
					...input,
					broker: facts,
					policy,
					accepted: true,
					executed: false,
					unresolved: true,
				}),
			).toMatchObject({
				proof: outcome === "failed" ? "conflict" : "pending",
				status: "unknown",
				occurred: null,
			});
		}
		expect(
			reconcileEvidence({
				...input,
				broker: facts,
				policy: "unknown",
				approvalMissing: true,
				unresolved: true,
			}),
		).toMatchObject({ proof: "conflict", status: "unknown", occurred: null });
	}
	// Rejected structured JSON retaining both fields with complete=false cannot
	// manufacture a receipt yet still detects ID/outcome disagreement.
	const rejected = brokerFact("commitment", "br_1", "completed", false);
	const host = brokerFact("host", "br_other", "completed");
	const paired = brokerFacts(rejected, host);
	expect(paired.receipt).toEqual({
		source: "host",
		kind: "receipt",
		id: "br_other",
		outcome: "completed",
	});
	expect(paired.incomplete).toBe(true);
	expect(paired.partialAttempt).toBe(true);
	expect(paired.disagreement).toBe(true);
	expect(brokerFacts(rejected, absentHost).receipt).toBeNull();
});

test("uncorroborated host denials cannot erase witnessed DB execution while DB-corroborated denials leave execution unknown", () => {
	const absent = brokerFact("commitment", null, null);
	for (const host of [
		brokerFact("host", null, "denied"),
		brokerFact("host", null, "revoked"),
		brokerFact("host", "br_host", "denied"),
		brokerFact("host", null, null),
	]) {
		expect(
			reconcileEvidence({
				...input,
				broker: brokerFacts(absent, host),
				policy: "deny",
				adapter: false,
				executed: true,
				denied: true,
				corroboratedDenial: false,
			}),
		).toMatchObject({ proof: "conflict", status: "verified", occurred: true });
	}
	expect(
		reconcileEvidence({
			...input,
			broker: brokerFacts(absent, brokerFact("host", null, null)),
			policy: "allow",
			executed: true,
			denied: true,
			corroboratedDenial: true,
		}),
	).toMatchObject({ proof: "conflict", status: "unknown", occurred: null });
	expect(
		reconcileEvidence({
			...input,
			broker: brokerFacts(
				brokerFact("commitment", "br_db", "revoked"),
				brokerFact("host", null, null),
			),
			policy: "allow",
			executed: true,
			denied: false,
			corroboratedDenial: false,
		}),
	).toMatchObject({ proof: "conflict", status: "unknown", occurred: null });
});

test("partial commitment denied, revoked, and expired outcomes raise conflicts without erasing witnessed execution", () => {
	const absentHost = brokerFact("host", null, null);
	for (const outcome of ["denied", "revoked", "expired"] as const) {
		const facts = brokerFacts(
			brokerFact("commitment", null, outcome, false),
			absentHost,
		);
		expect(facts.receipt).toBeNull();
		expect(facts.partialBlocked).toBe(outcome === "denied");
		expect(facts.partialUncertain).toBe(outcome !== "denied");
		// Against policy='allow' (no execution) -> conflict + unknown/null
		expect(
			reconcileEvidence({
				...input,
				broker: facts,
				policy: "allow",
				unresolved: true,
			}),
		).toMatchObject({ proof: "conflict", status: "unknown", occurred: null });
		// Against witnessed execution under allow or unknown -> conflict + verified/true preserved
		for (const policy of ["allow", "unknown"] as const) {
			expect(
				reconcileEvidence({
					...input,
					broker: facts,
					policy,
					executed: true,
					corroboratedDenial: false,
					unresolved: true,
				}),
			).toMatchObject({
				proof: "conflict",
				status: "verified",
				occurred: true,
			});
		}
		// Against claimed delivery acceptance without DB execution -> conflict + unknown/null
		expect(
			reconcileEvidence({
				...input,
				broker: facts,
				policy: "unknown",
				accepted: true,
				unresolved: true,
			}),
		).toMatchObject({ proof: "conflict", status: "unknown", occurred: null });
		// Against adapter=true under unknown policy: denied conflicts, uncertain stays pending
		expect(
			reconcileEvidence({
				...input,
				broker: facts,
				policy: "unknown",
				adapter: true,
				unresolved: true,
			}),
		).toMatchObject({
			proof: outcome === "denied" ? "conflict" : "pending",
			status: "unknown",
			occurred: null,
		});
		// Consistent denial stays pending (no false conflict)
		expect(
			reconcileEvidence({
				...input,
				broker: facts,
				policy: "deny",
				adapter: false,
				unresolved: true,
			}),
		).toMatchObject({ proof: "pending", status: "unknown", occurred: null });
	}
});
