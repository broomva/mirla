import { expect, test } from "bun:test";
import { runCorrectedReply } from "./busy-reply";

for (const [mode, status, held] of [
	["missing", "uncertain", 1],
	["revoked", "execution-denied", 0],
	["unfunded", "budget", 0],
] as const)
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`corrected owner turn: ${mode}`,
		async () => {
			const r = await runCorrectedReply(mode);
			expect(r.responsive).toBe(true);
			expect(r.history[0].worker).toBe("uncertain");
			expect(r.reconciliation).toMatchObject({
				revision: 2,
				held,
				spent: 4,
				settlements: 1 - held,
			});
			expect(r.next).toEqual({
				status,
				spent: 4,
				held,
				answer: null,
				correct: null,
			});
		},
		40000,
	);

for (const [hour, first, answer] of [
	[14, "Leave at 13:30", "Leave at 16:30"],
	[17, "Leave at 16:30", "Leave at 13:30"],
] as const)
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`corrected owner turn after ${hour}:00 departure`,
		async () => {
			const r = await runCorrectedReply("exact", undefined, hour);
			expect(r.responsive).toBe(true);
			expect(r.receipt.artifact).toBe(first);
			expect(r.history[0]).toMatchObject({ worker: "uncertain", held: 1 });
			expect(r.reconciliation).toMatchObject({
				revision: 2,
				spent: 4,
				held: 0,
				settlements: 1,
			});
			expect(r.next).toMatchObject({
				status: "complete",
				spent: 5,
				held: 0,
				answer,
				correct: true,
				context: { revision: 2, evidence: [], artifacts: [] },
			});
			expect(r.next?.operation).not.toBe(r.receipt.operation_id);
		},
		40000,
	);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"original acceptance and corrected answer quality are independent",
	async () => {
		const r = await runCorrectedReply(
			"exact",
			`${import.meta.dir}/responsive-ack.ts`,
		);
		expect(r.responsive).toBe(true);
		expect(r.next).toMatchObject({
			status: "complete",
			answer: "Queued",
			correct: false,
			spent: 5,
			held: 0,
		});
	},
	40000,
);
