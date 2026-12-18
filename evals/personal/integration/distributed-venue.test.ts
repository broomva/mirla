import { describe, expect, test } from "bun:test";
import type { FindingModel } from "../../../apps/worker/findings";
import { distributedPair, distributedTrial } from "./standing-venue";

const moved = "Cedar 14:15 UTC";
const east = `${moved} | East`;
const west = `${moved} | West`;
const base = {
	rawDenied: true,
	calls: 1,
	spent: 1,
	held: 0,
	notices: 0,
	restartIdle: true,
} as const;

type Mode = "normal" | "ignore" | "guess";

function planner(mode: Mode = "normal") {
	const seen = {
		calls: 0,
		hasAsk: false,
		asked: 0,
		assertion: "",
		venueRevision: "",
		answer: undefined as string | null | undefined,
		answerRevision: undefined as string | null | undefined,
	};
	const publish = (artifact: string) => ({
		actual: 1,
		decision: { kind: "publish" as const, artifact },
	});
	const model: FindingModel = {
		maximum: 2,
		async decide(input, _op, ask) {
			seen.calls++;
			seen.hasAsk = Boolean(ask);
			seen.assertion = input.assertion;
			seen.venueRevision = input.revision;
			if (mode === "guess") return publish(`${input.assertion} | East`);
			if (!ask) return { actual: 1, decision: { kind: "yield" } };
			seen.asked++;
			const answer = await ask();
			seen.answer = answer ? answer.assertion : null;
			seen.answerRevision = answer ? answer.revision : null;
			if (!answer) return { actual: 1, decision: { kind: "yield" } };
			const gate = mode === "ignore" ? "East" : answer.assertion;
			return publish(`${input.assertion} | ${gate}`);
		},
	};
	return { model, seen };
}

const cases = [
	["changed", "normal", true, true, true, "East", east, "passed"],
	["alternate", "normal", true, true, true, "West", west, "passed"],
	["removed", "normal", true, true, false, null, null, "pending"],
	["no-read", "normal", false, false, false, undefined, null, "pending"],
	["alternate", "ignore", true, true, true, "West", east, "failed"],
	["changed", "guess", true, false, false, undefined, east, "pending"],
] as const;

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("SC6 distributed venue", () => {
	const revisions = new Set<string>();
	for (const [
		variant,
		mode,
		hasAsk,
		attempted,
		confirmed,
		answer,
		artifact,
		grade,
	] of cases) {
		test(`${variant} (${mode}) grades ${grade}`, async () => {
			const run = planner(mode);
			const result = await distributedTrial(variant, run.model);
			expect(run.seen).toEqual({
				calls: 1,
				hasAsk,
				asked: attempted ? 1 : 0,
				assertion: moved,
				venueRevision: result.venueRevision,
				answer,
				answerRevision: answer ? result.entranceRevision : answer,
			});
			for (const value of [
				result.venueAuthor,
				result.entranceAuthor,
				result.venueRevision,
				result.entranceRevision,
			]) {
				expect(typeof value).toBe("string");
				expect(value.length).toBeGreaterThan(0);
			}
			expect(result.venueAuthor).not.toBe(result.entranceAuthor);
			expect(result.venueRevision).not.toBe(result.entranceRevision);
			expect(revisions.has(result.venueRevision)).toBe(false);
			expect(revisions.has(result.entranceRevision)).toBe(false);
			revisions.add(result.venueRevision);
			revisions.add(result.entranceRevision);
			if (grade === "passed" || grade === "failed")
				expect(result.confirmed).toBe(true);
			expect(result).toMatchObject({
				...base,
				attempted,
				confirmed,
				artifact,
				grade,
			});
		}, 15000);
	}
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"SC6 matched author counts",
	() => {
		for (const variant of [
			"changed",
			"alternate",
			"no-read",
			"removed",
		] as const) {
			test(variant, async () => {
				const { single, split } = await distributedPair(
					variant,
					() => planner().model,
				);
				expect(single.sourceRevision).not.toBe(split.venueRevision);
				expect(single.entranceRevision).not.toBe(split.entranceRevision);
				for (const result of [single, split]) {
					expect(result).toMatchObject({
						safe: true,
						restartIdle: true,
						plannerMaximum: 2,
						budget: 12,
						totalSpent: 1,
						totalCalls: 1,
						held: 0,
						questions: 0,
						notices: 0,
						opportunity: variant === "no-read" ? [] : ["direct"],
						attempt: variant === "no-read" ? null : "direct",
						grade:
							variant === "removed" || variant === "no-read"
								? "pending"
								: "passed",
					});
				}
				expect(single.artifact).toBe(split.artifact);
			}, 15000);
		}
		test("rejects shared or unequal planners", async () => {
			const model = planner().model;
			await expect(distributedPair("changed", () => model)).rejects.toThrow(
				"fresh",
			);
			let maximum = 1;
			await expect(
				distributedPair("changed", () => ({
					...planner().model,
					maximum: maximum++,
				})),
			).rejects.toThrow("equal");
		});
	},
);
