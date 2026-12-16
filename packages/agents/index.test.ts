import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { Goals } from "../commitments/goals";
import { ledger } from "../commitments/goals/authority";
import type { Execution } from "../identity";
import { type Agent, agents, type Proposal, pinAgent } from "./index";

const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !socket.startsWith("/")) throw Error("Local socket required");
const uuid = () => crypto.randomUUID();
const database = `agents_${uuid().replaceAll("-", "")}`;
const options = { path: socket, database, username: "synthetic", port: 5432 };
let admin: SQL, db: SQL;
const auth = {
	api: {
		async getSession({ headers }: { headers: Headers }) {
			const id = headers.get("fixture");
			return { user: { id, emailVerified: true }, session: { id } };
		},
	},
} as unknown as Parameters<typeof agents>[1];
const headers = (id: string) => new Headers({ fixture: id });
async function enroll(id: string) {
	await db`insert into "user"(id,name,email,"emailVerified") values(${id},'Person',${`${id}@example.test`},true)`;
	await db`insert into "session"(id,"userId",token,"expiresAt","updatedAt") values(${id},${id},${uuid()},now()+interval '1 day',now())`;
	await db`insert into identity_person(person_id,work,initiative) values(${id},true,true)`;
}
const terms = {
	tools: "Search",
	data: "Public sources",
	contact: "None",
	duration: "One day",
	costCeiling: "Zero",
};
async function fixture() {
	const person = uuid(),
		h = headers(person),
		service = agents(db, auth);
	await enroll(person);
	await db`insert into identity_member(person_id,workspace_id,role) values(${person},'space','owner')`;
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,expires_at) values(${person},'space','goal',true,true,now()+interval '1 day')`;
	const list = () => service.discover(h);
	const revision = async () => (await list()).revision;
	const primary = (await list()).agents[0];
	async function execution(agent: Agent = primary, goal = "goal") {
		const [e] =
			await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,person_id from identity_authority where person_id=${person} and goal_id=${goal}
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
		return service.assign(e, agent.agentId, agent.revision);
	}
	const input = async () => ({
		revision: await revision(),
		name: "Scout",
		responsibility: "Research",
		requestId: uuid(),
	});
	const change = async (
		agent: Agent,
		action: "pause" | "resume" | "retire" | "setPrimary",
	) => service[action](h, agent.agentId, await revision());
	const grant = async (e: Execution, limit = 1) =>
		service.grant(
			h,
			await revision(),
			e,
			primary.agentId,
			"Research",
			limit,
			new Date(Date.now() + 60000),
		);
	return {
		person,
		h,
		service,
		primary,
		list,
		revision,
		input,
		execution,
		change,
		grant,
	};
}

const work = {
	outcome: "Review",
	success: "Citations",
	stop: "After review",
	inputs: { report: "v1" },
	capabilities: ["compute"],
	audience: "owner",
};
async function team() {
	const f = await fixture();
	const id = await f.service.create(f.h, await f.input());
	await f.service.configure(f.h, id, await f.revision(), "Scout", true);
	const teammate = (await f.list()).agents[1];
	const goals = new Goals(db);
	const limit = (agent: Agent, n: number) =>
		db.begin((tx) =>
			ledger(tx).setAgentLimit(f.person, agent.agentId, "tokens", n),
		);
	await db.begin(async (tx) => {
		await ledger(tx).setLimit("workspace", "space", "tokens", 100);
		await ledger(tx).setLimit("person", f.person, "tokens", 20);
	});
	async function root(goal = "goal", agent = f.primary) {
		if (goal !== "goal")
			await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,expires_at) values(${f.person},'space',${goal},true,true,now()+interval '1 day')`;
		const e = await f.execution(agent, goal);
		const task = await goals.create(
			e,
			work,
			new Date(Date.now() + 60000),
			"tokens",
			20,
		);
		const claim = await goals.claim(e, task, 1, 60000);
		if (!claim) throw Error("No root");
		return { e, l: claim.lease };
	}
	return { ...f, teammate, goals, root, limit };
}
describe.skipIf(!socket)("PA-24 / PA-25 / PA-27 durable teammates", () => {
	beforeAll(async () => {
		admin = new SQL({ ...options, database: "postgres" });
		await admin`create database ${admin(database)}`.simple();
		db = new SQL(options);
		await db.file(`${import.meta.dir}/../identity/migrations/001_identity.sql`);
		await enroll("existing");
		for (const file of [
			"billing/migrations/002_billing.sql",
			"commitments/goals/migrations/005_goals.sql",
			"commitments/goals/migrations/008_event_order.sql",
			"commitments/events/migrations/007_events.sql",
		])
			await db.file(`${import.meta.dir}/../${file}`);
		await db.begin(async (tx) => {
			await tx.file(`${import.meta.dir}/migrations/011_agents.sql`);
			await tx.file(`${import.meta.dir}/migrations/014_agent_limits.sql`);
		});
		await db`insert into identity_workspace(workspace_id,work,initiative) values('space',true,true)`;
	});
	afterAll(async () => {
		await db.close();
		await admin`drop database ${admin(database)}`.simple();
		await admin.close();
	});

	test("A42 pinAgent requires a live autonomous assignment in the caller transaction", async () => {
		const f = await fixture(),
			e = await f.execution();
		const check = (actor: Execution) => db.begin((tx) => pinAgent(tx, actor));
		expect(await check(e)).toEqual({
			agentId: f.primary.agentId,
			executionId: e.executionId,
		});
		for (const actor of [
			{ ...e, agentRevision: uuid() },
			{ ...e, agentId: undefined },
			{ ...e, agentId: uuid() },
		])
			await expect(check(actor)).rejects.toThrow();
		await f.service.create(f.h, await f.input());
		const passive = await f.execution((await f.list()).agents[1]);
		await expect(check(passive)).rejects.toThrow();
		await f.service.configure(
			f.h,
			e.agentId,
			await f.revision(),
			"Renamed",
			true,
		);
		await expect(check(e)).rejects.toThrow();
	});

	test("A42 a cancelled commitment fences creation with an unspent grant", async () => {
		const f = await team(),
			{ e } = await f.root();
		await f.grant(e);
		await f.goals.steer(e, 1, "cancel");
		await expect(
			f.service.forAgent(e).create(await f.input()),
		).rejects.toThrow();
		expect((await f.list()).agents).toHaveLength(2);
	});

	test("A44 a revoked sender blocks the receiver even with a separate live credential", async () => {
		const f = await team(),
			{ e, l } = await f.root(),
			session = uuid();
		await db`insert into "session"(id,"userId",token,"expiresAt","updatedAt") values(${session},${f.person},${uuid()},now()+interval '1 day',now())`;
		const receiver = await f.execution(f.teammate);
		await db`update identity_execution set session_id=${session} where execution_id=${receiver.executionId}`;
		const id = await f.goals.delegate(e, l, work, 2, receiver);
		const claim = await f.goals.claim(receiver, id, 1, 60000);
		if (!claim) throw Error();
		await db`delete from "session" where id=${f.person}`;
		expect((await db.begin((tx) => pinAgent(tx, receiver))).agentId).toBe(
			f.teammate.agentId,
		);
		await expect(
			f.goals.start(receiver, claim.lease, uuid(), "compute", 1),
		).rejects.toThrow("revoked");
		expect(
			await db`select from billing_usage where person_id=${f.person}`,
		).toHaveLength(0);
	});

	test("A44 parent, teammate and worker race for the last shared units across goals", async () => {
		const f = await team(),
			g = f.goals;
		await f.limit(f.primary, 5);
		await f.limit(f.teammate, 4);
		const first = await f.root(),
			second = await f.root("second"),
			third = await f.root("third");
		const receiver = await f.execution(f.teammate);
		const branch = await g.delegate(first.e, first.l, work, 8, receiver);
		await expect(g.claim(first.e, branch, 1, 60000)).rejects.toThrow(
			"Task access",
		);
		await expect(g.inspect(receiver)).rejects.toThrow("Task access");
		await expect(
			g.delegate(first.e, first.l, work, 1, first.e),
		).rejects.toThrow("Delegation denied");
		const child = await g.claim(receiver, branch, 1, 60000);
		const worker = await g.claim(
			second.e,
			await g.delegate(second.e, second.l, work, 8),
			1,
			60000,
		);
		if (!child || !worker) throw Error("Missing worker");
		expect(child.remaining).toBe(4);
		expect(worker.remaining).toBe(5);
		await expect(g.delegate(receiver, child.lease, work, 1)).rejects.toThrow(
			"scope",
		);
		await expect(
			g.start(receiver, child.lease, uuid(), "compute", 5),
		).rejects.toThrow("Budget");
		const racers = [
			{ e: receiver, l: child.lease },
			{ e: second.e, l: worker.lease },
			third,
		];
		const outcomes = await Promise.allSettled(
			racers.map(({ e, l }) => g.start(e, l, uuid(), "compute", 4)),
		);
		expect(outcomes.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const [held] =
			await db`select count(*)::int as total,sum(held)::int as held from billing_usage where person_id=${f.person}`;
		expect(held).toEqual({ total: 1, held: 4 });
		expect(await g.available(receiver, child.lease)).toBe(
			outcomes[0].status === "fulfilled" ? 0 : 1,
		);
		await expect(f.limit(f.primary, 3)).rejects.toThrow("below commitments");
	});

	for (const kind of ["person", "workspace"] as const)
		test(`A44 teammate and worker share the final ${kind} allowance`, async () => {
			const f = await team(),
				g = f.goals,
				first = await f.root(),
				second = await f.root("second");
			const receiver = await f.execution(f.teammate);
			const child = await g.claim(
				receiver,
				await g.delegate(first.e, first.l, work, 4, receiver),
				1,
				60000,
			);
			const worker = await g.claim(
				second.e,
				await g.delegate(second.e, second.l, work, 4),
				1,
				60000,
			);
			if (!child || !worker) throw Error();
			const inspect = () =>
				db.begin(async (tx) =>
					(await ledger(tx).inspect(first.e)).balances.find(
						(b) => b.kind === kind,
					),
				);
			const before = await inspect();
			if (!before) throw Error();
			await db.begin((tx) =>
				ledger(tx).setLimit(
					kind,
					kind === "person" ? f.person : "space",
					"tokens",
					before.spent + before.reserved + 4,
				),
			);
			const attempts = await Promise.allSettled([
				g.start(receiver, child.lease, uuid(), "compute", 4),
				g.start(second.e, worker.lease, uuid(), "compute", 4),
			]);
			expect(attempts.filter((r) => r.status === "fulfilled")).toHaveLength(1);
			expect(await inspect()).toMatchObject({
				available: 0,
				reserved: before.reserved + 4,
				spent: before.spent,
			});
		});

	test("A44 cancellation retains an uncertain charge and recovery never redelivers", async () => {
		const f = await team(),
			g = f.goals,
			{ e, l } = await f.root(),
			receiver = await f.execution(f.teammate);
		await f.limit(f.primary, 10);
		await f.limit(f.teammate, 8);
		const task = await g.delegate(e, l, work, 8, receiver);
		const child = await g.claim(receiver, task, 1, 60000);
		if (!child) throw Error();
		const op = "submit";
		await db`create table synthetic_destination(operation_id text,actual int)`.simple();
		const worker = Bun.spawn(
			[
				process.execPath,
				`${import.meta.dir}/../commitments/goals/crash-worker.ts`,
				JSON.stringify({ database, e: receiver, l: child.lease }),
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
		const results = await Promise.allSettled([
			g.cancelBranch(e, l, task),
			g.start(receiver, child.lease, op, "compute", 8),
		]);
		expect(results[0].status).toBe("fulfilled");
		expect(results[1]).not.toEqual({ status: "fulfilled", value: true });
		await expect(g.available(receiver, child.lease)).rejects.toThrow("Stale");
		const restarted = new Goals(db);
		expect(await restarted.recover(op, async () => null)).toBeNull();
		expect(await restarted.available(e, l)).toBe(2);
		expect(await restarted.start(e, l, uuid(), "compute", 1)).toBe(false);
		const proof = async (id: string) => {
			const rows =
				await db`select actual from synthetic_destination where operation_id=${id}`;
			expect(rows).toHaveLength(1);
			return { actual: rows[0].actual, evidence: "destination receipt" };
		};
		expect(
			await Promise.all([g.recover(op, proof), restarted.recover(op, proof)]),
		).toEqual(["destination receipt", "destination receipt"]);
		expect(await restarted.available(e, l)).toBe(7);
		expect(await restarted.start(e, l, op, "compute", 1)).toBe(false);
		const [receipt] =
			await db`select spent::int,held::int from billing_usage where operation_id=${op}`;
		expect(receipt).toEqual({ spent: 3, held: 0 });
		await f.limit(f.teammate, 3);
		await expect(f.limit(f.teammate, 2)).rejects.toThrow();
	});

	const waiting = {
		progress: "waiting",
		evidence: [],
		artifacts: [],
		questions: [],
	};
	test("A47 a receiver pause can signal its parent during another handoff", async () => {
		const f = await team(),
			{ e, l } = await f.root(),
			receiver = await f.execution(f.teammate);
		const first = await f.goals.delegate(e, l, work, 3, receiver);
		let attempt: Promise<PromiseSettledResult<string>[]> | undefined;
		try {
			await db.begin(async (tx) => {
				await tx`set local lock_timeout='750ms'`;
				await tx`select 1 from agent_identity where agent_id=${receiver.agentId} for no key update`;
				attempt = Promise.allSettled([
					f.goals.delegate(e, l, work, 3, receiver),
				]);
				const end = Date.now() + 2000;
				while (true) {
					const [blocked] =
						await tx`select 1 from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1`;
					if (blocked) break;
					if (Date.now() > end) throw Error("Handoff did not reach receiver");
					await Bun.sleep(5);
				}
				await tx`update agent_identity set state='paused' where agent_id=${receiver.agentId}`;
			});
		} finally {
			await attempt;
		}
		expect((await attempt)?.[0].status).toBe("rejected");
		expect(
			await db`select id,state from commitment_task where parent=${l.task}`,
		).toEqual([{ id: first, state: "cancelled" }]);
		expect(
			await db`select event_id from commitment_event where task=${l.task}`,
		).toEqual([{ event_id: `child/${first}` }]);
	});
	for (const action of ["pause", "retire"] as const) {
		test(`A47 receiver ${action} wakes its waiting parent once`, async () => {
			const f = await team(),
				{ e, l } = await f.root(),
				receiver = await f.execution(f.teammate);
			const branch = await f.goals.delegate(e, l, work, 3, receiver);
			await f.goals.checkpoint(e, l, waiting, { reason: "child", at: null });
			await f.change(f.teammate, action);
			if (action === "pause") await f.change(f.teammate, "resume");
			const resumed = await f.goals.claim(e, l.task, 1, 60000);
			expect(resumed?.events).toEqual([`child/${branch}`]);
			if (!resumed) throw Error("Missing parent");
			expect(resumed.results).toHaveLength(0);
			await f.goals.checkpoint(e, resumed.lease, waiting, {
				reason: "done",
				at: null,
			});
			expect(await f.goals.claim(e, l.task, 1, 60000)).toBeNull();
		});
	}
	test("A47 configuration and pause preserve a scheduled root wake", async () => {
		const f = await team(),
			{ e, l } = await f.root("goal", f.teammate);
		const at = new Date(Date.now() + 30000);
		await f.goals.checkpoint(e, l, waiting, { reason: "scheduled", at });
		await f.service.configure(
			f.h,
			f.teammate.agentId,
			await f.revision(),
			"Reader",
			true,
		);
		await f.change(f.teammate, "pause");
		await f.change(f.teammate, "resume");
		const current = await f.execution(
			(await f.list()).agents.find((a) => a.agentId === f.teammate.agentId) ??
				f.teammate,
		);
		const [row] =
			await db`select state,reason,wake_at from commitment_task where id=${l.task}`;
		expect(row).toMatchObject({
			state: "waiting",
			reason: "scheduled",
			wake_at: at,
		});
		expect(await f.goals.claim(current, l.task, 1, 60000)).toBeNull();
		await db`update commitment_task set wake_at=now() where id=${l.task}`;
		expect((await f.goals.claim(current, l.task, 1, 60000))?.reason).toBe(
			"scheduled",
		);
	});

	test("A47 unauthorized steering cannot distinguish current and stale revisions", async () => {
		const f = await team();
		await f.root();
		const sibling = await f.execution(f.teammate);
		for (const revision of [1, 99])
			await expect(f.goals.steer(sibling, revision, "pause")).rejects.toThrow(
				"Task access denied",
			);
	});
	test("A47 retirement waits for the goal before fencing its identity", async () => {
		const f = await team(),
			{ e, l } = await f.root("goal", f.teammate);
		await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,expires_at) values(${f.person},'space','late',true,true,now()+interval '1 day')`;
		const late = await f.execution(f.teammate, "late");
		let creation: Promise<PromiseSettledResult<string>[]> | undefined;
		let retirement: Promise<unknown> | undefined;
		try {
			await db.begin(async (tx) => {
				await tx`select g.id from commitment_goal g join commitment_task t on t.goal=g.id where t.id=${l.task} for update of g`;
				retirement = f.change(f.teammate, "retire");
				const end = Date.now() + 2000;
				while (true) {
					const [waiting] =
						await tx`select 1 from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1`;
					if (waiting) break;
					if (Date.now() > end) throw Error("Retirement never reached goal");
					await Bun.sleep(5);
				}
				creation = Promise.allSettled([
					f.goals.create(
						late,
						work,
						new Date(Date.now() + 60000),
						"tokens",
						10,
					),
				]);
				// Observe the full chain: goal holder, retirement, then creation.
				while (true) {
					const [chain] =
						await tx`select 1 from pg_locks a join pg_locks b on a.pid=any(pg_blocking_pids(b.pid))
where not a.granted and not b.granted and pg_backend_pid()=any(pg_blocking_pids(a.pid)) limit 1`;
					if (chain) break;
					if (Date.now() > end)
						throw Error("Creation did not wait for retirement");
					await Bun.sleep(5);
				}
				await tx`select agent_id from agent_identity where agent_id=${e.agentId} for share nowait`;
			});
		} finally {
			await retirement;
		}
		expect(await creation).toMatchObject([
			{ status: "rejected", reason: { message: "Stale agent assignment" } },
		]);
		expect(
			await db`select id from commitment_goal where person_id=${f.person} and goal_id='late'`,
		).toHaveLength(0);
		await expect(f.goals.available(e, l)).rejects.toThrow();
	});
	test("A47 upgrade cancels roots of an original agent retired before attribution", async () => {
		const f = await team(),
			{ e, l } = await f.root(),
			op = uuid();
		await f.goals.start(e, l, op, "compute", 4);
		await f.goals.checkpoint(e, l, waiting, {
			reason: "scheduled",
			at: new Date(Date.now() + 30000),
		});
		// Recreate the pre-014 boundary: the historical root has no agent_task.
		await db`delete from agent_task where task=${l.task}`;
		await f.change(f.teammate, "setPrimary");
		await f.change(f.primary, "retire");
		for (let i = 0; i < 2; i++)
			await db.begin(async (tx) => {
				await tx.file(`${import.meta.dir}/migrations/014_agent_limits.sql`);
			});
		const [root] =
			await db`select g.status,g.revision,t.state,t.wake_at,a.agent_id,b.state as charge from commitment_task t join commitment_goal g on g.id=t.goal join agent_task a on a.task=t.id join billing_receipts b on b.operation_id=${op} where t.id=${l.task}`;
		expect(root).toEqual({
			status: "cancelled",
			revision: 2,
			state: "cancelled",
			wake_at: null,
			agent_id: f.primary.agentId,
			charge: "pending",
		});
		expect(
			await f.goals.recover(op, async () => ({ actual: 2, evidence: "late" })),
		).toBe("late");
	});
	test("A47 retiring a root cancels future wakes and retains late usage", async () => {
		const f = await team(),
			{ e, l } = await f.root("goal", f.teammate),
			op = uuid();
		await f.goals.start(e, l, op, "compute", 4);
		const unstarted = uuid();
		await db.begin((tx) =>
			ledger(tx).reserve(e, {
				operationId: unstarted,
				resource: "tokens",
				maximum: 2,
			}),
		);
		const [reserved] =
			await db`select state,held::int from billing_usage where operation_id=${unstarted}`;
		expect(reserved).toEqual({ state: "reserved", held: 2 });
		await f.goals.checkpoint(e, l, waiting, {
			reason: "scheduled",
			at: new Date(Date.now() + 30000),
		});
		await db`insert into personal_commitment(person_id,workspace_id,goal_id,source,grant_revision,booking,original_booking,task,revision,reason,kind,cursor,next_at,expires_at)
values(${f.person},'space','goal','direct',${e.grantRevision},'sample','{}',${l.task},1,'scheduled','once',0,now()+interval '1 minute',now()+interval '1 hour')`;
		await f.change(f.teammate, "retire");
		const [released] =
			await db`select state,held::int from billing_usage where operation_id=${unstarted}`;
		expect(released).toEqual({ state: "cancelled", held: 0 });
		const [row] =
			await db`select g.status,t.state,t.wake_at,p.state as subscription,p.next_at,b.state as receipt from commitment_goal g join commitment_task t on t.goal=g.id join personal_commitment p on p.task=t.id join billing_receipts b on b.operation_id=${op} where t.id=${l.task}`;
		expect(row).toEqual({
			status: "cancelled",
			state: "cancelled",
			wake_at: null,
			subscription: "cancelled",
			next_at: null,
			receipt: "pending",
		});
		expect(
			await f.goals.recover(op, async () => ({ actual: 3, evidence: "late" })),
		).toBe("late");
		const [usage] =
			await db`select spent::int,held::int from billing_usage where operation_id=${op}`;
		expect(usage).toEqual({ spent: 3, held: 0 });
	});
	test("A47 pause fences the sender and every descendant through resume and retirement", async () => {
		const f = await team(),
			g = f.goals,
			{ e, l } = await f.root("goal", f.teammate),
			receiver = await f.execution();
		const task = await g.delegate(e, l, work, 5, receiver);
		const child = await g.claim(receiver, task, 1, 60000);
		if (!child) throw Error();
		const race = await Promise.allSettled([
			f.change(f.teammate, "pause"),
			g.delegate(e, l, work, 1),
		]);
		expect(race[0].status).toBe("fulfilled");
		await expect(
			g.start(receiver, child.lease, uuid(), "compute", 1),
		).rejects.toThrow();
		await f.change(f.teammate, "resume");
		await f.service.configure(
			f.h,
			f.teammate.agentId,
			await f.revision(),
			"Scout",
			false,
		);
		const current = await f.execution((await f.list()).agents[1]);
		const resumed = await g.claim(current, l.task, 1, 60000);
		if (!resumed) throw Error();
		await expect(g.delegate(current, resumed.lease, work, 1)).rejects.toThrow(
			"denied",
		);
		await expect(g.wake(receiver, task, 1, "late")).rejects.toThrow();
		expect(
			(await g.inspect(current)).tasks.filter(
				(t: { parent: string | null; state: string }) =>
					t.parent && t.state !== "cancelled",
			),
		).toHaveLength(0);
		await f.change(f.teammate, "retire");
		await expect(g.available(current, resumed.lease)).rejects.toThrow();
	});

	test("A44 exhausted receiver wakes a waiting parent exactly once", async () => {
		const f = await team(),
			g = f.goals,
			{ e, l } = await f.root(),
			receiver = await f.execution(f.teammate);
		const child = await g.delegate(e, l, work, 5, receiver);
		await g.checkpoint(e, l, waiting, { reason: "child", at: null });
		for (let n = 0; n < 8; n++) {
			const c = await g.claim(receiver, child, 1, 60000);
			if (!c) throw Error("Missing claim");
			if (n === 7) {
				await g.start(receiver, c.lease, "last-attempt", "compute", 4);
				expect(await g.claim(receiver, child, 1, 60000)).toBeNull();
				expect(await g.claim(e, l.task, 1, 60000)).toBeNull();
			}
			await db`update commitment_task set lease_end=now() where id=${child}`;
		}
		expect(
			await Promise.all([
				g.claim(receiver, child, 1, 60000),
				g.claim(receiver, child, 1, 60000),
			]),
		).toEqual([null, null]);
		const resumed = await g.claim(e, l.task, 1, 60000);
		if (!resumed) throw Error("Parent stranded");
		expect(resumed.events).toEqual(["child/" + child]);
		expect(resumed.results).toEqual([]);
		expect(resumed.remaining).toBe(16);
		expect(
			await g.recover("last-attempt", async () => ({
				actual: 2,
				evidence: "late",
			})),
		).toBe("late");
		expect(await g.available(e, resumed.lease)).toBe(18);
		await g.checkpoint(e, resumed.lease, waiting, { reason: "idle", at: null });
		expect(await g.claim(receiver, child, 1, 60000)).toBeNull();
		expect(await g.claim(e, l.task, 1, 60000)).toBeNull();
	});
	test("A44 declined handoffs and expired claims cannot reset lineage bounds", async () => {
		const f = await team(),
			g = f.goals,
			{ e, l } = await f.root();
		const task = await g.delegate(e, l, work, 1);
		for (let n = 0; n < 8; n++) {
			expect(await g.claim(e, task, 1, 60000)).toBeTruthy();
			await db`update commitment_task set lease_end=now() where id=${task}`;
		}
		expect(await g.claim(e, task, 1, 60000)).toBeNull();
		await expect(g.cancelBranch(e, l, task)).rejects.toThrow(
			"Branch unavailable",
		);
		for (let n = 1; n < 8; n++) {
			const id = await g.delegate(e, l, work, 1);
			const claim = await g.claim(e, id, 1, 60000);
			if (!claim) throw Error();
			await g.cancelBranch(e, claim.lease, id);
		}
		await expect(g.delegate(e, l, work, 1)).rejects.toThrow("limit");
	});
	test("A40 deterministic backfill, new enrollment and independent connections", async () => {
		const h = headers("existing");
		const first = await agents(db, auth).discover(h);
		const digest = new Bun.CryptoHasher("sha256")
			.update("mirla:primary:existing")
			.digest("hex");
		expect(first.agents).toHaveLength(1);
		expect(first.agents[0].agentId.replaceAll("-", "")).toBe(
			digest.slice(0, 32),
		);
		const fresh = await fixture();
		expect(fresh.primary).toMatchObject({
			name: "Mirla",
			primary: true,
			state: "active",
		});
		expect(fresh.primary.agentId).not.toBe(fresh.person);
		await db.begin(async (tx) => {
			await tx.file(`${import.meta.dir}/migrations/011_agents.sql`);
			await tx.file(`${import.meta.dir}/migrations/014_agent_limits.sql`);
		});
		const reopened = new SQL(options);
		try {
			expect(await agents(reopened, auth).discover(h)).toEqual(first);
		} finally {
			await reopened.close();
		}
		await db`delete from identity_person where person_id='existing'`;
		await db`insert into identity_person(person_id) values('existing')`;
		expect((await agents(db, auth).discover(h)).agents[0].agentId).not.toBe(
			first.agents[0].agentId,
		);
	});

	test("A40 duplicate retries, request conflicts and stale edits", async () => {
		const f = await fixture(),
			input = await f.input();
		const ids = await Promise.all([
			f.service.create(f.h, input),
			f.service.create(f.h, input),
		]);
		expect(ids[0]).toBeTruthy();
		expect(ids[1]).toBe(ids[0]);
		await expect(
			f.service.create(f.h, { ...input, name: "Other" }),
		).rejects.toThrow();
		await expect(
			f.service.create(f.h, { ...input, requestId: uuid() }),
		).rejects.toThrow();
		await expect(
			f.service.pause(f.h, f.primary.agentId, input.revision),
		).rejects.toThrow();
		expect((await f.list()).agents).toHaveLength(2);
	});

	test("A41 scoped discovery, current sessions and foreign changes", async () => {
		const a = await fixture(),
			b = await fixture();
		expect(await a.service.inspect(a.h, b.primary.agentId)).toBeNull();
		await expect(a.change(b.primary, "pause")).rejects.toThrow();
		const e = await a.execution();
		await expect(b.grant(e)).rejects.toThrow();
		await expect(
			a.service.assign(e, b.primary.agentId, b.primary.revision),
		).rejects.toThrow();
		expect((await b.list()).agents).toEqual([b.primary]);
		await db`delete from "session" where id=${a.person}`;
		await expect(a.list()).rejects.toThrow();
	});

	test("A41 owner inspection never defaults missing IDs to the primary", async () => {
		const f = await fixture();
		for (const id of [null, undefined, ""]) {
			expect(await f.service.inspect(f.h, id as string)).toBeNull();
		}
		expect(await f.service.inspect(f.h, f.primary.agentId)).toEqual(f.primary);
	});

	test("A42 assigned teammates may inspect and propose without autonomous creation", async () => {
		const f = await fixture();
		await f.service.create(f.h, await f.input());
		const child = (await f.list()).agents[1];
		const e = await f.execution(child);
		const tools = f.service.forAgent(e);
		expect((await tools.discover()).agents).toEqual([child]);
		expect(await tools.inspect(child.agentId)).toEqual(child);
		expect(await tools.inspect(f.primary.agentId)).toBeNull();
		await tools.propose({ ...(await f.input()), terms });
		expect((await f.list()).proposals).toHaveLength(1);
		await f.service.grant(
			f.h,
			await f.revision(),
			e,
			child.agentId,
			"Research",
			1,
			new Date(Date.now() + 60000),
		);
		await expect(tools.create(await f.input())).rejects.toThrow();
		await f.change(child, "pause");
		await expect(tools.discover()).rejects.toThrow();
		await expect(
			tools.propose({ ...(await f.input()), terms }),
		).rejects.toThrow();
		expect((await f.list()).agents).toHaveLength(2);
	});

	test("A41 proposals survive retries and confer no authority", async () => {
		const f = await fixture(),
			e = await f.execution(),
			input = await f.input();
		const start = await f.list();
		for (const invalid of [
			input,
			{ ...input, terms: { tools: "Search" } },
			{ ...input, terms: { ...terms, duration: " " } },
		]) {
			await expect(
				f.service.forAgent(e).propose(invalid as Proposal),
			).rejects.toThrow();
		}
		expect(await f.list()).toEqual(start);
		const draft = { ...input, terms };
		await f.service.forAgent(e).propose(draft);
		await agents(db, auth).forAgent(e).propose(draft);
		await expect(
			f.service
				.forAgent(e)
				.propose({ ...draft, terms: { ...terms, contact: "Email" } }),
		).rejects.toThrow();
		expect((await f.list()).proposals).toEqual([
			{
				requestId: input.requestId,
				agentId: f.primary.agentId,
				name: input.name,
				responsibility: input.responsibility,
				terms,
			},
		]);
		await expect(
			f.service.forAgent(e).create(await f.input()),
		).rejects.toThrow();
		await f.grant(e);
		await expect(f.service.forAgent(e).create(input)).rejects.toThrow();
		expect((await f.list()).agents).toHaveLength(1);
	});

	test("A42 concurrent creation consumes one grant, retries return the receipt and children inherit nothing", async () => {
		const f = await fixture(),
			e = await f.execution();
		await f.grant(e);
		const input = await f.input();
		const results = await Promise.allSettled(
			[input, { ...input, requestId: uuid() }].map((i) =>
				f.service.forAgent(e).create(i),
			),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const [receipt] =
			await db`select request_id,result_id from agent_request where person_id=${f.person}`;
		expect(
			await f.service
				.forAgent(e)
				.create({ ...input, requestId: receipt.request_id }),
		).toBe(receipt.result_id);
		await expect(
			f.service.forAgent(e).create(await f.input()),
		).rejects.toThrow();
		const other = await f.execution();
		await expect(
			f.service
				.forAgent(other)
				.create({ ...input, requestId: receipt.request_id }),
		).rejects.toThrow();
		const child = (await f.list()).agents[1];
		expect(child.initiative).toBe(false);
		const tools = f.service.forAgent(e);
		expect((await tools.discover()).agents).toEqual([f.primary]);
		expect(await tools.inspect(child.agentId)).toBeNull();
		expect(await tools.inspect(f.primary.agentId)).toEqual(f.primary);
		await f.service.configure(
			f.h,
			child.agentId,
			await f.revision(),
			"Atlas",
			true,
		);
		const next = await f.execution((await f.list()).agents[1]);
		await f.service.forAgent(next).propose({ ...(await f.input()), terms });
		await expect(
			f.service.forAgent(next).create(await f.input()),
		).rejects.toThrow();
		await expect(
			f.service.assign(e, child.agentId, child.revision),
		).rejects.toThrow();
	});

	test("A42 expiry, revocation and changed authority deny creation", async () => {
		const f = await fixture(),
			e = await f.execution();
		await f.grant(e);
		await db`update agent_assignment set expires_at=now() where execution_id=${e.executionId}`;
		await expect(
			f.service.forAgent(e).create(await f.input()),
		).rejects.toThrow();
		await f.grant(e);
		await f.grant(e, 0);
		await expect(
			f.service.forAgent(e).create(await f.input()),
		).rejects.toThrow();
		await f.grant(e);
		await db`update identity_person set paused=true where person_id=${f.person}`;
		await expect(
			f.service.forAgent(e).create(await f.input()),
		).rejects.toThrow();
		expect((await f.list()).agents).toEqual([f.primary]);
	});

	test("A42 roster cap includes paused agents and survives competing creators", async () => {
		const f = await fixture();
		await db`update agent_roster set capacity=2 where person_id=${f.person}`;
		const e = await f.execution();
		await f.grant(e);
		const first = await f.input(),
			second = await f.input();
		const results = await Promise.allSettled([
			f.service.forAgent(e).create(first),
			f.service.create(f.h, second),
		]);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const child = (await f.list()).agents[1];
		await f.change(child, "pause");
		await expect(f.service.create(f.h, await f.input())).rejects.toThrow();
		expect((await f.list()).agents).toHaveLength(2);
	});

	test("A42 failed receipt rolls back the grant, identity and revision", async () => {
		const f = await fixture(),
			e = await f.execution();
		await f.grant(e);
		const input = await f.input();
		await db`alter table agent_request add constraint reject_fixture check (name <> 'Rejected fixture')`.simple();
		try {
			await expect(
				f.service.forAgent(e).create({ ...input, name: "Rejected fixture" }),
			).rejects.toThrow();
			expect(await f.revision()).toBe(input.revision);
			expect((await f.list()).agents).toEqual([f.primary]);
			expect(await f.service.forAgent(e).create(input)).toBeTruthy();
		} finally {
			await db`alter table agent_request drop constraint reject_fixture`.simple();
		}
	});

	test("A40 competing transfers choose one primary and fence both sides", async () => {
		const f = await fixture();
		await f.service.create(f.h, await f.input());
		await f.service.create(f.h, await f.input());
		for (const a of (await f.list()).agents.slice(1))
			await f.service.configure(
				f.h,
				a.agentId,
				await f.revision(),
				a.name,
				true,
			);
		const { revision, agents } = await f.list();
		const contenders = agents.slice(1);
		const assignments = await Promise.all(
			contenders.map((a) => f.execution(a)),
		);
		const results = await Promise.allSettled(
			contenders.map((a) => f.service.setPrimary(f.h, a.agentId, revision)),
		);
		expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
		const winner = results.findIndex((r) => r.status === "fulfilled");
		await db.begin(async (tx) => {
			await tx.file(`${import.meta.dir}/migrations/011_agents.sql`);
			await tx.file(`${import.meta.dir}/migrations/014_agent_limits.sql`);
		});
		const [mapping] =
			await db`select original_id from agent_roster where person_id=${f.person}`;
		expect(mapping.original_id).toBe(f.primary.agentId);
		const next = await f.list();
		expect(next.agents.filter((a) => a.primary).map((a) => a.agentId)).toEqual([
			contenders[winner].agentId,
		]);
		await expect(
			f.service
				.forAgent(assignments[winner])
				.propose({ ...(await f.input()), terms }),
		).rejects.toThrow();
		await f.service
			.forAgent(assignments[1 - winner])
			.propose({ ...(await f.input()), terms });
	});

	test("A41 mandate and home survive rename and restart", async () => {
		const f = await fixture();
		const id = await f.service.create(f.h, await f.input());
		if (!id) throw Error("Missing identity");
		const child = (await f.list()).agents[1];
		await f.service.configure(f.h, id, await f.revision(), "Atlas", false);
		const reopened = new SQL(options);
		try {
			const agent = await agents(reopened, auth).inspect(f.h, id);
			expect(agent).toMatchObject({
				name: "Atlas",
				responsibility: "Research",
				homeId: child.homeId,
				initiative: false,
			});
			expect(agent?.revision).not.toBe(child.revision);
			expect(child.homeId).not.toBe(f.primary.homeId);
		} finally {
			await reopened.close();
		}
	});

	test("A42 grant binds responsibility and rejects undelegated rights", async () => {
		const f = await fixture(),
			e = await f.execution();
		await f.grant(e);
		const input = await f.input(),
			tools = f.service.forAgent(e);
		await expect(
			tools.create({ ...input, responsibility: "Contact people" }),
		).rejects.toThrow();
		const excess = { ...input, initiative: true };
		await expect(tools.create(excess)).rejects.toThrow();
		const [a, b] = await Promise.all([
			tools.create(input),
			tools.create(input),
		]);
		expect(a).toBe(b);
		await expect(
			tools.create({ ...input, responsibility: "Other" }),
		).rejects.toThrow();
		expect((await f.list()).agents).toHaveLength(2);
	});

	test("A47 pause, resume, transfer and retirement fence old assignments permanently", async () => {
		const f = await fixture();
		await expect(f.change(f.primary, "pause")).rejects.toThrow();
		await expect(f.change(f.primary, "retire")).rejects.toThrow();
		const original = await f.execution();
		await f.service.create(f.h, await f.input());
		const child = (await f.list()).agents[1];
		await f.change(child, "setPrimary");
		await expect(
			f.service.forAgent(original).propose({ ...(await f.input()), terms }),
		).rejects.toThrow();
		const previous = (await f.list()).agents[1];
		const e = await f.execution(previous);
		await f.grant(e);
		await f.change(previous, "pause");
		await expect(
			f.service.forAgent(e).propose({ ...(await f.input()), terms }),
		).rejects.toThrow();
		await expect(f.change(previous, "setPrimary")).rejects.toThrow();
		await f.change(previous, "resume");
		await expect(
			f.service.forAgent(e).create(await f.input()),
		).rejects.toThrow();
		await expect(f.execution(previous)).rejects.toThrow();
		const resumed = (await f.list()).agents[1];
		const current = await f.execution(resumed);
		await expect(
			f.service.forAgent(current).create(await f.input()),
		).rejects.toThrow();
		await f.change(resumed, "retire");
		await expect(
			f.service.forAgent(current).propose({ ...(await f.input()), terms }),
		).rejects.toThrow();
		await expect(f.change(resumed, "resume")).rejects.toThrow();
		const reopened = new SQL(options);
		try {
			const service = agents(reopened, auth);
			const replacement = await service.create(f.h, {
				...(await f.input()),
				name: "Mirla",
			});
			expect(replacement).not.toBe(resumed.agentId);
			expect((await service.inspect(f.h, resumed.agentId))?.state).toBe(
				"retired",
			);
		} finally {
			await reopened.close();
		}
	});
});
