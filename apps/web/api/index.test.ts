import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { SQL } from "bun";
import { Billing } from "../../../packages/billing";
import { Events } from "../../../packages/commitments/events";
import { Goals } from "../../../packages/commitments/goals";
import {
	createAuth,
	createIdentity,
	type Execution,
} from "../../../packages/identity";
import { createMemory } from "../../../packages/memory";
import { createWorkspace } from "../../../packages/workspace";
import { parse } from "./contract";
import { personalApi } from "./index";

const host = process.env.MIRLA_TEST_SOCKET;
if (host && !host.startsWith("/")) throw Error("Local socket required");
const root = `${import.meta.dir}/../../../packages`;
// Use the same isolated pg dependency as the identity package.
const { Pool } = createRequire(`${root}/identity/package.json`)("pg");
const database = `controls_${crypto.randomUUID().replaceAll("-", "")}`;
const origin = "http://localhost:3000";
const scope = { workspaceId: "one", goalId: "report" };
const chat = { envelope: Symbol() };
const channel = { channel: "chat", subject: "synthetic" };
const channels = {
	async message(input: unknown) {
		return input === chat.envelope ? channel : null;
	},
	async link(proof: unknown, id: string) {
		return proof === chat.envelope && id === alice.id
			? { ...channel, proofId: "unique" }
			: null;
	},
};
const verify = async () => ["synthetic check"];
const mandate = {
	outcome: "Compare",
	success: "Verified",
	audience: "Owner",
	inputs: {},
	stop: "Done",
	capabilities: ["compute", "publish", "schedule_followup"],
};
const future = (minutes: number) => new Date(Date.now() + minutes * 60000);
let db: SQL,
	admin: SQL,
	pool: Parameters<typeof createAuth>[0],
	auth: ReturnType<typeof createAuth>,
	identity: ReturnType<typeof createIdentity>,
	api: ReturnType<typeof personalApi>,
	goals: Goals;
