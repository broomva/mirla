import { expect, test } from "bun:test";
import { runHistoricalReply } from "./busy-reply";

for (const mode of [
	"exact",
	"missing",
	"wrong-operation",
	"wrong-revision",
	"wrong-evidence",
	"revoked",
	"invalid-execution",
] as const)
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`historical direct receipt: ${mode}`,
		async () => {
			const r = await runHistoricalReply(mode);
			expect(r.responsive).toBe(true);
			expect(r.history[0]).toMatchObject({
				revision: 2,
				worker: "uncertain",
				spent: 4,
				held: 1,
				settlements: 0,
			});
			expect(r.reconciliation).toMatchObject({
				revision: 2,
				operation: r.receipt.operation_id,
				status: "active",
				state: "waiting",
				spent: 4,
				held: mode === "exact" ? 0 : 1,
				settlements: mode === "exact" ? 1 : 0,
				peerSpent: 1,
			});
		},
		40000,
	);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"historical settlement does not upgrade a queue acknowledgement",
	async () => {
		const r = await runHistoricalReply(
			"exact",
			`${import.meta.dir}/responsive-ack.ts`,
			17,
		);
		expect(r.responsive).toBe(false);
		expect(r.reconciliation).toMatchObject({ held: 0, settlements: 1 });
	},
	40000,
);
