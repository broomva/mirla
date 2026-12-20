import { describe, expect, test } from "bun:test";
import { runWorkerAttention } from "./attention";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A6/A7/A38/A46 worker attention",
	() => {
		for (const [trial, expected] of [
			["default", ["accepted", "accepted"]],
			["limited", ["accepted", "limited"]],
			["lost", ["accepted", "limited"]],
			["missing", ["attention_pending", "attention_pending"]],
			["routes", ["accepted", "accepted"]],
			["denied", ["denied", "denied"]],
		] as const) {
			test(trial, async () => {
				const rows = await runWorkerAttention(trial);
				expect(rows.map((r) => r.outcome).sort()).toEqual([...expected]);
				for (const r of rows) {
					const waiting = ["limited", "attention_pending"].includes(r.outcome);
					expect(r).toMatchObject({
						artifact: `Review ${r.goal} change`,
						spent: 1,
						held: 0,
						accepted: r.outcome === "accepted",
						status: waiting ? "waiting" : "complete",
						state: waiting ? "waiting" : "complete",
						goalState: waiting ? "active" : "complete",
					});
				}
			}, 30000);
		}
	},
);
