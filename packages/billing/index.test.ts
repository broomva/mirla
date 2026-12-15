import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { Billing, type Principal, type Resource } from "./index";

const socket = process.env.MIRLA_TEST_SOCKET;
describe.skipIf(!socket)("PA-11 disposable PostgreSQL", () => {
	if (socket && !socket.startsWith("/"))
		throw new Error("Expected a local socket directory");
	const name = `billing_${crypto.randomUUID().replaceAll("-", "")}`;
	const connection = {
		path: socket,
		username: "synthetic",
		database: name,
		port: 5432,
	};
	let admin: SQL;
	let db: SQL;
	let other: SQL;
	let a: Billing;
	let b: Billing;
	let created = false;
	beforeAll(async () => {
		admin = new SQL({ ...connection, database: "postgres" });
		db = new SQL(connection);
		other = new SQL(connection);
		a = new Billing(db);
		b = new Billing(other);
		await admin`CREATE DATABASE ${admin(name)}`.simple();
		created = true;
		await db.file(`${import.meta.dir}/migrations/002_billing.sql`);
	});
	afterAll(async () => {
		await Promise.all([db.close(), other.close()]);
		if (created) await admin`DROP DATABASE ${admin(name)}`.simple();
		await admin.close();
	});

	function scope(key: string): Principal {
		return {
			personId: `person ${key}`,
			workspaceId: `space ${key}`,
			goalId: `goal/${key}`,
			grantRevision: "revision-a",
		};
	}
	async function fund(
		p: Principal,
		limit: number,
		resource: Resource = "tokens",
	) {
		await a.setLimit("person", p.personId, resource, limit);
		await a.setLimit("workspace", p.workspaceId, resource, limit);
	}
	function request(
		operationId: string,
		maximum = 1,
		resource: Resource = "tokens",
	) {
		return { operationId, maximum, resource };
	}
	for (const kind of ["person", "workspace"] as const) {
		test(`A7 only one worker gets the last ${kind} unit`, async () => {
			const p = scope(kind);
			const q = {
				...scope(`${kind}2`),
				[kind === "person" ? "personId" : "workspaceId"]:
					kind === "person" ? p.personId : p.workspaceId,
			};
			await fund(p, 1);
			await fund(q, 1);
			const race = await Promise.allSettled([
				a.reserve(p, request(kind)),
				b.reserve(q, request(`${kind}2`)),
			]);
			expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
			expect(race.find((r) => r.status === "rejected")?.reason.message).toBe(
				"Budget unavailable",
			);
			expect(
				(await b.inspect(q)).balances.find((v) => v.kind === kind),
			).toMatchObject({ reserved: 1, spent: 0, available: 0 });
		});
	}

	test("A7 duplicate workers reserve and dispatch once at the safe integer boundary", async () => {
		const p = scope("duplicate");
		const resource = "providerMicros";
		const maximum = Number.MAX_SAFE_INTEGER;
		await fund(p, maximum, resource);
		const r = request("same", maximum, resource);
		const reservations = await Promise.all([a.reserve(p, r), b.reserve(p, r)]);
		expect(reservations[0]).toEqual(reservations[1]);
		expect(reservations[0].held).toBe(maximum);
		const starts = await Promise.all([a.start(p, "same"), b.start(p, "same")]);
		expect(starts.sort()).toEqual([false, true]);
		const usage = { resource, actual: maximum - 1 };
		expect(await a.settle(p, "same", usage)).toEqual(
			await b.settle(p, "same", usage),
		);
		expect((await b.inspect(p)).balances[0].available).toBe(1);
	});

	test("A7 process loss, replay and concurrent reconciliation", async () => {
		const p = scope("crash");
		const resource = "externalMicros";
		await fund(p, 10, resource);
		const r = request("charge", 8, resource);
		const worker = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
 import {SQL} from "bun";
 import {Billing} from "./index.ts";
 const ledger=new Billing(new SQL(${JSON.stringify(connection)}));
 const p=${JSON.stringify(p)};
 await ledger.reserve(p,${JSON.stringify(r)});
 if(await ledger.start(p,"charge")) process.exit(42);
 `,
			],
			{ cwd: import.meta.dir },
		);
		expect(await worker.exited).toBe(42);
		expect((await b.reserve(p, r)).state).toBe("started");
		expect(await b.start(p, "charge")).toBe(false);
		await expect(b.reserve(p, { ...r, maximum: 7 })).rejects.toThrow(
			"conflict",
		);
		await a.settle(p, "charge", { resource, actual: null });
		await b.settle(p, "charge", { resource, actual: null });
		const pending = await b.inspect(p);
		expect(pending.receipts).toHaveLength(1);
		expect(pending.receipts[0]).toMatchObject({
			state: "pending",
			held: 8,
			spent: null,
		});
		for (const balance of pending.balances)
			expect(balance).toMatchObject({ reserved: 8, spent: 0, available: 2 });
		await expect(a.reserve(p, request("extra", 3, resource))).rejects.toThrow(
			"Budget",
		);
		const actual = { resource, actual: 3 };
		const results = await Promise.all([
			a.reconcile(p, "charge", actual),
			b.reconcile(p, "charge", actual),
		]);
		expect(results[0]).toEqual(results[1]);
		const final = await a.inspect(p);
		expect(final.receipts).toHaveLength(1);
		expect(final.receipts[0]).toMatchObject({
			maximum: 8,
			spent: 3,
			held: 0,
			released: 5,
		});
		for (const balance of final.balances)
			expect(balance).toMatchObject({ reserved: 0, spent: 3, available: 7 });
	});

	test("A21 children compete inside one parent allocation", async () => {
		const p = scope("shares");
		await fund(p, 20);
		await a.reserve(p, { ...request("parent", 7), pool: true });
		expect(await a.start(p, "parent")).toBe(false);
		const child = { ...request("child", 6), parentId: "parent" };
		await a.reserve(p, child);
		const race = await Promise.allSettled([
			a.reserve(p, { ...child, operationId: "left", maximum: 1 }),
			b.reserve(p, { ...child, operationId: "right", maximum: 1 }),
		]);
		expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		expect(race.find((r) => r.status === "rejected")?.reason.message).toBe(
			"Parent share unavailable",
		);
		expect((await a.inspect(p)).balances[0].reserved).toBe(7);
		await a.start(p, "child");
		await a.settle(p, "child", { resource: "tokens", actual: 2 });
		expect((await b.inspect(p)).balances[0]).toMatchObject({
			spent: 2,
			reserved: 5,
			available: 13,
		});
		await b.closePool(p, "parent");
		expect(
			(await a.inspect(p)).receipts.find((r) => r.operationId === "parent"),
		).toMatchObject({ released: 4, held: 0, allocated: 3 });
		expect((await a.inspect(p)).balances[0]).toMatchObject({
			spent: 2,
			reserved: 1,
			available: 17,
		});
	});

	test("A26 cancellation releases unused capacity and retains uncertain work", async () => {
		const p = scope("cancel");
		await fund(p, 5);
		await a.reserve(p, request("running", 3));
		await a.reserve(p, request("queued", 2));
		await a.start(p, "running");
		await expect(b.reserve(p, request("over"))).rejects.toThrow("Budget");
		expect((await b.inspect(p)).balances[0].available).toBe(0);
		await b.cancel(p);
		await a.cancel(p);
		const state = await a.inspect(p);
		expect(state.cancelled).toBe(true);
		expect(state.receipts.map((r) => r.state)).toEqual([
			"cancelled",
			"pending",
		]);
		expect(state.balances[0]).toMatchObject({ reserved: 3, available: 2 });
		await a.reconcile(p, "running", { resource: "tokens", actual: 1 });
		await fund(p, 10);
		await expect(b.start(p, "queued")).rejects.toThrow("cancelled");
		await expect(
			a.reserve({ ...p, grantRevision: "b" }, request("late")),
		).rejects.toThrow("cancelled");
		await b.reserve({ ...p, goalId: "independent" }, request("fresh", 9));
	});

	test("A7 invalid usage freezes both accounts across resources until reconciled", async () => {
		const p = scope("invalid");
		await fund(p, 10);
		await fund(p, 10, "runtimeMs");
		await a.reserve(p, request("meter", 3));
		await a.reserve(p, request("waiting", 1, "runtimeMs"));
		await a.start(p, "meter");
		for (const usage of [
			null,
			{},
			{ resource: "runtimeMs", actual: 1 },
			...[-1, 4, 0.5, NaN, Infinity, "2"].map((actual) => ({
				resource: "tokens",
				actual,
			})),
		]) {
			await expect(a.settle(p, "meter", usage)).rejects.toThrow(
				"reconciliation",
			);
			expect((await b.inspect(p)).blocked).toBe(true);
			await expect(b.start(p, "waiting")).rejects.toThrow("reconciliation");
			for (const q of [
				{ ...p, personId: "another" },
				{ ...p, workspaceId: "another" },
			])
				await expect(b.reserve(q, request("blocked"))).rejects.toThrow(
					"reconciliation",
				);
		}
		await b.reconcile(p, "meter", { resource: "tokens", actual: 2 });
		expect(await a.start(p, "waiting")).toBe(true);
		await a.settle(p, "waiting", { resource: "runtimeMs", actual: 0 });
		await expect(
			b.settle(p, "meter", { resource: "tokens", actual: 1 }),
		).rejects.toThrow("reconciliation");
		await a.cancel(p);
		expect((await b.inspect(p)).blocked).toBe(true);
		await a.reconcile(p, "meter", { resource: "tokens", actual: 2 });
		expect((await b.inspect(p)).blocked).toBe(false);
	});

	test("A26: oversized identifiers cannot create uncancellable reservations", async () => {
		const p = scope("wide");
		await fund(p, 1);
		const wide = {
			...p,
			goalId: Buffer.from(
				crypto.getRandomValues(new Uint8Array(7680)),
			).toString("base64"),
		};
		for (const goalId of [wide.goalId, "é".repeat(385)]) {
			await expect(
				a.reserve({ ...p, goalId }, request("oversized")),
			).rejects.toThrow("identifier");
		}
		const boundary = {
			...p,
			personId: "p".repeat(768),
			workspaceId: "w".repeat(768),
			goalId: "é".repeat(384),
		};
		await fund(boundary, 1);
		await a.reserve(boundary, request("boundary"));
		await a.cancel(boundary);
		const result = await a.inspect(boundary);
		expect(result.cancelled).toBe(true);
		expect(result.balances.map((row) => row.available)).toEqual([1, 1]);
	});

	test("missing ceilings, unbounded requests and scope mismatches fail closed", async () => {
		const p = scope("limits");
		await a.setLimit("person", p.personId, "tokens", 10);
		await expect(b.reserve(p, request("missing"))).rejects.toThrow("Budget");
		await fund(p, 10);
		for (const n of [0, -1, Infinity, NaN, 1.25, Number.MAX_SAFE_INTEGER + 1])
			await expect(b.reserve(p, request("invalid", n))).rejects.toThrow(
				"Invalid",
			);
		for (const key of Object.keys(p))
			await expect(a.inspect({ ...p, [key]: "" })).rejects.toThrow(
				"identifier",
			);
		await expect(a.inspect({ ...p, goalId: "\uD800" })).rejects.toThrow(
			"identifier",
		);
		await a.reserve(p, request("private", 5));
		await expect(a.setLimit("person", p.personId, "tokens", 4)).rejects.toThrow(
			"commitments",
		);
		expect(await b.start({ ...p, goalId: "other" }, "private")).toBe(false);
		await expect(
			b.start({ ...p, grantRevision: "new" }, "private"),
		).rejects.toThrow("Grant");
		expect(
			(await b.inspect({ ...p, workspaceId: "other" })).receipts,
		).toHaveLength(0);
	});
});
