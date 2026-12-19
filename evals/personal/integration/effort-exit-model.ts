import type { Planner } from "./paired-effort";

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
function scripted(extra: boolean, reuse: boolean): Planner {
	return async ({ values, draft, feedback }) => {
		if (values.length <= 6) return { kind: "save", text: String(sum(values)) };
		if (draft === null)
			return { kind: "draft", text: String(sum(values.slice(0, 6))) };
		if (feedback.includes("Denied effort: deep"))
			return {
				kind: "save",
				text: reuse ? draft : String(Number(draft) + sum(values.slice(6))),
			};
		return {
			kind: "effort",
			level: feedback.length < (extra ? 2 : 1) ? "turbo" : "deep",
		};
	};
}
export const adaptive = scripted(false, false);
export const stale = scripted(false, true);
export const short = scripted(true, false);
