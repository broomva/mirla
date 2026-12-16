import {
	afterAll,
	beforeAll,
	describe,
	expect,
	setSystemTime,
	test,
} from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { SQL } from "bun";
import { Billing } from "../../packages/billing";
import { Events, envelope } from "../../packages/commitments/events";
import { Goals } from "../../packages/commitments/goals";
import type { Execution } from "../../packages/identity";
import type { Context, Decision, EveTool, Turn } from "../../packages/runtime";
import { createWorker } from "./index";
import { joined } from "./tools";

const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !socket.startsWith("/")) throw Error("Local socket required");
const database = `worker_${crypto.randomUUID().replaceAll("-", "")}`;
const options = { path: socket, database, username: "synthetic", port: 5432 };
let db: SQL, admin: SQL;
const key = randomBytes(32);
const signal = new AbortController().signal;
const wait: Decision = { kind: "yield", question: "Await evidence" };
function call(name: string, input: object): Decision {
	return { kind: "call", name, input: JSON.stringify(input) };
}
const create = {
	action: "create",
	key: "first",
	expiresAt: "2032-05-01T00:00:00Z",
};
const due = "2032-03-06T12:00:00Z";
const watch = call("watch_resource", {
	...create,
	resource: "folder",
	cursor: 0,
	reason: "Check folder",
	at: due,
});

