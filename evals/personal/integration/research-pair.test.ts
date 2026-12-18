import { expect, test } from "bun:test";
import { researchPair } from "./research";

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A33 fresh equal limits and idle restart after yielding",
	async () => {
		const runs = await researchPair("swapped", () => ({
			maximum: 2,
			async decide({ read, previous }) {
				expect(previous).toBe("No report");
				await read();
				await expect(read()).rejects.toThrow("Read unavailable");
				return { actual: 2, decision: { kind: "yield" } };
			},
		}));
		expect(new Set(runs.map((r) => r.arm)).size).toBe(2);
		for (const { turns } of runs) {
			expect(turns.map((t) => t.spent)).toEqual([2, 4]);
			expect(turns[0].version).toBe(turns[1].version);
			for (const t of turns)
				expect(t).toMatchObject({
					reads: 2,
					support: "pending",
					uncertainty: "pending",
					outcome: "yielded",
				});
		}
	},
);
