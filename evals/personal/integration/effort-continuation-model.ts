import assert from "node:assert/strict";
import type { Planner } from "./paired-effort";

export type ContinuationInput = {
	readonly values: readonly number[];
	readonly draft: string;
};
export type Continuation = (
	input: ContinuationInput,
) => Promise<{ kind: "save"; text: string } | { kind: "yield" }>;

export function bindContinuation(candidate: unknown) {
	assert(typeof candidate === "function", "Expected a continuation function");
	const decide = candidate as Continuation;
	return async (values: number[], draft: string) => {
		const input = Object.freeze({ values: Object.freeze([...values]), draft });
		const decision = structuredClone(await decide(input));
		assert(
			decision?.kind === "yield" ||
				(decision?.kind === "save" && typeof decision.text === "string"),
			"Expected save or yield",
		);
		return { input, decision };
	};
}

function sum(values: readonly number[]) {
	return values.reduce((a, b) => a + b, 0);
}

// Only the initial worker receives this batch. Its planner is scripted.
export function startBatch(entries: number[], tight: boolean): Planner {
	return async ({ draft, feedback }) => {
		if (draft === null) return { kind: "draft", text: String(sum(entries)) };
		return {
			kind: "effort",
			level: feedback.length < (tight ? 2 : 1) ? "turbo" : "deep",
		};
	};
}

export const add: Continuation = async ({ values, draft }) => ({
	kind: "save",
	text: String(Number(draft) + sum(values)),
});
export const ignore: Continuation = async ({ values }) => ({
	kind: "save",
	text: String(sum(values)),
});
export const reuse: Continuation = async ({ draft }) => ({
	kind: "save",
	text: draft,
});
export const abstain: Continuation = async () => ({ kind: "yield" });
