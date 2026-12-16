import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { Billing, type Resource } from "../billing";
import {
	type Access,
	type Conversation,
	ReplayStore,
	type Trace,
	Usage,
} from "./index";

const socket = process.env.MIRLA_TEST_SOCKET;
describe.skipIf(!socket)("PA-11/12 disposable PostgreSQL", () => {
	if (socket && !socket.startsWith("/"))
		throw new Error("Expected local socket directory");
	const name = `usage_${crypto.randomUUID().replaceAll("-", "")}`;
	const connection = {
		path: socket,
		username: "synthetic",
		database: name,
		port: 5432,
	};
	let admin: SQL, db: SQL, ledger: Billing, usage: Usage;
	let created = false;
	beforeAll(async () => {
		admin = new SQL({ ...connection, database: "postgres" });
		db = new SQL(connection);
		await admin`CREATE DATABASE ${admin(name)}`.simple();
		created = true;
		await db.file(`${import.meta.dir}/../billing/migrations/002_billing.sql`);
		await db.file(`${import.meta.dir}/migrations/006_observability.sql`);
		ledger = new Billing(db);
		usage = new Usage(db);
	});
	afterAll(async () => {
		await db.close();
		if (created) await admin`DROP DATABASE ${admin(name)}`.simple();
		await admin.close();
	});
	const principal = {
		personId: "person",
		workspaceId: "workspace",
		goalId: "goal",
		grantRevision: "1",
	};
	const trace: Trace = {
		workerId: "worker",
		slice: "family",
		triggerId: "event",
		permissionId: "grant",
		modelVersion: "m1",
		toolVersion: "t1",
		skillVersion: "s1",
		artifactVersion: "a1",
		delivery: "none",
		source: "provider",
		evidenceId: "proof",
		deadlineMs: Date.now() + 600000,
	};
	async function reserve(
		operationId: string,
		resource: Resource = "providerMicros",
		goalId = operationId,
	) {
		const p = { ...principal, goalId };
		await ledger.setLimit("person", p.personId, resource, 1000);
		await ledger.setLimit("workspace", p.workspaceId, resource, 1000);
		await ledger.reserve(p, { resource, operationId, maximum: 10 });
		return p;
	}
	test("A7 A31 A32 retried provider operation keeps one hold until reconciliation", async () => {
		const id = "retry",
			resource = "providerMicros";
		const p = await reserve(id);
		expect((await usage.report(p))[0].trace).toBeNull();
		await Promise.all([usage.attach(p, id, trace), usage.attach(p, id, trace)]);
		await expect(
			usage.attach({ ...p, grantRevision: "2" }, id, trace),
		).rejects.toThrow();
		await expect(
			usage.attach(p, id, { ...trace, workerId: "replacement" }),
		).rejects.toThrow();
		expect(
			await Promise.all([ledger.start(p, id), ledger.start(p, id)]).then((v) =>
				v.sort(),
			),
		).toEqual([false, true]);
		await ledger.settle(p, id, { resource, actual: null });
		const rows = await usage.report(p, { workerId: "worker", slice: "family" });
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			held: 10,
			unknown: true,
			spent: null,
			maximum: 10,
		});
		expect(rows[0].remainingMs).toBeGreaterThan(0);
		expect(await usage.report(p, { workerId: "other" })).toHaveLength(0);
		await ledger.reconcile(p, id, { resource, actual: 3 });
		await ledger.settle(p, id, { resource, actual: 3 });
		const reconciled = await usage.report(p);
		expect(reconciled).toHaveLength(1);
		expect(reconciled[0]).toMatchObject({
			held: 0,
			unknown: false,
			spent: 3,
			released: 7,
		});
	});

	test("A32 two workers share runtime, denied renewal leaves evidence inspectable", async () => {
		const p = {
			...principal,
			personId: "limited",
			workspaceId: "limited",
			goalId: "timed",
		};
		const resource = "runtimeMs";
		await ledger.setLimit("person", p.personId, resource, 20);
		await ledger.setLimit("workspace", p.workspaceId, resource, 20);
		await Promise.all(
			["easy", "hard"].map(async (workerId) => {
				await ledger.reserve(p, {
					operationId: workerId,
					resource,
					maximum: 10,
				});
				await usage.attach(p, workerId, {
					...trace,
					workerId,
					evidenceId: workerId,
					source: "tool",
				});
				await ledger.start(p, workerId);
			}),
		);
		await ledger.settle(p, "easy", { resource, actual: 2 });
		await expect(
			ledger.reserve(p, { operationId: "renewal", resource, maximum: 9 }),
		).rejects.toThrow("Budget unavailable");
		const [easy, hard] = await usage.report(p);
		expect(easy.released).toBe(8);
		expect(hard.held).toBe(10);
		expect(hard.trace?.evidenceId).toBe("hard");
	});

	test("A18 malformed context cannot be recorded as omitted measurements", async () => {
		const id = "context-shape";
		const p = await reserve(id, "tokens");
		for (const context of [
			false,
			0,
			"",
			null,
			[],
			{},
			{ uncached: 0, read: 0, written: -1 },
		]) {
			await expect(
				usage.attach(p, id, { ...trace, context } as unknown as Trace),
			).rejects.toThrow("Invalid trace measurement");
			expect((await usage.report(p))[0].trace).toBeNull();
		}
		await usage.attach(p, id, trace);
		expect((await usage.report(p))[0].trace?.context).toBeNull();
	});
	test("A18 A39 compare slices with equal occupancy, different billing and missing evidence", async () => {
		for (const [index, id] of ["cold", "warm"].entries()) {
			const p = await reserve(id, "tokens", "pair");
			await usage.attach(p, id, {
				...trace,
				source: "cache",
				slice: id,
				deadlineMs: 1,
				modelVersion: index ? "m2" : "m1",
				toolVersion: index ? "t2" : "t1",
				evidenceId: index ? null : "proof",
				context: { uncached: 2, read: index ? 8 : 0, written: index ? 0 : 8 },
			});
			await ledger.start(p, id);
			await ledger.settle(p, id, {
				resource: "tokens",
				actual: index ? 2 : 10,
			});
		}
		const p = { ...principal, goalId: "pair" };
		const pair = await usage.report(p);
		expect(
			pair.map((r) => [
				r.trace?.context?.occupied,
				r.spent,
				r.trace?.modelVersion,
				r.trace?.toolVersion,
				r.remainingMs,
			]),
		).toEqual([
			[10, 10, "m1", "t1", 0],
			[10, 2, "m2", "t2", 0],
		]);
		expect(
			(await usage.report(p, { slice: "warm" }))[0].trace?.evidenceId,
		).toBeNull();
	});

	const key = crypto.getRandomValues(new Uint8Array(32));
	const allowed = async (a: Access) => a.actorId === "evaluator";
	const canary = "private-synthetic-canary";
	const conversation: Conversation = [
		{ role: "inbound", body: canary },
		{ role: "tool", body: "fixture" },
		{ role: "outbound", body: "answer" },
	];
	async function fixture(id: string, source: "trigger" | "tool") {
		const p = await reserve(
			id,
			source === "trigger" ? "runtimeMs" : "toolCalls",
		);
		const event = { ...trace, source, body: canary };
		await usage.attach(p, id, event);
		const access: Access = {
			...p,
			actorId: "evaluator",
			operationId: id,
			purpose: "evaluation",
		};
		return {
			access,
			store: new ReplayStore(db, key, allowed, true),
			expires: Date.now() + 60000,
		};
	}
	test("A9 capture binds consent to the submitted messages", async () => {
		const { access, store, expires } = await fixture("snapshot", "trigger");
		const submitted = structuredClone(conversation);
		const pending = store.capture(access, submitted, expires, true);
		submitted[0].body = "later edit";
		submitted.push({ role: "tool", body: "unapproved" });
		await pending;
		expect(await store.replay(access)).toEqual(conversation);
	});
	test("A9 malformed messages cannot be captured", async () => {
		const { access, store, expires } = await fixture("invalid", "trigger");
		for (const message of [
			{ role: "other", body: "text" },
			{ role: "tool", body: { secret: canary } },
		]) {
			await expect(
				store.capture(access, [message] as Conversation, expires, true),
			).rejects.toThrow("Replay unavailable");
		}
		await expect(store.replay(access)).rejects.toThrow("Replay unavailable");
	});
	test("A9 explicit consent, scoped evaluator, protected export, audits and permanent deletion", async () => {
		const { access, store, expires } = await fixture("conversation", "trigger");
		const disabled = new ReplayStore(db, key, allowed);
		await expect(
			disabled.capture(access, conversation, expires, true),
		).rejects.toThrow();
		await expect(
			store.capture(access, conversation, expires),
		).rejects.toThrow();
		await store.capture(access, conversation, expires, true);
		const denied = { ...access, actorId: "reader" };
		await expect(store.replay(denied)).rejects.toThrow();
		await expect(store.export(denied)).rejects.toThrow();
		await expect(store.delete(denied)).rejects.toThrow();
		await expect(
			store.replay({ ...access, goalId: "other" }),
		).rejects.toThrow();
		await expect(
			store.replay({
				...access,
				purpose: "unsupported-purpose-canary",
			} as unknown as Access),
		).rejects.toThrow();
		expect(await store.replay(access)).toEqual(conversation);
		expect(JSON.parse(await store.export(access))).toEqual(conversation);
		const audit =
			await db`SELECT * FROM protected_replay.audit WHERE operation_id='conversation' ORDER BY sequence`;
		expect(audit[7]).toMatchObject({
			purpose: "invalid_purpose",
			allowed: false,
		});
		expect(audit[3]).toMatchObject({ purpose: "evaluation", allowed: false });
		expect(JSON.stringify(audit)).not.toContain("unsupported-purpose-canary");
		expect(audit.map((r: { allowed: boolean }) => r.allowed)).toEqual([
			false,
			false,
			true,
			false,
			false,
			false,
			false,
			false,
			true,
			true,
		]);
		const [raw] =
			await db`SELECT ciphertext FROM protected_replay.records WHERE operation_id='conversation'`;
		expect(Buffer.from(raw.ciphertext).includes(canary)).toBe(false);
		expect(
			JSON.stringify([
				audit,
				await usage.report(access),
				await db`SELECT * FROM usage_traces`,
			]),
		).not.toContain(canary);
		await store.delete(access);
		await expect(store.replay(access)).rejects.toThrow();
		await expect(
			store.capture(access, conversation, expires, true),
		).rejects.toThrow();
		expect(
			(
				await db`SELECT ciphertext FROM protected_replay.records WHERE operation_id='conversation'`
			)[0].ciphertext,
		).toBeNull();
	});

	test("A9 a wrong key cannot decrypt a live record", async () => {
		const { access, store, expires } = await fixture("tool", "tool");
		await store.capture(access, conversation, expires, true);
		const wrong = new ReplayStore(db, new Uint8Array(32), allowed);
		await expect(wrong.replay(access)).rejects.toThrow();
		expect(await store.replay(access)).toEqual(conversation);
		await store.delete(access);
	});

	test("A9 the original deadline blocks replay and export before the retention sweep", async () => {
		const { access, store } = await fixture("retention", "tool");
		const expires = Date.now() + 1000;
		await store.capture(access, conversation, expires, true);
		expect(await store.replay(access)).toEqual(conversation);
		// Wait on the database clock without modifying authenticated metadata.
		await db`SELECT pg_sleep(greatest(0, ${expires}::bigint / 1000.0 - extract(epoch FROM clock_timestamp())) + 0.01)`;
		await expect(store.replay(access)).rejects.toThrow("Replay unavailable");
		await expect(store.export(access)).rejects.toThrow("Replay unavailable");
		expect(await store.purgeExpired()).toBe(1);
		expect(await store.purgeExpired()).toBe(0);
	});
});
