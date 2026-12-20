import { expect, test } from "bun:test";
import { runBusyLate } from "./busy-reply";

for (const [mode, settled, observations] of [
	["stale-first", true, ["stale", "exact"]],
	["exact-first", true, ["exact", "stale"]],
	["double-exact", true, ["exact", "exact"]],
	["mismatch-only", false, ["operation", "stale"]],
	["missing-only", false, ["missing", "missing"]],
	["missing-exact", true, ["missing", "exact"]],
	["changed-revision", false, ["stale", "exact"]],
] as const)
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`coalesced direct receipts: ${mode}`,
		async () => {
			const result = await runBusyLate(mode);
			expect(result).toMatchObject({
				responsive: true,
				worker: "uncertain",
				spent: 4,
				held: 1,
				receipt: { outcome: "accepted" },
			});
			expect(result.history).toHaveLength(1);
			const [row] = result.history;
			const id = result.receipt.operation_id;
			expect(row).toMatchObject({
				operation: id,
				observations,
				claimed: [`receipt/${id}/1`, `receipt/${id}/2`],
				revision: mode === "changed-revision" ? 2 : 1,
				worker: settled ? "complete" : "uncertain",
				settlements: settled ? 1 : 0,
				spent: 4,
				held: settled ? 0 : 1,
				peerSpent: 1,
			});
			expect(result.times.observed).toBeLessThan(result.times.released);
			expect(result.times.finished).toBeLessThan(row.signaled);
		},
		40000,
	);
