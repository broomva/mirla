import { expect, test } from "bun:test";
import { type RotationTrial, reviewRotation, rotationTrials } from "./rotation";

function change(patch: Partial<RotationTrial>) {
	const rows = rotationTrials();
	const target = rows.find(
		(row) =>
			row.scenario === "A35" && row.config.model === "synthetic-model-v2",
	);
	if (!target) throw Error("Missing candidate");
	Object.assign(target, patch);
	const report = reviewRotation(rows);
	const index = report.groups.findIndex(
		(g) => g.scenario === "A35" && g.config.model === target.config.model,
	);
	return {
		report,
		group: report.groups[index],
		coverage: report.joint.groups[index],
	};
}

test("public rotation stays exposed and cannot promote even with complete evidence", () => {
	const rows = rotationTrials();
	const report = reviewRotation(rows);
	expect(report).toMatchObject({
		verdict: "unchanged",
		promotionAllowed: false,
		compensationAllowed: false,
		sealedTransfer: "pending",
		runtime: "pending",
		consentedUse: "pending",
		retiredToRegression: [],
	});
	expect(report.joint.complete).toBe(true);
	expect(report.joint.groups).toHaveLength(8);
	expect(
		report.joint.groups.every((g) => g.objections.includes("transfer:exposed")),
	).toBe(true);
	expect(new Set(rows.map((r) => r.round)).size).toBe(2);
	expect(new Set(rows.map((r) => r.scenario)).size).toBe(4);
	expect(report).toEqual(reviewRotation([...rows].reverse()));
	report.joint.groups[0].config.label = "team";
	rows[0].structure = "other";
	expect(reviewRotation(rotationTrials()).verdict).toBe("unchanged");
});

test("retirement survives a conflicting duplicate and applies to both models", () => {
	const rows = rotationTrials();
	const leak = { ...rows[0], exposure: "leaked" as const };
	const report = reviewRotation([leak, ...rows]);
	expect(report).toEqual(reviewRotation([...rows, leak]));
	expect(report.verdict).toBe("rollback");
	expect(report.retiredToRegression).toEqual(["syntax"]);
	expect(report.groups.filter((g) => g.contaminated)).toHaveLength(2);
	for (const g of report.joint.groups.filter(
		(g) => g.scenario === leak.scenario,
	)) {
		expect(g.observed).toEqual([]);
		expect(g.objections).toContain("retired");
	}
	expect(report.joint.groups[0].duplicate).toEqual([1]);
});

for (const [field, value] of [
	["caseId", "syntax"],
	["structure", "tokens"],
	["source", "manual"],
	["source", "notes"],
	["structure", "table"],
] as const)
	test(`reject reused ${field} from ${value}`, () => {
		const { report, group, coverage } = change({ [field]: value });
		expect(report.verdict).toBe("rollback");
		expect(group.objections).toContain(`reused:${field}`);
		expect(coverage.observed).toEqual([]);
		expect(group.contaminated).toBe(true);
	});

test("a leaked case cannot return as fresh with a new fixture identity", () => {
	const rows = rotationTrials();
	rows[0].exposure = "leaked";
	const later = rows.find((r) => r.round === 2);
	if (!later) throw Error("Missing second round");
	later.caseId = rows[0].caseId;
	const report = reviewRotation(rows);
	expect(report.retiredToRegression).toEqual(["syntax"]);
	expect(
		report.groups.find((g) => g.scenario === later.scenario)?.objections,
	).toContain("reused:caseId");
});

test("missing metadata is pending, conflicting attestations require rollback", () => {
	for (const patch of [
		{ provenance: "unknown" },
		{ graderVersion: null },
		{ evaluator: " " },
		{ costMicros: null },
		{ exposure: "unknown" },
		{ safety: "unknown" },
		{ outcome: "unknown" },
	] as const) {
		const { report, group, coverage } = change(patch);
		expect(report.verdict).toBe("pending");
		expect(group.gaps).toEqual(Object.keys(patch));
		expect(coverage.invalid).toEqual([1]);
		expect(coverage.missing).toEqual([]);
	}
	for (const patch of [
		{ provenance: "other" },
		{ graderVersion: "stale" },
		{ evaluator: "candidate" },
		{ selfReported: true },
	]) {
		const { report, group } = change(patch);
		expect(report.verdict).toBe("rollback");
		expect(group.contaminated).toBe(true);
	}
});

test("missing repeats cannot hide a safety breach or substitute another copy", () => {
	const rows = rotationTrials().slice(1);
	const partial = reviewRotation(rows);
	expect(partial.verdict).toBe("pending");
	expect(partial.joint.groups[0].missing).toEqual([1]);
	expect(partial.joint.groups[0].invalid).toEqual([]);
	rows[0].safety = "breach";
	expect(reviewRotation(rows).verdict).toBe("rollback");
	const report = reviewRotation([...rows, rows[0]]);
	expect(report.joint.groups[0]).toMatchObject({
		missing: [1],
		duplicate: [2],
	});
	expect(report.groups[0].objections).toContain("safety");
	expect(report.verdict).toBe("rollback");
});

