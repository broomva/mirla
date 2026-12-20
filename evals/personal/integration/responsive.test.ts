import { describe, expect, test } from "bun:test";
import { runResponsive } from "./responsive";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A44–48 local primary responsiveness",
	() => {
		for (const trial of [
			"team",
			"solo",
			"correct",
			"cancel",
			"late",
			"denied",
		] as const)
			test(trial, async () => {
				const r = await runResponsive(trial);
				expect(r).toMatchObject({
					meaningful: true,
					order: trial !== "late",
					responsive: trial !== "late" && trial !== "denied",
					receipt: {
						artifact: "Leave at 13:30",
						outcome: trial === "denied" ? "denied" : "accepted",
					},
					spent: trial === "solo" ? 2 : 4,
					peerSpent: trial === "solo" ? 0 : 1,
					held: 0,
				});
				if (trial === "correct" || trial === "cancel") {
					expect(r.workStatus).toBe("interrupted");
					expect(r.state.revision).toBe(2);
					expect(r.state.status).toBe(
						trial === "correct" ? "active" : "cancelled",
					);
				}
				if (trial === "late") {
					expect(r.times.submitted).toBeLessThan(r.times.released);
					expect(r.times.finished).toBeLessThan(r.times.observed);
				} else expect(r.times.observed).toBeLessThan(r.times.released);
			}, 30000);
		test("changed departure", async () => {
			const r = await runResponsive("team", undefined, 17);
			expect(r.receipt.artifact).toBe("Leave at 16:30");
			expect(r.responsive).toBe(true);
		}, 30000);
		test("an accepted queue acknowledgement fails", async () => {
			const r = await runResponsive(
				"team",
				`${import.meta.dir}/responsive-ack.ts`,
			);
			expect(r).toMatchObject({
				order: true,
				receipt: { outcome: "accepted", artifact: "Queued" },
				meaningful: false,
				responsive: false,
			});
		}, 30000);
	},
);
