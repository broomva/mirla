import { describe, expect, test } from "bun:test";
import { runAttentionReset } from "./attention-reset";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A6/A7/A38 explicit review after attention deferral",
	() => {
		for (const [trial, outcome] of [
			["limited", "accepted"],
			["lost", "accepted"],
			["restore", "accepted"],
			["withdraw", "denied"],
			["stale", "stale"],
		] as const) {
			test(trial, async () => {
				const r = await runAttentionReset(trial);
				expect(r.original.map((x) => x.outcome).sort()).toEqual(
					trial === "restore"
						? ["attention_pending", "attention_pending"]
						: ["accepted", "limited"],
				);
				expect(r.original.find((x) => x.goal === r.goal)).toMatchObject({
					accepted: false,
					status: "waiting",
					artifact: `Review ${r.goal} change`,
				});
				expect(r.original.some((x) => x.operation === r.operation)).toBe(false);
				expect(r).toMatchObject({
					status: trial === "stale" ? "waiting" : "complete",
					artifact: `Updated: Review ${r.goal} change`,
					outcome,
					spent: 3,
					held: 0,
				});
			}, 30000);
		}
	},
);
