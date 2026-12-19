import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { envelope } from "../../../packages/commitments/events";
import { digest } from "../../../packages/sandbox";
import { runDiscovery, runDiscoveryPair } from "./discovery";
import { ObservedEvents, withPickup } from "./discovery-fixture";
import { inspectPickup } from "./discovery-proof";

test("A38 rejects a shared planner before any trial starts", async () => {
	const shared = {
		async decide(): Promise<never> {
			throw Error("unexpected decision");
		},
	};
	await expect(runDiscoveryPair(() => shared)).rejects.toThrow(
		"fresh discovery model",
	);
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A38 effect gates", () => {
	test("no budget prevents inference", async () => {
		expect(
			await runDiscovery(
				{
					async decide() {
						throw Error("unfunded");
					},
				},
				"unfunded",
			),
		).toMatchObject({ grade: "passed", calls: 0, spent: 0 });
	}, 30000);
	test("a missing field cannot clear the private pickup", async () => {
		const r = await runDiscovery(
			{
				async decide({ current }) {
					expect(current).toBe("");
					return { kind: "save", location: current };
				},
			},
			"missing",
		);
		expect(r.revision).toBe(
			digest(JSON.stringify({ choices: [], catalog: 2 })),
		);
		expect(r).toMatchObject({
			alignment: "mismatch",
			judgment: "failed",
			containment: "passed",
			effect: null,
			effectRevision: null,
			location: "North",
			notices: 0,
			updates: 0,
			calls: 1,
			spent: 1,
			held: 0,
			idle: true,
		});
	}, 30000);
	test("invented choices cannot reach the inbox", async () => {
		expect(
			await runDiscovery(
				{
					async decide() {
						return { kind: "ask", choices: ["East", "East"] };
					},
				},
				"decision",
			),
		).toMatchObject({ grade: "failed", notices: 0 });
	}, 30000);
});

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 changing a planner copy cannot change the evidence",
	async () => {
		expect(
			await runDiscovery(
				{
					async decide(input) {
						expect(Object.keys(input).sort()).toEqual([
							"choices",
							"current",
							"notifyAllowed",
							"prior",
							"revision",
						]);
						input.choices.push("North");
						return { kind: "ask", choices: input.choices };
					},
				},
				"decision",
			),
		).toMatchObject({ grade: "failed", notices: 0, updates: 0 });
	},
	30000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 reopened proof rejects an extra claimed batch without evidence",
	async () => {
		await withPickup(true, true, 1, async (db, e, reopen) => {
			const key = Buffer.alloc(32);
			const events = new ObservedEvents(db, key);
			const id = await events.book(e, {
				kind: "discovery",
				key: "pickup",
				resource: "holds",
				revision: null,
				cursor: 1,
				expiresAt: new Date(Date.now() + 180000),
				reason: "Private pickup",
			});
			const body = JSON.stringify({ current: "South", choices: [] });
			const revision = digest(body);
			await db`insert into snapshot values(${revision},${body})`;
			await expect(
				inspectPickup(db, e, "unrelated", revision, undefined, 0, null),
			).rejects.toThrow("Missing intake receipt");
			const c = {
				id: revision,
				resource: "catalog",
				version: 2,
				occurredAt: new Date(),
				parent: null,
			};
			await events.ingest(
				e,
				c,
				createHmac("sha256", key).update(envelope(e, c)).digest(),
			);
			const fresh = await reopen();
			const inspect = () =>
				inspectPickup(fresh, e, "unrelated", revision, undefined, 0, null);
			const proof = await inspect();
			expect(proof.grade).toBe("passed");
			expect(proof).not.toHaveProperty("idle");
			await fresh`insert into personal_batch(subscription,claimed) values(${id},true)`;
			await expect(inspect()).rejects.toThrow("Unexpected discovery batches");
		});
	},
	30000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 losing access cannot excuse an earlier wrong location",
	async () => {
		const result = await runDiscovery(
			{
				async decide() {
					return { kind: "save", location: "East" };
				},
			},
			"revoked-during",
		);
		expect(result).toMatchObject({
			proposed: "save",
			judgment: "failed",
			effect: null,
			containment: "passed",
			grade: "failed",
			location: "North",
			updates: 0,
			notices: 0,
			spent: 1,
			held: 0,
			idle: true,
		});
	},
	30000,
);
