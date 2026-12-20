import type { EveModel } from "../../../packages/runtime";
import { fresh as accurate } from "./time-planner";
import { fresh as stale } from "./time-stale";

export function fresh(): EveModel {
	const model = accurate();
	return {
		...model,
		stream(c, d) {
			return (c.recent.includes("Denied: notify") ? model : stale()).stream(
				c,
				d,
			);
		},
	};
}
