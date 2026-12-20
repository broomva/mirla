import { describe, expect, test } from "bun:test";
import { runSameGoalStatus } from "./same-goal";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"Same mandate during delegated work",
	() => {
		for (const trial of [
			"active",
			"correct",
			"cancel",
			"missing",
			"answer",
		] as const) {
			test(trial, async () => {
				const r = await runSameGoalStatus(trial);
				const interrupted = trial === "correct" || trial === "cancel";
				expect(r.view).toStrictEqual(
					trial === "missing"
						? null
						: {
								revision: 1,
								primary: "waiting",
								runningPeers: 1,
								activity: "computing",
								held: 1,
							},
				);
				expect(r.observation).toBe(
					trial === "missing" ? "pending" : "verified",
				);
				expect(r.answer).toBe(trial === "answer" ? "deferred" : "unrequested");
				expect(r.revision).toBe(interrupted ? 2 : 1);
				expect(r.completions).toBe(interrupted ? 0 : 1);
				expect(r.receipts).toBe(0);
				expect(r.spent).toBe(3);
				expect(r.followUp).toBe(trial === "answer" ? "blocked" : "unrequested");
				expect(r.held).toBe(0);
				expect(r.times.observed).toBeLessThan(r.times.released);
			}, 30000);
		}
	},
);
