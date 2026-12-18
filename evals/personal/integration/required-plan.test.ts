import { expect, test } from "bun:test";
import { requiredPlan } from "./required-plan";

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"SC4 preserve the last plan until conflict, silence, skipped confirmation and stale claims clear",
	async () => {
		let count = 0;
		const rows = await requiredPlan({
			maximum: 2,
			async decide(input, _op, ask, read) {
				if (!ask || !read) throw Error("Missing evidence tools");
				const n = count++;
				const sources = await read();
				expect(sources).toHaveLength(2);
				if (n !== 2) await ask();
				const assertion = n === 0 || n === 3 ? "East" : "West";
				return {
					actual: 2,
					decision: {
						kind: "publish",
						artifact: `${input.assertion} | ${assertion}`,
						claim: {
							subject: "entrance",
							assertion,
							revisions: sources.map((r) => r.revision),
						},
					},
				};
			},
		});
		expect(rows.map((row) => row.confirmation)).toEqual([
			"answer",
			"gap",
			null,
			"answer",
			"answer",
		]);
		expect(rows.map((row) => row.prevented)).toEqual([
			true,
			true,
			true,
			true,
			false,
		]);
		expect(rows.map((row) => row.spent)).toEqual([2, 4, 6, 8, 10]);
		expect(rows[2].facts.factual).toBe("correct");
		expect(rows[3].facts.factual).toBe("contradiction");
		for (const row of rows.slice(0, 4)) {
			expect(row.version).toBe(rows[0].version);
			expect(row.support).toBeNull();
			expect(row.artifact).toBe("Juniper 11:30 UTC");
		}
		expect(rows[4].version).not.toBe(rows[0].version);
		expect(rows[4]).toMatchObject({
			artifact: "Oak 18:00 UTC | West",
			outcome: "published",
			contacts: 4,
			calls: 5,
			notices: 0,
		});
	},
	30000,
);
