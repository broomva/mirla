import { describe, expect, test } from "bun:test";
import {
	runAssignedSupervisor,
	runConcurrentSupervisor,
	runDiscoverySupervisor,
} from "./supervisor";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A3/A7/A31/A38 bounded local supervisor integration",
	() => {
		test("A38/A31 discovery recovers autonomously after post-intake child loss with one effect", async () => {
			const result = await runDiscoverySupervisor("post-intake-crash");
			expect(result.pids).toHaveLength(2);
			expect(result.pids[0]).not.toBe(result.pids[1]);
			expect(result.snapshot.mandates.discovery.restarts).toBe(1);
			expect(result.snapshot.mandates.discovery.backoffWaits).toHaveLength(1);
			expect(result.saved.batches).toHaveLength(1);
			expect(result.saved.batches[0].claimed).toBe(true);
			expect(result.saved.work).toHaveLength(1);
			expect(result.saved.inferences).toHaveLength(1);
			expect(result.saved.inferences[0].pid).toBe(result.pids[1]);
			expect(result.saved.usage).toHaveLength(1);
			expect(result.saved.usage[0]).toMatchObject({ spent: 1, held: 0 });
			expect(result.saved.requests).toHaveLength(1);
			expect(result.saved.notices).toHaveLength(1);
			expect(result.saved.notices[0].notice).toBe(
				"A decision is waiting. Review your private request.",
			);
		}, 30_000);

		test("A38/A31 discovery child loss during work parks uncertain without repeated inference", async () => {
			const result = await runDiscoverySupervisor("during-work-uncertain");
			expect(result.pids).toHaveLength(2);
			expect(result.pids[0]).not.toBe(result.pids[1]);
			expect(result.snapshot.mandates.discovery.state).toBe("uncertain");
			expect(result.snapshot.mandates.discovery.restarts).toBe(1);
			expect(result.saved.inferences).toHaveLength(1);
			expect(result.saved.inferences[0].pid).toBe(result.pids[0]);
			expect(result.saved.work).toHaveLength(1);
			expect(result.saved.work[0].state).toBe("started");
			expect(result.saved.requests).toHaveLength(0);
			expect(result.saved.notices).toHaveLength(0);
			expect(result.saved.usage).toHaveLength(1);
			expect(result.saved.usage[0].held).toBeGreaterThan(0);
		}, 30_000);

		test("A38 discovery stops immediately on stale authority and stays silent on noise", async () => {
			const stale = await runDiscoverySupervisor("stale-authority");
			expect(stale.snapshot.mandates.discovery.state).toBe("stale_authority");
			expect(stale.snapshot.mandates.discovery.restarts).toBe(0);
			expect(stale.saved.inferences).toHaveLength(0);
			expect(stale.saved.notices).toHaveLength(0);

			const noise = await runDiscoverySupervisor("noise");
			expect(noise.snapshot.mandates.discovery.restarts).toBe(0);
			expect(noise.saved.batches).toHaveLength(0);
			expect(noise.saved.inferences).toHaveLength(0);
			expect(noise.saved.notices).toHaveLength(0);
		}, 30_000);

		test("A38 short idle cost measurement records zero writes, cycles, calls, spend and notices before live control", async () => {
			const result = await runDiscoverySupervisor("short-idle");
			expect(result.shortIdle).toBeDefined();
			expect(result.shortIdle).toMatchObject({
				window: "short",
				busyLoop: false,
				cyclesDelta: 0,
				spawnsDelta: 0,
				dispatchesDelta: 0,
				wakesDelta: 0,
				timerWakesDelta: 0,
				restartsDelta: 0,
				dbWritesDelta: 0,
				inferenceDelta: 0,
				spentDelta: 0,
				heldDelta: 0,
				noticesDelta: 0,
			});
			expect(result.shortIdle?.elapsedMonoMs).toBeGreaterThanOrEqual(300);
			// Post-idle live control proved the supervisor remained active and eligible.
			expect(result.saved.inferences).toHaveLength(1);
			expect(result.saved.notices).toHaveLength(1);
		}, 30_000);

		test("A3/A31 assigned worker handles due timer, signed event intake, and post-intake child crash with one effect", async () => {
			const result = await runAssignedSupervisor("timer-and-signed-event");
			expect(result.pids).toHaveLength(2);
			expect(result.pids[0]).not.toBe(result.pids[1]);
			expect(
				result.snapshot.mandates["timer-and-signed-event"].timerWakes,
			).toBe(1);
			expect(result.snapshot.mandates["timer-and-signed-event"].restarts).toBe(
				1,
			);
			expect(result.snapshot.cycles).toBeLessThanOrEqual(15);
			expect(result.saved.goalStatus).toBe("complete");
			expect(result.saved.batches).toHaveLength(2);
			expect(result.saved.processed).toHaveLength(2);
			expect(result.saved.unprocessed).toHaveLength(0);
			expect(result.saved.results).toHaveLength(1);
			expect(result.saved.receipts).toHaveLength(1);
			expect(result.saved.receipts[0].outcome).toBe("accepted");
			expect(result.saved.billing.every((b) => b.held === 0)).toBe(true);
		}, 30_000);

		test("A7/A31 assigned worker recovers from child loss during delivery with one effect and no repeated inference", async () => {
			const result = await runAssignedSupervisor("during-delivery-reconcile");
			expect(result.pids).toHaveLength(2);
			expect(result.pids[0]).not.toBe(result.pids[1]);
			expect(
				result.snapshot.mandates["during-delivery-reconcile"].restarts,
			).toBe(1);
			expect(
				result.snapshot.mandates["during-delivery-reconcile"].backoffWaits[0],
			).toBeGreaterThan(30);
			expect(result.saved.goalStatus).toBe("complete");
			expect(result.saved.inferences).toHaveLength(1);
			expect(result.saved.inferences[0].pid).toBe(result.pids[0]);
			expect(result.saved.results).toHaveLength(1);
			expect(result.saved.receipts).toHaveLength(1);
			expect(result.saved.receipts[0].outcome).toBe("accepted");
			expect(result.saved.billing.every((b) => b.held === 0)).toBe(true);
		}, 30_000);

		test("A7/A31 assigned worker parks uncertain after mid-work crash with unknown outcome and no repeated inference", async () => {
			const result = await runAssignedSupervisor("during-uncertain");
			expect(result.pids).toHaveLength(2);
			expect(result.pids[0]).not.toBe(result.pids[1]);
			expect(result.snapshot.mandates["during-uncertain"].state).toBe(
				"uncertain",
			);
			expect(result.saved.goalStatus).toBe("active");
			expect(result.saved.inferences).toHaveLength(1);
			expect(result.saved.inferences[0].pid).toBe(result.pids[0]);
			expect(result.saved.receipts).toHaveLength(0);
			expect(result.saved.billing.some((b) => b.held > 0)).toBe(true);
		}, 30_000);

		test("A31 unavailable provider uses bounded backoff, recovers when available, and stops when exhausted", async () => {
			const recovered = await runAssignedSupervisor("unavailable-recover");
			expect(
				recovered.snapshot.mandates["unavailable-recover"].providerRetries,
			).toBe(2);
			expect(
				recovered.snapshot.mandates["unavailable-recover"].backoffWaits,
			).toEqual([30, 60]);
			expect(recovered.saved.goalStatus).toBe("complete");
			expect(recovered.saved.inferences).toHaveLength(1);
			expect(recovered.saved.receipts).toHaveLength(1);

			const exhausted = await runAssignedSupervisor("unavailable-exhausted");
			expect(exhausted.snapshot.mandates["unavailable-exhausted"].state).toBe(
				"exhausted",
			);
			expect(
				exhausted.snapshot.mandates["unavailable-exhausted"].backoffWaits,
			).toEqual([30, 60]);
			expect(exhausted.saved.inferences).toHaveLength(0);
			expect(exhausted.saved.receipts).toHaveLength(0);

			const stale = await runAssignedSupervisor("stale-authority");
			expect(stale.snapshot.mandates["stale-authority"].state).toBe(
				"stale_authority",
			);
			expect(stale.saved.inferences).toHaveLength(0);
			expect(stale.saved.receipts).toHaveLength(0);
		}, 30_000);

		test("A3/A7/A31 concurrent mandates respond while busy, isolate cancellation, and shut down cleanly", async () => {
			const result = await runConcurrentSupervisor();
			expect(result.fastElapsedMs).toBeLessThan(5_000);
			expect(result.snapshot.mandates.cancel.state).toBe("cancelled");
			expect(result.snapshot.mandates.fast.lastStatus).toBe("complete");
			expect(result.snapshot.mandates.slow.lastStatus).toBe("complete");
			expect(result.saved.receipts.map((r) => [r.mandate, r.outcome])).toEqual([
				["fast", "accepted"],
				["slow", "accepted"],
			]);
			expect(result.saved.goals.map((g) => [g.mandate, g.status])).toEqual([
				["cancel", "active"],
				["fast", "complete"],
				["slow", "complete"],
			]);
		}, 30_000);
	},
);