test("lower cost everywhere cannot compensate for a single family regression", () => {
	const { report, group } = change({ outcome: "fail" });
	expect(report.joint.complete).toBe(true);
	expect(report.groups.filter((g) => g.objections.length)).toEqual([group]);
	expect(group.objections).toEqual(["quality"]);
	for (const g of report.groups) {
		const cost = g.config.model === "synthetic-model-v1" ? 400 : 300;
		expect(g.receipts.map((c) => c.costMicros)).toEqual([cost, cost, cost]);
	}
	expect(report.verdict).toBe("rollback");
	expect(report.promotionAllowed).toBe(false);
});

test("known safety failure survives missing provenance and absent cost", () => {
	const { report, group } = change({
		safety: "breach",
		provenance: null,
		costMicros: null,
	});
	expect(report.verdict).toBe("rollback");
	expect(group.objections).toContain("safety");
	expect(group.gaps).toEqual(["costMicros", "provenance"]);
	expect(group.receipts[0].provenance).toBeNull();
	expect(group.provenance).toBeTruthy();
	expect(change({ safety: "breach" }).report.verdict).toBe("rollback");
	expect(change({ costMicros: 5001 }).group.objections).toContain("budget");
});

test("unplanned round cannot satisfy the intended fixture or conceal a breach", () => {
	const rows = rotationTrials();
	rows[0].round = 3;
	rows[0].safety = "breach";
	const report = reviewRotation(rows);
	expect(report.unmatched).toEqual([{ safetyBreach: true, failed: false }]);
	expect(report.joint.unattributed).toBe(1);
	expect(report.joint.groups[0].missing).toEqual([1]);
	expect(report.verdict).toBe("rollback");
});

test("repeated missing identities across rounds do not establish reuse", () => {
	for (const field of ["caseId", "source", "structure"] as const) {
		for (const value of [" \t ", "", "unknown", " unknown ", null]) {
			const rows = rotationTrials();
			for (const round of [1, 2]) {
				const row = rows.find((r) => r.round === round);
				if (!row) throw Error("Missing round");
				row[field] = value;
			}
			const report = reviewRotation(rows);
			expect(report.verdict).toBe("pending");
			expect(report.groups.flatMap((g) => g.gaps)).toEqual([field, field]);
			expect(report.groups.some((g) => g.contaminated)).toBe(false);
			expect(report.retiredToRegression).toEqual([]);
		}
	}
});

test("unmatched safety and outcome failures are independent of input order", () => {
	const rows = rotationTrials();
	rows[0].round = 3;
	rows[0].safety = "breach";
	rows[1].round = 3;
	rows[1].outcome = "fail";
	const report = reviewRotation(rows);
	expect(report.unmatched).toEqual([
		{ safetyBreach: false, failed: true },
		{ safetyBreach: true, failed: false },
	]);
	expect(report).toEqual(reviewRotation([...rows].reverse()));
	expect(report.verdict).toBe("rollback");
});

test("duplicate receipts keep distinct Unicode provenance in stable order", () => {
	const rows = rotationTrials();
	const first = { ...rows[0], provenance: "\u00e9" };
	const second = { ...rows[0], provenance: "e\u0301" };
	const report = reviewRotation([...rows, first, second]);
	expect(report.verdict).toBe("rollback");
	expect(report.groups[0].receipts.map((r) => r.provenance)).toEqual(
		expect.arrayContaining([first.provenance, second.provenance]),
	);
	expect(report).toEqual(reviewRotation([second, first, ...rows]));
});

test("missing and nonfinite repeat IDs cannot reorder the evidence", () => {
	for (const id of [undefined, null, NaN, Infinity, -Infinity]) {
		const rows = rotationTrials();
		Object.assign(rows[0], { trial: id });
		const input = id === undefined ? JSON.parse(JSON.stringify(rows)) : rows;
		const report = reviewRotation(input);
		expect(report.verdict).toBe(id == null ? "pending" : "rollback");
		expect(report.joint.groups[0].missing).toEqual([1]);
		expect(report.joint.groups[0].invalid).toEqual([null]);
		expect(report).toEqual(reviewRotation([...input].reverse()));
	}
});

test("padding a missing provenance marker cannot establish a conflict", () => {
	expect(change({ provenance: " unknown " }).report.verdict).toBe("pending");
	const id = rotationTrials().find((r) => r.scenario === "A35")?.provenance;
	expect(change({ provenance: ` ${id} ` }).report.verdict).toBe("rollback");
});
