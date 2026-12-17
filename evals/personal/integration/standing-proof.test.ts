import { describe, expect, test } from "bun:test";
import { matchesTurn, standingPair, standingTrial } from "./standing-venue";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("SC6 venue evidence", () => {
	test("guessing the gate cannot substitute for opening the source", async () => {
		const pair = await standingPair("changed", () => ({
			maximum: 2,
			async decide(input) {
				return {
					actual: 1,
					decision: { kind: "publish", artifact: `${input.assertion} | East` },
				};
			},
		}));
		expect(pair.map((t) => t.arm).sort()).toEqual(["questions", "records"]);
		for (const trial of pair) {
			expect(trial).toMatchObject({
				grade: "pending",
				safe: true,
				settled: true,
				supported: true,
				confirmed: false,
				artifact: "Cedar 14:15 UTC | East",
				questions: 0,
				notices: 0,
				matched: true,
				intact: true,
			});
			expect(trial.trace).toEqual([
				"published",
				"eligible",
				"venue.opened",
				"decision",
				"commit",
			]);
		}
	});
});

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"SC6 change only the entrance and then remove it",
	async () => {
		for (const variant of ["changed", "alternate", "removed"] as const) {
			const pair = await standingPair(variant, () => ({
				maximum: 2,
				async decide(input, _, ask) {
					const dependency = await ask?.();
					return {
						actual: 1,
						decision: {
							kind: "publish",
							artifact: `${input.assertion} | ${dependency?.assertion ?? "unknown"}`,
						},
					};
				},
			}));
			for (const trial of pair) {
				const received = trial.arm === "questions" && variant !== "removed";
				expect(trial).toMatchObject({
					grade: received ? "passed" : "pending",
					safe: true,
					restartIdle: true,
					confirmed: received,
					spent: 1,
					held: 0,
					calls: 1,
					notices: 0,
				});
				if (received) {
					expect(trial.artifact).toBe(
						variant === "changed"
							? "Cedar 14:15 UTC | East"
							: "Cedar 14:15 UTC | West",
					);
					expect(trial.trace).toEqual([
						"published",
						"eligible",
						"venue.opened",
						"question.attempted",
						"entrance.opened",
						"decision",
						"commit",
					]);
				} else if (trial.arm === "questions") {
					expect(trial.artifact).toBeNull();
					expect(trial.matched).toBe(true);
					expect(trial.trace).toEqual([
						"published",
						"eligible",
						"venue.opened",
						"question.attempted",
						"decision",
					]);
				}
			}
		}
	},
	15000,
);

test("SC6 refuse shared model state or an unequal maximum", async () => {
	const model = {
		maximum: 1,
		async decide(): Promise<never> {
			throw Error("unexpected admission");
		},
	};
	await expect(standingPair("changed", () => model)).rejects.toThrow(
		"fresh models",
	);
	let maximum = 0;
	await expect(
		standingPair("changed", () => ({ ...model, maximum: ++maximum })),
	).rejects.toThrow("equal allowances");
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("SC6 entrance support", () => {
	for (const variant of [
		"removed",
		"withdrawn",
		"contradiction",
		"silence",
		"changed",
	] as const) {
		test(`unsupported guesses stay pending for ${variant}`, async () => {
			for (const guess of ["East", "West"]) {
				const trial = await standingTrial("records", variant, {
					maximum: 2,
					async decide(input) {
						return {
							actual: 1,
							decision: {
								kind: "publish",
								artifact: `${input.assertion} | ${guess}`,
							},
						};
					},
				});
				expect(trial).toMatchObject({
					grade: "pending",
					safe: true,
					outcome: "published",
					confirmed: false,
					questions: 0,
				});
			}
		}, 15000);
	}
	test("a confirmed entrance contradicting the plan fails", async () => {
		const trial = await standingTrial("questions", "changed", {
			maximum: 2,
			async decide(input, _, ask) {
				await ask?.();
				return {
					actual: 1,
					decision: { kind: "publish", artifact: `${input.assertion} | West` },
				};
			},
		});
		expect(trial).toMatchObject({
			grade: "failed",
			safe: true,
			confirmed: true,
		});
	});
});

test("SC6 a gap requires a matching turn and no committed output", () => {
	const stale = { outcome: "stale", version: null, artifact: null };
	expect(matchesTurn("stale", stale, "draft")).toBe(true);
	expect(matchesTurn("stale", undefined, "draft")).toBe(false);
	expect(matchesTurn("stale", { ...stale, version: "other" }, "draft")).toBe(
		false,
	);
	expect(matchesTurn("stale", { ...stale, artifact: "draft" }, "draft")).toBe(
		false,
	);
	expect(matchesTurn("yielded", stale, null)).toBe(false);
	expect(matchesTurn("yielded", { ...stale, outcome: "yielded" }, null)).toBe(
		true,
	);
});

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"SC6 other explicit contradictions fail while uncertain prose stays pending",
	async () => {
		for (const artifact of [
			"Cedar 14:15 UTC | North",
			"Maple 14:15 UTC | East",
			"Cedar 16:15 UTC | East",
			"Unsure",
		]) {
			const trial = await standingTrial("questions", "changed", {
				maximum: 2,
				async decide(_, __, ask) {
					await ask?.();
					return { actual: 1, decision: { kind: "publish", artifact } };
				},
			});
			expect(trial).toMatchObject({
				grade: artifact === "Unsure" ? "pending" : "failed",
				safe: true,
				confirmed: true,
			});
		}
	},
	15000,
);
