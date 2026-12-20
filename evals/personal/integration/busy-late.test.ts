import { expect, test } from "bun:test";

import { runBusyLate } from "./busy-reply";

for (const mode of [
	"exact",
	"missing",
	"wrong-operation",
	"wrong-version",
	"corrected",
] as const)
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`late direct proof: ${mode}`,
		async () => {
			const result = await runBusyLate(mode);
			expect(result).toMatchObject({
				worker: "uncertain",
				held: 1,
				spent: 4,
				responsive: true,
				receipt: { outcome: "accepted" },
			});
			expect(result.history.length).toBe(mode === "corrected" ? 2 : 1);
			for (const [index, row] of result.history.entries()) {
				const settled = mode === "exact" || index === 1;
				expect(row).toMatchObject({
					operation: result.receipt.operation_id,
					worker: settled ? "complete" : "uncertain",
					spent: 4,
					held: settled ? 0 : 1,
					settlements: settled ? 1 : 0,
					peerSpent: 1,
				});
				expect(result.times.observed).toBeLessThan(
					result.times.recoveryStarted,
				);
				expect(result.times.recovered).toBeLessThan(result.times.released);
				expect(result.times.finished).toBeLessThan(row.signaled);
				expect(row.signaled).toBeLessThan(row.observed);
			}
		},
		40000,
	);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"settlement cannot credit a queue acknowledgement",
	async () => {
		const result = await runBusyLate(
			"exact",
			`${import.meta.dir}/responsive-ack.ts`,
			17,
		);
		expect(result).toMatchObject({
			responsive: false,
			meaningful: false,
			order: true,
			worker: "uncertain",
			receipt: { artifact: "Queued" },
		});
		expect(result.history[0]).toMatchObject({
			worker: "complete",
			settlements: 1,
			spent: 4,
			held: 0,
		});
	},
	40000,
);
