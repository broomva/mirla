import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import type { Execution } from "../identity";
import { type Agent, agents, type Proposal } from "./index";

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
	async function execution(agent: Agent = primary) {
		const [e] =
			await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,person_id from identity_authority where person_id=${person}
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
		await service.assign(e, agent.agentId, agent.revision);
		return e as Execution;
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

describe.skipIf(!socket)("PA-24 / PA-25 durable teammates", () => {
	beforeAll(async () => {
		admin = new SQL({ ...options, database: "postgres" });
		await admin`create database ${admin(database)}`.simple();
		db = new SQL(options);
		await db.file(`${import.meta.dir}/../identity/migrations/001_identity.sql`);
		await enroll("existing");
		await db.begin(async (tx) => {
			await tx.file(`${import.meta.dir}/migrations/011_agents.sql`);
		});
		await db`insert into identity_workspace(workspace_id,work,initiative) values('space',true,true)`;
	});
	afterAll(async () => {
		await db.close();
		await admin`drop database ${admin(database)}`.simple();
		await admin.close();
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
