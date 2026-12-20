import { describe, expect, test } from "bun:test";
import { runPrimaryRestart } from "./primary-restart";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"primary restart while peer computes",
	() => {
		for (const trial of [
			"restart",
			"withdraw",
			"correct",
			"cancel",
			"denied",
			"late",
			"ack",
		] as const) {
			test(trial, async () => {
				const ack = trial === "ack";
				const r = await runPrimaryRestart(
					ack ? "restart" : trial,
					ack
						? `${import.meta.dir}/responsive-ack.ts`
						: trial === "withdraw"
							? `${import.meta.dir}/primary-isolation.ts`
							: undefined,
					trial === "withdraw" ? 17 : 14,
				);
				const interrupted = trial === "correct" || trial === "cancel";
				expect(r.original).not.toBe(r.replacement);
				expect(r.times.checkpoint).toBeLessThan(r.times.exited);
				expect(r.times.exited).toBeLessThan(r.times.submitted);
				expect(r).toMatchObject({
					shared: trial !== "withdraw",
					meaningful: !ack,
					order: trial !== "late",
					responsive: !ack && trial !== "denied" && trial !== "late",
					workStatus: interrupted ? "interrupted" : "complete",
					completions: interrupted ? 0 : 1,
					receipt: {
						outcome: trial === "denied" ? "denied" : "accepted",
						artifact: ack
							? "Queued"
							: trial === "withdraw"
								? "Leave at 16:30"
								: "Leave at 13:30",
					},
					spent: 4,
					held: 0,
					peerSpent: 1,
				});
				if (trial === "late") {
					expect(r.times.finished).toBeLessThan(r.times.observed);
					expect(r.progress).toBeNull();
				} else {
					expect(r.times.observed).toBeLessThan(r.times.released);
					expect(r.progress?.activity).toBe("compute-started");
				}
			}, 30000);
		}
	},
);
