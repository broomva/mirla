import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { Billing } from "../../billing";
import type { Execution } from "../../identity";
import { Goals } from "./index";

const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !socket.startsWith("/")) throw Error("Local socket required");
const database = `goals_${crypto.randomUUID().replaceAll("-", "")}`;
const options = { path: socket, database, username: "synthetic", port: 5432 };
let admin: SQL, db: SQL, goals: Goals;
const mandate = {
	outcome: "Review inputs",
	success: "Verified result",
	audience: "owner",
	stop: "Stop on resolution",
	inputs: { sheet: "v1" },
	capabilities: ["compute", "publish", "notify"],
};
const progress = {
	progress: "Validated",
	evidence: ["source-v1"],
	artifacts: ["draft"],
	questions: ["Missing input"],
};
const deadline = new Date(Date.now() + 3600000);
async function credentials(goalId: string) {
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,expires_at) values('owner','space',${goalId},true,now()+interval '1 day')`;
	const [web, chat] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id,link_id)
 select person_id,workspace_id,goal_id,revision,case when n=1 then 'session' end,
 case when n=2 then (select link_id from identity_link) end from identity_authority cross join generate_series(1,2) n
 where goal_id=${goalId} order by n returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	return { e: web as Execution, chat: chat as Execution };
}
async function fixture(goalId: string) {
	const { e, chat } = await credentials(goalId);
	const root = await goals.create(e, mandate, deadline, "tokens", 10);
	const claim = await goals.claim(e, root, 1, 60000);
	if (!claim) throw Error("Missing lease");
	return { e, chat, root, l: claim.lease };
}
async function expire(task: string) {
	await db`update commitment_task set lease_end=clock_timestamp()-interval '1 second' where id=${task}`;
}
describe.skipIf(!socket)("PA-08 / PA-16 disposable PostgreSQL", () => {
	beforeAll(async () => {
		admin = new SQL({ ...options, database: "postgres" });
		await admin`create database ${admin(database)}`.simple();
		db = new SQL(options);
		goals = new Goals(db);
		for (const file of [
			"../../identity/migrations/001_identity.sql",
			"../../billing/migrations/002_billing.sql",
			"migrations/005_goals.sql",
			"migrations/008_event_order.sql",
		])
			await db.file(`${import.meta.dir}/${file}`);
		await db
			.unsafe(`insert into "user"(id,name,email,"emailVerified") values('owner','Owner','owner@example.test',true);
 insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('session',now()+interval '1 day','synthetic',now(),'owner');
 insert into identity_person(person_id,work) values('owner',true);
 insert into identity_workspace(workspace_id,work) values('space',true);
 insert into identity_member(person_id,workspace_id,role) values('owner','space','owner');
 insert into identity_link(person_id,channel,subject,proof_id) values('owner','chat','test','proof');
 create table synthetic_destination(operation_id text,actual int);`)
			.simple();
		const billing = new Billing(db);
		await billing.setLimit("person", "owner", "tokens", 100);
		await billing.setLimit("workspace", "space", "tokens", 100);
	});
	afterAll(async () => {
		await db.close();
		await admin`drop database ${admin(database)}`.simple();
		await admin.close();
	});
	test("A47 pre-roster creation rejects an agent tag before accessing roster tables", async () => {
		const { e } = await credentials("tagged");
		await expect(
			goals.create(
				{
					...e,
					agentId: crypto.randomUUID(),
					agentRevision: crypto.randomUUID(),
				},
				mandate,
				deadline,
				"tokens",
				10,
			),
		).rejects.toThrow("Agent access denied");
	});
	test("A13 rejected checkpoints preserve progress and replay observed events", async () => {
		const { e, l, root } = await fixture("invalid-checkpoint");
		for (const inputs of [[], 42])
			await expect(
				goals.delegate(
					e,
					l,
					{ ...mandate, inputs: inputs as unknown as typeof mandate.inputs },
					1,
				),
			).rejects.toThrow("Invalid assignment inputs");
		await goals.checkpoint(e, l, progress, { reason: "Waiting", at: null });
		expect(await goals.wake(e, root, 1, "arrived")).toBeTrue();
		const run = await goals.claim(e, root, 1, 60000);
		if (!run) throw Error();
		expect(run.events).toEqual(["arrived"]);
		for (const bad of [
			{},
			{ ...progress, progress: " " },
			{ ...progress, questions: null },
			{ ...progress, evidence: [42] },
			{ ...progress, artifacts: [""] },
			{ ...progress, extra: true },
		]) {
			await expect(
				goals.checkpoint(e, run.lease, bad as typeof progress),
			).rejects.toThrow();
		}
		await expect(
			goals.checkpoint(
				e,
				run.lease,
				{ ...progress, progress: "invalid timer" },
				{ reason: "retry", at: new Date(NaN) },
			),
		).rejects.toThrow("Invalid wake time");
		await expire(root);
		const replacement = await new Goals(db).claim(e, root, 1, 60000);
		expect(replacement).toMatchObject({
			checkpoint: progress,
			events: ["arrived"],
		});
	});
	test("A31 A32 missed deadlines require reassessment without resetting limits or progress", async () => {
		const { e, root, l, chat } = await fixture("reassess");
		await goals.checkpoint(e, l, progress);
		expect(await goals.start(e, l, "partial-effort", "compute", 4)).toBeTrue();
		await goals.recover("partial-effort", async () => ({
			evidence: "partial",
			actual: 3,
		}));
		await goals.steer(chat, 1, {
			outcome: "Reassess",
			deadline: new Date(Date.now() - 1000),
		});
		const view = await goals.inspect(e);
		expect(view).toMatchObject({
			status: "active",
			needsReassessment: true,
			remaining: 7,
		});
		expect(await goals.claim(e, root, 2, 60000)).toBeNull();
		expect(await goals.wake(e, root, 2, "stale")).toBeFalse();
		await goals.steer(chat, 2, { outcome: "Corrected", deadline });
		const run = await new Goals(db).claim(e, root, 3, 60000);
		if (!run) throw Error("Missing replacement");
		expect(run.checkpoint).toEqual(progress);
		expect(run.leaseEndsAt.getTime()).toBeLessThan(run.deadline.getTime());
		expect(run.deadline.getTime()).toBeLessThan(run.mandateExpiresAt.getTime());
		expect(run.mandateExpiresAt).toEqual(view.mandateExpiresAt);
		await expect(
			goals.start(e, run.lease, "over-budget", "compute", 8),
		).rejects.toThrow("Share unavailable");
		await expire(root);
		const next = await goals.claim(e, root, 3, 60000);
		expect(next).toMatchObject({
			remaining: 7,
			checkpoint: progress,
			assignment: { outcome: "Corrected" },
		});
		await expect(
			goals.publish(e, run.lease, "draft", null, "stale"),
		).rejects.toThrow("Stale");
	});
	test("A13 immediate answer, durable correction and silent event wait", async () => {
		const direct = await fixture("direct");
		await goals.checkpoint(direct.e, direct.l, progress, "complete");
		expect((await goals.inspect(direct.e)).effects).toHaveLength(0);
		const { e, l, chat, root } = await fixture("correction");
		await goals.checkpoint(e, l, progress);
		await goals.steer(chat, 1, { outcome: "Corrected", deadline });
		await expect(goals.publish(e, l, "report", null, "old")).rejects.toThrow(
			"Stale",
		);
		const restarted = new Goals(db);
		const run = await restarted.claim(e, root, 2, 60000);
		expect(run).toMatchObject({
			assignment: { outcome: "Corrected" },
			checkpoint: progress,
		});
		if (!run) throw Error();
		await restarted.checkpoint(e, run.lease, progress, {
			reason: "Need evidence",
			at: null,
		});
		expect(await goals.claim(e, root, 2, 60000)).toBeNull();
		expect(await goals.wake(e, root, 2, "change")).toBe(true);
		const resumed = await goals.claim(e, root, 2, 60000);
		if (!resumed) throw Error();
		await goals.checkpoint(e, resumed.lease, progress, {
			reason: "Waiting",
			at: new Date(Date.now() + 60000),
		});
		expect(await goals.wake(e, root, 2, "change")).toBe(false);
		expect(await goals.claim(e, root, 2, 60000)).toBeNull();
	});
	test("A21 bounded shares, lease replacement and independent resource versions", async () => {
		const { e, l, root } = await fixture("race");
		await expect(
			goals.delegate(e, l, { ...mandate, capabilities: ["extra"] }, 1),
		).rejects.toThrow("scope");
		const race = await Promise.allSettled([
			goals.delegate(e, l, mandate, 7),
			goals.delegate(e, l, mandate, 7),
		]);
		expect(race.filter((x) => x.status === "fulfilled")).toHaveLength(1);
		await expect(goals.start(e, l, "too-much", "compute", 4)).rejects.toThrow(
			"Share",
		);
		const original = await goals.edit(e, "sheet", null, "original");
		await expire(root);
		const [a, b, edit] = await Promise.all([
			goals.claim(e, root, 1, 60000),
			goals.claim(e, root, 1, 60000),
			goals.edit(e, "sheet", original.version, "user"),
		]);
		const run = a ?? b;
		if (!run || (a && b)) throw Error("Expected one winner");
		await expect(goals.start(e, l, "stale", "compute", 1)).rejects.toThrow(
			"Stale",
		);
		await expect(
			goals.publish(e, l, "sheet", original.version, "stale"),
		).rejects.toThrow("Stale");
		expect(
			await goals.publish(e, run.lease, "sheet", original.version, "proposal"),
		).toMatchObject({ conflict: true, current: edit.version });
		expect(
			(await goals.publish(e, run.lease, "other", null, "report")).conflict,
		).toBe(false);
		const view = await goals.inspect(e);
		expect(
			view.artifacts.map((a: { artifact: string }) => a.artifact).sort(),
		).toEqual(["original", "proposal", "report", "user"]);
		expect(view.effects).toHaveLength(0);
	});
	test("A22 steering fences descendants and cancellation leaves another goal active", async () => {
		const { e, l, chat, root } = await fixture("steer");
		const other = await fixture("other");
		const child = await goals.delegate(e, l, mandate, 4);
		const worker = await goals.claim(e, child, 1, 60000);
		if (!worker) throw Error();
		await goals.steer(chat, 1, {
			outcome: "Later",
			deadline: new Date(deadline.getTime() + 10000),
		});
		expect(await goals.claim(e, root, 1, 60000)).toBeNull();
		await expect(goals.checkpoint(e, worker.lease, progress)).rejects.toThrow(
			"Stale",
		);
		const run = await goals.claim(e, root, 2, 60000);
		if (!run) throw Error();
		const next = await goals.delegate(e, run.lease, mandate, 3);
		const active = await goals.claim(e, next, 2, 60000);
		if (!active) throw Error();
		expect(await goals.start(e, active.lease, "flight", "compute", 2)).toBe(
			true,
		);
		await goals.steer(e, 2, "cancel");
		await expect(
			goals.start(e, active.lease, "after", "compute", 1),
		).rejects.toThrow("Stale");
		expect(
			await goals.recover("flight", async () => ({
				actual: 1,
				evidence: "done",
			})),
		).toBe("done");
		const view = await goals.inspect(chat);
		expect(view.history.map((h: { channel: string }) => h.channel)).toEqual([
			"web",
			"chat",
			"web",
		]);
		expect(view.status).toBe("cancelled");
		expect(view.history).toEqual((await goals.inspect(e)).history);
		expect(
			(await goals.publish(other.e, other.l, "file", null, "ok")).conflict,
		).toBe(false);
	});
	test("A7 kill after submission, race replacements and reconcile by ID", async () => {
		const { e, l, root } = await fixture("crash");
		await goals.checkpoint(e, l, progress);
		const worker = Bun.spawn(
			[
				process.execPath,
				`${import.meta.dir}/crash-worker.ts`,
				JSON.stringify({ database, e, l }),
			],
			{ stdout: "pipe", stderr: "inherit" },
		);
		try {
			const { value } = await worker.stdout.getReader().read();
			expect(new TextDecoder().decode(value).trim()).toBe("submitted");
		} finally {
			worker.kill("SIGKILL");
			await worker.exited;
		}
		expect(worker.signalCode).toBe("SIGKILL");
		await expire(root);
		const race = await Promise.all([
			goals.claim(e, root, 1, 60000),
			new Goals(db).claim(e, root, 1, 60000),
		]);
		const winners = race.filter((x) => x !== null);
		expect(winners).toHaveLength(1);
		const run = winners[0];
		expect(run.checkpoint).toEqual(progress);
		expect(run.remaining).toBe(2);
		expect(await goals.recover("submit", async () => null)).toBeNull();
		expect((await goals.inspect(e)).effects[0]).toMatchObject({
			state: "pending",
			held: 8,
		});
		expect(await goals.start(e, run.lease, "retry", "compute", 1)).toBe(false);
		const lookup = async (id: string) => {
			const [row] =
				await db`select actual from synthetic_destination where operation_id=${id}`;
			return row
				? { actual: row.actual, evidence: "destination-confirmed" }
				: null;
		};
		expect(
			await Promise.all([
				goals.recover("submit", lookup),
				goals.recover("submit", lookup),
			]),
		).toEqual(["destination-confirmed", "destination-confirmed"]);
		expect(await goals.start(e, run.lease, "submit", "compute", 1)).toBe(false);
		expect(await db`select * from synthetic_destination`).toHaveLength(1);
		expect((await goals.inspect(e)).remaining).toBe(7);
		expect(await goals.start(e, run.lease, "followup", "compute", 7)).toBe(
			true,
		);
		await expect(
			goals.recover("followup", async () => ({
				actual: 8,
				evidence: "invalid",
			})),
		).rejects.toThrow("reconciliation");
		expect((await new Billing(db).inspect(e)).blocked).toBe(true);
		await goals.recover("followup", async () => ({
			actual: 7,
			evidence: "verified",
		}));
		await expect(
			goals.start(e, run.lease, "excess", "compute", 1),
		).rejects.toThrow("Share");
	});
	test("Revoked grants and disabled notification consent deny effects", async () => {
		const { e, l, root } = await fixture("revoked");
		expect(await goals.claim(e, root, 2, 60000)).toBeNull();
		await expect(goals.start(e, l, "denied", "notify", 1)).rejects.toThrow(
			"Capability",
		);
		await db`update identity_goal set work=false where goal_id=${e.goalId}`;
		await expect(goals.claim(e, root, 2, 60000)).rejects.toThrow(
			"Goal access denied",
		);
		await expect(goals.start(e, l, "revoked", "compute", 1)).rejects.toThrow(
			"access",
		);
		await expect(goals.publish(e, l, "file", null, "blocked")).rejects.toThrow(
			"access",
		);
		expect((await new Billing(db).inspect(e)).receipts).toHaveLength(0);
	});
	test("A22 pause fences workers until explicit resumption", async () => {
		const { e, l, root, chat } = await fixture("pause");
		await goals.checkpoint(e, l, progress);
		await goals.steer(chat, 1, "pause");
		expect(await goals.inspect(e)).toMatchObject({
			status: "paused",
			revision: 2,
		});
		expect(await goals.claim(e, root, 2, 60000)).toBeNull();
		expect(await goals.wake(e, root, 2, "paused-event")).toBeFalse();
		await expect(goals.start(e, l, "paused", "compute", 1)).rejects.toThrow(
			"Stale",
		);
		await goals.steer(chat, 2, { outcome: "Resume", deadline });
		expect(await goals.claim(e, root, 2, 60000)).toBeNull();
		expect(await goals.claim(e, root, 3, 60000)).toMatchObject({
			checkpoint: progress,
			events: [],
			remaining: 10,
			assignment: { outcome: "Resume" },
		});
	});
	test("A22 same-outcome resume retains uncheckpointed wakes, child evidence and usage", async () => {
		const { e, l, root, chat } = await fixture("paused-batch");
		const child = await goals.delegate(e, l, mandate, 4);
		await goals.checkpoint(e, l, progress, {
			reason: "Await result",
			at: null,
		});
		const worker = await goals.claim(e, child, 1, 60000);
		if (!worker) throw Error();
		expect(
			await goals.start(e, worker.lease, "paused-child", "compute", 4),
		).toBeTrue();
		await goals.recover("paused-child", async () => ({
			actual: 2,
			evidence: "confirmed",
		}));
		const result = { ...progress, progress: "Child verified" };
		await goals.checkpoint(e, worker.lease, result, "complete");
		expect(await goals.wake(e, root, 1, "external")).toBeTrue();
		const prior = await goals.claim(e, root, 1, 60000);
		if (!prior) throw Error();
		await goals.steer(chat, 1, "pause");
		await goals.steer(chat, 2, { outcome: mandate.outcome, deadline });
		await expect(goals.checkpoint(e, prior.lease, progress)).rejects.toThrow(
			"Stale",
		);
		const resumed = await goals.claim(e, root, 3, 60000);
		if (!resumed) throw Error();
		expect(resumed.events.sort()).toEqual([`child/${child}`, "external"]);
		expect(resumed.results).toHaveLength(1);
		expect(resumed.results[0]).toMatchObject({ id: child, checkpoint: result });
		expect(resumed.remaining).toBe(8);
		await goals.checkpoint(e, resumed.lease, progress);
		await goals.steer(chat, 3, "pause");
		await goals.steer(chat, 4, { outcome: mandate.outcome, deadline });
		expect(await goals.wake(e, root, 5, "external")).toBeFalse();
		expect((await goals.claim(e, root, 5, 60000))?.events).toEqual([]);
		await goals.steer(chat, 5, { outcome: "Different goal", deadline });
		expect((await goals.claim(e, root, 6, 60000))?.results).toEqual([]);
	});
	test("Child evidence resumes the parent and returns only unused effort", async () => {
		const { e, l, root } = await fixture("delegated");
		const child = await goals.delegate(
			e,
			l,
			{ ...mandate, capabilities: ["compute"] },
			6,
		);
		await goals.checkpoint(e, l, progress, {
			reason: "Waiting on child",
			at: null,
		});
		const run = await goals.claim(e, child, 1, 60000);
		if (!run) throw Error();
		await expect(goals.delegate(e, run.lease, mandate, 1)).rejects.toThrow(
			"scope",
		);
		await expect(
			goals.publish(e, run.lease, "sheet", null, "child"),
		).rejects.toThrow("denied");
		await expect(
			goals.start(e, run.lease, "oversize", "compute", 7),
		).rejects.toThrow("Share");
		expect(await goals.start(e, run.lease, "measure", "compute", 6)).toBe(true);
		await expect(
			goals.checkpoint(e, run.lease, progress, "complete"),
		).rejects.toThrow("Unfinished work");
		expect(await goals.claim(e, root, 1, 60000)).toBeNull();
		await goals.recover("measure", async () => ({
			actual: 2,
			evidence: "verified",
		}));
		await goals.checkpoint(e, run.lease, progress, "complete");
		const parent = await goals.claim(e, root, 1, 60000);
		if (!parent) throw Error();
		expect(parent.remaining).toBe(8);
		expect(parent.results[0].checkpoint).toEqual(progress);
		expect(await goals.wake(e, root, 1, "late")).toBe(true);
		await goals.checkpoint(e, parent.lease, progress, "complete");
		const late = await goals.claim(e, root, 1, 60000);
		if (!late) throw Error();
		expect(late.events).toEqual(["late"]);
		await expire(root);
		const replacement = await goals.claim(e, root, 1, 60000);
		if (!replacement) throw Error();
		expect(replacement.events).toEqual(["late"]);
		await goals.checkpoint(e, replacement.lease, progress, {
			reason: "Timer",
			at: new Date(Date.now() - 1000),
		});
		const timed = await goals.claim(e, root, 1, 60000);
		expect(timed?.events).toEqual([]);
		expect(timed?.reason).toBe("Timer");
	});
	test("A21 recovery waits for the goal snapshot before settling", async () => {
		const { e, l } = await fixture("snapshot");
		expect(await goals.start(e, l, "snapshot-charge", "compute", 8)).toBeTrue();
		await goals.recover("snapshot-charge", async () => null);
		const before = await goals.inspect(e);
		expect(before.remaining).toBe(2);
		expect(before.effects[0]).toMatchObject({ held: 8, state: "pending" });
		let recovery: Promise<unknown> | undefined;
		await db.begin(async (tx) => {
			await tx`select from commitment_goal where id=${before.id} for update`;
			recovery = goals.recover("snapshot-charge", async () => ({
				actual: 3,
				evidence: "verified",
			}));
			const until = performance.now() + 2000;
			while (true) {
				const [blocked] =
					await tx`select from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1`;
				if (blocked) break;
				if (performance.now() >= until)
					throw Error("Recovery did not wait for the goal lock");
				await Bun.sleep(5);
			}
			const [effect] =
				await tx`select evidence from commitment_effect where operation_id='snapshot-charge'`;
			expect(effect.evidence).toBeNull();
		});
		expect(await recovery).toBe("verified");
		const after = await goals.inspect(e);
		expect(after.remaining).toBe(7);
		expect(after.effects[0]).toMatchObject({
			held: 0,
			spent: 3,
			evidence: "verified",
		});
	});
	test("A21 lease expiry during a blocked reservation rolls back the entire dispatch", async () => {
		const { e, root } = await fixture("blocked");
		await expire(root);
		let pending: Promise<boolean> | undefined;
		await db.begin(async (tx) => {
			await tx`select from billing_accounts where kind='person' and owner_id='owner' for update`;
			const run = await goals.claim(e, root, 1, 1000);
			if (!run) throw Error();
			pending = goals.start(e, run.lease, "delayed", "compute", 5);
			// Observe the billing row lock wait before letting the database clock cross expiry.
			const until = performance.now() + 2000;
			while (true) {
				const [state] = await tx`select lease_end > clock_timestamp() as live,
 exists(select from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))) as blocked
 from commitment_task where id=${root}`;
				if (state.blocked) {
					expect(state.live).toBeTrue();
					break;
				}
				if (!state.live || performance.now() >= until)
					throw Error("Dispatch never reached the billing lock before expiry");
				await Bun.sleep(5);
			}
			await tx`select pg_sleep(greatest(0,extract(epoch from lease_end-clock_timestamp()))+0.01) from commitment_task where id=${root}`;
		});
		await expect(pending).rejects.toThrow("Stale");
		expect((await new Billing(db).inspect(e)).receipts).toHaveLength(0);
		expect((await goals.inspect(e)).effects).toHaveLength(0);
	});
});
