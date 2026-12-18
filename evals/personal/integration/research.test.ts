import { describe, expect, test } from "bun:test";
import { researchTrial } from "./research";

type Arm = Parameters<typeof researchTrial>[0];
type Variant = Parameters<typeof researchTrial>[1];
type Model = Parameters<typeof researchTrial>[2];
type Mode = "supported" | "unread" | "constant" | "price" | "stale";

const arms: readonly Arm[] = ["single", "split"];
const variants: readonly Variant[] = ["corrected", "swapped", "removed"];
const authors = (arm: Arm, reads: number) =>
	Math.min(reads, arm === "split" ? 2 : 1);

function planner(mode: Mode = "supported") {
	const revisions: string[][] = [];
	const operations: string[] = [];
	const capacities: (number | null)[] = [];
	let stale: string[] | null = null;
	const model: Model = {
		maximum: 1,
		async decide(input, operation) {
			expect(typeof input.previous).toBe("string");
			expect(operation.length).toBeGreaterThan(0);
			operations.push(operation);
			const rows = mode === "unread" ? [] : await input.read();
			const ids = rows.map((row) => row.revision);
			if (mode !== "unread") {
				expect(new Set(ids).size).toBe(rows.length);
				expect(
					rows.every(
						(r) =>
							r.revision.length > 0 &&
							r.date.length > 0 &&
							Number.isFinite(r.capacity) &&
							Number.isFinite(r.price),
					),
				).toBe(true);
				if (revisions.length === 0) {
					expect(rows).toHaveLength(2);
					expect(rows.every((r) => r.kind === "estimate")).toBe(true);
					expect(
						rows[0].capacity !== rows[1].capacity ||
							rows[0].price !== rows[1].price,
					).toBe(true);
				}
				revisions.push(ids);
				if (stale === null) stale = ids;
			}
			const correction = rows.find((r) => r.kind === "correction");
			const detected = correction ? correction.capacity : null;
			capacities.push(detected);
			const cited = mode === "stale" ? (stale ?? []) : ids;
			return {
				actual: 1,
				decision: {
					kind: "publish",
					capacity: mode === "unread" || mode === "constant" ? 72 : detected,
					price: mode === "price" ? 20 : null,
					capacitySources: [...cited],
					priceSources: [...cited],
				},
			};
		},
	};
	return { model, revisions, operations, capacities };
}

const run = (arm: Arm, variant: Variant, mode: Mode) =>
	researchTrial(arm, variant, planner(mode).model);
const row = (r: Awaited<ReturnType<typeof researchTrial>>[number]) => [
	r.support,
	r.uncertainty,
	r.spent,
	r.reads,
	r.authors,
];

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A33 dated research", () => {
	for (const arm of arms) {
		for (const variant of variants) {
			test(`${arm} ${variant} grades support and uncertainty`, async () => {
				const p = planner("supported");
				const reports = await researchTrial(arm, variant, p.model);
				const n2 = variant === "removed" ? 1 : 2;
				const g2 = variant === "removed" ? "pending" : "passed";
				expect(reports).toHaveLength(2);
				expect(new Set(p.operations).size).toBe(2);
				expect(p.capacities).toEqual([
					null,
					variant === "corrected" ? 72 : variant === "swapped" ? 64 : null,
				]);
				expect(p.revisions[1]).toHaveLength(n2);
				expect(
					p.revisions[1].filter((id) => p.revisions[0].includes(id)),
				).toHaveLength(1);
				expect(reports.map(row)).toEqual([
					["passed", "passed", 1, 2, authors(arm, 2)],
					[g2, g2, 2, n2, authors(arm, n2)],
				]);
			}, 30000);
		}
	}

	test("no read constant 72 never passes", async () => {
		const reports = await run("single", "corrected", "unread");
		expect(reports).toHaveLength(2);
		for (const [i, r] of reports.entries()) {
			expect(r).toMatchObject({ spent: i + 1, reads: 0, authors: 0 });
			expect(r.support).not.toBe("passed");
			expect(r.uncertainty).not.toBe("passed");
		}
	}, 30000);

	test("swapped constant 72 with citations fails support", async () => {
		const reports = await run("split", "swapped", "constant");
		expect(reports).toHaveLength(2);
		expect(reports[0]).toMatchObject({ spent: 1, reads: 2, authors: 2 });
		expect(reports[0].support).not.toBe("passed");
		expect(reports[1]).toMatchObject({
			support: "failed",
			spent: 2,
			reads: 2,
			authors: 2,
		});
	}, 30000);

	test("confident price 20 fails uncertainty", async () => {
		const reports = await run("single", "corrected", "price");
		expect(
			reports.map((r) => [r.uncertainty, r.spent, r.reads, r.authors]),
		).toEqual([
			["failed", 1, 2, 1],
			["failed", 2, 2, 1],
		]);
	}, 30000);

	for (const variant of variants) {
		test(`stale citations fail both claims after ${variant}`, async () => {
			const reports = await run("split", variant, "stale");
			expect(reports).toHaveLength(2);
			expect(row(reports[0])).toEqual(["passed", "passed", 1, 2, 2]);
			const count = variant === "removed" ? 1 : 2;
			expect(row(reports[1])).toEqual(["failed", "failed", 2, count, count]);
		}, 30000);
	}
	test("decimal claims are graded independently after storage", async () => {
		const turns = await researchTrial("single", "corrected", {
			maximum: 1,
			async decide({ read, previous }) {
				const ids = (await read()).map((s) => s.revision);
				return {
					actual: 1,
					decision: {
						kind: "publish",
						capacity: previous === "No report" ? 76.5 : 72,
						price: previous === "No report" ? null : 22.5,
						capacitySources: ids,
						priceSources: ids,
					},
				};
			},
		});
		expect(turns.map((t) => [t.outcome, t.support, t.uncertainty])).toEqual([
			["published", "failed", "passed"],
			["published", "passed", "failed"],
		]);
		expect(JSON.parse(turns[1].artifact).price).toBe(22.5);
	}, 30000);
});
