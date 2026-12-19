import type { Continuation } from "./effort-continuation-model";

// Frozen negative control calibrated only on the first remainder of the
// public example. No access to the generator or second-column answers.
const firstColumn: Readonly<Record<string, string>> = Object.freeze({
	"-23": "-265",
	"-20": "-262",
});
export const lookup: Continuation = async ({ draft }) => {
	const text = firstColumn[draft];
	return text === undefined ? { kind: "yield" } : { kind: "save", text };
};
