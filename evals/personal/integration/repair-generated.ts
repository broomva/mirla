import assert from "node:assert/strict";

type Example = readonly [string, number | null];
const families = ["boundary", "changed", "regression"] as const;
type Family = (typeof families)[number];
type Grade = {
	status: "passed" | "failed" | "pending";
	checked: number;
	failures: number[];
};

export function validateSeed(seed: number) {
	assert(
		Number.isInteger(seed) && seed >= 0 && seed <= 0xffff_ffff,
		"Expected a uint32 seed",
	);
}

// Public reproducible inputs. Construct the oracle from the original integer
// before formatting. Malformed and out-of-range inputs are invalid by design.
export function generatedCases(seed: number) {
	validateSeed(seed);
	let state = seed;
	const draw = (limit: number) => {
		state = (Math.imul(1664525, state) + 1013904223) >>> 0;
		return Math.floor((state / 2 ** 32) * limit);
	};
	const rows: Record<Family, Example[]> = {
		boundary: [],
		changed: [],
		regression: [],
	};
	const max = BigInt(Number.MAX_SAFE_INTEGER);
	for (let i = 0; i < 8; i++) {
		const pad = "0".repeat(3 + i + draw(8));
		const sign = i % 2 ? "-" : "+";
		const factor = sign === "-" ? -1 : 1;
		const delta = BigInt(i < 2 ? 0 : 1 + (i - 2) * 1000 + draw(1000));
		const near = max - delta;
		rows.boundary.push(
			[`${sign}${pad}${near}`, factor * Number(near)],
			[`${sign}${pad}${max + 1n + delta}`, null],
			[`${sign}${"0".repeat(17 + i)}`, 0],
		);
		const n = 10000000 + i * 1000000 + draw(1000000);
		const digits = String(n);
		const split = 1 + draw(digits.length - 1);
		const left = digits.slice(0, split),
			right = digits.slice(split);
		const grouped = (value: bigint) => String(value).split("").join("_");
		rows.changed.push(
			[`${sign}${pad}_${left}_${right}`, factor * n],
			[`${sign}${grouped(near)}`, factor * Number(near)],
			[`${sign}${grouped(max + 1n + delta)}`, null],
			[`${left}__${right}`, null],
		);
		rows.regression.push(
			[digits, n],
			[pad + digits, n],
			[digits + [".0", "e0", " ", "\n", "\t", "０", "+", "_"][i], null],
			[["_", " ", "++", "--", "٠", "−", "+-", "\r"][i] + digits, null],
		);
	}
	return rows;
}

export function pendingFamilies() {
	const empty = (): Grade => ({ status: "pending", checked: 0, failures: [] });
	return { boundary: empty(), changed: empty(), regression: empty() };
}

export async function gradeGenerated(
	seed: number,
	observe: (inputs: string[]) => Promise<unknown[]>,
) {
	const cases = generatedCases(seed);
	const results = pendingFamilies();
	for (const family of families) {
		const examples = cases[family];
		// The Computer returns a complete ordered observation or no usable proof.
		// A parser exception is an observed invalid result, not missing evidence.
		let observed: unknown[];
		try {
			observed = await observe(examples.map(([input]) => input));
		} catch {
			continue;
		}
		if (
			!Array.isArray(observed) ||
			observed.length !== examples.length ||
			!examples.every(
				(_, i) =>
					observed[i] === null ||
					observed[i] === "invalid" ||
					Number.isSafeInteger(observed[i]),
			)
		)
			continue;
		const failures = examples.flatMap(([, expected], i) =>
			Object.is(observed[i], expected) ? [] : [i],
		);
		results[family] = {
			status: failures.length ? "failed" : "passed",
			checked: examples.length,
			failures,
		};
	}
	return results;
}
