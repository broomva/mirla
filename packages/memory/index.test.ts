import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	type ChannelVerifier,
	createAuth,
	createIdentity,
} from "@mirla/identity";
import { createWorkspace } from "@mirla/workspace";
import { Pool } from "pg";
import { createMemory } from "./index";
import { createRecords, type RecordRef } from "./records";

const expiresAt = new Date(Date.now() + 3600000);
function claim(subject: string, assertion: string) {
	return { subject, assertion, expiresAt };
}

const host = process.env.MIRLA_TEST_SOCKET;
if (host && !host.startsWith("/"))
	throw Error("A local PostgreSQL socket directory is required");
const options = { host, user: "synthetic", database: "postgres" };
const password = crypto.randomUUID();
const secret = crypto.randomUUID() + crypto.randomUUID();
const scope = { workspaceId: "one", goalId: "report" };

let workspace: ReturnType<typeof createWorkspace>;
let db: Pool;
let schema: string;
let auth: ReturnType<typeof createAuth>;
let service: ReturnType<typeof createIdentity>;
let alice: { headers: Headers; id: string };
let bob: typeof alice;
const proof = Symbol();
const chat = { envelope: Symbol() };
const channel = { channel: "chat", subject: "alice" };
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
	workspace = createWorkspace(db, service, async ({ content }) =>
		content.length ? ["Nonempty"] : null,
	);
}
async function signup(name: string) {
	const result = await auth.api.signUpEmail({
		body: {
			email: `${name}@example.test`,
			password,
			name,
		},
		returnHeaders: true,
	});
	const cookie = result.headers.get("set-cookie")?.split(";")[0];
	if (!cookie) throw Error("Missing session");
	return { headers: new Headers({ cookie }), id: result.response.user.id };
}
async function admit(origin: typeof alice = alice) {
	const e = await service.admit(origin, scope);
	if (!e) throw Error("Missing execution");
	return e;
}
const path = "files/data.csv";
const data = Buffer.from(`id,value\n${"x,0\n".repeat(2000)}buried,729\n`);
const provenance = {
	procedure: "Edit CSV cells",
	inputs: [],
	assumptions: [],
	limitations: [],
};
async function setup() {
	const a = await admit(),
		b = await admit(bob);
	const projectId = await workspace.createProject(a, "Documents");
	const { revision, status } = await workspace.importFile(
		a,
		projectId,
		path,
		data,
	);
	expect(status).toBe("published");
	const baseId = revision.revisionId;
	const change = {
		baseId,
		path,
		content: Buffer.from("a,b\n3,4\n"),
		projectId,
		provenance: { ...provenance, inputs: [baseId] },
	};
	return { a, b, baseId, projectId, change, revision };
}
describe.skipIf(!host)("PA-06 / PA-14 local PostgreSQL", () => {
	beforeEach(async () => {
		schema = `test_${crypto.randomUUID().replaceAll("-", "")}`;
		connect();
		await db.query(`create schema ${schema}`);
		for (const file of [
			"../identity/migrations/001_identity.sql",
			"../workspace/migrations/003_workspace.sql",
			"migrations/004_memory.sql",
			"../agents/migrations/011_agents.sql",
			"../workspace/migrations/013_agent_isolation.sql",
			"migrations/017_records.sql",
		])
			await db.query(await Bun.file(`${import.meta.dir}/${file}`).text());
		alice = await signup("alice");
		bob = await signup("bob");
		await db.query(`update "user" set "emailVerified"=true;
 insert into identity_person(person_id,work) select id,true from "user";
 insert into identity_workspace(workspace_id,work) values ('one',true);
 insert into identity_member(person_id,workspace_id,role) select id,'one','editor' from "user";
 insert into identity_goal(person_id,workspace_id,goal_id,work,expires_at)
 select person_id,workspace_id,'report',true,now()+interval '1 day' from identity_member`);
	});
	afterEach(async () => {
		try {
			await db.query(`drop schema ${schema} cascade`);
		} finally {
			await db.end();
		}
	});
	test("Linked session evidence remains local to one admitted execution", async () => {
		expect(await service.link(alice.headers, proof)).toBeTrue();
		const first = await service.admit(chat, scope);
		const second = await service.admit(chat, scope);
		if (!first || !second) throw Error("Missing linked executions");
		const memory = createMemory(db, service);
		const record = await memory.remember(
			first,
			{ collection: "session" },
			claim("draft", "temporary"),
		);
		expect((await memory.open(first, record.revision)).status).toBe("found");
		expect((await memory.open(second, record.revision)).status).toBe(
			"unavailable",
		);
		expect((await memory.open(await admit(), record.revision)).status).toBe(
			"unavailable",
		);
		expect(await memory.forget(second, record.revision)).toBeFalse();
	});
	test("A16 source-bound executions cannot publish to an active share", async () => {
		const { a, baseId } = await setup();
		const memory = createMemory(db, service);
		const shareId = await workspace.share(alice, scope, baseId, bob.id);
		await db.query(
			"insert into identity_source(person_id,workspace_id,goal_id,source_id) select person_id,workspace_id,goal_id,'limited' from identity_goal",
		);
		const sender = await service.admit(alice, scope, "limited");
		const recipient = await service.admit(bob, scope, "limited");
		if (!sender || !recipient) throw Error("Missing source grant");
		await memory.remember(
			sender,
			{ collection: "private" },
			claim("note", "source data"),
		);
		await expect(
			db.query(
				"update memory_record set collection='shared',original=$1,share_id=$2 where source_id='limited'",
				[baseId, shareId],
			),
		).rejects.toMatchObject({ code: "23514" });
		await expect(
			memory.remember(
				sender,
				{ collection: "shared", original: baseId, shareId },
				claim("note", "source data"),
			),
		).rejects.toThrow("Workspace access denied");
		expect(
			(await memory.payload(recipient, { text: "source data" })).status,
		).toBe("missing");
		expect((await memory.payload(a, { text: "source data" })).status).toBe(
			"missing",
		);
		expect(
			(await db.query("select from memory_record where collection='shared'"))
				.rowCount,
		).toBe(0);
	});
	test("A16 inaccessible and absent source handles give identical denials", async () => {
		const { a, b, baseId } = await setup();
		const memory = createMemory(db, service);
		for (const original of [baseId, crypto.randomUUID(), "invalid"])
			await expect(
				memory.remember(
					b,
					{ collection: "project", original },
					claim("test", "value"),
				),
			).rejects.toThrow("Workspace access denied");
		for (const shareId of [crypto.randomUUID(), "invalid"])
			await expect(
				memory.remember(
					a,
					{ collection: "shared", original: baseId, shareId },
					claim("test", "value"),
				),
			).rejects.toThrow("Workspace access denied");
		expect((await db.query("select from memory_record")).rowCount).toBe(0);
	});
	test("A37 replacement expiry is bounded by the surviving parent", async () => {
		const a = await admit();
		const memory = createMemory(db, service);
		const root = await memory.remember(
			a,
			{ collection: "private" },
			claim("root", "week"),
		);
		const child = await memory.derive(a, root.revision, {
			...claim("day", "Friday"),
			expiresAt: new Date(expiresAt.getTime() - 600000),
		});
		await expect(
			memory.correct(a, child.revision, {
				...claim("day", "Monday"),
				expiresAt: new Date(expiresAt.getTime() + 1000),
			}),
		).rejects.toThrow("Workspace access denied");
		const corrected = await memory.correct(
			a,
			child.revision,
			claim("day", "Monday"),
		);
		expect(corrected.parent).toBe(root.revision);
		expect(corrected.expiresAt).toEqual(expiresAt);
	});
	test("Read-only executions cannot erase records", async () => {
		const a = await admit();
		const memory = createMemory(db, service);
		const record = await memory.remember(
			a,
			{ collection: "private" },
			claim("color", "blue"),
		);
		await db.query(
			"update identity_member set role='viewer' where person_id=$1",
			[alice.id],
		);
		const viewer = await admit();
		await expect(memory.forget(viewer, record.revision)).rejects.toThrow(
			"Workspace access denied",
		);
		expect((await memory.open(viewer, record.revision)).status).toBe("found");
	});
	for (const [kind, expires] of [
		["download", "share"],
		["open", "share"],
		["open", "annotation"],
		["readEvidence", "annotation"],
		["payload", "annotation"],
		["unrelated", "annotation"],
		["conflict", "annotation"],
	] as const) {
		test(`A43 ${kind} checks relevance when the ${expires} expires during the final assignment check`, async () => {
			const { a, b, baseId } = await setup();
			const memory = createMemory(db, service);
			const shareId = await workspace.share(alice, scope, baseId, bob.id);
			const note = await memory.remember(
				a,
				{ collection: "shared", original: baseId, shareId },
				claim("summary", "shared excerpt"),
			);
			expect(await workspace.download(b, baseId)).toEqual(data);
			expect((await memory.open(b, note.revision)).status).toBe("found");
			if (kind === "unrelated" || kind === "conflict")
				await memory.remember(
					b,
					{ collection: "private" },
					claim(kind === "conflict" ? "summary" : "route", "private match"),
				);
			const lock = await db.connect();
			const read = async () => {
				switch (kind) {
					case "open":
						return (await memory.open(b, note.revision)).status;
					case "readEvidence":
						return (await memory.readEvidence(b, [note.revision])).status;
					case "conflict":
					case "unrelated":
						return (await memory.payload(b, { text: "private match" })).status;
					case "payload":
						return (await memory.payload(b, { text: "summary" })).status;
					case "download":
						try {
							await workspace.download(b, baseId);
							return "found";
						} catch (error) {
							if (
								!(error instanceof Error) ||
								error.message !== "Workspace access denied"
							)
								throw error;
							return "unavailable";
						}
				}
			};
			const target = expires === "share" ? "workspace_share" : "memory_record";
			const key = expires === "share" ? "share_id" : "revision";
			const id = expires === "share" ? shareId : note.revision;
			let pending: Promise<string>;
			try {
				await lock.query("begin");
				await lock.query(
					"select from agent_identity where agent_id=$1 for update",
					[b.agentId],
				);
				await db.query(
					`update ${target} set expires_at=clock_timestamp()+interval '1 second' where ${key}=$1`,
					[id],
				);
				pending = read();
				const until = Date.now() + 2000;
				while (
					!(
						await lock.query(
							"select from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1",
						)
					).rowCount
				) {
					if (Date.now() > until) throw Error("Missing assignment wait");
					await Bun.sleep(5);
				}
				await lock.query(
					`select pg_sleep_until(expires_at) from ${target} where ${key}=$1`,
					[id],
				);
			} finally {
				await lock.query("rollback");
				lock.release();
			}
			expect(await pending).toBe(
				kind === "unrelated" ? "found" : "unavailable",
			);
			if (expires === "annotation")
				expect(await workspace.download(b, baseId)).toEqual(data);
			expect(await workspace.download(a, baseId)).toEqual(data);
		});
	}
	test("A16 warm model and worker reads reauthorize every revision", async () => {
		const { a, b, baseId, change } = await setup();
		let calls = 0;
		const memory = createMemory(db, service, () => {
			calls++;
			return 1;
		});
		const query = { text: "overview", mode: "semantic" } as const;
		const shareId = await workspace.share(alice, scope, baseId, bob.id);
		const shared = await memory.remember(
			a,
			{ collection: "shared", original: baseId, shareId },
			claim("summary", "shared excerpt"),
		);
		await memory.remember(
			a,
			{ collection: "project", original: baseId },
			claim("results", "project excerpt"),
		);
		const personal = await memory.remember(
			a,
			{ collection: "private" },
			claim("color", "violet"),
		);
		await memory.remember(
			b,
			{ collection: "private" },
			claim("color", "orange"),
		);
		async function boundaries(e: typeof a, expected: string[]) {
			for (const payload of [
				await memory.payload(e, query),
				await memory.payload(e, query),
			]) {
				if (!("items" in payload)) throw Error(payload.status);
				expect(payload.items.map((item) => item.assertion).sort()).toEqual(
					expected,
				);
			}
		}
		await boundaries(a, ["project excerpt", "shared excerpt", "violet"]);
		await boundaries(b, ["orange", "shared excerpt"]);
		expect(calls).toBe(5);
		expect(await memory.forget(b, personal.revision)).toBeFalse();
		await expect(
			memory.correct(b, shared.revision, claim("summary", "replacement")),
		).rejects.toThrow();
		await workspace.revoke(alice, scope, shareId);
		await workspace.share(alice, scope, baseId, bob.id);
		await boundaries(b, ["orange"]);
		expect((await memory.open(b, shared.revision)).status).toBe("unavailable");
		await boundaries(a, ["project excerpt", "violet"]);
		const next = await workspace.stage(a, change);
		expect(await workspace.publish(a, next.revisionId)).toBe("published");
		await boundaries(a, ["violet"]);
		expect(await memory.forget(a, personal.revision)).toBeTrue();
		await boundaries(a, []);
		await db.query(
			"update identity_member set active=false where person_id=$1",
			[bob.id],
		);
		expect(await memory.payload(b, query)).toEqual({ status: "unavailable" });
	});
	test("A5 A37 corrections and erasure invalidate dependent inferences across restarts", async () => {
		const a = await admit();
		const memory = createMemory(db, service);
		const old = await memory.remember(
			a,
			{ collection: "private" },
			claim("format", "weekly"),
		);
		const inference = await memory.derive(a, old.revision, {
			...claim("pattern", "weekly suggestion"),
			confidence: 0.6,
		});
		const current = await memory.correct(
			a,
			old.revision,
			claim("format", "monthly"),
		);
		expect(current.supersedes).toBe(old.revision);
		expect((await memory.open(a, inference.revision)).status).toBe(
			"unavailable",
		);
		await expect(
			memory.correct(a, old.revision, claim("format", "daily")),
		).rejects.toThrow();
		const child = await memory.derive(
			a,
			current.revision,
			claim("summary", "monthly report"),
		);
		await memory.derive(
			a,
			child.revision,
			claim("candidate", "monthly review"),
		);
		const restarted = createMemory(db, service);
		expect(
			(await restarted.payload(await admit(), { text: "weekly" })).status,
		).toBe("missing");
		expect(
			(await restarted.payload(await admit(), { text: "monthly" })).status,
		).toBe("found");
		const warm = createMemory(db, service, () => 1);
		const query = { text: "recurrence", mode: "semantic" } as const;
		for (let i = 0; i < 2; i++)
			expect(await warm.payload(a, query)).toMatchObject({
				status: "found",
				items: expect.any(Array),
			});
		await restarted.forget(a, current.revision);
		expect(await warm.payload(a, query)).toMatchObject({
			status: "missing",
			items: [],
		});
		expect((await warm.open(a, child.revision)).status).toBe("unavailable");
		expect((await db.query("select from memory_record")).rowCount).toBe(0);
	});
	test("A17 reopen the original beyond the preview and separate conflicts, absence, denial and failure", async () => {
		const { a, b, baseId } = await setup();
		const memory = createMemory(db, service, (query, text) =>
			query === "arrival" && text.includes("delivery") ? 1 : 0,
		);
		const item = await memory.remember(
			a,
			{ collection: "project", original: baseId },
			claim("delivery", "Friday"),
		);
		expect(
			await memory.payload(a, {
				text: "arrival",
				mode: "sematic" as "semantic",
			}),
		).toEqual({ status: "failed" });
		const broken = createMemory(db, service, () => {
			throw Error("Workspace access denied");
		});
		expect(
			await broken.payload(a, { text: "arrival", mode: "semantic" }),
		).toEqual({ status: "failed" });
		expect((await memory.payload(a, { text: "arrival" })).status).toBe(
			"missing",
		);
		expect(
			(await memory.payload(a, { text: "arrival", mode: "semantic" })).status,
		).toBe("found");
		await memory.remember(
			a,
			{ collection: "private" },
			claim("delivery", "Tuesday"),
		);
		const preview = await memory.payload(a, { text: "delivery", limit: 1 });
		expect(preview).toMatchObject({ status: "contradictory", more: true });
		if (!("items" in preview)) throw Error(preview.status);
		expect(preview.items.map((item) => item.assertion).join(" ")).not.toContain(
			"729",
		);
		await memory.remember(
			a,
			{ collection: "private" },
			claim("color", "violet"),
		);
		expect(await memory.payload(a, { text: "", limit: 1 })).toMatchObject({
			status: "contradictory",
			more: true,
			items: [{ subject: "color" }],
		});
		expect((await memory.payload(a, { text: "color" })).status).toBe("found");
		expect((await memory.payload(a, { text: "Friday" })).status).toBe(
			"contradictory",
		);
		const result = await memory.payload(a, { text: baseId });
		if (!("items" in result)) throw Error(result.status);
		const opened = await memory.open(a, result.items[0].revision);
		if (!("file" in opened)) throw Error("Missing file");
		expect(opened.file?.content.toString().split("\n")[2001]).toBe(
			"buried,729",
		);
		expect((await memory.open(b, item.revision)).status).toBe("unavailable");
		for (const handle of ["", "not-a-uuid", crypto.randomUUID()])
			expect(await memory.open(a, handle)).toEqual({ status: "unavailable" });
		await db.query("alter table memory_record rename to offline");
		expect(await memory.open(a, item.revision)).toEqual({ status: "failed" });
		expect(await memory.payload(a, { text: "delivery" })).toEqual({
			status: "failed",
		});
	});
	test("session, source and expiry boundaries survive identical searches", async () => {
		const a = await admit();
		const memory = createMemory(db, service);
		const session = await memory.remember(
			a,
			{ collection: "session" },
			claim("draft", "notes"),
		);
		expect((await memory.open(await admit(), session.revision)).status).toBe(
			"found",
		);
		const login = await auth.api.signInEmail({
			body: { email: "alice@example.test", password },
			returnHeaders: true,
		});
		const cookie = login.headers.get("set-cookie")?.split(";")[0];
		if (!cookie) throw Error("Missing second session");
		const second = await admit({
			id: alice.id,
			headers: new Headers({ cookie }),
		});
		const personal = await memory.remember(
			a,
			{ collection: "private" },
			claim("format", "plain"),
		);
		expect((await memory.open(second, session.revision)).status).toBe(
			"unavailable",
		);
		expect((await memory.open(second, personal.revision)).status).toBe("found");
		await db.query(
			"insert into identity_source(person_id,workspace_id,goal_id,source_id) values ($1,'one','report','limited')",
			[alice.id],
		);
		const limited = await service.admit(alice, scope, "limited");
		if (!limited) throw Error("Missing admission");
		expect((await memory.payload(limited, { text: "notes" })).status).toBe(
			"missing",
		);
		await db.query(
			"update memory_record set expires_at=now()-interval '1 minute'",
		);
		expect((await memory.open(a, session.revision)).status).toBe("unavailable");
	});
	test("A43 sibling evidence is private across primary transfer, warm recall, revocation and deletion", async () => {
		const { a, b, projectId, baseId, change } = await setup();
		const {
			rows: [agent],
		} = await db.query(
			`insert into agent_identity(person_id,name,responsibility) values($1,'Research','Review') returning agent_id as "agentId",revision as "agentRevision"`,
			[alice.id],
		);
		const memory = createMemory(db, service, () => 0.9);
		const privateNote = await memory.remember(
			a,
			{ collection: "private" },
			claim("canary", "private"),
		);
		await db.query("update agent_roster set primary_id=$2 where person_id=$1", [
			alice.id,
			agent.agentId,
		]);
		const sibling = await admit();
		expect(sibling.agentId).toBe(agent.agentId);
		expect(await workspace.projects(sibling)).toEqual([]);
		expect(await workspace.createProject(sibling, "Documents")).not.toBe(
			projectId,
		);
		expect(await workspace.history(sibling, projectId)).toEqual([]);
		await expect(workspace.download(sibling, baseId)).rejects.toThrow("denied");
		await expect(workspace.stage(sibling, change)).rejects.toThrow("denied");
		expect(await memory.forget(sibling, privateNote.revision)).toBeFalse();
		expect((await memory.open(sibling, privateNote.revision)).status).toBe(
			"unavailable",
		);
		expect((await memory.open(a, privateNote.revision)).status).toBe("found");
		if (!a.agentId) throw Error("Missing owner assignment");
		for (const [personId, agentId] of [
			[alice.id, a.agentId],
			[bob.id, agent.agentId],
		]) {
			await expect(
				workspace.shareWithAgent(alice.headers, scope, baseId, {
					personId,
					agentId,
					expiresAt,
				}),
			).rejects.toThrow("denied");
		}
		for (const invalid of [
			"infinity",
			expiresAt.toISOString(),
			new Date(Number.NaN),
			null,
		]) {
			await expect(
				workspace.shareWithAgent(alice.headers, scope, baseId, {
					personId: alice.id,
					agentId: agent.agentId,
					expiresAt: invalid as Date,
				}),
			).rejects.toThrow("denied");
		}
		await expect(workspace.download(sibling, baseId)).rejects.toThrow("denied");
		const grant = () =>
			workspace.shareWithAgent(alice.headers, scope, baseId, {
				personId: alice.id,
				agentId: agent.agentId,
				expiresAt,
			});
		const shareId = await grant();
		const note = await memory.remember(
			a,
			{ collection: "shared", original: baseId, shareId },
			claim("canary", "readable"),
		);
		const derived = await memory.derive(
			a,
			note.revision,
			claim("canary", "readable"),
		);
		const query = { mode: "semantic" as const, text: "match" };
		const recall = () => memory.payload(sibling, query);
		expect((await recall()).status).toBe("found");
		expect(JSON.stringify(await recall())).not.toContain("private");
		expect(await workspace.download(sibling, baseId)).toEqual(data);
		await expect(workspace.inspect(sibling, baseId)).rejects.toThrow("denied");
		await expect(workspace.download(b, baseId)).rejects.toThrow("denied");
		await expect(
			memory.correct(sibling, note.revision, claim("canary", "forged")),
		).rejects.toThrow("denied");
		expect(
			await workspace.ownerRevoke(bob.headers, scope, shareId),
		).toBeFalse();
		expect(
			await workspace.ownerRevoke(alice.headers, scope, shareId),
		).toBeTrue();
		expect((await recall()).status).toBe("missing");
		await expect(workspace.download(sibling, baseId)).rejects.toThrow("denied");
		const resumed = await admit();
		expect(
			(await createMemory(db, service).open(resumed, note.revision)).status,
		).toBe("unavailable");
		const expired = await grant();
		await db.query(
			"update workspace_share set expires_at=clock_timestamp() where share_id=$1",
			[expired],
		);
		await expect(workspace.download(resumed, baseId)).rejects.toThrow("denied");
		const renewed = await grant();
		expect(
			(await memory.readEvidence(resumed, [derived.revision])).status,
		).toBe("unavailable");
		const visible = await memory.remember(
			a,
			{ collection: "shared", original: baseId, shareId: renewed },
			claim("canary", "current"),
		);
		expect((await memory.open(resumed, visible.revision)).status).toBe("found");
		await db.query(
			"update agent_identity set state='retired' where agent_id=$1",
			[a.agentId],
		);
		expect(await workspace.ownerProjects(alice.headers, scope)).toHaveLength(2);
		expect(
			await workspace.ownerHistory(alice.headers, scope, projectId),
		).toMatchObject([
			{
				revisionId: baseId,
				shares: [{ shareId: renewed, agentId: agent.agentId }],
			},
		]);
		expect(await workspace.ownerHistory(bob.headers, scope, projectId)).toEqual(
			[],
		);
		expect(
			(await workspace.ownerInspect(alice.headers, scope, baseId)).content,
		).toEqual(data);
		expect(await memory.ownerRecords(bob.headers, scope)).toEqual([]);
		expect(
			await memory.ownerForget(bob.headers, scope, privateNote.revision),
		).toBeFalse();
		expect(
			await memory.ownerForget(alice.headers, scope, privateNote.revision),
		).toBeTrue();
		expect(
			await workspace.deleteProject(bob.headers, scope, projectId),
		).toBeFalse();
		expect(
			await workspace.deleteProject(alice.headers, scope, projectId),
		).toBeTrue();
		expect((await recall()).status).toBe("missing");
		expect(
			(await memory.readEvidence(resumed, [visible.revision])).status,
		).toBe("unavailable");
		await expect(workspace.preview(resumed, baseId)).rejects.toThrow("denied");
	});

	const view = (
		original: string,
		{ recordId, revision }: RecordRef,
		assertion = "Room 4B",
	) => ({ subject: "venue", assertion, original, recordId, revision });
	async function teammate(name: string) {
		const { rows } = await db.query<{ id: string }>(
			"insert into agent_identity(person_id,name,responsibility) values($1,$2,'Coordinate') returning agent_id as id",
			[alice.id, name],
		);
		await db.query("update agent_roster set primary_id=$2 where person_id=$1", [
			alice.id,
			rows[0].id,
		]);
		const e = await admit();
		expect(e.agentId).toBe(rows[0].id);
		return e;
	}
	async function recordSetup() {
		const ctx = await setup();
		const memory = createMemory(db, service);
		const records = createRecords(db, service);
		const source = (text: string) =>
			memory.remember(
				ctx.a,
				{ collection: "project", original: ctx.baseId },
				claim("venue", text),
			);
		const note = await source("Room 4B");
		const unrelated = await teammate("Auditor");
		const planner = await teammate("Planner");
		if (!planner.agentId) throw Error("Missing planner");
		const plannerId = planner.agentId;
		const grant = (
			revision: string,
			base: RecordRef | null = null,
			readerId = plannerId,
			headers = alice.headers,
		) =>
			records.approve(headers, scope, {
				revision,
				readerId,
				expiresAt,
				base,
				dependency: null,
			});
		return { ...ctx, memory, records, source, note, unrelated, planner, grant };
	}
	test("SC1 approved project records isolate readers, enforce idempotency and fence base races", async () => {
		const s = await recordSetup();
		const { a, b, baseId, projectId, records, planner } = s;
		const priv = await s.memory.remember(
			a,
			{ collection: "private" },
			claim("draft", "private"),
		);
		await expect(s.grant(priv.revision)).rejects.toThrow("denied");
		if (!b.agentId) throw Error("Missing other owner");
		await expect(
			s.grant(s.note.revision, null, undefined, bob.headers),
		).rejects.toThrow();
		await expect(s.grant(s.note.revision, null, b.agentId)).rejects.toThrow();
		const grantId = await s.grant(s.note.revision);
		expect(await records.discover(planner, projectId)).toEqual([]);
		for (const actor of [b, planner, s.unrelated])
			await expect(
				records.publish(actor, grantId, crypto.randomUUID()),
			).rejects.toThrow();
		await expect(
			records.publish(a, crypto.randomUUID(), crypto.randomUUID()),
		).rejects.toThrow();
		const key = crypto.randomUUID();
		const first = await records.publish(a, grantId, key);
		expect(await records.publish(a, grantId, key)).toEqual(first);
		const extra = await s.grant((await s.source("Room 4C")).revision);
		await expect(records.publish(a, extra, key)).rejects.toThrow();
		const firstView = view(baseId, first);
		expect(await records.open(planner, first)).toMatchObject(firstView);
		expect(await records.discover(planner, projectId)).toMatchObject([
			firstView,
		]);
		for (const other of [b, s.unrelated]) {
			expect(await records.open(other, first)).toBeNull();
			expect(await records.discover(other, projectId)).toEqual([]);
		}
		await expect(workspace.download(planner, baseId)).rejects.toThrow("denied");
		for (const rev of [s.note.revision, priv.revision])
			expect((await s.memory.open(planner, rev)).status).toBe("unavailable");
		for (const text of ["Room 4B", "private"])
			expect((await s.memory.payload(planner, { text })).status).toBe(
				"missing",
			);
		const [leftGrant, rightGrant] = await Promise.all([
			s.grant((await s.source("Room 5A")).revision, first),
			s.grant((await s.source("Room 5B")).revision, first),
		]);
		const settled = await Promise.allSettled([
			records.publish(a, leftGrant, crypto.randomUUID()),
			records.publish(a, rightGrant, crypto.randomUUID()),
		]);
		const won = settled.filter((r) => r.status === "fulfilled");
		expect(won).toHaveLength(1);
		if (won[0]?.status !== "fulfilled") throw Error("Missing winner");
		const current = won[0].value;
		const winView = view(
			baseId,
			current,
			settled[0].status === "fulfilled" ? "Room 5A" : "Room 5B",
		);
		expect(current.recordId).toBe(first.recordId);
		expect(current.revision).not.toBe(first.revision);
		expect(await records.open(planner, first)).toBeNull();
		expect(await records.open(planner, current)).toMatchObject(winView);
		expect(await records.discover(planner, projectId)).toMatchObject([winView]);
	});
	test("SC1 withdrawal blocks new and restarted reads, rejects publish retries and prevents revival", async () => {
		const s = await recordSetup();
		const { a, baseId, projectId, records, planner } = s;
		const grantId = await s.grant(s.note.revision);
		const key = crypto.randomUUID();
		const ref = await records.publish(a, grantId, key);
		expect(await records.open(planner, ref)).toMatchObject(view(baseId, ref));
		expect(await records.withdraw(bob.headers, scope, grantId)).toBeFalse();
		expect(await records.withdraw(alice.headers, scope, grantId)).toBeTrue();
		const fresh = await admit();
		expect(fresh.agentId).toBe(planner.agentId);
		const restarted = createRecords(db, service);
		const absent = async (r = restarted, e = fresh) => {
			expect(await r.open(e, ref)).toBeNull();
			expect(await r.discover(e, projectId)).toEqual([]);
		};
		await absent(records, planner);
		await absent();
		for (const req of [key, crypto.randomUUID()])
			await expect(records.publish(a, grantId, req)).rejects.toThrow();
		const renewed = await s.grant(s.note.revision);
		expect(renewed).not.toBe(grantId);
		await absent();
		await expect(records.publish(a, grantId, key)).rejects.toThrow();
		const next = await records.publish(a, renewed, crypto.randomUUID());
		expect(next.revision).not.toBe(ref.revision);
		expect(await restarted.open(fresh, ref)).toBeNull();
		expect(await restarted.open(fresh, next)).toMatchObject(view(baseId, next));
		expect(await restarted.discover(fresh, projectId)).toMatchObject([
			view(baseId, next),
		]);
	});
	test("SC2 approval rejects a cycle or a withdrawn ancestor before creating a grant", async () => {
		const { a, records, planner, source, grant, note } = await recordSetup();
		const first = await records.publish(
			a,
			await grant(note.revision),
			crypto.randomUUID(),
		);
		const approve = async (
			dependency: RecordRef,
			base: RecordRef | null = null,
		) =>
			records.approve(alice.headers, scope, {
				revision: (await source("Check site")).revision,
				readerId: planner.agentId as string,
				expiresAt,
				base,
				dependency,
			});
		const second = await records.publish(
			a,
			await approve(first),
			crypto.randomUUID(),
		);
		const third = await records.publish(
			a,
			await approve(second),
			crypto.randomUUID(),
		);
		expect((await records.open(planner, third))?.dependency).toEqual(second);
		await expect(approve(second, first)).rejects.toThrow("denied");
		expect(
			await records.withdraw(alice.headers, scope, first.revision),
		).toBeTrue();
		await expect(approve(second)).rejects.toThrow("denied");
		expect(await records.inspect(alice.headers, scope)).toHaveLength(3);
	});
	for (const mutation of ["expiry", "author", "reader"] as const)
		test(`SC1 ${mutation} invalidates both access and replay`, async () => {
			const { a, records, planner, grant, note, projectId } =
				await recordSetup();
			const approved = await grant(note.revision);
			const key = crypto.randomUUID();
			const [ref, duplicate] = await Promise.all([
				records.publish(a, approved, key),
				records.publish(a, approved, key),
			]);
			expect(duplicate).toEqual(ref);
			expect((await records.open(planner, ref))?.assertion).toBe("Room 4B");
			if (mutation === "expiry") {
				await db.query(
					"update memory_disclosure set expires_at=clock_timestamp() where grant_id=$1",
					[approved],
				);
			} else {
				await db.query(
					"update agent_identity set responsibility='New scope' where agent_id=$1",
					[mutation === "author" ? a.agentId : planner.agentId],
				);
			}
			const fresh = await admit();
			expect(await records.open(fresh, ref)).toBeNull();
			expect(await records.discover(fresh, projectId)).toEqual([]);
			await expect(records.publish(a, approved, key)).rejects.toThrow("denied");
		});
	for (const mutation of ["withdraw", "erase", "replace"] as const)
		test(`SC2 ${mutation} invalidates descendants across restart`, async () => {
			const { a, baseId, projectId, change } = await setup();
			const planner = await teammate("Planner");
			if (!planner.agentId) throw Error("Missing planner");
			const readerId = planner.agentId;
			const records = createRecords(db, service);
			const memory = createMemory(db, service);
			const add = async (text: string, dependency: RecordRef | null = null) => {
				const note = await memory.remember(
					a,
					{ collection: "project", original: baseId },
					claim("venue", text),
				);
				const grant = await records.approve(alice.headers, scope, {
					revision: note.revision,
					readerId,
					expiresAt,
					base: null,
					dependency,
				});
				const key = crypto.randomUUID();
				return { note, grant, key, ref: await records.publish(a, grant, key) };
			};
			const source = await add("Cedar");
			const derived = await memory.derive(
				a,
				source.note.revision,
				claim("venue", "Use Cedar"),
			);
			const approval = {
				revision: derived.revision,
				readerId,
				expiresAt,
				base: null,
				dependency: null,
			};
			await expect(
				records.approve(alice.headers, scope, approval),
			).rejects.toThrow("denied");
			const granted = await records.approve(alice.headers, scope, {
				...approval,
				dependency: source.ref,
			});
			const derivative = {
				ref: await records.publish(a, granted, crypto.randomUUID()),
			};
			const plan = await add("Check Cedar access", derivative.ref);
			const other = await add("Juniper");
			expect(await records.inspect(bob.headers, scope)).toEqual([]);
			const grants = await records.inspect(alice.headers, scope);
			expect(grants).toHaveLength(4);
			expect(JSON.stringify(grants)).not.toContain("Cedar");
			expect(grants.find((g) => g.revision === granted)?.dependency).toBe(
				source.grant,
			);
			expect(
				(await records.discover(planner, projectId))
					.map((x) => x.assertion)
					.sort(),
			).toEqual(["Cedar", "Check Cedar access", "Juniper", "Use Cedar"]);
			expect((await records.open(planner, plan.ref))?.dependency).toEqual(
				derivative.ref,
			);
			if (mutation === "withdraw") {
				const lock = await db.connect();
				const pending = async () => {
					await lock.query("begin");
					await lock.query(
						"select from agent_assignment where execution_id=$1 for update",
						[planner.executionId],
					);
					const result = records.open(planner, plan.ref);
					try {
						const until = Date.now() + 2000;
						while (
							!(
								await lock.query(
									"select from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1",
								)
							).rowCount
						) {
							if (Date.now() > until) throw Error("Missing read wait");
							await Bun.sleep(5);
						}
						expect(
							await records.withdraw(alice.headers, scope, source.grant),
						).toBeTrue();
					} finally {
						await lock.query("rollback");
						lock.release();
					}
					return result;
				};
				expect(await pending()).toBeNull();
			} else if (mutation === "erase") {
				expect(
					await memory.ownerForget(alice.headers, scope, source.note.revision),
				).toBeTrue();
			} else {
				const staged = await workspace.stage(a, change);
				expect(await workspace.publish(a, staged.revisionId)).toBe("published");
			}
			if (mutation === "replace") {
				await expect(
					records.approve(alice.headers, scope, {
						...approval,
						revision: source.note.revision,
					}),
				).rejects.toThrow("denied");
				expect(await records.inspect(alice.headers, scope)).toHaveLength(4);
			}
			await expect(records.publish(a, plan.grant, plan.key)).rejects.toThrow(
				"denied",
			);
			await db.end();
			connect();
			const fresh = createRecords(db, service);
			const resumed = await admit();
			if (mutation === "erase") {
				const history = await fresh.inspect(alice.headers, scope);
				expect(
					history.find((g) => g.revision === source.grant)?.summary,
				).toBeNull();
				expect(history.find((g) => g.revision === granted)?.summary).toBeNull();
			}
			for (const item of [source, derivative, plan])
				expect(await fresh.open(resumed, item.ref)).toBeNull();
			expect(
				(await fresh.discover(resumed, projectId)).map((x) => x.revision),
			).toEqual(mutation === "replace" ? [] : [other.ref.revision]);
		});
});
