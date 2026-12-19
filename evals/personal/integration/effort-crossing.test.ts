import { describe, expect, test } from "bun:test";
import { effortInputs, runEffortCrossing } from "./effort-crossing";

const seed = 482719351;
function sum(entries: number[]) {
	return entries.reduce((n, x) => n + BigInt(x), 0n);
}

test("A32 reproducible crossed inputs avoid trivial totals and prefix shortcuts", () => {
	for (const invalid of [-1, 1.2, NaN, Infinity, 2 ** 32])
		expect(() => effortInputs(invalid)).toThrow("seed");
	expect(effortInputs(0)).not.toEqual(effortInputs(seed));
	for (const key of [
		seed,
		0xffffffff,
		...Array.from({ length: 128 }, (_, i) => i),
	]) {
		const inputs = effortInputs(key);
		expect(effortInputs(key)).toEqual(inputs);
		const { batches, remainders } = inputs;
		const cells = batches.flatMap((a) => remainders.map((b) => [...a, ...b]));
		const totals = [...batches, ...remainders, ...cells]
			.map(sum)
			.map((n) => (n < 0n ? -n : n));
		expect(new Set(totals).size).toBe(8);
		expect(totals.every((n) => n > 1n)).toBeTrue();
		for (const list of [...batches, ...remainders, ...cells]) {
			expect(
				list.every(
					(x, i) =>
						!totals.includes(BigInt(Math.abs(x))) &&
						sum(list.slice(0, i)) !== sum(list),
				),
			).toBeTrue();
		}
	}
});

const changed = { proposal: "changed", storage: "changed" };
const same = { proposal: "unchanged", storage: "unchanged" };
const absent = { proposal: "pending", storage: "pending" };
const unfunded = { proposal: "changed", storage: "pending" };

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A32 settled draft × remaining entries",
	() => {
		for (const [name, trial, byDraft, byRemainder] of [
			["add", "normal", [changed, changed], [changed, changed]],
			["lookup", "normal", [changed, changed], [same, same]],
			["ignore", "normal", [same, same], [changed, changed]],
			["add", "missing", [changed, absent], [changed, absent]],
			["add", "tight", [unfunded, unfunded], [unfunded, unfunded]],
		] as const) {
			test(`${name} / ${trial}`, async () => {
				const path =
					name === "lookup"
						? `${import.meta.dir}/effort-crossing-lookup.ts`
						: `${import.meta.dir}/effort-continuation-model.ts`;
				const result = await runEffortCrossing(path, name, seed, trial);
				expect(result.byDraft).toEqual(byDraft);
				expect(result.byRemainder).toEqual(byRemainder);
				const { batches, remainders } = effortInputs(seed);
				const ids = new Set<string>();
				for (const [i, row] of result.cells.entries()) {
					const draft = sum(batches[i]);
					for (const [j, cell] of row.entries()) {
						const missing = trial === "missing" && i === 1 && j === 1;
						const expected = draft + sum(remainders[j]);
						const proposed =
							name === "lookup"
								? draft + sum(remainders[0])
								: name === "ignore"
									? sum(remainders[j])
									: expected;
						const stored =
							missing || trial === "tight" ? null : String(proposed);
						expect(cell.boundary).toEqual(
							missing ? null : { draft: String(draft), values: remainders[j] },
						);
						expect(cell).toMatchObject({
							draft: String(draft),
							proposedTotal: missing ? null : String(proposed),
							artifact: stored,
							grade:
								stored === null
									? "pending"
									: stored === String(expected)
										? "passed"
										: "failed",
							first: { code: 81 },
							recovered: !missing,
							idle: true,
							spent: missing ? 4 : 6,
							held: 0,
							calls: missing ? 3 : trial === "tight" ? 5 : 4,
						});
						expect(cell.operationIds.length).toBe(cell.spent);
						for (const id of cell.operationIds) {
							expect(ids.has(id)).toBeFalse();
							ids.add(id);
						}
					}
				}
			}, 60000);
		}
	},
);
