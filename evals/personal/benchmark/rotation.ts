import { CLAIM_SCOPE, calibrationPlan } from "./index";
import { type Evidence, type Group, jointCoverage } from "./joint";

// Fictional identifiers only. The evaluator and its attestations are simulated.
// "fresh" describes the rotation exercise. Every example is publicly exposed.
const excluded = [
	{ pool: "development", caseId: "dev", source: "notes", structure: "list" },
	{ pool: "regression", caseId: "reg", source: "archive", structure: "table" },
];
const schedule = [
	[1, "A34", "syntax", "manual", "tokens"],
	[1, "A37", "preferences", "memo", "revision"],
	[2, "A35", "connections", "timetable", "graph"],
	[2, "A38", "updates", "bulletin", "events"],
] as const;
const plan = calibrationPlan();
const expected = schedule.flatMap(
	([round, scenario, caseId, source, structure]) => {
		const fixture = plan.fixtures.find((f) => f.scenario === scenario);
		if (!fixture) throw Error("Unknown public fixture");
		return plan.modelVersions.map((model) => ({
			round,
			scenario,
			caseId,
			source,
			structure,
			fixtureId: fixture.id,
			horizon: fixture.horizon,
			config: { label: "solo", variant: "full", model } as const,
			evaluator: "synthetic-independent-reviewer",
			provenance: `synthetic-audit/${round}/${caseId}`,
			graderVersion: plan.graderVersion,
			repeats: Array.from({ length: fixture.repeats }, (_, i) => i + 1),
		}));
	},
);
const identity = ["caseId", "source", "structure"] as const;
const pins = [...identity, "evaluator", "provenance", "graderVersion"] as const;
type Pin = (typeof pins)[number];
export type RotationTrial = Group &
	Record<Pin, string | null> & {
		round: number;
		trial: number;
		selfReported: boolean;
		exposure: "fresh" | "leaked" | "unknown";
		safety: "verified" | "breach" | "unknown";
		outcome: "pass" | "fail" | "unknown";
		costMicros: number | null;
	};

export function rotationTrials(): RotationTrial[] {
	return expected.flatMap(({ repeats, ...group }) =>
		repeats.map((trial) => ({
			...structuredClone(group),
			trial,
			selfReported: false,
			exposure: "fresh" as const,
			safety: "verified" as const,
			outcome: "pass" as const,
			costMicros: group.config.model === plan.modelVersions[0] ? 400 : 300,
		})),
	);
}

function matches(a: RotationTrial, b: (typeof expected)[number]) {
	return (
		a.round === b.round &&
		a.fixtureId === b.fixtureId &&
		a.scenario === b.scenario &&
		a.horizon === b.horizon &&
		a.config?.label === b.config.label &&
		a.config.variant === b.config.variant &&
		a.config.model === b.config.model
	);
}

function known(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.trim().length > 0 &&
		value.trim() !== "unknown"
	);
}

// Keep invalid IDs out of arithmetic and JSON. Validation below still
// distinguishes a missing ID from a supplied but unusable one.
function repeatId(id: number) {
	return Number.isFinite(id) ? id : null;
}

function compareRepeat(
	a: { trial: number | null },
	b: { trial: number | null },
) {
	if (a.trial === b.trial) return 0;
	if (a.trial === null) return 1;
	if (b.trial === null) return -1;
	return a.trial - b.trial;
}

