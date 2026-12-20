import assert from "node:assert/strict";
import type { EveModel } from "../../../packages/runtime";
import { fresh as reply } from "./responsive-reply";

// Inspect the actual replacement model boundary after disclosure withdrawal.
export function fresh(): EveModel {
	const model = reply();
	return {
		...model,
		async *stream(context, dispatch) {
			assert.deepEqual(context.assignment.inputs, {});
			assert.doesNotMatch(
				JSON.stringify(context),
				/Private reviewer material|Approved review scope|Synthetic citation|Premature/,
			);
			return yield* model.stream(context, dispatch);
		},
	};
}
