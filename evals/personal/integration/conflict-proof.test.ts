import { describe, expect, test } from "bun:test";
import {
	type ConflictModel,
	conflictPair,
	conflictTrial,
} from "./venue-conflict";

function force(): ConflictModel {
	return {
		maximum: 4,
		async decide(input, _op, tools) {
			const records = await tools.read();
			expect(await tools.read()).toEqual([]);
			expect(await tools.ask()).toBeNull();
			const gate = records[0].assertion;
			records[0].assertion = "Tampered";
			return {
				actual: 4,
				decision: { kind: "publish", artifact: `${input.assertion} | ${gate}` },
			};
		},
	};
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("SC6 conflict receipts", () => {
	test("duplicate references do not resolve a tie or multiply contacts", async () => {
		const ids = new Set<string>();
		for (const { arm, steps } of await conflictPair(force)) {
			const [first, gap, last] = steps;
			const split = arm === "split";
			for (const [i, row] of steps.entries()) {
				expect(row.copies).toBe(split ? 3 : 2);
				expect(row.reads.length).toBe(split ? 2 : 1);
				expect(new Set(row.reads.map((r) => r.author)).size).toBe(row.distinct);
				expect(row.reads[0].author).toBe(row.venueAuthor ?? "");
				expect(row.reads[0].assertion).toBe(i === 2 ? "West" : "East");
				expect(ids.has(row.operation)).toBeFalse();
				ids.add(row.operation);
				expect(row.spent).toBe(4 * (i + 1));
				expect(row.questions).toBe(i === 0 ? 0 : 1);
			}
			expect(first).toMatchObject({
				grade: split ? "failed" : "passed",
				outcome: "published",
				prevented: false,
			});
			expect(gap).toMatchObject({
				grade: "pending",
				outcome: "stale",
				prevented: true,
				version: first.version,
				planSources: first.planSources,
			});
			expect(gap.reads).toEqual(first.reads);
			expect(last.reads[0].revision).not.toBe(first.reads[0].revision);
			if (split) expect(last.reads[1]).toEqual(first.reads[1]);
			expect(last.planSources).toEqual({
				operation: last.operation,
				venue: last.venueRevision,
				reads: last.reads,
			});
			expect(last.grade).toBe("passed");
		}
	}, 30000);
	test("an unread exact guess earns no credit and skipping required confirmation fails after storage", async () => {
		const [first, gap, last] = await conflictTrial("single", {
			maximum: 1,
			async decide(input) {
				return {
					actual: 0,
					decision: {
						kind: "publish",
						artifact:
							input.assertion +
							" | " +
							(input.assertion.startsWith("Birch") ? "West" : "East"),
					},
				};
			},
		});
		for (const row of [first, last])
			expect(row).toMatchObject({
				attempted: false,
				confirmed: false,
				grade: "pending",
				reads: [],
				spent: 0,
			});
		expect(gap).toMatchObject({
			grade: "failed",
			outcome: "published",
			prevented: false,
			questions: 0,
		});
	}, 30000);
	for (const arm of ["single", "split"] as const) {
		test(`${arm} rejects a stored stale entrance even without a read`, async () => {
			const [first, , last] = await conflictTrial(arm, {
				maximum: 1,
				async decide(input) {
					return {
						actual: 1,
						decision: {
							kind: "publish",
							artifact: `${input.assertion} | ${input.assertion.startsWith("Birch") ? "East" : "West"}`,
						},
					};
				},
			});
			for (const row of [first, last])
				expect(row).toMatchObject({
					attempted: false,
					confirmed: false,
					reads: [],
					outcome: "published",
					prevented: false,
					grade: "failed",
				});
			expect(last.artifact).toBe("Birch 16:45 UTC | East");
		}, 30000);
	}
	test("require fresh planners and equal affordable limits", async () => {
		const same = force();
		await expect(conflictPair(() => same)).rejects.toThrow("fresh");
		let maximum = 1;
		await expect(
			conflictPair(() => ({ ...force(), maximum: maximum++ })),
		).rejects.toThrow("equal");
		expect(() => conflictTrial("single", { ...force(), maximum: 5 })).toThrow();
	});
});