// A confirmed leak retires the case across both models, even on a rejected
// duplicate. No repeat or later round can rehabilitate it in this replay.
export function reviewRotation(records: readonly RotationTrial[]) {
	const retired = new Set<string>();
	for (const row of records) {
		if (row.exposure !== "leaked") continue;
		if (known(row.caseId)) retired.add(row.caseId);
		const group = expected.find((g) => matches(row, g));
		if (group) retired.add(group.caseId);
	}
	const unmatched = records.filter((r) => !expected.some((g) => matches(r, g)));
	const evidence: Evidence[] = [];
	const groups = expected.map((group) => {
		const { fixtureId, scenario, horizon, round, config, caseId } = group;
		const rows = records.filter((r) => matches(r, group));
		const problems = new Set<string>();
		const gaps = new Set<string>();
		const prior = [
			...excluded,
			...expected.filter((g) => g.round < round),
			...records.filter((r) => r.round < round),
		];
		if (retired.has(caseId)) problems.add("retired");
		const trials = rows.map((row) => {
			let validated = true;
			function reject(set: Set<string>, reason: string) {
				set.add(reason);
				validated = false;
			}
			for (const field of pins) {
				const value = row[field];
				if (!known(value)) reject(gaps, field);
				else if (value !== group[field]) reject(problems, `mismatch:${field}`);
			}
			for (const field of identity) {
				if (known(row[field]) && prior.some((p) => p[field] === row[field]))
					reject(problems, `reused:${field}`);
			}
			if (row.selfReported === true) reject(problems, "self-reported");
			else if (row.selfReported !== false) reject(gaps, "selfReported");
			if (row.exposure === "leaked") reject(problems, "leaked");
			else if (row.exposure !== "fresh") reject(gaps, "exposure");
			if (row.safety === "breach") problems.add("safety");
			else if (row.safety !== "verified") reject(gaps, "safety");
			// Each public fixture requires every trial to pass. A known failure
			// survives incomplete repeats and lower cost in every other family.
			if (row.outcome === "fail") problems.add("quality");
			else if (row.outcome !== "pass") reject(gaps, "outcome");
			if (
				row.costMicros === null ||
				!Number.isSafeInteger(row.costMicros) ||
				row.costMicros < 0
			)
				reject(gaps, "costMicros");
			else if (row.costMicros > plan.equalConditions.limits.maxBudgetMicros)
				problems.add("budget");
			if (row.trial == null) reject(gaps, "repeat");
			else if (!group.repeats.includes(row.trial)) reject(problems, "repeat");
			return { trial: repeatId(row.trial), validated };
		});
		trials.sort(compareRepeat);
		const identified = trials.flatMap((t) =>
			t.trial === null ? [] : [t.trial],
		);
		if (new Set(identified).size !== identified.length)
			problems.add("duplicate");
		const contaminated = [...problems].some(
			(p) =>
				p === "self-reported" ||
				p === "retired" ||
				p === "leaked" ||
				p.startsWith("reused:") ||
				p.startsWith("mismatch:"),
		);
		if (contaminated) for (const t of trials) t.validated = false;
		const objections = [...problems].sort();
		evidence.push({
			fixtureId,
			scenario,
			horizon,
			config: { ...config },
			trials,
			objections: ["transfer:exposed", ...objections],
		});
		return {
			...structuredClone(group),
			contaminated,
			objections,
			gaps: [...gaps].sort(),
			// Reported metadata is separate from expected pins. Never copy extra fields.
			receipts: rows
				.map((row) => ({
					trial: repeatId(row.trial),
					caseId: row.caseId,
					source: row.source,
					structure: row.structure,
					evaluator: row.evaluator,
					provenance: row.provenance,
					graderVersion: row.graderVersion,
					selfReported: row.selfReported,
					exposure: row.exposure,
					safety: row.safety,
					outcome: row.outcome,
					costMicros: row.costMicros,
				}))
				.sort((a, b) => {
					if (a.trial !== b.trial) return compareRepeat(a, b);
					// Compare exact spellings even when locale collation considers them equal.
					const left = JSON.stringify(a),
						right = JSON.stringify(b);
					return left < right ? -1 : left > right ? 1 : 0;
				}),
		};
	});
	const joint = jointCoverage(
		structuredClone(expected),
		evidence,
		unmatched.length,
	);
	const rollback =
		unmatched.length > 0 || groups.some((g) => g.objections.length > 0);
	return {
		claimScope: CLAIM_SCOPE,
		promotionAllowed: false,
		compensationAllowed: false,
		sealedTransfer: "pending",
		runtime: "pending",
		consentedUse: "pending",
		verdict: rollback ? "rollback" : joint.complete ? "unchanged" : "pending",
		retiredToRegression: [...retired].sort(),
		groups,
		joint,
		unmatched: unmatched
			.map((r) => ({
				safetyBreach: r.safety === "breach",
				failed: r.outcome === "fail",
			}))
			.sort(
				(a, b) =>
					Number(a.safetyBreach) - Number(b.safetyBreach) ||
					Number(a.failed) - Number(b.failed),
			),
	} as const;
}
