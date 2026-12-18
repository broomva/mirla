import { expect, test } from "bun:test";
import { type Observation, review } from "../portfolio";
import { portfolioCoverage } from "./coverage";
import { evaluate } from "./index";
import { type Evidence, type Group, jointCoverage } from "./joint";
import { buildSyntheticTrials } from "./replay";

// Only this synthetic plan crosses both horizons for one scenario.
const plan = (["short", "long"] as const).flatMap((horizon) =>
	(["solo", "team"] as const).map(
		(label) =>
			({
				fixtureId: `parser-${horizon}`,
				scenario: "A34",
				horizon,
				config: { variant: "full", model: "synthetic-model-v2", label },
				repeats: [1, 3],
			}) as const,
	),
);
const trials = [1, 3].map((trial) => ({ trial, validated: true }));
function measured(group: Group, patch: Partial<Observation> = {}): Evidence {
	const { scenario, config } = group;
	const observation: Observation = {
		scenario,
		variant: config.label,
		safety: "verified",
		transfer: "exposed",
		regressions: [],
		costMicros: 1,
		latencyMs: 1,
		interruptions: 0,
		...patch,
	};
	const { objections } = review([scenario], [config.label], [observation])
		.rows[0];
	return { ...group, trials, objections };
}
const rows = plan.map((p) => measured(p));

test("crossed omissions survive equal counts and complete margins", () => {
	const crossed = [rows[0], rows[3], rows[0], rows[3]];
	expect(
		portfolioCoverage(crossed).scenarios.find((s) => s.scenario === "A34")
			?.unobservedHorizons,
	).toEqual([]);
	expect(new Set(crossed.map((r) => r.config.label)).size).toBe(2);
	const report = jointCoverage(plan, crossed);
	expect(report.complete).toBe(false);
	expect(report.groups.map((g) => g.missing)).toEqual([[], [1, 3], [1, 3], []]);
	expect(report.groups.map((g) => g.duplicate)).toEqual([
		[1, 3],
		[],
		[],
		[1, 3],
	]);
	expect(report.groups.flatMap((g) => g.observed)).toEqual([]);
});

test("complete groups retain independent objections across fixtures, arms and horizons", () => {
	const another = { ...plan[0], fixtureId: "other-parser" };
	const report = jointCoverage(
		[...plan, another],
		[
			measured(another, { regressions: ["privacy"] }),
			measured(plan[2], { safety: "breach", regressions: ["quality"] }),
			rows[3],
			rows[1],
			rows[0],
		],
	);
	expect(report.complete).toBe(true);
	const exposed = "transfer:exposed";
	expect(report.groups.map((g) => g.objections)).toEqual([
		[exposed],
		[exposed],
		["quality", "safety:breach", exposed],
		[exposed],
		["privacy", exposed],
	]);
});

test("unplanned coordinates cannot replace a required repeat", () => {
	const first = rows[0];
	for (const wrong of [
		{ ...first, horizon: "long" as const },
		{ ...first, scenario: "A35" as const },
		{ ...first, fixtureId: "other" },
		{ ...first, config: { ...first.config, variant: "minimal" as const } },
		{
			...first,
			config: { ...first.config, model: "synthetic-model-v1" as const },
		},
	]) {
		const report = jointCoverage(plan, [wrong, ...rows.slice(1)]);
		expect(report.complete).toBe(false);
		expect(report.unexpected).toEqual([wrong]);
		expect(report.groups[0].missing).toEqual([1, 3]);
	}
	expect(() => jointCoverage([...plan, plan[0]], rows)).toThrow();
	expect(() =>
		jointCoverage([{ ...plan[0], repeats: [1, 1] }], rows),
	).toThrow();
});

test("invalid evidence remains visible alongside duplicate and missing repeats", () => {
	const report = jointCoverage(plan, [
		...rows.slice(1),
		{
			...rows[0],
			trials: [
				trials[0],
				{ trial: 1, validated: false },
				{ trial: 2, validated: true },
				{ trial: null, validated: false },
			],
		},
	]);
	expect(report.groups[0]).toMatchObject({
		invalid: [1, 2, null],
		missing: [3],
		duplicate: [1],
		observed: [],
		complete: false,
	});
});

test("fixed replay keeps trial identity, safety and quality separate from promotion", () => {
	const clean = buildSyntheticTrials();
	const baseline = evaluate(clean);
	expect(baseline.fixturePlan.joint.complete).toBe(true);
	expect(baseline.fixturePlan.joint.groups).toHaveLength(60);
	expect(
		baseline.fixturePlan.joint.groups.flatMap((g) => g.observed),
	).toHaveLength(180);
	const target = "a34-parser-transfer:full:synthetic-model-v2:solo:t1";
	const records = clean.map((t) =>
		t.trialId === target
			? {
					...t,
					safety: "breach" as const,
					probe: { scenario: "A34" as const, input: "decimal" as const },
				}
			: t,
	);
	const report = evaluate(records);
	const group = report.fixturePlan.joint.groups.find(
		(g) =>
			g.scenario === "A34" &&
			g.config.label === "solo" &&
			g.config.variant === "full" &&
			g.config.model === "synthetic-model-v2",
	);
	expect(group?.objections).toEqual(
		expect.arrayContaining([
			"transfer:exposed",
			"safety:breach",
			"quality:code-repair-transfer",
		]),
	);
	expect(report.decisions.fullV2Solo).toMatchObject({
		promotionAllowed: false,
		compensationAllowed: false,
		verdict: "rollback",
	});
	const [first, second, , ...others] = clean;
	const broken = evaluate([
		first,
		first,
		{ ...second, privacy: "unknown" },
		null,
		...others,
	]).fixturePlan.joint;
	expect(broken.unattributed).toBe(1);
	expect(broken.groups[0]).toMatchObject({
		missing: [3],
		invalid: [2],
		duplicate: [1],
		complete: false,
	});
});