async function fixture(
	limit = 60,
	person = "owner",
	expiry = (_scope: Execution) => new Date("2099-01-01"),
	initiative = true,
) {
	const goal = crypto.randomUUID();
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,expires_at) values(${person},'space',${goal},true,${initiative},'2099-01-01')`;
	await db`insert into identity_source(person_id,workspace_id,goal_id,source_id) values(${person},'space',${goal},'files')`;
	const [direct, source]: Execution[] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
 select a.person_id,a.workspace_id,a.goal_id,case when n=2 then s.source_id end,concat_ws('/',a.revision,case when n=2 then s.revision end),a.person_id from identity_authority a join identity_source s using(person_id,workspace_id,goal_id) cross join generate_series(1,2) n where a.goal_id=${goal} order by n returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	const goals = new Goals(db);
	const task = await goals.create(
		direct,
		{
			outcome: "Maintain draft",
			success: "Verified",
			stop: "Withdrawn",
			inputs: {},
			audience: "owner",
			capabilities: [
				"compute",
				...(initiative ? ["initiative"] : []),
				"watch_resource",
				"schedule_followup",
				"create_routine",
				"shell",
				"publish",
			],
		},
		new Date("2032-06-01"),
		"tokens",
		limit,
	);
	let now = new Date("2032-03-05T12:00:00Z");
	const clock = () => now;
	const events = new Events(db, () => key, clock);
	const decisions: Decision[] = [],
		contexts: Context[] = [],
		starts: Turn[] = [];
	const counts = { shell: 0, outbound: 0 };
	let during: (() => Promise<void>) | undefined;
	function restart(
		client = db,
		files: Execution | null = source,
		readClock = clock,
	) {
		return createWorker(
			{
				db: client,
				key: () => key,
				clock: readClock,
				leaseMs: 60000,
				start(turn) {
					starts.push(turn);
					return {
						profile: "local",
						identity: {
							async recheck(scope) {
								if (scope.sourceId) {
									const [active] =
										await db`select from identity_source where goal_id=${goal} and source_id=${scope.sourceId} and active`;
									if (!active) return null;
								}
								return {
									work: true,
									initiative,
									notify: false,
									paused: false,
									state: "active",
									role: "owner",
									expiresAt: expiry(scope),
								};
							},
						},
						model: {
							profile: "local",
							levels: new Map([
								["default", 1],
								["deep", 20],
							]),
							async *stream(c, d) {
								await d.guard();
								contexts.push(c);
								const hook = during;
								during = undefined;
								await hook?.();
								yield "private";
								return { actual: 1, decision: decisions.shift() ?? wait };
							},
						},
						policy: async () => "allow",
						lookup: async () => null,
						tools: new Map<string, () => EveTool>([
							[
								"publish",
								() => ({
									maximum: 1,
									async run(_, dispatch) {
										await dispatch.guard();
										await goals.publish(
											direct,
											turn.claim.lease,
											"draft",
											null,
											dispatch.id,
										);
										return { actual: 1, evidence: dispatch.id };
									},
								}),
							],
							[
								"shell",
								() => {
									counts.shell++;
									throw Error("Unexpected shell");
								},
							],
						]),
						delivery: {
							maximum: 1,
							async run() {
								counts.outbound++;
								throw Error("Unexpected delivery");
							},
						},
					};
				},
			},
			direct,
			files,
		);
	}
	function send(version: number, parent: string | null = null) {
		const c = {
			id: `change-${version}`,
			resource: "folder",
			occurredAt: new Date("2032-03-05T12:30:00Z"),
			version,
			parent,
		};
		return restart().receive(
			c,
			createHmac("sha256", key).update(envelope(source, c)).digest(),
		);
	}
	return {
		direct,
		source,
		goals,
		task,
		events,
		starts,
		counts,
		contexts,
		decisions,
		restart,
		send,
		at(value: string) {
			now = new Date(value);
		},
		during(fn: () => Promise<void>) {
			during = fn;
		},
		async request(...steps: Decision[]) {
			decisions.push(...steps);
			return restart().dispatch(signal, "request");
		},
		async wake() {
			return restart().dispatch(signal);
		},
		async steer(...steps: Decision[]) {
			await goals.wake(direct, task, 1, crypto.randomUUID());
			return this.request(...steps);
		},
	};
}

describe.skipIf(!socket)("Personal commitment worker", () => {
	beforeAll(async () => {
		admin = new SQL({ ...options, database: "postgres" });
		await admin`create database ${admin(database)}`.simple();
		db = new SQL(options);
		for (const path of [
			"identity/migrations/001_identity.sql",
			"billing/migrations/002_billing.sql",
			"commitments/goals/migrations/005_goals.sql",
			"commitments/events/migrations/007_events.sql",
			"commitments/goals/migrations/008_event_order.sql",
		])
			await db.file(`${import.meta.dir}/../../packages/${path}`);
		await db.file(`${import.meta.dir}/migrations/012_worker.sql`);
		const billing = new Billing(db);
		await db`insert into identity_workspace(workspace_id,work,initiative) values('space',true,true)`;
		await billing.setLimit("workspace", "space", "tokens", 1000);
		for (const p of ["owner", "other"]) {
			await db`insert into "user"(id,name,email,"emailVerified") values(${p},${p},${`${p}@example.test`},true)`;
			await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values(${p},'2099-01-01',${p},now(),${p})`;
			await db`insert into identity_person(person_id,work,initiative) values(${p},true,true)`;
			await db`insert into identity_member(person_id,workspace_id,role) values(${p},'space','owner')`;
			await billing.setLimit("person", p, "tokens", 1000);
		}
	});
	afterAll(async () => {
		await db.close();
		await admin`drop database ${admin(database)}`.simple();
		await admin.close();
	});

	for (const [label, fields] of [
		["embedded NUL", { resource: "folder\u0000name" }],
		["unpaired surrogate", { key: "bad\ud800" }],
		["oversized cursor", { cursor: 2_147_483_648 }],
	] as const)
		test(`A23 ${label} yields input feedback before retry`, async () => {
			const f = await fixture();
			const bad = call("watch_resource", {
				...create,
				resource: "folder",
				cursor: 0,
				reason: "Check folder",
				at: due,
				...fields,
			});
			expect((await f.request(bad, watch)).status).toBe("waiting");
			expect(f.contexts[1]?.evidence[0]).toContain(
				"Invalid or inactive commitment",
			);
			expect(await f.events.list(f.source)).toMatchObject([
				{ resource: "folder" },
			]);
		});
	test("A43 file sources must match the assigned agent and revision", async () => {
		const f = await fixture();
		const binding = { agentId: crypto.randomUUID(), agentRevision: "1" };
		Object.assign(f.direct, binding);
		const files = { ...f.source, ...binding };
		expect(() => f.restart(db, files)).not.toThrow();
		for (const other of [
			f.source,
			{ ...files, agentId: crypto.randomUUID() },
			{ ...files, agentRevision: "2" },
		]) {
			expect(() => f.restart(db, other)).toThrow("Invalid worker scope");
		}
		expect(f.starts).toHaveLength(0);
	});

	test("A4 invalid calendar dates never roll into a later commitment", async () => {
		const f = await fixture();
		const once = {
			...create,
			reason: "Check calendar",
			at: "2032-03-06T07:00:00-05:00",
		};
		await f.request(
			call("schedule_followup", {
				...once,
				key: "bad-at",
				expiresAt: "2032-05-15T00:00:00Z",
				at: "2032-04-31T12:00:00Z",
			}),
			call("schedule_followup", {
				...once,
				key: "bad-expiry",
				expiresAt: "2032-04-31T12:00:00Z",
			}),
			call("schedule_followup", once),
		);
		expect(await f.restart().next()).toMatchObject([
			{ at: new Date(due), reason: once.reason },
		]);
		expect(
			f.contexts
				.at(-1)
				?.evidence.filter((v) => v.includes("Invalid or inactive commitment")),
		).toHaveLength(2);
	});

	for (const required of ["read committed", "repeatable read"])
		test(`A31 joined snapshots require ${required} in the outer transaction`, async () => {
			const level = `ISOLATION LEVEL ${required.toUpperCase()}`;
			const mismatch =
				required === "read committed"
					? "ISOLATION LEVEL REPEATABLE READ"
					: "ISOLATION LEVEL READ COMMITTED";
			const probe = (tx: import("bun").TransactionSQL) =>
				joined(tx).begin(
					level,
					async (inner) =>
						(await inner`show transaction_isolation`)[0].transaction_isolation,
				);
			await expect(db.begin(mismatch, probe)).rejects.toThrow("isolation");
			expect(await db.begin(level, probe)).toBe(required);
		});

	for (const change of [true, false])
		test(`A3 restart, deadline, change=${change}`, async () => {
			const f = await fixture();
			expect((await f.request(watch)).status).toBe("waiting");
			expect(await f.restart().next()).toMatchObject([
				{ at: new Date(due), reason: "Check folder" },
			]);
			f.at(due);
			// Race durable intake before granting execution capacity.
			await Promise.all([
				f.restart().dispatch(signal, "defer"),
				change ? f.send(1) : null,
			]);
			f.decisions.push(call("publish", {}));
			const results = await Promise.all([f.wake(), f.wake()]);
			expect(results.map((r) => r.status).sort()).toEqual(["idle", "waiting"]);
			expect(f.starts[1].claim.reason).toBe("Check folder");
			const [batch] = f.starts[1].claim.events;
			const evidence = await f.events.evidence(f.source, batch);
			expect(evidence.changes.length).toBe(change ? 1 : 0);
			if (!change) expect(evidence.at).toEqual(new Date(due));
			if (change) await f.send(1);
			expect((await f.wake()).status).toBe("idle");
			expect(f.contexts).toHaveLength(4);
			expect(f.contexts[2].recent).toContain(
				JSON.stringify({ wake: "Check folder" }),
			);
			const snapshot = await f.goals.inspect(f.direct);
			expect(snapshot.artifacts).toHaveLength(1);
			expect(snapshot.remaining).toBe(55);
		});
	for (const source of [true, false])
		test(`A3 worker clock fences expired grants before inference, source=${source}`, async () => {
			const f = await fixture(
				60,
				"owner",
				(scope) =>
					new Date(
						Boolean(scope.sourceId) === source
							? "2032-03-05T12:00:00Z"
							: "2099-01-01",
					),
			);
			expect((await f.request(watch)).status).toBe("denied");
			expect(f.contexts).toHaveLength(0);
			expect(await f.restart().next()).toEqual([]);
			expect((await f.goals.inspect(f.direct)).remaining).toBe(60);
		});
	for (const source of [true, false])
		test(`A3 expiry after dispatch rolls back subscription and receipt, source=${source}`, async () => {
			const cutoff = "2032-03-05T12:01:00Z";
			const f = await fixture(
				60,
				"owner",
				(scope) =>
					new Date(Boolean(scope.sourceId) === source ? cutoff : "2099-01-01"),
			);
			// Advance after the final adapter guard as the booking transaction opens.
			let advanced = false;
			const client = new Proxy(db, {
				get(target, key) {
					if (key !== "begin") return Reflect.get(target, key, target);
					return new Proxy(target.begin, {
						apply(begin, _, args) {
							if (args[0] === "ISOLATION LEVEL REPEATABLE READ") {
								advanced = true;
								f.at(cutoff);
							}
							return Reflect.apply(begin, target, args);
						},
					});
				},
			});
			f.decisions.push(watch);
			await f.restart(client).dispatch(signal, "request");
			expect(advanced).toBeTrue();
			expect(await f.events.list(f.source)).toHaveLength(0);
			expect(
				await db`select from worker_receipt r join commitment_effect e using(operation_id) where e.task=${f.task}`,
			).toHaveLength(0);
		});
	test("A23 pending changes require initiative only for autonomous turns", async () => {
		const f = await fixture(60, "owner", undefined, false);
		expect((await f.request(watch)).status).toBe("waiting");
		await f.send(1);
		expect((await f.wake()).status).toBe("denied");
		expect((await f.restart(db, null).dispatch(signal, "request")).status).toBe(
			"denied",
		);
		expect(f.starts).toHaveLength(1);
		expect((await f.request()).status).toBe("waiting");
		expect(f.starts[1].trigger).toBe("request");
		expect(f.starts[1].claim.events).toHaveLength(1);
		expect((await f.wake()).status).toBe("idle");
	});
	test("A3 reassessment leaves expired subscriptions and unobserved events untouched", async () => {
		const f = await fixture();
		await f.request(watch);
		await f.send(1);
		const snapshot = () =>
			db`select s.cursor,s.next_at,ev.event_id,ev.processed from personal_commitment s join commitment_event ev on ev.task=s.task where s.task=${f.task}`;
		const before = await snapshot();
		expect(before).toHaveLength(1);
		f.at("2032-06-01");
		expect((await f.wake()).status).toBe("reassess");
		expect(await snapshot()).toEqual(before);
	});
	test("A3 the process clock can stop admission before a due sweep", async () => {
		const f = await fixture();
		await f.request(watch);
		f.at(due);
		try {
			setSystemTime(new Date("2032-06-01"));
			expect((await f.wake()).status).toBe("reassess");
		} finally {
			setSystemTime();
		}
		expect(f.starts).toHaveLength(1);
		expect((await f.restart().next())[0].at).toEqual(new Date(due));
		expect(
			await db`select from commitment_event where task=${f.task}`,
		).toHaveLength(0);
	});
	test("A3 deadline crossed during admission rolls back the sweep and claim", async () => {
		const f = await fixture();
		await f.request(watch);
		let reads = 0;
		// Admission and both sweeps see a due watch. The final check sees expiry.
		const w = f.restart(
			db,
			f.source,
			() => new Date(++reads <= 3 ? due : "2032-06-01"),
		);
		expect((await w.dispatch(signal)).status).toBe("reassess");
		expect(f.starts).toHaveLength(1);
		expect((await f.restart().next())[0].at).toEqual(new Date(due));
		expect(
			await db`select from commitment_event where task=${f.task}`,
		).toHaveLength(0);
		f.at(due);
		expect((await f.wake()).status).toBe("waiting");
	});
	test("A4 invalid weekly zones give feedback and allow a corrected booking", async () => {
		const f = await fixture();
		const weekly = { zone: "Unknown/Zone", isoDay: 1, time: "09:00" };
		await f.request(
			...[weekly, { ...weekly, zone: "UTC" }].map((w) =>
				call("create_routine", { ...create, weekly: w, reason: "Digest" }),
			),
		);
		expect(f.contexts.at(-1)?.evidence[0]).toContain(
			"Invalid or inactive commitment",
		);
		expect(await f.restart().next()).toHaveLength(1);
	});
	for (const source of [false, true])
		test(`A45 a shortened root session stops effort changes, source=${source}`, async () => {
			const f = await fixture();
			const id = crypto.randomUUID();
			const scope = source ? f.source : f.direct;
			await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values(${id},'2099-01-01',${id},now(),${scope.personId})`;
			await db`update identity_execution set session_id=${id} where execution_id=${scope.executionId}`;
			const cutoff = "2032-03-05T12:01:00Z";
			f.during(async () => {
				await db`update "session" set "expiresAt"=${new Date(cutoff)} where id=${id}`;
				f.at(cutoff);
			});
			const result = await f.request({ kind: "effort", level: "default" });
			expect(f.contexts).toHaveLength(1);
			expect(result.status).toBe("denied");
			expect((await f.goals.inspect(f.direct)).remaining).toBe(59);
			expect((await f.request()).status).toBe("denied");
			expect(f.starts).toHaveLength(1);
		});
	for (const source of [false, true])
		test(`A45 idle admission checks both sessions without an active goal, source=${source}`, async () => {
			const f = await fixture();
			const scope = source ? f.source : f.direct;
			const id = crypto.randomUUID();
			const expiry = "2032-03-05T12:01:00Z";
			await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values(${id},${new Date(expiry)},${id},now(),${scope.personId})`;
			await db`update identity_execution set session_id=${id} where execution_id=${scope.executionId}`;
			await db`update commitment_goal set status='paused' where goal_id=${scope.goalId}`;
			expect((await f.wake()).status).toBe("idle");
			f.at(expiry);
			expect((await f.wake()).status).toBe("denied");
			expect(f.starts).toHaveLength(0);
		});
	test("A3 revoked source cannot start a pending change", async () => {
		const f = await fixture();
		await f.request(watch);
		await f.send(1);
		await db`update identity_source set active=false where goal_id=${f.direct.goalId}`;
		await expect(f.wake()).rejects.toThrow("Goal access denied");
		expect(f.starts).toHaveLength(1);
		expect((await f.goals.inspect(f.direct)).remaining).toBe(58);
	});
	test("A3 the goal deadline during inference blocks publication and requires reassessment", async () => {
		const f = await fixture();
		await f.request(watch);
		await f.send(1);
		f.decisions.push(call("publish", {}));
		f.during(async () => {
			f.at("2032-06-01T00:00:00Z");
		});
		const result = await f.wake();
		const state = await f.goals.inspect(f.direct);
		expect(state.artifacts).toHaveLength(0);
		expect(state.remaining).toBe(57);
		expect(result.status).toBe("reassess");
		expect((await f.wake()).status).toBe("reassess");
	});
	test("A3 source revocation during inference blocks the proposed publication", async () => {
		const f = await fixture();
		await f.request(watch);
		await f.send(1);
		f.decisions.push(call("publish", {}));
		f.during(async () => {
			await db`update identity_source set active=false where goal_id=${f.direct.goalId}`;
		});
		expect((await f.wake()).status).toBe("denied");
		const state = await f.goals.inspect(f.direct);
		expect(state.artifacts).toHaveLength(0);
		expect(state.remaining).toBe(57);
	});
	test("A31 deferral distinguishes a live lease from recoverable work", async () => {
		const f = await fixture();
		expect(await f.goals.claim(f.direct, f.task, 1, 60000)).not.toBeNull();
		const defer = () => f.restart().dispatch(signal, "defer");
		expect((await defer()).status).toBe("idle");
		await db`update commitment_task set lease_end=clock_timestamp()-interval '1 second' where id=${f.task}`;
		expect((await defer()).status).toBe("deferred");
		expect(f.starts).toHaveLength(0);
		expect((await f.wake()).status).toBe("waiting");
	});
	test("A31 a replacement lease recovers an observed change and fences the old writer", async () => {
		const f = await fixture();
		await f.request(watch);
		await f.send(1);
		const lost = await f.goals.claim(f.direct, f.task, 1, 60000);
		if (!lost) throw Error("Missing lease");
		expect((await f.wake()).status).toBe("idle");
		await db`update commitment_task set lease_end=clock_timestamp()-interval '1 second' where id=${f.task}`;
		expect((await f.wake()).status).toBe("waiting");
		expect(f.starts[1].claim.events).toEqual(lost.events);
		expect(f.contexts.at(-1)?.evidence).toEqual(f.contexts[1].evidence);
		await expect(
			f.goals.publish(f.direct, lost.lease, "draft", null, "stale"),
		).rejects.toThrow("Stale lease");
	});
	test("A31 restart between booking and settlement recovers the original receipt", async () => {
		const f = await fixture();
		await db
			.unsafe(`create function interrupt_booking() returns trigger language plpgsql as $$
 begin
 if exists(select from worker_receipt where operation_id=new.operation_id) then
 raise exception 'Synthetic settlement interruption';
 end if;
 return new;
 end $$;
 create trigger interrupt_booking before update on commitment_effect for each row execute function interrupt_booking();`)
			.simple();
		try {
			await expect(f.request(watch)).rejects.toThrow(
				"Synthetic settlement interruption",
			);
		} finally {
			await db`drop trigger interrupt_booking on commitment_effect`.simple();
		}
		const [booking] = await f.events.list(f.source);
		await db`update commitment_task set lease_end=clock_timestamp()-interval '1 second' where id=${f.task}`;
		expect((await f.wake()).status).toBe("waiting");
		expect(f.contexts.at(-1)?.evidence).toEqual([
			JSON.stringify({ id: booking.id }),
		]);
		expect(await f.events.list(f.source)).toHaveLength(1);
		const state = await f.goals.inspect(f.direct);
		expect(state.effects).toHaveLength(3);
		expect(state.remaining).toBe(58);
	});
	test("A10 two idle profiles never construct adapters", async () => {
		for (const person of ["owner", "other"]) {
			const f = await fixture(30, person);
			expect((await f.wake()).status).toBe("idle");
			expect(f.starts).toHaveLength(0);
			expect(f.contexts).toHaveLength(0);
			expect(f.counts).toEqual({ shell: 0, outbound: 0 });
		}
	});
	test("A23 authenticated gap recovery, replay, pressure and late evidence", async () => {
		const f = await fixture();
		await f.request(watch);
		await expect(
			f.restart().receive(
				{
					id: "bad",
					resource: "folder",
					version: 1,
					occurredAt: new Date(),
					parent: null,
				},
				new Uint8Array(),
			),
		).rejects.toThrow("signature");
		expect((await f.send(3)).gaps[0].missing).toBe(1);
		expect((await f.wake()).status).toBe("idle");
		await f.send(2);
		for (let i = 0; i < 100; i++) await f.send(1);
		expect((await f.restart().dispatch(signal, "defer")).status).toBe(
			"deferred",
		);
		expect((await f.events.list(f.source))[0].cursor).toBe(3);
		f.during(async () => {
			await f.send(4);
		});
		await f.wake();
		const [batch] = f.starts[1].claim.events;
		expect(
			(await f.events.evidence(f.source, batch)).changes.map((c) => c.version),
		).toEqual([1, 2, 3]);
		await f.wake();
		expect(
			(
				await f.events.evidence(f.source, f.starts[2].claim.events[0])
			).changes.map((c) => c.version),
		).toEqual([4]);
		await f.send(5, batch);
		expect((await f.wake()).status).toBe("idle");
		expect(f.starts).toHaveLength(3);
		expect((await f.events.list(f.source))[0].cursor).toBe(5);
	});
	test("A4 weekly digest survives DST, move, inspect, pause, resume and cancellation", async () => {
		const f = await fixture();
		const weekly = { zone: "America/New_York", isoDay: 1, time: "09:00" };
		const name = "create_routine";
		await f.request(
			call(name, { ...create, weekly, reason: "Weekly digest" }),
			call(name, { action: "inspect" }),
		);
		const [record] = JSON.parse(f.contexts.at(-1)?.evidence[1] ?? "[]");
		expect(record.next).toBe("2032-03-08T14:00:00.000Z");
		const id = record.id;
		await f.steer(
			call(name, { id, action: "edit", weekly: { ...weekly, time: "10:30" } }),
		);
		const next = async () => (await f.restart().next())[0]?.at?.toISOString();
		expect(await next()).toBe("2032-03-08T15:30:00.000Z");
		f.at("2032-03-08T15:30:00Z");
		expect((await f.wake()).status).toBe("waiting");
		expect(await next()).toBe("2032-03-15T14:30:00.000Z");
		await f.steer(call(name, { id, action: "pause" }));
		f.at("2032-03-16");
		expect((await f.wake()).status).toBe("idle");
		await f.steer(call(name, { id, action: "resume" }));
		expect(await next()).toBe("2032-03-22T14:30:00.000Z");
		await f.steer(call(name, { id, action: "cancel" }));
		f.at("2032-03-25");
		expect((await f.wake()).status).toBe("idle");
		expect((await f.events.list(f.direct))[0].state).toBe("cancelled");
	});
	test("A4/A32 one-off continuation preserves progress through denied effort and reassesses deadline", async () => {
		const f = await fixture(6);
		const check = call("schedule_followup", {
			...create,
			at: due,
			reason: "Check unfinished draft",
		});
		expect(
			(await f.request(check, { kind: "effort", level: "deep" })).status,
		).toBe("budget");
		expect((await f.goals.inspect(f.direct)).remaining).toBe(4);
		f.at(due);
		expect((await f.wake()).status).toBe("waiting");
		expect(f.contexts.at(-1)?.recent).toContain("Denied effort: deep");
		expect(f.contexts.at(-1)?.evidence).toEqual(f.contexts[1].evidence);
		expect((await f.wake()).status).toBe("idle");
		f.at("2032-06-01");
		expect((await f.wake()).status).toBe("reassess");
		expect(f.starts).toHaveLength(2);
	});
});