let alice: Awaited<ReturnType<typeof signup>>, bob: typeof alice;
async function signup(name: string) {
	const { headers, response } = await auth.api.signUpEmail({
		body: {
			email: `${name}@example.test`,
			name,
			password: crypto.randomUUID(),
		},
		returnHeaders: true,
	});
	const cookie = headers.get("set-cookie")?.split(";")[0];
	if (!cookie) throw Error("No session");
	return {
		id: response.user.id,
		headers: new Headers({
			cookie,
			origin,
			"content-type": "application/json",
		}),
	};
}
async function request(body: object, account = alice, status = 200) {
	const res = await api(
		new Request(`${origin}/api/personal`, {
			method: "POST",
			headers: account.headers,
			body: JSON.stringify(body),
		}),
	);
	expect(res.headers.get("cache-control")).toContain("no-store");
	expect(res.status).toBe(status);
	const json = await res.json();
	expect(JSON.stringify(json)).not.toMatch(
		/executionId|session_id|fence|password|cookie/i,
	);
	return json.result;
}
async function admit(
	goalId: string,
	actor: typeof alice | typeof chat = alice,
	source: string | null = null,
): Promise<Execution> {
	const e = await identity.admit(actor, { ...scope, goalId }, source);
	if (!e) throw Error("Missing grant");
	return e;
}
test("strict controls reject injected authority, invalid scope and ambiguous dates", () => {
	for (const command of [
		{ op: "constructor" },
		Object.assign(Object.create({ op: "personal" }), { extra: 1 }),
		{ op: "personal", personId: "other" },
		{ op: "goal", ...scope, workspaceId: " " },
		{ op: "goal", ...scope, goalId: ["report"] },
		{ op: "cancel", ...scope, executionId: "untrusted" },
		{
			op: "steer",
			...scope,
			revision: 1,
			outcome: "update",
			deadline: "2030-02-30",
		},
	])
		expect(parse(command)).toBeNull();
});
describe.skipIf(!host)("PA-01/02/05/10/18/21–23 authenticated controls", () => {
	beforeEach(async () => {
		const options = { path: host, database, username: "synthetic", port: 5432 };
		admin = new SQL({ ...options, database: "postgres" });
		await admin`create database ${admin(database)}`.simple();
		db = new SQL(options);
		pool = new Pool({ host, database, user: "synthetic", port: 5432 });
		for (const path of [
			"identity/migrations/001_identity",
			"billing/migrations/002_billing",
			"workspace/migrations/003_workspace",
			"memory/migrations/004_memory",
			"commitments/goals/migrations/005_goals",
			"observability/migrations/006_observability",
			"commitments/events/migrations/007_events",
			"commitments/goals/migrations/008_event_order",
		])
			await db.file(`${root}/${path}.sql`);
		await db.begin(async (tx) => {
			await tx.file(`${root}/agents/migrations/011_agents.sql`);
			await tx.file(`${root}/workspace/migrations/013_agent_isolation.sql`);
			await tx.file(`${root}/agents/migrations/014_agent_limits.sql`);
		});
		auth = createAuth(pool, origin, crypto.randomUUID() + crypto.randomUUID());
		identity = createIdentity(pool, auth, channels);
		api = personalApi({ auth, origin, db, pool, channels, verify });
		goals = new Goals(db);
		alice = await signup("alice");
		bob = await signup("bob");
		await request({ op: "directory" }, alice, 401);
		await pool.query(`update "user" set "emailVerified"=true;
 insert into identity_person(person_id,work,notify) select id,true,true from "user";
 insert into identity_workspace(workspace_id,work,notify) values('one',true,true);
 insert into identity_member(person_id,workspace_id,role) select id,'one','owner' from "user";
 insert into identity_goal(person_id,workspace_id,goal_id,work,notify,expires_at)
 select id,'one',g,true,true,now()+interval '1 day' from "user" cross join (values('report'),('other'),('usage'),('schedule')) goals(g);
 insert into identity_source(person_id,workspace_id,goal_id,source_id)
 select person_id,workspace_id,goal_id,s from identity_goal cross join (values('a'),('b')) sources(s)`);
		expect(await identity.link(alice.headers, chat.envelope)).toBeTrue();
	});
	afterEach(async () => {
		await pool.end();
		await db.close();
		await admin`drop database ${admin(database)}`.simple();
		await admin.close();
	});
	test("HTTP guards enforce the endpoint, verb and JSON media type", async () => {
		const url = `${origin}/api/personal`;
		expect((await api(new Request(origin))).status).toBe(404);
		const wrong = await api(new Request(url));
		expect(wrong.status).toBe(405);
		expect(wrong.headers.get("allow")).toBe("POST");
		const headers = new Headers(alice.headers);
		headers.set("content-type", "text/plain");
		await request({ op: "personal" }, { ...alice, headers }, 403);
		headers.set("content-type", "Application/JSON; charset=utf-8");
		await request({ op: "personal" }, { ...alice, headers });
		expect(
			(await api(new Request(url, { method: "POST", headers, body: "{" })))
				.status,
		).toBe(400);
	});
	test("personal reads once and scoped controls detect concurrent session revocation", async () => {
		let reads = 0;
		const tracked = new Proxy(auth, {
			get(target, field) {
				if (field !== "api") return Reflect.get(target, field);
				return {
					async getSession(options: { headers: Headers }) {
						if (++reads === 2)
							await db`delete from "session" where "userId"=${alice.id}`;
						return target.api.getSession(options);
					},
				};
			},
		});
		api = personalApi({ auth: tracked, origin, db, pool, channels, verify });
		await request({ op: "personal" });
		expect(reads).toBe(1);
		reads = 0;
		await request({ op: "directory" }, alice, 401);
	});
	test("session store failures are redacted service errors", async () => {
		const unavailable = new Proxy(auth, {
			get(target, field) {
				if (field !== "api") return Reflect.get(target, field);
				return {
					async getSession() {
						throw Error("Session store unavailable");
					},
				};
			},
		});
		const handler = personalApi({
			auth: unavailable,
			origin,
			db,
			pool,
			channels,
			verify,
		});
		const response = await handler(
			new Request(`${origin}/api/personal`, {
				method: "POST",
				headers: alice.headers,
				body: JSON.stringify({ op: "directory" }),
			}),
		);
		expect(response.status).toBe(503);
		expect(await response.json()).toEqual({ error: "unavailable" });
	});
	test("database constraint conflicts are distinct from service outages", async () => {
		await db`alter table identity_source add constraint keep_active check (active)`;
		const [source] = await request({ op: "sources", ...scope });
		await request(
			{
				op: "disconnect",
				...scope,
				sourceId: source.sourceId,
				revision: source.revision,
			},
			alice,
			409,
		);
		await db`alter table identity_person add constraint keep_running check (not paused)`;
		await request(
			{
				op: "setPersonal",
				...(await request({ op: "personal" })),
				paused: true,
			},
			alice,
			409,
		);
		await db`alter table identity_source rename to offline_source`;
		await request({ op: "sources", ...scope }, alice, 503);
	});
	test("manual edits move one-time and weekly commitments", async () => {
		const e = await admit("schedule");
		const s = { ...scope, goalId: "schedule", sourceId: null };
		await goals.create(
			e,
			{ ...mandate, capabilities: [...mandate.capabilities, "create_routine"] },
			future(600),
			"tokens",
			10,
		);
		const events = new Events(db, () => {
			throw Error("No intake");
		});
		const booking = { revision: 1, reason: "Review", expiresAt: future(500) };
		const once = await events.book(e, {
			...booking,
			key: "one",
			kind: "once",
			at: future(10),
		});
		const at = future(30).toISOString();
		await request({ ...s, op: "moveCommitment", id: once, at });
		const weekly = (d: Date) => ({
			zone: "UTC",
			isoDay: d.getUTCDay() || 7,
			time: d.toISOString().slice(11, 16),
		});
		const id = await events.book(e, {
			...booking,
			key: "week",
			kind: "weekly",
			weekly: weekly(future(60)),
		});
		const target = future(120);
		target.setUTCSeconds(0, 0);
		const move = { ...s, op: "moveWeekly", id, ...weekly(target) };
		for (const invalid of [
			{ zone: "Invalid/Zone" },
			{ zone: "+05:30" },
			{ isoDay: 8 },
			{ isoDay: 0 },
			{ time: "24:00" },
			{ time: "09:60" },
			{ time: "1:00" },
		])
			await request({ ...move, ...invalid }, alice, 400);
		await request(move);
		expect(await request({ ...s, op: "commitments" })).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: once, next: at }),
				expect.objectContaining({
					id,
					next: target.toISOString(),
					weekly: weekly(target),
				}),
			]),
		);
	});
	test("A1 A25 private histories, fixed revision shares, role changes and revoked previews", async () => {
		const files = createWorkspace(pool, identity, verify);
		const a = await admit("report"),
			b = await admit("report", bob);
		const project = await files.createProject(a, "work");
		const other = await files.createProject(b, "work");
		const first = await files.importFile(
			a,
			project,
			"report.txt",
			Buffer.from("first"),
		);
		await files.importFile(b, other, "report.txt", Buffer.from("second"));
		expect(await request({ op: "projects", ...scope }, bob)).toEqual([
			{ projectId: other, name: "work" },
		]);
		expect(
			await request({ op: "history", ...scope, projectId: project }, bob),
		).toEqual([]);
		const file = { ...scope, revisionId: first.revision.revisionId };
		await request({ op: "preview", ...file }, bob, 409);
		const { shareId } = await request({
			op: "share",
			...file,
			recipient: bob.id,
		});
		expect(await request({ op: "shares", ...file })).toEqual([
			{ shareId, recipient: bob.id, revokedAt: null },
		]);
		expect(await request({ op: "shares", ...file }, bob)).toEqual([]);
		const candidate = await files.stage(a, {
			projectId: project,
			path: "report.txt",
			baseId: file.revisionId,
			content: Buffer.from("private"),
			provenance: first.revision.provenance,
		});
		expect(await files.publish(a, candidate.revisionId)).toBe("published");
		for (const op of ["preview", "export"])
			expect((await request({ op, ...file }, bob)).base64).toBe(
				Buffer.from("first").toString("base64"),
			);
		await request(
			{ op: "export", ...scope, revisionId: candidate.revisionId },
			bob,
			409,
		);
		expect(
			(
				await request({
					op: "diff",
					...scope,
					revisionId: candidate.revisionId,
				})
			).before.revisionId,
		).toBe(file.revisionId);
		await request({ op: "revoke", ...scope, shareId });
		await request({ op: "preview", ...file }, bob, 409);
		expect(
			(await request({ op: "restore", ...file, baseId: candidate.revisionId }))
				.status,
		).toBe("published");
		await db`update identity_member set role='viewer' where person_id=${bob.id}`;
		await request(
			{
				op: "share",
				...scope,
				revisionId: (await files.history(await admit("report", bob), other))[0]
					.revisionId,
				recipient: alice.id,
			},
			bob,
			409,
		);
		await request({ op: "usage", ...scope }, bob, 403);
		const disconnect = {
			op: "disconnect",
			...scope,
			sourceId: "a",
			revision: "1",
		};
		await request(disconnect, bob, 403);
		await request({ ...disconnect, goalId: "missing" }, alice, 403);
		expect(await identity.recheck(b)).toBeNull();
	});
	test("A20 source disconnection fences chat and cached evidence independently", async () => {
		const e = await admit("report", chat, "a"),
			unrelated = await admit("report", chat, "b");
		const memory = createMemory(pool, identity);
		const claim = {
			subject: "format",
			assertion: "blue",
			expiresAt: future(30),
		};
		const fact = await memory.remember(e, { collection: "private" }, claim);
		const query = { op: "memory", ...scope, sourceId: "a", text: "", limit: 5 };
		expect((await request(query)).items[0].revision).toBe(fact.revision);
		const updated = await request({
			op: "correct",
			...scope,
			sourceId: "a",
			...claim,
			revision: fact.revision,
			assertion: "green",
		});
		expect((await request(query)).items[0].assertion).toBe("green");
		await request({
			op: "forget",
			...scope,
			sourceId: "a",
			revision: updated.revision,
		});
		expect((await request(query)).items).toEqual([]);
		const [source] = await request({ op: "sources", ...scope });
		const revoke = {
			op: "disconnect",
			...scope,
			sourceId: "a",
			revision: source.revision,
		};
		await request(revoke);
		await request(revoke, alice, 409);
		expect(await identity.recheck(e)).toBeNull();
		expect(await identity.recheck(unrelated)).not.toBeNull();
		await request(query, alice, 403);
	});
	test("A22 web steering and chat cancellation fence a leased child and preserve another goal", async () => {
		await db`update identity_person set initiative=true where person_id=${alice.id}`;
		await db`update agent_identity set initiative=true where person_id=${alice.id}`;
		await db`update identity_workspace set initiative=true where workspace_id='one'`;
		await db`update identity_goal set initiative=true where person_id=${alice.id} and goal_id='report'`;
		const e = await admit("report"),
			linked = await admit("report", chat);
		const root = await goals.create(e, mandate, future(40), "tokens", 10);
		const other = await admit("other");
		const otherRoot = await goals.create(
			other,
			mandate,
			future(30),
			"tokens",
			10,
		);
		const lease = (await goals.claim(e, root, 1, 60000))?.lease;
		if (!lease) throw Error();
		const deadline = future(35);
		await request({
			op: "steer",
			...scope,
			revision: 1,
			outcome: mandate.outcome,
			deadline,
		});
		expect((await goals.inspect(linked)).deadline).toEqual(deadline);
		await request({ op: "pause", ...scope, revision: 1 }, alice, 409);
		const fresh = (await goals.claim(linked, root, 2, 60000))?.lease;
		if (!fresh) throw Error();
		const child = await goals.delegate(linked, fresh, mandate, 3);
		await expect(goals.claim(e, child, 2, 60000)).rejects.toThrow(
			"Task access denied",
		);
		const worker = await goals.claim(linked, child, 2, 60000);
		if (!worker) throw Error();
		expect((await request({ op: "goal", ...scope })).remaining).toBe(7);
		await goals.steer(linked, 2, "cancel");
		expect((await request({ op: "goal", ...scope })).status).toBe("cancelled");
		await expect(
			goals.checkpoint(linked, worker.lease, {
				progress: "late",
				evidence: [],
				questions: [],
				artifacts: [],
			}),
		).rejects.toThrow("Stale lease");
		await expect(
			goals.publish(e, lease, "report", null, "late"),
		).rejects.toThrow("Stale lease");
		expect(await goals.claim(other, otherRoot, 1, 60000)).not.toBeNull();
		expect(
			(await request({ op: "goal", ...scope, goalId: "other" })).status,
		).toBe("active");
	});
	test("A26 A31 A32 inspect independent clocks, partial work and pending usage, cancel and pause at zero capacity", async () => {
		const s = { ...scope, goalId: "usage" };
		const e = await admit("usage");
		const billing = new Billing(db);
		await billing.setLimit("person", alice.id, "tokens", 4);
		await billing.setLimit("workspace", "one", "tokens", 4);
		const deadline = future(45);
		const mandateExpiresAt = (await identity.recheck(e))?.expiresAt;
		if (!mandateExpiresAt) throw Error("Missing mandate expiry");
		const root = await goals.create(e, mandate, deadline, "tokens", 6);
		const worker = await goals.claim(e, root, 1, 60000);
		if (!worker) throw Error();
		const progress = {
			progress: "partial",
			artifacts: ["draft"],
			evidence: ["input"],
			questions: ["more?"],
		};
		await goals.checkpoint(e, worker.lease, progress);
		expect(
			await goals.start(e, worker.lease, "partial", "compute", 4),
		).toBeTrue();
		await expect(goals.delegate(e, worker.lease, mandate, 3)).rejects.toThrow(
			"Share unavailable",
		);
		const view = await request({ op: "goal", ...s });
		expect(view).toMatchObject({
			mandate,
			remaining: 2,
			ceiling: 6,
			tasks: [
				{ checkpoint: progress, lease_end: worker.leaseEndsAt.toISOString() },
			],
		});
		expect(view.deadline).toBe(deadline.toISOString());
		expect(view.mandateExpiresAt).toBe(mandateExpiresAt.toISOString());
		expect(
			(await request({ op: "usage", ...s })).balances.map(
				(b: { available: number }) => b.available,
			),
		).toEqual([0, 0]);
		await request({ op: "cancel", ...s });
		expect((await request({ op: "usage", ...s })).receipts).toMatchObject([
			{ state: "pending", held: 4 },
		]);
		const [source] = await request({ op: "sources", ...s });
		await request({
			op: "disconnect",
			...s,
			sourceId: "a",
			revision: source.revision,
		});
		const schedule = { ...scope, goalId: "schedule", sourceId: null };
		const timer = await admit("schedule");
		await goals.create(timer, mandate, future(45), "tokens", 10);
		let now = new Date();
		const events = new Events(
			db,
			() => new Uint8Array(),
			() => now,
		);
		const id = await events.book(timer, {
			kind: "once",
			at: future(5),
			key: "check",
			reason: "inspect",
			expiresAt: future(30),
			revision: 1,
		});
		await request({ op: "editCommitment", ...schedule, id, action: "pause" });
		expect((await request({ op: "commitments", ...schedule }))[0].state).toBe(
			"paused",
		);
		await request({ op: "editCommitment", ...schedule, id, action: "resume" });
		const personal = await request({ op: "personal" });
		await request({ op: "setPersonal", ...personal, paused: true });
		await request({ op: "setPersonal", ...personal }, alice, 409);
		expect(await identity.recheck(timer)).toBeNull();
		expect((await request({ op: "usage", ...s })).cancelled).toBeTrue();
		await goals.recover("partial", async () => ({
			actual: 2,
			evidence: "verified",
		}));
		await request({
			op: "setPersonal",
			...(await request({ op: "personal" })),
			paused: false,
		});
		expect((await request({ op: "goal", ...s })).effects).toMatchObject([
			{ evidence: "verified", spent: 2, held: 0 },
		]);
		expect((await request({ op: "usage", ...s })).receipts).toHaveLength(1);
		expect(await request({ op: "commitments", ...schedule })).toEqual([]);
		now = future(10);
		expect((await events.due(await admit("schedule"))).wakes).toEqual([]);
		expect(
			await goals.recover("partial", async () => {
				throw Error("Unexpected replay");
			}),
		).toBe("verified");
		expect(await identity.recheck(timer)).toBeNull();
	});
	test("PA-02 independent consent, stale grant, invalid scope, origin and revoked session", async () => {
		const s = { ...scope, goalId: "other" };
		const grant = await request({ op: "grant", ...s });
		const change = {
			op: "setGrant",
			...s,
			...grant.settings,
			revision: grant.revision,
			notify: false,
		};
		await request(change);
		await request(change, alice, 409);
		expect((await identity.inspect(chat, s))?.effective).toMatchObject({
			work: true,
			notify: false,
		});
		await request(
			{ op: "usage", ...scope, workspaceId: "outside" },
			alice,
			403,
		);
		const headers = new Headers(alice.headers);
		headers.set("origin", "https://outside.example.test");
		await request({ op: "cancel", ...s }, { ...alice, headers }, 403);
		expect(await request({ op: "directory" })).toHaveLength(4);
		const files = createWorkspace(pool, identity, verify);
		const e = await admit("report");
		const project = await files.createProject(e, "cached");
		const file = await files.importFile(
			e,
			project,
			"cached.txt",
			Buffer.from("preview"),
		);
		const preview = {
			op: "preview",
			...scope,
			revisionId: file.revision.revisionId,
		};
		await request(preview);
		await db`delete from "session" where "userId"=${alice.id}`;
		await request({ op: "directory" }, alice, 401);
		await request(preview, alice, 401);
	});
});
