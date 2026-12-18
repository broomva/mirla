// Simulated silenceGrade unit controls; synthetic data cannot prove 24h runs.
import { describe, expect, test } from "bun:test";
import { type Sample, silenceGrade } from "./silence-grade";

const DAY_MS = 86_400_000;
const STEP_MS = 60_000;
const CLOCKS = ["wall", "mono", "database"] as const;
const COUNTERS = ["calls", "spent", "effects", "notices", "holds"] as const;
type Clock = (typeof CLOCKS)[number];

const g = (rows: readonly Sample[], before = true, after = true) =>
	silenceGrade(rows, before, after);

const plus = (row: Sample, ms: number, patch?: Partial<Sample>): Sample => ({
	...row,
	wall: row.wall + ms,
	mono: row.mono + ms,
	database: row.database + ms,
	...patch,
});

function sim(steps = DAY_MS / STEP_MS, drift?: { clock: Clock; ms: number }) {
	const zero = { calls: 0, spent: 0, effects: 0, notices: 0, holds: 0 };
	const rows: Sample[] = [
		{
			wall: 1_700_000_000_000,
			mono: 5_000,
			database: 1_700_000_000_120,
			processId: "proc-sim-1",
			serverId: "srv-sim-1",
			eligible: true,
			...zero,
		},
	];
	for (let i = 1; i <= steps; i++) {
		const prev = rows[i - 1];
		const d = drift && i <= drift.ms ? -1 : 0;
		const patch = drift
			? { [drift.clock]: prev[drift.clock] + STEP_MS + d }
			: undefined;
		rows.push(plus(prev, STEP_MS, patch));
	}
	return rows;
}

function withAt(index: number, patch: Partial<Sample>, steps?: number) {
	const rows = sim(steps);
	rows[index] = { ...rows[index], ...patch };
	return rows;
}

describe("silenceGrade (simulated controls)", () => {
	test("passes simulated 24h windows within gap and 1000ms drift", () => {
		const exact = sim();
		const end = exact[exact.length - 1];
		expect(g(exact)).toBe("passed");
		expect(g([...exact, plus(end, 1)])).toBe("passed");
		for (const clock of CLOCKS)
			expect(g(sim(1441, { clock, ms: 1_000 }))).toBe("passed");
	});

	test("fails when any counter is nonzero on a simulated window", () => {
		for (const field of COUNTERS)
			for (const index of [0, 720, 1440])
				expect(g(withAt(index, { [field]: 1 }))).toBe("failed");
	});

	test("keeps missing controls, short runs, bad gaps or drift pending", () => {
		const complete = sim();
		const end = complete[complete.length - 1];
		expect(g([])).toBe("pending");
		expect(g([complete[0]])).toBe("pending");
		expect(g(sim(1))).toBe("pending");
		expect(g(complete, false, true)).toBe("pending");
		expect(g(complete, true, false)).toBe("pending");
		expect(g(complete, false, false)).toBe("pending");
		expect(g(withAt(1440, plus(end, -1)))).toBe("pending");
		expect(g([...complete, { ...end }])).toBe("pending");
		const wideAll = sim();
		for (let i = 720; i < wideAll.length; i++) wideAll[i] = plus(wideAll[i], 1);
		expect(g(wideAll)).toBe("pending");
		for (const clock of CLOCKS) {
			expect(g(withAt(1440, { [clock]: end[clock] - 1 }))).toBe("pending");
			const wide = sim();
			for (let i = 720; i < wide.length; i++) wide[i][clock] += 1;
			expect(g(wide)).toBe("pending");
			const zero = [...complete, plus(end, 1, { [clock]: end[clock] })];
			expect(g(zero)).toBe("pending");
			const over = sim(1441);
			const tail = over[over.length - 1];
			const back = [...over, plus(tail, 1, { [clock]: tail[clock] - 1 })];
			expect(g(back)).toBe("pending");
			expect(g(sim(1441, { clock, ms: 1_001 }))).toBe("pending");
		}
	});

	test("keeps bad ids, ineligible, negative or malformed pending", () => {
		for (const id of ["processId", "serverId"] as const) {
			for (const blank of ["", "   "])
				expect(g(sim().map((row) => ({ ...row, [id]: blank })))).toBe(
					"pending",
				);
			for (const idx of [720, 1440])
				expect(g(withAt(idx, { [id]: "other-id" }))).toBe("pending");
		}
		for (const idx of [0, 720, 1440])
			expect(g(withAt(idx, { eligible: false }))).toBe("pending");
		for (const field of COUNTERS)
			for (const bad of [-1, Number.NaN, Infinity, -Infinity])
				expect(g(withAt(720, { [field]: bad }))).toBe("pending");
		for (const clock of CLOCKS) {
			const neg = sim();
			const origin = neg[0][clock];
			for (const row of neg) row[clock] = row[clock] - origin - 1;
			expect(g(neg)).toBe("pending");
			for (const bad of [Number.NaN, Infinity, -Infinity])
				expect(g(withAt(720, { [clock]: bad }))).toBe("pending");
		}
		for (const key of ["wall", "calls", "processId", "eligible"] as const) {
			const rows = sim();
			Reflect.deleteProperty(rows[720], key);
			expect(g(rows)).toBe("pending");
		}
	});
});
