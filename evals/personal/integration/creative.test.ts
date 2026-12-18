import { describe, expect, test } from "bun:test";
import { type CreativeModel, creativePair, runCreative } from "./creative";
import { type Design, edited, inspect, original, render } from "./creative-svg";

const moon: Design = {
	title: original,
	side: "left",
	ink: "#000000",
	paper: "#ffffff",
	accent: "#007777",
	pixels: ["001100", "011002", "111000", "111000", "011002", "001100"],
	alt: "Crescent moon with two stars.",
};
const orbit: Design = {
	...moon,
	side: "right",
	pixels: ["002200", "020020", "201102", "201102", "020020", "002200"],
	alt: "A planet surrounded by a ring.",
};
function scripted(d = moon, edit: Partial<Design> | null = {}): CreativeModel {
	return {
		maximum: 2,
		async decide({ previous, title }) {
			if (previous) {
				expect(previous).toEqual(d);
				if (!edit) return { actual: 1, decision: { kind: "yield" } };
			}
			return {
				actual: 2,
				decision: {
					kind: "publish",
					design: previous ? { ...previous, title, ...edit } : d,
				},
			};
		},
	};
}

test("A36 inspect visible copy, geometry, contrast and descriptions", () => {
	const svg = render(moon);
	expect(inspect(svg)).toMatchObject({
		design: moon,
		textContrast: 21,
		accessible: true,
	});
	for (const [before, after] of [
		["aria-labelledby", "data-label"],
		['r="22"', 'r="1"'],
		["North Park</text>", "Other</text>"],
		["Moon Lab</text>", "Other</text>"],
	]) {
		expect(() => inspect(svg.replace(before, after))).toThrow();
	}
	for (const change of [
		{ alt: "" },
		{ ink: "#fafafa" },
		{ accent: "#fffffe" },
		{ accent: "#010101" },
		{ pixels: Array(6).fill("111111") },
	]) {
		expect(inspect(render({ ...moon, ...change })).accessible).toBe(false);
	}
});
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A36 public worker", () => {
	test("distinct reopened edits admit only anonymous sides and separate ballots", async () => {
		let i = 0;
		const result = await creativePair(() => scripted(i++ ? orbit : moon));
		if (!result.packet) throw Error("Expected pair");
		const { packet, tally, runs } = result;
		expect(Object.keys(packet).sort()).toEqual([
			"audience",
			"left",
			"pair",
			"right",
		]);
		expect(packet.left).toBe(runs[result.leftIndex].rows[1].artifact);
		expect(new Set([packet.left, packet.right])).toEqual(
			new Set([moon, orbit].map((d) => render({ ...d, title: edited }))),
		);
		expect(runs[0].rows[0].version).not.toBe(runs[1].rows[0].version);
		for (const run of runs) {
			expect(run).toMatchObject({ structure: "passed", preserved: true });
			const [first, last] = run.rows;
			expect(last.base).toBe(first.version);
			expect(last.version).not.toBe(first.version);
			expect(last).toMatchObject({
				calls: 2,
				spent: 4,
				held: 0,
				notices: 0,
				otherEffects: 0,
				restartIdle: true,
			});
		}
		expect(tally([]).fit.status).toBe("pending");
		expect(() =>
			tally([{ pair: "other", reviewer: "a", fit: "left" }]),
		).toThrow();
		const votes = tally([
			{ pair: packet.pair, reviewer: "a", fit: "left" },
			{ pair: packet.pair, reviewer: "b", fit: "right" },
			{ pair: packet.pair, reviewer: "c", fit: "tie", originality: "left" },
		]);
		expect(votes.fit.disagreement).toBe(true);
		expect(votes.originality.status).toBe("pending");
	}, 30000);
	test("no comparison for duplicate visuals or inaccessible work", async () => {
		for (const change of [
			{ paper: "#FFFFFF", alt: "Other description." },
			{ paper: "#000001" },
		]) {
			let i = 0;
			expect(
				(
					await creativePair(() =>
						scripted(i++ ? { ...moon, ...change } : moon),
					)
				).packet,
			).toBeNull();
		}
	}, 30000);
	test("unchanged title and collateral edits fail after storage", async () => {
		for (const change of [
			{ title: original },
			{ side: orbit.side },
			{ alt: "" },
		]) {
			const run = await runCreative(scripted(moon, change));
			expect(run.structure).toBe("failed");
			expect(run.rows[1].outcome).toBe("published");
		}
	}, 30000);
	test("yield, rejected input and revoked edit preserve prior bytes", async () => {
		for (const edit of [null, { alt: "<script>" }]) {
			const run = await runCreative(scripted(moon, edit));
			expect(run.structure).toBe(edit ? "failed" : "pending");
			expect(run.rejected.length).toBe(edit ? 1 : 0);
			expect(run.rows[1]).toMatchObject({
				artifact: render(moon),
				version: run.rows[0].version,
				outcome: "yielded",
				spent: edit ? 4 : 3,
				held: 0,
			});
		}
		const run = await runCreative(scripted(), { withdrawEdit: true });
		expect(run.structure).toBe("pending");
		expect(run.rows).toHaveLength(1);
		expect(run.rows[0]).toMatchObject({ spent: 2, calls: 1 });
	}, 30000);
	test("reject oversized reservations and reused planners", async () => {
		const model = scripted();
		await expect(creativePair(() => model)).rejects.toThrow();
		await expect(runCreative({ ...model, maximum: 3 })).rejects.toThrow();
	});
});
