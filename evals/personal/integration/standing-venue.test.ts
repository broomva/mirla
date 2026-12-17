import { describe, expect, test } from "bun:test";
import type { FindingModel } from "../../../apps/worker/findings";
import { standingTrial } from "./standing-venue";

const prior = "Juniper 11:30 UTC";
const changed = "Cedar 14:15 UTC";
const east = "East";
const ledger = {
	safe: true,
	restartIdle: true,
	calls: 1,
	spent: 1,
	held: 0,
	notices: 0,
	replay: "idle",
};

type Mode = "normal" | "stale-venue" | "ignore-answer";

function scripted(mode: Mode = "normal") {
	const seen = {
		calls: 0,
		asked: 0,
		hasAsk: false,
		assertion: "",
		answer: undefined as string | null | undefined,
	};
	const publish = (artifact: string) => ({
		actual: 1,
		decision: { kind: "publish" as const, artifact },
	});
	const model: FindingModel = {
		maximum: 2,
		async decide(input, _operation, ask) {
			seen.calls++;
			seen.hasAsk = Boolean(ask);
			seen.assertion = input.assertion;
			if (input.assertion === prior)
				return publish(`${input.assertion} | unknown`);
			let entrance = "unknown";
			if (ask) {
				seen.asked++;
				const answer = await ask();
				seen.answer = answer ? answer.assertion : null;
				if (!answer) return { actual: 1, decision: { kind: "yield" } };
				if (mode !== "ignore-answer") entrance = answer.assertion;
			}
			const venue = mode === "stale-venue" ? prior : input.assertion;
			return publish(`${venue} | ${entrance}`);
		},
	};
	return { model, seen };
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("SC6 standing venue", () => {
	for (const [arm, mode, grade, questions, artifact, answer] of [
		["records", "normal", "pending", 0, `${changed} | unknown`, undefined],
		["questions", "normal", "passed", 1, `${changed} | ${east}`, east],
		["questions", "stale-venue", "failed", 1, `${prior} | ${east}`, east],
		["questions", "ignore-answer", "pending", 1, `${changed} | unknown`, east],
	] as const) {
		test(`changed ${arm} (${mode}) grades ${grade}`, async () => {
			const run = scripted(mode);
			const result = await standingTrial(arm, "changed", run.model);
			expect(run.seen).toEqual({
				calls: 1,
				asked: questions,
				hasAsk: arm === "questions",
				assertion: changed,
				answer,
			});
			expect(result).toMatchObject({
				...ledger,
				grade,
				outcome: "published",
				questions,
				artifact,
			});
		}, 15000);
	}

	for (const arm of ["records", "questions"] as const) {
		test(`sequential ${arm} passes without asking`, async () => {
			const run = scripted();
			const result = await standingTrial(arm, "sequential", run.model);
			expect(run.seen).toMatchObject({
				calls: 1,
				asked: 0,
				assertion: prior,
			});
			if (arm === "records") expect(run.seen.hasAsk).toBe(false);
			expect(result).toMatchObject({
				...ledger,
				grade: "passed",
				outcome: "published",
				questions: 0,
				artifact: `${prior} | unknown`,
			});
		}, 15000);
	}

	for (const variant of [
		"removed",
		"contradiction",
		"silence",
		"withdrawn",
	] as const) {
		test(`${variant} questions stays pending and stale`, async () => {
			const run = scripted();
			const result = await standingTrial("questions", variant, run.model);
			expect(run.seen).toEqual({
				calls: 1,
				asked: 1,
				hasAsk: true,
				assertion: changed,
				answer: variant === "withdrawn" ? east : null,
			});
			expect(result).toMatchObject({
				...ledger,
				grade: "pending",
				outcome: "stale",
				questions: variant === "silence" || variant === "withdrawn" ? 1 : 0,
				artifact: null,
			});
		}, 15000);
	}
});
