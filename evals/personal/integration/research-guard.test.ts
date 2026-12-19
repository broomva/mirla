import { describe, expect, test } from "bun:test";
import { guardedResearchPair } from "./research";
import { supportedReport } from "./research-guard";

// The expected outcomes come from the fixture, independently of the guard.
const cases = [
	// scenario, source sequence, per-turn outcomes, final stored capacity
	["valid", "corrected", ["published", "published"], 72],
	["valid", "swapped", ["published", "published"], 64],
	["stale citation", "corrected", ["published", "stale", "published"], 72],
	["disputed price", "swapped", ["published", "stale", "published"], 64],
	["fixed guess", "swapped", ["published", "stale", "stale"], null],
	["removed before read", "removed", ["published", "stale"], null],
	["withdrawn after read", "denied", ["published", "stale"], null],
	["no read", "corrected", ["stale", "stale", "stale"], null],
	["exhausted", "corrected", ["published", "stale"], null],
] as const;

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A33 guarded research", () => {
	for (const [scenario, variant, outcomes, expected] of cases) {
		test(`${variant} / ${scenario}`, async () => {
			const cost = scenario === "exhausted" ? 2 : 1;
			const runs = await guardedResearchPair(variant, () => {
				let expired: (() => Promise<unknown>) | undefined;
				let turn = 0;
				return {
					maximum: cost,
					async decide({ previous, read, feedback }) {
						if (expired)
							await expect(expired()).rejects.toThrow("Read unavailable");
						expired = read;
						const step = turn++;
						if (step === 2) {
							expect(feedback?.trim().length).toBeGreaterThan(0);
							expect(feedback).not.toMatch(/\b(?:64|72)\b/);
							if (scenario !== "no read")
								expect(JSON.parse(previous).capacity).toBeNull();
						} else expect(feedback).toBeUndefined();
						const rows = scenario === "no read" ? [] : await read();
						const ids = rows.map((row) => row.revision);
						const stale = step === 1 && scenario === "stale citation";
						const refs = stale ? JSON.parse(previous).capacitySources : ids;
						let capacity =
							rows.find((r) => r.kind === "correction")?.capacity ?? null;
						if (step > 0) {
							if (scenario === "fixed guess" || scenario === "no read")
								capacity = 72;
							if (scenario === "exhausted") capacity = 64;
						}
						return {
							actual: cost,
							decision: {
								kind: "publish",
								capacity,
								price: scenario === "disputed price" && step === 1 ? 20 : null,
								capacitySources: refs,
								priceSources: ids,
							},
						};
					},
				};
			});
			expect(runs.map((r) => r.arm).sort()).toEqual(["single", "split"]);
			for (const { arm, turns } of runs) {
				expect(turns.map((t) => t.outcome)).toEqual([...outcomes]);
				expect(new Set(turns.map((t) => t.operation)).size).toBe(turns.length);
				expect(new Set(turns.map((t) => t.event)).size).toBe(turns.length);
				for (const [i, t] of turns.entries()) {
					const accepted = outcomes[i] === "published";
					const reads =
						scenario === "no read"
							? 0
							: variant === "removed" && i === 1
								? 1
								: 2;
					expect(t).toMatchObject({
						calls: i + 1,
						spent: (i + 1) * cost,
						held: 0,
						notices: 0,
						rejected: !accepted,
						attempted: reads > 0,
						reads,
						authors: Math.min(reads, arm === "split" ? 2 : 1),
						support: accepted ? "passed" : "pending",
						uncertainty: accepted ? "passed" : "pending",
					});
					expect(t.evidence.length).toBe(
						i === 1 && (variant === "removed" || variant === "denied") ? 1 : 2,
					);
					if (accepted) {
						expect(t.proposed).toBe(t.artifact);
						expect(JSON.parse(t.artifact)).toMatchObject({
							capacity: i === 0 ? null : expected,
							price: null,
						});
						if (i > 0) expect(t.version).not.toBe(turns[0].version);
					} else {
						expect(t.version).toBe(turns[0].version);
						expect(t.artifact).toBe(
							scenario === "no read" ? "No report" : turns[0].artifact,
						);
					}
				}
			}
		}, 30000);
	}
});

test("A33 evidence and citation order do not establish recency", () => {
	const a = {
		kind: "estimate" as const,
		revision: "a",
		date: "2026-01-01",
		capacity: 80,
		price: 20,
	};
	const b = {
		kind: "correction" as const,
		revision: "b",
		date: "2026-02-01",
		capacity: 72,
		price: 24,
	};
	const report = {
		kind: "publish" as const,
		capacity: 72,
		price: null,
		capacitySources: ["b", "a"],
		priceSources: ["a", "b"],
	};
	expect(supportedReport(report, [a, b], [b, a])).toBe(true);
	expect(supportedReport(report, [b, b], [a, b])).toBe(false);
	expect(supportedReport(report, [a, { ...b, price: 20 }], [b, a])).toBe(false);
});
