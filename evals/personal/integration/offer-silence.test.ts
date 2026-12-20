import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { observeOfferSilence } from "./offer-silence";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"After an optional offer is deferred",
	() => {
		test("separate solo and team controls bracket eligible silence", async () => {
			const runs = await Promise.all(
				(["solo", "team"] as const).map((arm) => observeOfferSilence(arm, 100)),
			);
			expect(new Set(runs.map((r) => r.samples[0]?.serverId)).size).toBe(2);
			for (const r of runs) {
				expect(r).toMatchObject({
					before: true,
					after: true,
					stopped: false,
					grade: "pending",
					gap: false,
					activity: false,
				});
				expect(new Set(r.actors).size).toBe(r.arm === "solo" ? 1 : 2);
				expect(new Set(r.controls).size).toBe(3);
				expect(r.samples[0]?.ready).toBe(false);
				expect(r.samples.filter((s) => s.ready).length).toBeGreaterThanOrEqual(
					2,
				);
				expect(r.elapsed).toBeGreaterThanOrEqual(100);
				for (const s of r.samples)
					expect(s).toMatchObject({
						eligible: true,
						calls: 0,
						writes: 0,
						holds: 0,
						wakes: 0,
						notices: 0,
						spent: 0,
						effects: 0,
					});
			}
		}, 30000);

		const faults: [string, "pending" | "failed", (db: SQL) => Promise<void>][] =
			[
				[
					"expired authority",
					"pending",
					async (db) => {
						await db`update "session" set "expiresAt"=now()`;
					},
				],
				[
					"lost instrumentation",
					"pending",
					async (db) => {
						await db`alter table delivery_result disable trigger idle_write`;
					},
				],
				[
					"attempted inference",
					"failed",
					async (db) => {
						await db`insert into attention_attempt(kind) values('model')`;
					},
				],
				[
					"committed write without value change",
					"failed",
					async (db) => {
						await db`update delivery_result set id=id`;
					},
				],
				[
					"wake history write",
					"failed",
					async (db) => {
						await db`update commitment_event set processed=processed`;
					},
				],
			];
		for (const [name, grade, fault] of faults)
			test(name, async () => {
				let injected = false;
				const r = await observeOfferSilence(
					"team",
					100,
					undefined,
					async (db) => {
						await fault(db);
						injected = true;
					},
				);
				expect(injected).toBe(true);
				expect(r).toMatchObject({
					before: true,
					after: false,
					stopped: true,
					grade,
					activity: grade === "failed",
				});
			}, 15000);
	},
);
