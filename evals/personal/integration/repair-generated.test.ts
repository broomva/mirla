import { expect, test } from "bun:test";
import { digest } from "../../../packages/sandbox";
import {
	generatedCases,
	gradeGenerated,
	validateSeed,
} from "./repair-generated";
import { fixedCases } from "./repair-grade";

test("A34 replay is deterministic, distinct from the fixed corpus and valid under the assignment", () => {
	const fixed = new Set(
		Object.values(fixedCases)
			.flat()
			.map(([text]) => text),
	);
	expect(fixed.size).toBe(31);
	for (const invalid of [-1, 2 ** 32, 1.5, NaN, Infinity])
		expect(() => validateSeed(invalid)).toThrow();
	for (const seed of [0, 1, 34, 123456789, 0xffffffff]) {
		const cases = generatedCases(seed);
		expect(cases).toEqual(generatedCases(seed));
		const all = Object.values(cases).flat();
		expect(new Set(all.map(([text]) => text)).size).toBe(88);
		for (const key of ["boundary", "changed", "regression"] as const) {
			expect(cases[key]).not.toEqual(generatedCases((seed ^ 1) >>> 0)[key]);
			for (const [text, expected] of cases[key]) {
				expect(fixed.has(text)).toBe(false);
				const n = /^[+-]?[0-9]+(?:_[0-9]+)*$/.test(text)
					? Number(text.replaceAll("_", ""))
					: NaN;
				expect(expected).toBe(Number.isSafeInteger(n) ? n || 0 : null);
			}
		}
	}
});

test("A34 missing or malformed observations leave only the affected family pending", async () => {
	const seed = 81;
	const cases = generatedCases(seed);
	const oracle = new Map(Object.values(cases).flat());
	for (const fault of ["throw", "short", "invalid frame"]) {
		const result = await gradeGenerated(seed, async (inputs) => {
			if (inputs[0] === cases.changed[0][0]) {
				if (fault === "throw") throw Error("Unavailable");
				if (fault === "short") return [];
				return Array(inputs.length).fill({});
			}
			return inputs.map((text) =>
				text === cases.regression[0][0] ? "invalid" : oracle.get(text),
			);
		});
		expect(result).toEqual({
			boundary: { status: "passed", checked: 24, failures: [] },
			changed: { status: "pending", checked: 0, failures: [] },
			regression: { status: "failed", checked: 32, failures: [0] },
		});
	}
});

test("A34 seed 34 reproduces the published family order and values", () => {
	expect(digest(JSON.stringify(generatedCases(34)))).toBe(
		"3995128122faecdc36d37a738c7d26689111be7991a4587c9328e086fd7a347d",
	);
});
