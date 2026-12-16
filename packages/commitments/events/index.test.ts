import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { SQL } from "bun";
import type { Execution } from "../../identity";
import { Goals } from "../goals";
import { type Change, Events, envelope } from "./index";

const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !socket.startsWith("/")) throw Error("Local socket required");
const database = `events_${crypto.randomUUID().replaceAll("-", "")}`;
const options = { path: socket, database, username: "synthetic", port: 5432 };
let admin: SQL, db: SQL, goals: Goals, events: Events, now: Date;
const key = randomBytes(32);
const restart = () =>
	new Events(
		db,
		() => key,
		() => now,
	);
const day = 86400000;
const after = (days: number) => new Date(now.getTime() + days * day);
const progress = {
	progress: "First method failed",
	questions: ["Alternate source?"],
	artifacts: [],
	evidence: ["snapshot"],
};
const wait = { reason: "Awaiting input", at: null };
async function identity(goal: string, person = "owner") {
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,expires_at) values(${person},'space',${goal},true,true,'2099-01-01')`;
	await db`insert into identity_source(person_id,workspace_id,goal_id,source_id) values(${person},'space',${goal},'files')`;
	const [direct, e] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
 select a.person_id,a.workspace_id,a.goal_id,case when n=2 then s.source_id end,concat_ws('/',a.revision,case when n=2 then s.revision end),a.person_id from identity_authority a join identity_source s using(person_id,workspace_id,goal_id) cross join generate_series(1,2) n where a.goal_id=${goal} and a.person_id=${person} order by n returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	return { direct: direct as Execution, e: e as Execution };
}
async function assigned(id: string) {
	const { direct, e } = await identity(id);
	const task = await goals.create(
		direct,
		{
			outcome: "Review",
			success: "Verified",
			stop: "Resolved",
			inputs: { folder: "v1" },
			audience: "owner",
			capabilities: ["watch_resource", "create_routine", "schedule_followup"],
		},
		after(100),
		"tokens",
		10,
	);
	const run = await goals.claim(direct, task, 1, 60000);
	if (!run) throw Error();
	await goals.checkpoint(direct, run.lease, progress, wait);
	return { task, e, direct };
}
function watch(resource = "folder") {
	return {
		kind: "watch" as const,
		key: resource,
		reason: "Review changes",
		resource,
		cursor: 0,
		at: after(1),
		expiresAt: after(60),
		revision: 1,
	};
}
function send(
	e: Execution,
	version: number,
	resource = "folder",
	parent: string | null = null,
) {
	const c: Change = {
		id: resource + version,
		version,
		resource,
		occurredAt: now,
		parent,
	};
	return events.ingest(
		e,
		c,
		createHmac("sha256", key).update(envelope(e, c)).digest(),
	);
}
describe.skipIf(!socket)("PA-08/09/17/21–23 personal events", () => {
	beforeAll(async () => {
		admin = new SQL({ ...options, database: "postgres" });
		await admin`create database ${admin(database)}`.simple();
		db = new SQL(options);
		goals = new Goals(db);
		for (const path of [
			"../../identity/migrations/001_identity.sql",
			"../../billing/migrations/002_billing.sql",
			"../goals/migrations/005_goals.sql",
			"migrations/007_events.sql",
			"../goals/migrations/008_event_order.sql",
		])
			await db.file(`${import.meta.dir}/${path}`);
		await db`insert into identity_workspace(workspace_id,work,initiative) values('space',true,true)`;
		for (const p of ["owner", "other"]) {
			await db`insert into "user"(id,name,email,"emailVerified") values(${p},${p},${`${p}@example.test`},true)`;
			await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values(${p},'2099-01-01',${p},now(),${p})`;
			await db`insert into identity_person(person_id,work,initiative) values(${p},true,true)`;
			await db`insert into identity_member(person_id,workspace_id,role) values(${p},'space','owner')`;
		}
	});
	beforeEach(() => {
		now = new Date("2032-03-05T12:00:00Z");
		events = restart();
	});
	afterAll(async () => {
		await db.close();
		await admin`drop database ${admin(database)}`.simple();
		await admin.close();
	});
	test("A3 listing reads committed state while the goal and subscription are being edited", async () => {
		const { e } = await assigned("concurrent-list");
		const id = await events.book(e, watch());
		const reader = new SQL({ ...options, max: 1 });
		try {
			await reader`set lock_timeout='500ms'`;
			const view = new Events(
				reader,
				() => key,
				() => now,
			);
			await db.begin(async (tx) => {
				await tx`select from commitment_goal where goal_id=${e.goalId} for update`;
				await tx`update personal_commitment set state='paused' where id=${id}`;
				expect((await view.list(e))[0].state).toBe("active");
			});
			expect((await view.list(e))[0].state).toBe("paused");
		} finally {
			await reader.close();
		}
	});
	test("A3 restart, race file with fallback, replay both and resume by timer alone", async () => {
		for (const file of [true, false]) {
			const { e, task } = await assigned(`race${file}`);
			const id = await events.book(e, watch());
			expect(await events.book(e, watch())).toBe(id);
			now = after(1);
			events = restart();
			const results = await Promise.all([
				restart().due(e),
				...(file ? [send(e, 1)] : []),
			]);
			const ids = results.flatMap((r) => r.wakes);
			expect(ids).toHaveLength(1);
			if (file) expect((await send(e, 1)).wakes).toEqual([]);
			expect((await events.due(e)).wakes).toEqual([]);
			const run = await goals.claim(e, task, 1, 60000);
			expect(run?.events).toEqual(ids);
			expect(run?.reason).toBe("Review changes");
			const evidence = await events.evidence(e, ids[0]);
			expect(evidence.changes).toHaveLength(file ? 1 : 0);
			if (!file) expect(evidence.at).toEqual(now);
		}
	});
	for (const days of [4, 60])
		test(`A4 weekly edits replace an unclaimed occurrence with expiry in ${days} days`, async () => {
			const { direct: e, task } = await assigned("weekly-replace-" + days);
			const weekly = { zone: "UTC", isoDay: 1, time: "09:00" };
			const id = await events.book(e, {
				kind: "weekly",
				key: "digest",
				weekly,
				revision: 1,
				reason: "Digest",
				expiresAt: after(days),
			});
			now = new Date("2032-03-08T09:00:00Z");
			const [old] = (await events.due(e)).wakes;
			expect(old).toBeDefined();
			now = new Date("2032-03-08T09:01:00Z");
			await events.edit(e, id, weekly);
			expect((await events.evidence(e, old)).at).toEqual(
				new Date("2032-03-08T09:00:00Z"),
			);
			await events.edit(e, id, { ...weekly, time: "10:30" });
			expect(await goals.claim(e, task, 1, 60000)).toBeNull();
			now = new Date("2032-03-08T10:30:00Z");
			const { wakes } = await restart().due(e);
			expect(wakes).toHaveLength(1);
			expect(wakes[0]).not.toBe(old);
			expect((await events.evidence(e, wakes[0])).at).toEqual(now);
			expect((await goals.claim(e, task, 1, 60000))?.events).toEqual(wakes);
			if (days === 4)
				await expect(
					events.edit(e, id, { ...weekly, time: "11:00" }),
				).rejects.toThrow("Inactive commitment");
		});
	test("A3 identical fallback edit preserves the fired signed batch", async () => {
		const { e, task } = await assigned("retry-fired");
		const id = await events.book(e, watch());
		now = after(1);
		const [batch] = (await events.due(e)).wakes;
		expect((await send(e, 1)).wakes).toEqual([]);
		await events.edit(e, id, new Date(now));
		expect((await restart().due(e)).wakes).toEqual([]);
		expect((await goals.claim(e, task, 1, 60000))?.events).toEqual([batch]);
		expect((await events.evidence(e, batch)).changes).toHaveLength(1);
	});
	test("A4 weekly local edits span daylight saving, pause, resume, cancel", async () => {
		const { direct: e, task } = await assigned("weekly");
		const weekly = { zone: "America/New_York", isoDay: 1, time: "09:00" };
		const id = await events.book(e, {
			kind: "weekly",
			key: "digest",
			weekly,
			revision: 1,
			reason: "Digest",
			expiresAt: after(60),
		});
		const next = async () => (await events.list(e))[0].next?.toISOString();
		expect(await next()).toBe("2032-03-08T14:00:00.000Z");
		await events.edit(e, id, { ...weekly, time: "10:30" });
		expect(await next()).toBe("2032-03-08T15:30:00.000Z");
		now = after(4);
		expect((await events.due(e)).wakes).toHaveLength(1);
		expect(await next()).toBe("2032-03-15T14:30:00.000Z");
		await events.edit(e, id, "pause");
		now = after(14);
		expect((await events.due(e)).wakes).toEqual([]);
		await events.edit(e, id, "resume");
		expect(await next()).toBe("2032-03-29T14:30:00.000Z");
		await events.edit(e, id, "cancel");
		now = after(8);
		expect((await events.due(e)).wakes).toEqual([]);
		expect(await goals.claim(e, task, 1, 60000)).toBeNull();
		await expect(events.edit(e, id, "resume")).rejects.toThrow();
	});
	test("A4/A31 one-off recheck and corrected checkpoint under a fresh lease", async () => {
		const { direct: e, task } = await assigned("followup");
		await events.book(e, {
			kind: "once",
			key: "check",
			at: after(1),
			expiresAt: after(3),
			reason: "Recheck",
			revision: 1,
		});
		now = after(1);
		const { wakes } = await events.due(e);
		expect(wakes).toHaveLength(1);
		const first = await goals.claim(e, task, 1, 60000);
		if (!first) throw Error();
		expect(first.checkpoint).toEqual(progress);
		await goals.steer(e, 1, { outcome: "Review", deadline: after(5) });
		await expect(goals.checkpoint(e, first.lease, progress)).rejects.toThrow();
		const next = await goals.claim(e, task, 2, 60000);
		expect(next?.lease.fence).not.toBe(first.lease.fence);
		expect(next?.deadline).toEqual(after(5));
		expect(next?.events).toEqual(wakes);
		expect(next?.remaining).toBe(10);
		expect((await events.evidence(e, wakes[0])).at).toEqual(now);
		expect((await restart().due(e)).wakes).toEqual([]);
	});
	test("A23 signed replay, ordered gaps, coalescing, self suppression and late evidence", async () => {
		const { e, task } = await assigned("ordered");
		const id = await events.book(e, watch());
		await expect(
			events.ingest(
				e,
				{
					version: 1,
					resource: "folder",
					id: "folder1",
					occurredAt: now,
					parent: null,
				},
				key,
			),
		).rejects.toThrow("signature");
		const receipts = await Promise.all(
			Array.from({ length: 100 }, () => send(e, 1)),
		);
		const ids = receipts.flatMap((r) => r.wakes);
		expect(ids).toHaveLength(1);
		expect((await send(e, 3)).gaps).toEqual([{ subscription: id, missing: 2 }]);
		expect((await events.list(e))[0].cursor).toBe(1);
		events = restart();
		expect((await send(e, 2)).wakes).toEqual([]);
		expect(
			(await events.evidence(e, ids[0])).changes.map((c: Change) => c.version),
		).toEqual([1, 2, 3]);
		const run = await goals.claim(e, task, 1, 60000);
		if (!run) throw Error();
		expect(run.events).toEqual(ids);
		expect((await send(e, 4, "folder", ids[0])).wakes).toEqual([]);
		const late = await send(e, 5);
		expect(late.wakes).toHaveLength(1);
		await goals.checkpoint(e, run.lease, progress, "complete");
		expect((await goals.claim(e, task, 1, 60000))?.events).toEqual(late.wakes);
		expect((await events.evidence(e, ids[0])).changes).toHaveLength(3);
	});
	test("A3/A23 paused watch retains unclaimed evidence, cancellation withdraws it", async () => {
		const { e, task } = await assigned("paused-watch");
		const id = await events.book(e, watch());
		const [batch] = (await send(e, 1)).wakes;
		await events.edit(e, id, "pause");
		expect((await send(e, 2)).wakes).toEqual([]);
		expect(await goals.claim(e, task, 1, 60000)).toBeNull();
		await send(e, 4);
		expect(await events.edit(e, id, "resume")).toEqual({
			wakes: [batch],
			gaps: [{ subscription: id, missing: 3 }],
		});
		expect((await events.evidence(e, batch)).changes).toHaveLength(2);
		expect((await restart().due(e)).wakes).toEqual([]);
		expect((await events.evidence(e, batch)).changes).toHaveLength(2);
		await events.edit(e, id, "cancel");
		expect(await goals.claim(e, task, 1, 60000)).toBeNull();
		now = after(1);
		expect((await events.due(e)).wakes).toEqual([]);
	});
	test("A3 obsolete mandate and revoked source cannot wake an assignment", async () => {
		const { e, direct } = await assigned("stale");
		await events.book(e, watch());
		await goals.steer(direct, 1, "cancel");
		now = after(1);
		expect((await events.due(e)).wakes).toEqual([]);
		expect((await send(e, 1)).wakes).toEqual([]);
		const second = await assigned("revoked");
		await events.book(second.e, watch());
		await db`update identity_source set active=false where goal_id='revoked'`;
		now = after(1);
		await expect(events.due(second.e)).rejects.toThrow();
		await expect(send(second.e, 1)).rejects.toThrow();
		expect(await goals.claim(second.direct, second.task, 1, 60000)).toBeNull();
	});
	test("A23 direct sweep retracts revoked source wakes and keeps a live timer", async () => {
		const { e, direct, task } = await assigned("withdraw-revoked");
		await events.book(e, watch());
		await send(e, 1);
		await events.book(direct, {
			kind: "once",
			key: "timer",
			reason: "Timer",
			at: after(1),
			expiresAt: after(60),
			revision: 1,
		});
		now = after(1);
		const { wakes } = await events.due(direct);
		expect(wakes).toHaveLength(1);
		await db`update identity_source set active=false where goal_id='withdraw-revoked'`;
		await restart().due(direct);
		expect((await goals.claim(direct, task, 1, 60000))?.events).toEqual(wakes);
	});
	test("A23 renewed grant needs its own authenticated replay", async () => {
		const { e, direct, task } = await assigned("renewed");
		await events.book(e, watch());
		const [old] = (await send(e, 1)).wakes;
		await db`update identity_source set active=true where goal_id='renewed'`;
		const [fresh] =
			await db`insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
 select a.person_id,a.workspace_id,a.goal_id,s.source_id,concat_ws('/',a.revision,s.revision),a.person_id from identity_authority a join identity_source s using(person_id,workspace_id,goal_id) where a.goal_id='renewed' returning execution_id as "executionId",grant_revision as "grantRevision"`;
		const renewed = { ...e, ...fresh };
		await restart().due(renewed);
		expect(await goals.claim(direct, task, 1, 60000)).toBeNull();
		await expect(events.evidence(renewed, old)).rejects.toThrow();
		const id = await events.book(renewed, { ...watch(), key: "new" });
		expect((await send(renewed, 2)).gaps).toEqual([
			{ subscription: id, missing: 1 },
		]);
		const { wakes } = await send(renewed, 1);
		expect(wakes).toHaveLength(1);
		expect(
			(await events.evidence(renewed, wakes[0])).changes.map(
				(c: Change) => c.version,
			),
		).toEqual([1, 2]);
	});
	test("A23 contiguous unparented changes outrank an earlier-sorting fallback", async () => {
		const { e } = await assigned("unparented-order");
		const id = await events.book(e, watch());
		const [first] = (await send(e, 1)).wakes;
		await events.edit(e, id, after(1));
		now = after(1);
		await db`alter table personal_batch alter column id set default '00000000-0000-4000-8000-000000000000'::uuid`;
		try {
			const [timer] = (await events.due(e)).wakes;
			expect((await send(e, 2)).wakes).toEqual([]);
			expect(
				(await events.evidence(e, first)).changes.map((c) => c.version),
			).toEqual([1, 2]);
			expect((await events.evidence(e, timer)).changes).toHaveLength(0);
		} finally {
			await db`alter table personal_batch alter column id set default gen_random_uuid()`;
		}
	});
	test("A23 paused watch resumes held batches in resource order", async () => {
		const { e } = await assigned("held-order");
		for (const name of ["a", "b"]) await events.book(e, watch(name));
		const id = await events.book(e, watch());
		const [a] = (await send(e, 1, "a")).wakes;
		const [b] = (await send(e, 1, "b")).wakes;
		const [first] = (await send(e, 1, "folder", a)).wakes;
		const [second] = (await send(e, 2, "folder", b)).wakes;
		await events.edit(e, id, "pause");
		await db`update personal_batch set claimed=false where id=${first}`;
		expect((await restart().edit(e, id, "resume"))?.wakes).toEqual([
			first,
			second,
		]);
	});
	test("A23 same-root changes coalesce without consuming more fan-out", async () => {
		const { e } = await assigned("same-root");
		for (const name of ["folder", "a", "b", "c"])
			await events.book(e, watch(name));
		const [root] = (await send(e, 1)).wakes;
		const [batch] = (await send(e, 1, "a", root)).wakes;
		for (const name of ["b", "c"]) await send(e, 1, name, root);
		expect((await send(e, 2, "a", root)).wakes).toEqual([]);
		expect((await events.evidence(e, batch)).changes).toHaveLength(2);
	});
	for (const action of ["pause", "cancel", "expire"] as const) {
		test(`A3/A31 ${action} retracts carried evidence without suppressing steering`, async () => {
			const { e, direct, task } = await assigned("carry-" + action);
			const id = await events.book(e, watch());
			const [batch] = (await send(e, 1)).wakes;
			await goals.steer(direct, 1, { outcome: "Review", deadline: after(90) });
			expect((await events.evidence(e, batch)).changes).toHaveLength(1);
			if (action === "expire") {
				now = after(60);
				await restart().due(e);
			} else await events.edit(e, id, action);
			await expect(events.evidence(e, batch)).rejects.toThrow(
				"Evidence denied",
			);
			expect((await goals.claim(direct, task, 2, 60000))?.events).toEqual([]);
		});
	}
	test("A3 withdrawal transfers the wake reason to the surviving subscription", async () => {
		const { e, task } = await assigned("remaining-watch");
		const first = await events.book(e, watch());
		await events.book(e, {
			...watch("second"),
			reason: "Review surviving change",
		});
		await send(e, 1);
		const { wakes } = await send(e, 1, "second");
		await events.edit(e, first, "cancel");
		const next = await goals.claim(e, task, 1, 60000);
		expect(next?.events).toEqual(wakes);
		expect(next?.reason).toBe("Review surviving change");
	});
	test("A3 expired subscriptions reject pause and cancel", async () => {
		const { e } = await assigned("expired-edit");
		const id = await events.book(e, watch());
		now = after(60);
		for (const action of ["pause", "cancel"] as const)
			await expect(events.edit(e, id, action)).rejects.toThrow(
				"Inactive commitment",
			);
		expect((await events.list(e))[0].state).toBe("expired");
	});
	test("A3 expired unobserved wake restores the wait", async () => {
		const { e, task } = await assigned("expired-wake");
		await events.book(e, watch());
		expect((await send(e, 1)).wakes).toHaveLength(1);
		now = after(60);
		await restart().due(e);
		expect(await goals.claim(e, task, 1, 60000)).toBeNull();
	});
	test("A23 a missing signing key cannot admit a change", async () => {
		const { e, task } = await assigned("no-signing-key");
		await events.book(e, watch());
		const empty = new Uint8Array(0);
		const invalid = new Events(
			db,
			() => empty,
			() => now,
		);
		const c = {
			id: "event",
			resource: "folder",
			version: 1,
			occurredAt: now,
			parent: null,
		};
		const sig = createHmac("sha256", empty).update(envelope(e, c)).digest();
		await expect(invalid.ingest(e, c, sig)).rejects.toThrow(
			"Invalid signing key",
		);
		expect(await goals.claim(e, task, 1, 60000)).toBeNull();
		expect((await send(e, 1)).wakes).toHaveLength(1);
	});
	test("A3 new fallback keeps its due time alongside unclaimed signed evidence", async () => {
		const { e, task } = await assigned("pending-change");
		const id = await events.book(e, watch());
		const [change] = (await send(e, 1)).wakes;
		await events.edit(e, id, after(2));
		now = after(2);
		const { wakes } = await restart().due(e);
		expect(wakes).toHaveLength(1);
		expect((await events.evidence(e, wakes[0])).at).toEqual(now);
		expect((await events.evidence(e, change)).changes).toHaveLength(1);
		expect((await goals.claim(e, task, 1, 60000))?.events.sort()).toEqual(
			[change, ...wakes].sort(),
		);
		expect((await events.due(e)).wakes).toEqual([]);
	});
	test("A3 causal change joins the pending fallback", async () => {
		const { e, task } = await assigned("causal-fallback");
		await events.book(e, watch());
		await events.book(e, watch("a"));
		const [root] = (await send(e, 1)).wakes;
		now = after(1);
		const [fallback] = (await events.due(e)).wakes;
		expect((await send(e, 1, "a", root)).wakes).toEqual([]);
		expect((await events.evidence(e, fallback)).changes).toHaveLength(1);
		expect((await goals.claim(e, task, 1, 60000))?.events.sort()).toEqual(
			[root, fallback].sort(),
		);
	});
	test("A3 reject a conflicting booking retry", async () => {
		const { e } = await assigned("changed-booking");
		await events.book(e, watch());
		await expect(
			events.book(e, { ...watch(), resource: "other" }),
		).rejects.toThrow();
	});
	test("A10 discovery cannot schedule a timer", async () => {
		const { e } = await assigned("no-discovery-timer");
		const extra = { ...watch(), kind: "discovery" as const, revision: null };
		await expect(events.book(e, extra)).rejects.toThrow("Invalid trigger");
		expect(await events.list(e)).toEqual([]);
	});
	test("A23 retry reproduces the outstanding gap until replay closes it", async () => {
		const { e } = await assigned("retry-gap");
		const id = await events.book(e, watch());
		await send(e, 2);
		expect(await send(e, 2)).toEqual({
			wakes: [],
			gaps: [{ subscription: id, missing: 1 }],
		});
		expect((await send(e, 1)).wakes).toHaveLength(1);
		expect(await send(e, 2)).toEqual({ wakes: [], gaps: [] });
	});
	test("A10 resume reports a held discovery batch once with all buffered changes", async () => {
		const { e } = await identity("held-discovery");
		const id = await events.book(e, {
			kind: "discovery",
			key: "scan",
			reason: "Review",
			resource: "folder",
			cursor: 0,
			revision: null,
			expiresAt: after(2),
		});
		const [batch] = (await send(e, 1)).wakes;
		await events.edit(e, id, "pause");
		await send(e, 2);
		expect(await restart().edit(e, id, "resume")).toEqual({
			wakes: [batch],
			gaps: [],
		});
		expect(await events.discover(e)).toMatchObject({ batch, cursor: 2 });
		await events.edit(e, id, "pause");
		expect(await restart().edit(e, id, "resume")).toEqual({
			wakes: [],
			gaps: [],
		});
		expect(await events.discover(e)).toBeNull();
	});
	test("A10 discovery drains signed changes immediately on resume without a timer", async () => {
		const { e } = await identity("paused-discovery");
		const id = await events.book(e, {
			kind: "discovery",
			key: "scan",
			reason: "Review",
			resource: "folder",
			cursor: 0,
			revision: null,
			expiresAt: after(2),
		});
		await events.edit(e, id, "pause");
		await send(e, 1);
		expect(await events.discover(e)).toBeNull();
		await restart().edit(e, id, "resume");
		expect((await events.discover(e))?.cursor).toBe(1);
		expect(await events.discover(e)).toBeNull();
	});
	test("A23 evidence returns complete signed change fields", async () => {
		const { e } = await assigned("shape");
		await events.book(e, watch());
		const [batch] = (await send(e, 1)).wakes;
		expect((await events.evidence(e, batch)).changes[0]).toEqual({
			id: "folder1",
			resource: "folder",
			version: 1,
			occurredAt: now,
			parent: null,
		});
	});
	for (const paused of [true, false]) {
		test(`A3 rescheduling keeps the fired time with signed changes (paused=${paused})`, async () => {
			const { e } = await assigned("mixed-" + paused);
			const id = await events.book(e, watch());
			now = after(1);
			const [batch] = (await events.due(e)).wakes;
			expect((await send(e, 1)).wakes).toEqual([]);
			if (paused) await events.edit(e, id, "pause");
			await events.edit(e, id, after(2));
			if (paused)
				expect((await events.edit(e, id, "resume"))?.wakes).toEqual([batch]);
			const evidence = await events.evidence(e, batch);
			expect(evidence.at).toEqual(now);
			expect(evidence.changes).toHaveLength(1);
		});
		test(`A3 rescheduling supersedes an unclaimed fallback (paused=${paused})`, async () => {
			const { e, task } = await assigned("replacement-" + paused);
			const id = await events.book(e, watch());
			now = after(1);
			expect((await events.due(e)).wakes).toHaveLength(1);
			if (paused) await events.edit(e, id, "pause");
			const replacement = after(2);
			await events.edit(e, id, replacement);
			if (paused)
				expect((await events.edit(e, id, "resume"))?.wakes).toEqual([]);
			expect(await goals.claim(e, task, 1, 60000)).toBeNull();
			now = replacement;
			const { wakes } = await restart().due(e);
			expect(wakes).toHaveLength(1);
			expect((await goals.claim(e, task, 1, 60000))?.events).toEqual(wakes);
			expect((await events.evidence(e, wakes[0])).at).toEqual(replacement);
		});
	}
	test("A3 schedule edits keep held work paused until explicit resume", async () => {
		const { e, task } = await assigned("edited-pause");
		const id = await events.book(e, watch());
		await send(e, 1);
		await events.edit(e, id, "pause");
		await events.edit(e, id, after(2));
		expect((await events.list(e))[0].state).toBe("paused");
		expect(await goals.claim(e, task, 1, 60000)).toBeNull();
		await events.edit(e, id, "resume");
		expect((await goals.claim(e, task, 1, 60000))?.events).toHaveLength(1);
	});
	test("A3 cancelled booking keys cannot silently reactivate", async () => {
		const { e } = await assigned("cancelled-booking");
		const id = await events.book(e, watch());
		await events.edit(e, id, "cancel");
		await expect(events.book(e, watch())).rejects.toThrow();
	});
	test("A23 discovery hands off contiguous versions across alternating causes", async () => {
		const { e } = await assigned("discovery-order");
		for (const root of ["a", "b"]) await events.book(e, watch(root));
		await events.book(e, {
			kind: "discovery",
			reason: "Review",
			key: "scan",
			resource: "folder",
			cursor: 0,
			revision: null,
			expiresAt: after(2),
		});
		const [a] = (await send(e, 1, "a")).wakes;
		const [b] = (await send(e, 1, "b")).wakes;
		await send(e, 1, "folder", a);
		await send(e, 2, "folder", b);
		await send(e, 3, "folder", a);
		await send(e, 4, "folder", a);
		for (const versions of [[1], [2], [3, 4]]) {
			const result = await events.discover(e);
			if (!result) throw Error("Missing discovery");
			expect(result.cursor).toBe(versions.at(-1));
			expect(
				(await events.evidence(e, result.batch)).changes.map((c) => c.version),
			).toEqual(versions);
		}
		expect(await events.discover(e)).toBeNull();
	});
	test("A23 conflicting signed event IDs cannot hide a new version", async () => {
		const { e } = await assigned("conflict-event");
		await events.book(e, watch());
		await send(e, 1);
		const c = {
			id: "folder1",
			resource: "folder",
			version: 2,
			parent: null,
			occurredAt: now,
		};
		await expect(
			events.ingest(
				e,
				c,
				createHmac("sha256", key).update(envelope(e, c)).digest(),
			),
		).rejects.toThrow("Conflicting event");
		expect((await events.list(e))[0].cursor).toBe(1);
		await send(e, 2);
		expect((await events.list(e))[0].cursor).toBe(2);
	});
	test("A4 retry preserves an overdue final weekly occurrence", async () => {
		const { direct: e } = await assigned("weekly-retry");
		const booking = {
			kind: "weekly" as const,
			weekly: { zone: "UTC", isoDay: 1, time: "09:00" },
			key: "final",
			reason: "Digest",
			expiresAt: after(4),
			revision: 1,
		};
		const id = await events.book(e, booking);
		now = after(3);
		expect(await events.book(e, booking)).toBe(id);
		const [batch] = (await events.due(e)).wakes;
		expect(batch).toBeDefined();
		expect((await events.evidence(e, batch)).reason).toBe("Digest");
		now = after(2);
		expect((await events.list(e))[0].state).toBe("spent");
		await expect(events.evidence(e, batch)).rejects.toThrow("Evidence denied");
		expect((await events.due(e)).wakes).toEqual([]);
	});
	test("A23 same-root evidence precedes a separately scheduled fallback", async () => {
		const { e } = await assigned("fallback-order");
		await events.book(e, watch());
		const id = await events.book(e, watch("a"));
		const [root] = (await send(e, 1)).wakes;
		const [child] = (await send(e, 1, "a", root)).wakes;
		await events.edit(e, id, after(1));
		now = after(1);
		const [fallback] = (await events.due(e)).wakes;

		expect((await send(e, 2, "a", root)).wakes).toEqual([]);
		expect(
			(await events.evidence(e, child)).changes.map((c) => c.version),
		).toEqual([1, 2]);
		expect((await events.evidence(e, fallback)).changes).toHaveLength(0);
	});
	test("A4 repeating resume keeps the overdue weekly wake", async () => {
		const { direct: e } = await assigned("resume-active");
		const id = await events.book(e, {
			kind: "weekly",
			weekly: { zone: "UTC", isoDay: 1, time: "09:00" },
			key: "routine",
			reason: "Digest",
			expiresAt: after(30),
			revision: 1,
		});
		now = after(3);
		await events.edit(e, id, "resume");
		expect((await events.due(e)).wakes).toHaveLength(1);
	});
	test("A4 weekly schedules require a named zone", async () => {
		const { direct: e } = await assigned("bad-zone");
		const booking = {
			kind: "weekly" as const,
			key: "routine",
			reason: "Digest",
			expiresAt: after(30),
			revision: 1,
		};
		for (const zone of [undefined, "", null, "+05:30", "-04:00"]) {
			await expect(
				events.book(e, {
					...booking,
					weekly: { zone: zone as unknown as string, isoDay: 1, time: "09:00" },
				}),
			).rejects.toThrow();
		}
		expect(await events.list(e)).toEqual([]);
	});
	test("A3 claimed evidence requires current authority and terminal states survive expiry", async () => {
		const { e, task } = await assigned("claimed");
		const id = await events.book(e, watch());
		const [batch] = (await send(e, 1)).wakes;
		expect((await goals.claim(e, task, 1, 60000))?.events).toContain(batch);
		await events.edit(e, id, "pause");
		await expect(events.evidence(e, batch)).rejects.toThrow("Evidence denied");
		await events.edit(e, id, "resume");
		expect((await events.evidence(e, batch)).changes).toHaveLength(1);
		await events.edit(e, id, "cancel");
		await expect(events.evidence(e, batch)).rejects.toThrow("Evidence denied");
		now = after(61);
		expect((await events.list(e))[0].state).toBe("cancelled");
	});
	test("A23 alternating causes keep task batches contiguous", async () => {
		const { e, task } = await assigned("task-order");
		for (const name of ["folder", "a", "b"]) await events.book(e, watch(name));
		const [a] = (await send(e, 1, "a")).wakes;
		const [b] = (await send(e, 1, "b")).wakes;
		const ids: string[] = [];
		for (const [i, parent] of [a, b, a, a].entries())
			ids.push(...(await send(e, i + 1, "folder", parent)).wakes);
		// A row rewrite can change scan order without changing arrival order.
		await db`update commitment_event set processed=false where task=${task} and event_id=${ids[0]}`;
		const claim = await goals.claim(e, task, 1, 60000);
		if (!claim) throw Error("Missing claim");
		const claimed = claim.events.filter((id) => ids.includes(id));
		expect(claimed).toEqual(ids);
		await db`update commitment_task set lease_end=now() where id=${task}`;
		const replacement = await goals.claim(e, task, 1, 60000);
		expect(replacement?.events).toEqual(claim.events);
		const batches = await Promise.all(
			claimed.map(async (id) => {
				return (await events.evidence(e, id)).changes.map((c) => c.version);
			}),
		);
		expect(batches).toEqual([[1], [2], [3, 4]]);
	});
	test("A23 a timer with descendants remains a separate causal root", async () => {
		const { e, task } = await assigned("root-limit");
		await events.book(e, watch());
		for (const name of ["a", "b", "c", "d", "other"])
			await events.book(e, { ...watch(name), at: null });
		now = after(1);
		const [timer] = (await events.due(e)).wakes;
		for (const name of ["a", "b", "c"])
			expect((await send(e, 1, name, timer)).wakes).toHaveLength(1);
		const [other] = (await send(e, 1, "other")).wakes;
		const [first] = (await send(e, 1, "folder", other)).wakes;
		expect(first).toBeDefined();
		expect((await send(e, 1, "d", timer)).wakes).toEqual([]);
		const [second] = (await send(e, 2, "folder")).wakes;
		expect(second).toBeDefined();
		expect((await events.evidence(e, timer)).changes).toHaveLength(0);
		const claim = await goals.claim(e, task, 1, 60000);
		expect(
			claim?.events.filter((id) => [timer, first, second].includes(id)),
		).toEqual([timer, first, second]);
	});
	test("A23 independent resources and bounded causal fan-out", async () => {
		const { e } = await assigned("fanout");
		for (const name of ["folder", "a", "b", "c", "d"])
			await events.book(e, watch(name));
		const [root] = (await send(e, 1)).wakes;
		for (const name of ["a", "b", "c"])
			expect((await send(e, 1, name, root)).wakes).toHaveLength(1);
		expect((await send(e, 1, "d", root)).wakes).toEqual([]);
	});
	test("A10/A38 idle profiles, private scoped discovery, noise, expiry and revocation", async () => {
		const { e } = await identity("discovery");
		const { e: other } = await identity("discovery", "other");
		for (const p of [e, other])
			await events.book(p, {
				kind: "discovery",
				reason: "Inspect privately",
				key: "scan",
				resource: "folder",
				cursor: 0,
				revision: null,
				expiresAt: after(2),
			});
		now = after(1);
		for (const p of [e, other]) {
			expect((await events.due(p)).wakes).toEqual([]);
			expect((await send(p, 1, "noise")).wakes).toEqual([]);
			expect(await events.discover(p)).toBeNull();
		}
		const [batch] = (await send(e, 1)).wakes;
		expect(await events.discover(e)).toEqual({
			batch,
			reason: "Inspect privately",
			resource: "folder",
			cursor: 1,
			notifyAllowed: false,
		});
		expect(await events.discover(e)).toBeNull();
		await expect(events.evidence(other, batch)).rejects.toThrow();
		await send(e, 2);
		await db`update identity_source set active=false where goal_id='discovery' and person_id='owner'`;
		await expect(events.discover(e)).rejects.toThrow();
		await expect(send(e, 3)).rejects.toThrow();
		now = after(1);
		expect((await send(other, 1)).wakes).toEqual([]);
		expect((await events.list(other))[0].state).toBe("expired");
		expect(
			await db`select from commitment_goal where goal_id='discovery'`,
		).toHaveLength(0);
		expect(await db`select from billing_receipts`).toHaveLength(0);
	});
});
