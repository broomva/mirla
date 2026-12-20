import { expect, test } from "bun:test";
import { runBusyReply } from "./busy-reply";

for (const trial of ["exact", "missing", "late", "ack"] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`direct reply exit during peer work: ${trial}`,
		async () => {
			const result = await runBusyReply(
				trial === "ack" ? "exact" : trial,
				trial === "ack" ? `${import.meta.dir}/responsive-ack.ts` : undefined,
				trial === "missing" ? 17 : 14,
			);
			expect(result).toMatchObject({
				receipt: {
					outcome: "accepted",
					artifact:
						trial === "ack"
							? "Queued"
							: trial === "missing"
								? "Leave at 16:30"
								: "Leave at 13:30",
				},
				meaningful: trial !== "ack",
				order: trial !== "late",
				responsive: trial === "exact" || trial === "missing",
				worker: trial === "missing" ? "uncertain" : "complete",
				spent: 4,
				peerSpent: 1,
				held: trial === "missing" ? 1 : 0,
			});
			const t = result.times;
			expect(t.observed).toBeLessThan(t.recoveryStarted);
			expect(t.recoveryStarted).toBeLessThan(t.recovered);
			if (trial === "late") expect(t.finished).toBeLessThan(t.exited);
			else expect(t.recovered).toBeLessThan(t.released);
		},
		35000,
	);
}
