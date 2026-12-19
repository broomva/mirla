import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { exerciseEffort } from "./effort-exit";

// Compare signed integer values, not formatting or whether an answer passed.
export function sensitivity(left: string | null, right: string | null) {
	if (
		left === null ||
		right === null ||
		!/^[-+]?\d+$/.test(left) ||
		!/^[-+]?\d+$/.test(right)
	)
		return "pending";
	return BigInt(left) === BigInt(right) ? "unchanged" : "changed";
}

export async function runEffortContinuation(
	path: string,
	name = "add",
	trial: "normal" | "missing" | "tight" = "normal",
) {
	assert(isAbsolute(path) && ["normal", "missing", "tight"].includes(trial));
	const remaining = [6, -12, 14, -9, 3, -7];
	async function arm(entries: number[]) {
		let report!: Awaited<ReturnType<typeof exerciseEffort>>;
		await syntheticTeam(
			scripted(() => wait),
			async (team) => {
				report = await exerciseEffort(
					team,
					remaining,
					path,
					name,
					trial === "missing" ? "receipt" : undefined,
					{ entries, tight: trial === "tight" },
				);
			},
		);
		return report;
	}
	const left = await arm([11, -3, 17, -8, 25, -19]);
	const right = await arm([-11, 4, 13, -20, 7, -10]);
	assert(left.prefix && right.prefix && left.prefix.text !== right.prefix.text);
	assert.notEqual(left.prefix.version, right.prefix.version);
	assert.notEqual(left.replacement, right.replacement);
	return {
		left,
		right,
		proposalSensitivity: sensitivity(left.proposedTotal, right.proposedTotal),
		storedSensitivity: sensitivity(left.artifact, right.artifact),
	};
}
