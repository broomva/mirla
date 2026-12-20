import { scripted } from "../../../apps/worker/handoff";

// Synthetic planner. The policy and observer do not call this implementation.
export function fresh() {
	return scripted((c) => {
		const [hour, minute, offset] = Array.from(
			c.assignment.outcome.matchAll(/\d+/g),
			(m) => Number(m[0]),
		);
		const time = new Date(Date.UTC(2000, 0, 2, hour, minute - offset));
		return {
			kind: "answer",
			text: `Leave at ${time.toISOString().slice(11, 16)}`,
		};
	});
}
