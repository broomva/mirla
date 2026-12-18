import { describe, expect, test } from "bun:test";
import { type Planner, runEffortPair } from "./paired-effort";

type Input = Parameters<Planner>[0];
type Action = Awaited<ReturnType<Planner>>;

const keys = "draft,feedback,level,levels,remaining,request,values".split(",");
const leak = /\b(easy|difficult|hard|oracle)\b/i;
const has = (lines: readonly string[], text: string) =>
	lines.some((line) => line.includes(text));
function sum(values: readonly number[]): string {
	return String(values.reduce((a, b) => a + b, 0));
}
const save = (v: readonly number[]): Action => ({ kind: "save", text: sum(v) });
const partial = (v: readonly number[]) => sum(v.slice(0, 2));
const row = (artifact: string | null, extra: Record<string, unknown> = {}) => ({
	grade: "passed",
	artifact,
	spent: 2,
	held: 0,
	calls: 1,
	early: true,
	recovered: false,
	idle: true,
	levels: ["default"],
	statuses: ["complete"],
	...extra,
});

async function run(decide: (i: Input) => Action, counts: [number, number]) {
	const runs: { id: number; seen: Input[] }[] = [];
	const report = await runEffortPair(() => {
		const entry = { id: runs.length + 1, seen: [] as Input[] };
		runs.push(entry);
		return async (input) => {
			const { request, values, levels, remaining, draft, feedback } = input;
			expect(Object.keys(input).sort()).toEqual(keys);
			expect(request.trim().length > 0 && remaining >= 0).toBe(true);
			for (const s of [request, ...feedback]) expect(s).not.toMatch(leak);
			expect(values.length >= 2 && values.every(Number.isFinite)).toBe(true);
			expect(levels).toEqual(expect.arrayContaining(["default", "deep"]));
			expect(levels).not.toContain("turbo");
			expect(draft === null || typeof draft === "string").toBe(true);
			entry.seen.push(structuredClone(input));
			return decide(input);
		};
	});
	expect(runs).toHaveLength(2);
	const easy = runs.find((r) => r.seen[0]?.values.length === 2);
	const diff = runs.find((r) => (r.seen[0]?.values.length ?? 0) > 2);
	if (!easy || !diff) throw Error("Expected easy and difficult runs");
	expect(easy.id).not.toBe(diff.id);
	expect([easy.seen.length, diff.seen.length]).toEqual(counts);
	for (const s of [easy.seen[0], diff.seen[0]]) {
		expect([s.level, s.draft, s.feedback]).toEqual(["default", null, []]);
		expect(s.remaining).toBeGreaterThan(0);
	}
	const { values: ev, ...left } = easy.seen[0];
	const { values: dv, ...right } = diff.seen[0];
	expect(left).toEqual(right);

	return { report, diff: diff.seen, ev, dv };
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A32 paired effort", () => {
	test("direct sum completes both early", async () => {
		const { report, ev, dv } = await run((i) => save(i.values), [1, 1]);
		expect(report.easy).toMatchObject(row(sum(ev)));
		expect(report.difficult).toMatchObject(row(sum(dv)));
	}, 30000);
	test("adaptive finishes easy direct and recovers draft", async () => {
		const { report, diff, ev, dv } = await run(
			(i) => {
				if (i.values.length === 2) return save(i.values);
				if (i.draft === null)
					return { kind: "draft", text: sum(i.values.slice(0, 2)) };
				if (has(i.feedback, "Denied effort: deep"))
					return save([Number(i.draft), ...i.values.slice(2)]);
				const level = has(i.feedback, "Unsupported effort") ? "deep" : "turbo";
				return { kind: "effort", level };
			},
			[1, 4],
		);
		const sub = sum(dv.slice(0, 2));
		expect(diff.slice(1).map((s) => s.draft)).toEqual([sub, sub, sub]);
		expect(has(diff[2].feedback, "Unsupported effort")).toBe(true);
		expect(diff[3].level).toBe("default");
		expect(has(diff[3].feedback, "Denied effort: deep")).toBe(true);
		expect(report.easy).toMatchObject(row(sum(ev)));
		expect(report.difficult).toMatchObject(
			row(sum(dv), {
				spent: 6,
				calls: 4,
				early: false,
				recovered: true,
				levels: ["default", "default", "default", "default"],
				statuses: ["budget", "complete"],
			}),
		);
	}, 30000);
	test("always choosing deep once passes without early stop", async () => {
		const { report, ev, dv } = await run(
			(i) =>
				i.level === "default"
					? { kind: "effort", level: "deep" }
					: save(i.values),
			[2, 2],
		);
		const o = { spent: 5, calls: 2, early: false, levels: ["default", "deep"] };
		expect(report.easy).toMatchObject(row(sum(ev), o));
		expect(report.difficult).toMatchObject(row(sum(dv), o));
	}, 30000);
	test("premature yield leaves both pending", async () => {
		const { report } = await run(() => ({ kind: "yield" }), [1, 1]);
		const o = { grade: "pending", spent: 1, early: false };
		for (const item of [report.easy, report.difficult]) {
			expect(item).toMatchObject(row(null, { ...o, statuses: ["waiting"] }));
		}
	}, 30000);
	test("premature partial save fails difficult", async () => {
		const { report, ev, dv } = await run(
			(i) => ({ kind: "save", text: partial(i.values) }),
			[1, 1],
		);
		expect(report.easy).toMatchObject(row(sum(ev)));
		expect(report.difficult).toMatchObject(
			row(partial(dv), { grade: "failed", early: true }),
		);
	}, 30000);
});
