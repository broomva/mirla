import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Pool } from "pg";
import { type ChannelVerifier, createAuth, createIdentity } from "./index";

const host = process.env.MIRLA_TEST_SOCKET;
if (host && !host.startsWith("/"))
	throw Error("A local PostgreSQL socket directory is required");
const options = { host, user: "synthetic", database: "postgres" };
const secret = crypto.randomUUID() + crypto.randomUUID();
const scope = { workspaceId: "one", goalId: "report" };
const other = { ...scope, workspaceId: "two" };
const channel = { channel: "chat", subject: "subject" };
const chat = { envelope: Symbol() };
const proof = Symbol();
const yes = { work: true, notify: true, initiative: true };
let db: Pool;
let schema: string;
let auth: ReturnType<typeof createAuth>;
let service: ReturnType<typeof createIdentity>;
let alice: { headers: Headers; id: string };
let bob: typeof alice;
const verifier: ChannelVerifier = {
	async message(envelope) {
		return envelope === chat.envelope ? channel : null;
	},
	async link(input, id) {
		return input === proof && id === alice.id
			? { ...channel, proofId: "once" }
			: null;
	},
};
function connect() {
	db = new Pool({ ...options, options: `-c search_path=${schema}` });
	auth = createAuth(db, "http://localhost:3000", secret);
	service = createIdentity(db, auth, verifier);
}
async function signup(name: string) {
	const result = await auth.api.signUpEmail({
		body: {
			email: `${name}@example.test`,
			password: crypto.randomUUID(),
			name,
		},
		returnHeaders: true,
	});
	const cookie = result.headers.get("set-cookie")?.split(";")[0];
	if (!cookie) throw Error("Missing session");
	return { headers: new Headers({ cookie }), id: result.response.user.id };
}
async function admit(
	origin: typeof alice | typeof chat = alice,
	source: string | null = null,
	target = scope,
) {
	const e = await service.admit(origin, target, source);
	if (!e) throw Error("Expected an execution");
	return e;
}
describe.skipIf(!host)("PA-01 / PA-02 local PostgreSQL", () => {
	beforeEach(async () => {
		schema = `test_${crypto.randomUUID().replaceAll("-", "")}`;
		connect();
		await db.query(`create schema ${schema}`);
		await db.query(
			await Bun.file(`${import.meta.dir}/migrations/001_identity.sql`).text(),
		);
		alice = await signup("alice");
		bob = await signup("bob");
		expect(await service.link(alice.headers, proof)).toBe(false);
		await db.query(`update "user" set "emailVerified"=true;
 insert into identity_person(person_id,work,notify,initiative) select id,true,true,true from "user";
 insert into identity_workspace(workspace_id,work,notify,initiative) values ('one',true,true,true),('two',true,true,true)`);
		await db.query(
			`insert into identity_member(person_id,workspace_id,role) values ($1,'one','owner'),($2,'two','editor')`,
			[alice.id, bob.id],
		);
		await db.query(`insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at)
 select person_id,workspace_id,goal,true,true,true,now()+interval '1 day' from identity_member cross join (values('report'),('other')) goals(goal);
 insert into identity_source(person_id,workspace_id,goal_id,source_id)
 select person_id,workspace_id,goal_id,source from identity_goal cross join (values('a'),('b')) sources(source)`);
	});
	afterEach(async () => {
		try {
			await db.query(`drop schema ${schema} cascade`);
		} finally {
			await db.end();
		}
	});

	test("A1: verified links survive restart, reject proof replay and isolate tenant and role changes", async () => {
		expect(await service.admit(alice, other)).toBeNull();
		expect(await service.admit(bob, scope)).toBeNull();
		expect(await service.admit(chat, scope)).toBeNull();
		expect(await service.link(alice.headers, {})).toBe(false);
		expect(await service.link(bob.headers, proof)).toBe(false);
		const web = await admit();
		const second = await admit(bob, null, other);
		expect(web.executionId).not.toBe(alice.id);
		expect(
			await service.recheck({ ...web, executionId: "invalid" }),
		).toBeNull();
		expect(await service.recheck({ ...web, goalId: "other" })).toBeNull();
		expect(await service.admit(alice, { ...scope, goalId: " " })).toBeNull();
		expect(
			await service.admit(alice, { ...scope, goalId: "missing" }),
		).toBeNull();
		expect(await service.recheck({ ...web, workspaceId: "two" })).toBeNull();
		expect(await service.recheck({ ...web, grantRevision: " " })).toBeNull();
		expect(await service.recheck({ ...web, personId: bob.id })).toBeNull();
		await db.end();
		connect();
		expect((await service.recheck(web))?.work).toBe(true);
		expect(
			(
				await Promise.all([
					service.link(alice.headers, proof),
					service.link(alice.headers, proof),
				])
			).sort(),
		).toEqual([false, true]);
		const linked = await admit(chat);
		expect(linked.personId).toBe(web.personId);
		expect(await service.admit({ envelope: channel }, scope)).toBeNull();
		await db.end();
		connect();
		expect((await admit(chat)).personId).toBe(alice.id);
		await db.query(
			"update identity_member set role='viewer' where workspace_id='one'",
		);
		expect(await service.recheck(linked)).toBeNull();
		expect(await service.recheck(web)).toBeNull();
		expect(await service.recheck(await admit())).toMatchObject({
			role: "viewer",
			work: false,
			notify: false,
			initiative: false,
		});
		expect((await service.recheck(second))?.work).toBe(true);
		expect(await service.admit(alice, scope, "a")).toBeNull();
		const viewer = await service.inspect(alice, scope);
		if (!viewer) throw Error("No viewer");
		expect(
			await service.changeGoal(alice, scope, viewer.revision, {
				...viewer.settings,
				...yes,
			}),
		).toBe(false);
		await db.query(
			"update identity_member set role='owner' where workspace_id='one'",
		);
		expect(await service.recheck(web)).toBeNull();
		const current = await admit(chat);
		expect(
			await service.unlink(alice.headers, channel.channel, channel.subject),
		).toBe(true);
		expect(await service.recheck(current)).toBeNull();
		expect(await service.link(alice.headers, proof)).toBe(false);
		expect(await service.admit(chat, scope)).toBeNull();
		await db.query(
			"update identity_member set active=false where workspace_id='one'",
		);
		expect(await service.admit(alice, scope)).toBeNull();
	});
	test("A6: independent consent, pause, stale grants and session revocation", async () => {
		async function updatePersonal(settings: typeof yes & { paused: boolean }) {
			const current = await service.personal(alice.headers);
			if (!current) throw Error("Missing settings");
			expect(
				await service.setPersonal(alice.headers, current.revision, settings),
			).toBe(true);
			expect(
				await service.setPersonal(alice.headers, current.revision, current),
			).toBe(false);
		}
		const initial = await admit();
		expect(await service.recheck(initial)).toMatchObject(yes);
		await updatePersonal({
			...yes,
			notify: false,
			paused: false,
		});
		expect(await service.recheck(initial)).toBeNull();
		const silent = await admit();
		expect(await service.recheck(silent)).toMatchObject({
			...yes,
			notify: false,
		});
		await db.query("update identity_workspace set initiative=false");
		expect(await service.recheck(silent)).toBeNull();
		expect(await service.recheck(await admit())).toMatchObject({
			work: true,
			notify: false,
			initiative: false,
		});
		await updatePersonal({
			...yes,
			work: false,
			paused: false,
		});
		const reminder = await admit();
		expect(await service.recheck(reminder)).toMatchObject({
			work: false,
			notify: true,
			initiative: false,
		});
		await updatePersonal({ ...yes, paused: true });
		expect(await service.admit(alice, scope)).toBeNull();
		expect(await service.recheck(reminder)).toBeNull();
		await updatePersonal({ ...yes, paused: false });
		const fresh = await admit();
		await auth.api.signOut({ headers: alice.headers });
		expect(await service.recheck(fresh)).toBeNull();
		expect(await service.admit(alice, scope)).toBeNull();
	});
	test("A6: verification loss permanently invalidates prior executions", async () => {
		expect(await service.link(alice.headers, proof)).toBe(true);
		const prior = await admit(chat);
		for (const verified of [false, true]) {
			await db.query('update "user" set "emailVerified"=$1 where id=$2', [
				verified,
				alice.id,
			]);
			expect(await service.recheck(prior)).toBeNull();
		}
		expect((await service.recheck(await admit(chat)))?.work).toBe(true);
	});

	test("A6: reject coercible strings in consent settings", async () => {
		const person = await service.personal(alice.headers);
		const goal = await service.inspect(alice, scope);
		if (!person || !goal) throw Error("Missing settings");
		const malformed = JSON.parse(
			'{"work":"yes","notify":"1","initiative":"on"}',
		);
		expect(
			await service.setPersonal(alice.headers, person.revision, {
				...person,
				...malformed,
			}),
		).toBe(false);
		expect(
			await service.changeGoal(alice, scope, goal.revision, {
				...goal.settings,
				...malformed,
			}),
		).toBe(false);
		expect(await service.personal(alice.headers)).toEqual(person);
		expect(await service.inspect(alice, scope)).toEqual(goal);
	});

	test("A22: a deadline edit preserves temporarily restricted goal consent", async () => {
		await db.query("update identity_workspace set notify=false");
		const goal = await service.inspect(alice, scope);
		if (!goal) throw Error("Missing goal");
		expect(goal.effective.notify).toBe(false);
		expect(
			await service.changeGoal(alice, scope, goal.revision, {
				...goal.settings,
				expiresAt: new Date(Date.now() + 60000),
			}),
		).toBe(true);
		await db.query("update identity_workspace set notify=true");
		expect((await service.recheck(await admit()))?.notify).toBe(true);
	});

	test("A1: verification withdrawal during link cannot consume a proof", async () => {
		const delayed = createIdentity(db, auth, {
			...verifier,
			async link(input, personId) {
				await db.query('update "user" set "emailVerified"=false where id=$1', [
					personId,
				]);
				return verifier.link(input, personId);
			},
		});
		expect(await delayed.link(alice.headers, proof)).toBe(false);
		await db.query('update "user" set "emailVerified"=true where id=$1', [
			alice.id,
		]);
		expect(await service.admit(chat, scope)).toBeNull();
		expect(await service.link(alice.headers, proof)).toBe(true);
	});

	test("A6: consent edits snapshot inputs before asynchronous authentication", async () => {
		const person = await service.personal(alice.headers);
		if (!person) throw Error("Missing person");
		const settings = { ...person, notify: false };
		const update = service.setPersonal(
			alice.headers,
			person.revision,
			settings,
		);
		settings.notify = true;
		expect(await update).toBe(true);
		expect((await service.personal(alice.headers))?.notify).toBe(false);
		const goal = await service.inspect(alice, scope);
		if (!goal) throw Error("Missing goal");
		const expiry = goal.settings.expiresAt.getTime();
		const edit = service.changeGoal(alice, scope, goal.revision, goal.settings);
		goal.settings.work = false;
		goal.settings.expiresAt.setTime(0);
		expect(await edit).toBe(true);
		expect(goal.effective.expiresAt.getTime()).toBe(expiry);
		expect((await service.inspect(alice, scope))?.settings).toMatchObject({
			work: true,
			expiresAt: new Date(expiry),
		});
	});

	test("A1: a verified account needs enrollment to link", async () => {
		await db.query("delete from identity_person where person_id=$1", [
			alice.id,
		]);
		expect(await service.link(alice.headers, proof)).toBe(false);
	});

	test("A6: malformed link and revision keys return denial", async () => {
		const invalid = "bad\0key";
		const goal = await service.inspect(alice, scope);
		if (!goal) throw Error("Missing goal");
		expect(await service.unlink(alice.headers, channel.channel, invalid)).toBe(
			false,
		);
		expect(await service.changeGoal(alice, scope, invalid, goal.settings)).toBe(
			false,
		);
		expect(
			await service.setPersonal(alice.headers, invalid, {
				...yes,
				paused: true,
			}),
		).toBe(false);
	});

	test("A1: reenrollment requires a new channel proof", async () => {
		expect(await service.link(alice.headers, proof)).toBe(true);
		await db.query("delete from identity_person where person_id=$1", [
			alice.id,
		]);
		await db.query("insert into identity_person(person_id) values ($1)", [
			alice.id,
		]);
		expect(await service.link(alice.headers, proof)).toBe(false);
		const fresh = createIdentity(db, auth, {
			...verifier,
			async link(input, personId) {
				const result = await verifier.link(input, personId);
				return result && { ...result, proofId: "fresh" };
			},
		});
		expect(await fresh.link(alice.headers, proof)).toBe(true);
	});

	test("A1: malformed Unicode cannot select another goal", async () => {
		await db.query(
			"insert into identity_goal(person_id,workspace_id,goal_id,expires_at) select person_id,workspace_id,$1,expires_at from identity_goal where goal_id='other'",
			["\uFFFD"],
		);
		expect(
			await service.inspect(alice, { ...scope, goalId: "\uFFFD" }),
		).not.toBeNull();
		expect(
			await service.inspect(alice, { ...scope, goalId: "\uD800" }),
		).toBeNull();
	});

	test("A22: consent-only edits retain the provisioned deadline exactly", async () => {
		const deadline = "2040-01-01T00:00:00.123456Z";
		await db.query(
			"update identity_goal set expires_at=$1 where person_id=$2 and goal_id=$3",
			[deadline, alice.id, scope.goalId],
		);
		const goal = await service.inspect(alice, scope);
		if (!goal) throw Error("Missing goal");
		expect(
			await service.changeGoal(alice, scope, goal.revision, {
				...goal.settings,
				notify: false,
			}),
		).toBe(true);
		const { rows } = await db.query(
			"select expires_at=$1 as exact from identity_goal where person_id=$2 and goal_id=$3",
			[deadline, alice.id, scope.goalId],
		);
		expect(rows).toEqual([{ exact: true }]);
	});

	test("A22: provisioning rejects deadlines outside the finite Date range", async () => {
		for (const deadline of [
			"infinity",
			"-infinity",
			"280000-01-01T00:00:00Z",
		]) {
			await expect(
				db.query("update identity_goal set expires_at=$1 where goal_id=$2", [
					deadline,
					scope.goalId,
				]),
			).rejects.toMatchObject({
				code: "23514",
				constraint: "identity_goal_deadline",
			});
		}
		const goal = await service.inspect(alice, scope);
		if (!goal) throw Error("Missing goal");
		for (const expiresAt of [new Date(NaN), new Date(-8640000000000000)]) {
			expect(
				await service.changeGoal(alice, scope, goal.revision, {
					...goal.settings,
					expiresAt,
				}),
			).toBe(false);
		}
		expect(await service.inspect(alice, scope)).toEqual(goal);
	});

	test("A20: disconnect only the selected source and reject substitution", async () => {
		const a = await admit(alice, "a");
		const b = await admit(alice, "b");
		expect(await service.admit(alice, scope, "unknown")).toBeNull();
		expect(await service.recheck({ ...a, sourceId: "b" })).toBeNull();
		await db.query(
			"update identity_source set active=false where source_id='a'",
		);
		expect(await service.recheck(a)).toBeNull();
		expect(await service.admit(alice, scope, "a")).toBeNull();
		expect((await service.recheck(b))?.work).toBe(true);
		await db.query(
			"update identity_source set active=true where source_id='a'",
		);
		expect(await service.recheck(a)).toBeNull();
	});
	test("A22: deadline edit and cancellation converge across channels without invalidating another goal", async () => {
		await service.link(alice.headers, proof);
		const child = await admit(chat);
		const unrelated = await admit(alice, null, { ...scope, goalId: "other" });
		const original = await service.inspect(alice, scope);
		if (!original) throw Error("No goal");
		const edit = {
			...original.settings,
			expiresAt: new Date(Date.now() + 60000),
			notify: false,
		};
		expect(
			await service.changeGoal(alice, scope, original.revision, edit),
		).toBe(true);
		expect(
			await service.changeGoal(
				alice,
				scope,
				original.revision,
				original.settings,
			),
		).toBe(false);
		expect(await service.recheck(child)).toBeNull();
		const changed = await service.inspect(chat, scope);
		if (!changed) throw Error("No goal");
		expect(changed.settings.expiresAt).toEqual(edit.expiresAt);
		const wake = await admit();
		expect(await service.recheck(wake)).toMatchObject({
			...yes,
			notify: false,
		});
		expect(
			await service.changeGoal(chat, scope, changed.revision, {
				...changed.settings,
				state: "revoked",
			}),
		).toBe(true);
		expect(await service.inspect(alice, scope)).toEqual(
			await service.inspect(chat, scope),
		);
		expect(await service.recheck(wake)).toBeNull();
		expect(await service.admit(chat, scope)).toBeNull();
		expect((await service.recheck(unrelated))?.work).toBe(true);
		await db.query(
			"update identity_goal set expires_at=now() where goal_id='other'",
		);
		expect(await service.recheck(unrelated)).toBeNull();
		expect(
			await service.admit(alice, { ...scope, goalId: "other" }),
		).toBeNull();
	});
	test("A43 owner session expiry rolls back pending writes", async () => {
		let ran = false;
		await expect(
			service.owner(alice.headers, async (client, person) => {
				await client.query(
					"insert into identity_workspace(workspace_id) values ('pending')",
				);
				ran = true;
				await client.query(
					`update "session" set "expiresAt"=clock_timestamp() where "userId"=$1`,
					[person],
				);
			}),
		).rejects.toThrow("Owner access denied");
		expect(ran).toBeTrue();
		expect(
			(
				await db.query(
					"select from identity_workspace where workspace_id='pending'",
				)
			).rowCount,
		).toBe(0);
	});
	test("A43 failed owner rollback preserves the operation error and discards the client", async () => {
		let discarded = false;
		const pool = {
			async connect() {
				return {
					async query(sql: string) {
						if (sql === "rollback") throw Error("Rollback failed");
						return { rowCount: 1 };
					},
					release(discard: boolean) {
						discarded = discard;
					},
				};
			},
		} as unknown as Pool;
		const failure = Error("Operation failed");
		await expect(
			createIdentity(pool, auth, verifier).owner(alice.headers, async () => {
				throw failure;
			}),
		).rejects.toBe(failure);
		expect(discarded).toBeTrue();
		expect(
			await service.owner(alice.headers, async (_, person) => person),
		).toBe(alice.id);
	});
	test("A43 A47 assignments cannot be omitted, substituted or resurrected", async () => {
		const legacy = await admit();
		await db.query(
			await Bun.file(
				`${import.meta.dir}/../agents/migrations/011_agents.sql`,
			).text(),
		);
		expect(await service.recheck(legacy)).toBeNull();
		const a = await admit();
		const {
			rows: [agent],
		} = await db.query(
			`insert into agent_identity(person_id,name,responsibility) values($1,'Review','Check') returning agent_id as "agentId",revision as "agentRevision"`,
			[alice.id],
		);
		expect(await service.admit(alice, scope, "a", agent)).toBeNull();
		const named = await service.admit(alice, scope, null, agent);
		if (!named) throw Error("Expected assigned execution");
		expect(await service.recheck(named)).toBeTruthy();
		expect(await service.recheck({ ...a, ...agent })).toBeNull();
		expect(await service.recheck({ ...named, agentId: undefined })).toBeNull();
		expect(
			await service.admit(alice, scope, null, {
				...agent,
				agentRevision: a.agentRevision,
			}),
		).toBeNull();
		await db.query(
			"update agent_identity set state='paused' where agent_id=$1",
			[agent.agentId],
		);
		expect(await service.recheck(named)).toBeNull();
		const {
			rows: [fresh],
		} = await db.query(
			`update agent_identity set state='active' where agent_id=$1 returning agent_id as "agentId",revision as "agentRevision"`,
			[agent.agentId],
		);
		expect(await service.recheck(named)).toBeNull();
		expect(await service.admit(alice, scope, null, agent)).toBeNull();
		expect(await service.admit(alice, scope, null, fresh)).toBeTruthy();
		expect(await service.recheck(a)).toBeTruthy();
	});
});
