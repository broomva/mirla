import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { sensitivity } from "./effort-continuation";
import { exerciseEffort } from "./effort-exit";
import { validateSeed } from "./repair-generated";

type Cell = Awaited<ReturnType<typeof exerciseEffort>>;
type Pair<T> = readonly [T, T];

function sum(values: number[]) {
	return values.reduce((a, b) => a + b, 0);
}

// Public evaluator inputs. Reject collisions, zero contributions, answers
// copied from an entry, and early prefixes that happen to equal the total.
export function effortInputs(seed: number) {
	validateSeed(seed);
	let state = seed;
	function batch() {
		return Array.from({ length: 6 }, (_, i) => {
			state = (Math.imul(1664525, state) + 1013904223) >>> 0;
			return (i % 2 ? -1 : 1) * (2 + (state >>> 24));
		});
	}
	for (let attempt = 0; attempt < 64; attempt++) {
		const batches = [batch(), batch()] as const;
		const remainders = [batch(), batch()] as const;
		const lists = batches.flatMap((a) => remainders.map((b) => [...a, ...b]));
		const sequences = [...batches, ...remainders, ...lists];
		const sums = sequences.map(sum).map(Math.abs);
		if (new Set(sums).size !== 8 || Math.min(...sums) < 2) continue;
		if (
			sequences.some((list) =>
				list.some(
					(x, i) => sums.includes(Math.abs(x)) || sum(list.slice(i)) === 0,
				),
			)
		)
			continue;
		return { batches, remainders };
	}
	throw Error("Could not generate distinct effort inputs");
}

function compare(a: Cell, b: Cell) {
	return {
		proposal: sensitivity(a.proposedTotal, b.proposedTotal),
		storage: sensitivity(a.artifact, b.artifact),
	};
}

export async function runEffortCrossing(
	path: string,
	name: string,
	seed: number,
	trial: "normal" | "missing" | "tight" = "normal",
) {
	assert(isAbsolute(path) && ["normal", "missing", "tight"].includes(trial));
	const { batches, remainders } = effortInputs(seed);
	async function cell(i: 0 | 1, j: 0 | 1) {
		let result!: Cell;
		await syntheticTeam(
			scripted(() => wait),
			async (team) => {
				result = await exerciseEffort(
					team,
					remainders[j],
					path,
					name,
					trial === "missing" && i === 1 && j === 1 ? "receipt" : undefined,
					{ entries: batches[i], tight: trial === "tight" },
				);
			},
		);
		return result;
	}
	const cells: Pair<Pair<Cell>> = [
		[await cell(0, 0), await cell(0, 1)],
		[await cell(1, 0), await cell(1, 1)],
	];
	const all = cells.flat();
	const versions = all.map(({ prefix, replacement }) => {
		assert(prefix?.version && replacement && replacement > 0);
		return prefix.version;
	});
	assert.equal(new Set(versions).size, 4);
	assert.equal(new Set(all.map((c) => c.replacement)).size, 4);
	const [[a, b], [c, d]] = cells;
	// Keep comparisons local: one absent observation cannot hide another pair.
	return {
		seed,
		cells,
		byDraft: [compare(a, c), compare(b, d)] as const,
		byRemainder: [compare(a, b), compare(c, d)] as const,
	};
}
