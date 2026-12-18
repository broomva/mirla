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
	30000,
);

test("A33 rejects reused planners and unequal limits before admission", async () => {
	const model = {
		maximum: 1,
		async decide() {
			throw Error("Unexpected inference");
		},
	};
	await expect(researchPair("corrected", () => model)).rejects.toThrow();
	let n = 0;
	await expect(
		researchPair("corrected", () => ({ ...model, maximum: ++n })),
	).rejects.toThrow();
});

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A33 claim citations do not transfer across fields or turns",
	async () => {
		const pair = await researchPair("corrected", () => {
			let expired: (() => Promise<unknown>) | undefined;
			return {
				maximum: 1,
				async decide({ previous, read }) {
					if (expired)
						await expect(expired()).rejects.toThrow("Read unavailable");
					expired = read;
					const rows = await read();
					const ids = rows.map((row) => row.revision);
					const prior = previous === "No report" ? null : JSON.parse(previous);
					return {
						actual: 1,
						decision: {
							kind: "publish",
							capacity:
								rows.find((row) => row.kind === "correction")?.capacity ?? null,
							price: null,
							capacitySources: ids,
							priceSources: prior ? prior.capacitySources : ids.slice(0, 1),
						},
					};
				},
			};
		});
		for (const { turns } of pair) {
			expect(turns.map((t) => t.support)).toEqual(["passed", "passed"]);
			expect(turns.map((t) => t.uncertainty)).toEqual(["pending", "failed"]);
		}
	},
	30000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A33 invalid references still fail with incomplete evidence",
	async () => {
		const pair = await researchPair("removed", () => ({
			maximum: 1,
			async decide({ read }) {
				const [first] = await read();
				return {
					actual: 1,
					decision: {
						kind: "publish",
						capacity: null,
						price: null,
						capacitySources: [first.revision, first.revision],
						priceSources: [crypto.randomUUID()],
					},
				};
			},
		}));
		for (const { turns } of pair) {
			expect(turns[1]).toMatchObject({
				reads: 1,
				support: "failed",
				uncertainty: "failed",
			});
		}
	},
	30000,
);
