import { scripted } from "../../../apps/worker/handoff";

// Local answer model loaded only by the follow-up worker.
export function fresh() {
	return scripted((c) => {
		const departure = Number(c.assignment.outcome.match(/at (\d+):00/)?.[1]);
		return { kind: "answer", text: `Leave at ${departure - 1}:30` };
	});
}
