import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { Pool } from "pg";
import { Billing } from "../billing";
import { Goals } from "../commitments/goals";
import { createAuth, createIdentity, type Execution } from "../identity";
import { createMemory } from "../memory";
import { createWorkspace } from "../workspace";
import { journal } from "./checkpoint";
import { createContext, type Snapshot, type Window } from "./index";
import { recoverContext } from "./recover";

const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !socket.startsWith("/")) throw Error("Local socket required");
const database = `context_${crypto.randomUUID().replaceAll("-", "")}`;
const options = { path: socket, database, username: "synthetic", port: 5432 };
let admin: SQL, db: SQL, goals: Goals;
let pool: Parameters<typeof createMemory>[0],
	identity: ReturnType<typeof createIdentity>,
	auth: ReturnType<typeof createAuth>;
const expiresAt = new Date(Date.now() + 3600000);
const scope = { workspaceId: "space", goalId: "report" };
const wide: Window = {
	model: "local",
	capacity: 20000,
	output: 200,
	observation: 100,
	count: (s) => Buffer.byteLength(s),
};
async function person(name: string) {
	const result = await auth.api.signUpEmail({
		body: {
			name,
			email: `${name}@example.test`,
			password: crypto.randomUUID(),
		},
		returnHeaders: true,
	});
	const id = result.response.user.id;
	const origin = {
		headers: new Headers({
			cookie: result.headers.get("set-cookie")?.split(";")[0] ?? "",
		}),
	};
	await db`update "user" set "emailVerified"=true where id=${id}`;
	await db`insert into identity_person(person_id,work) values(${id},true)`;
	await db`insert into identity_member(person_id,workspace_id,role) values(${id},'space','editor')`;
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,expires_at) values(${id},'space','report',true,${expiresAt})`;
	const e = await identity.admit(origin, scope);
	if (!e) throw Error("Missing admission");
	const task = await goals.create(
		e,
		{
			outcome: "Prepare report",
			success: "Reviewed",
			stop: "Approved",
			audience: "owner",
			inputs: {},
			capabilities: ["write", "inspect"],
		},
		expiresAt,
		"tokens",
		100,
	);
	return { id, origin, e, task };
}
async function claim(e: Execution, task: string, revision = 1) {
	const c = await goals.claim(e, task, revision, 60000);
	if (!c) throw Error("Missing lease");
	return c;
}
function snapshot(c: Awaited<ReturnType<typeof claim>>): Snapshot {
	return {
		live: {
			assignment: c.assignment,
			revision: c.lease.revision,
			events: c.events,
			evidence: [],
			artifacts: [],
			questions: ["Review?"],
			recent: [],
			capabilities: c.assignment.capabilities,
			effort: ["default"],
			level: "default",
			elapsedMs: 0,
			deadlineMs: c.deadline.getTime() - Date.now(),
			leaseMs: 50000,
			mandateMs: 60000,
			resource: c.resource,
			remaining: c.remaining,
			spent: 0,
			held: 0,
			unknown: 0,
		},
		state: {
			cursor: 0,
			steering: [],
			approvals: [],
			pendingCalls: [],
			uncertainEffects: [],
			sources: [],
			wake: "review",
			pairs: [],
		},
		tools: new Map([
			["inspect", "Read a file"],
			["write", "Create a draft"],
			["secret", "Unavailable"],
		]),
		reason: c.reason,
	};
}

describe.skipIf(!socket)("PA-06 PA-13 PA-14 scoped context", () => {
	beforeAll(async () => {
		admin = new SQL({ ...options, database: "postgres" });
		await admin`create database ${admin(database)}`.simple();
		db = new SQL(options);
		for (const path of [
			"identity/migrations/001_identity.sql",
			"billing/migrations/002_billing.sql",
			"workspace/migrations/003_workspace.sql",
			"commitments/goals/migrations/005_goals.sql",
			"commitments/goals/migrations/008_event_order.sql",
			"agents/migrations/011_agents.sql",
			"workspace/migrations/013_agent_isolation.sql",
			"memory/migrations/004_memory.sql",
			"context/migrations/009_context.sql",
			"workspace/migrations/013_agent_isolation.sql",
			"agents/migrations/014_agent_limits.sql",
		])
			await db.file(`${import.meta.dir}/../${path}`);
		await db`insert into identity_workspace(workspace_id,work) values('space',true)`;
		pool = new Pool({ host: socket, user: "synthetic", database });
		auth = createAuth(
			pool,
			"http://localhost:3000",
			crypto.randomUUID() + crypto.randomUUID(),
		);
		identity = createIdentity(pool, auth, {
			message: async () => null,
			link: async () => null,
		});
		goals = new Goals(db);
	});
	afterAll(async () => {
		await pool?.end();
		await db?.close();
		await admin`drop database ${admin(database)}`.simple();
		await admin.close();
	});

	test("A13 A15 A31 A32 two reductions, rollback, steering and replacement lease", async () => {
		const { e, task, id } = await person("editor");
		const billing = new Billing(db);
		await billing.setLimit("workspace", "space", "tokens", 100);
		await billing.setLimit("person", id, "tokens", 100);
		const initial = await claim(e, task);
		const memory = createMemory(pool, identity);
		const direct = createContext(db, memory, e, initial.lease, async () =>
			snapshot(initial),
		);
		expect(
			JSON.parse((await direct.beforeModel(wide)).request).data,
		).toBeNull();
		const deadline = new Date(Date.now() + 120000);
		await goals.steer(e, 1, { outcome: "Only verified rows", deadline });
		await expect(direct.beforeModel(wide)).rejects.toThrow("Stale");
		const c = await claim(e, task, 2);
		const s = snapshot(c);
		const operation = crypto.randomUUID();
		expect(await goals.start(e, c.lease, operation, "write", 15)).toBeTrue();
		s.state = {
			cursor: 5,
			steering: ["Exclude provisional entries"],
			approvals: ["approval-2"],
			pendingCalls: ["check-2"],
			uncertainEffects: [operation],
			sources: ["source-v2"],
			wake: "approval",
			pairs: [
				{ call: "attempt", result: "error-1" },
				{ call: "retry", result: "verified-2" },
			],
		};
		s.live.recent = [
			"old".repeat(1000),
			"earlier".repeat(200),
			"new instruction",
			"latest observation",
		];
		const workspace = createWorkspace(pool, identity, async () => ["Checked"]);
		const project = await workspace.createProject(e, "Drafts");
		const { revision } = await workspace.importFile(
			e,
			project,
			"draft.txt",
			Buffer.from("verified rows"),
		);
		s.live.artifacts = [revision.revisionId];
		await goals.checkpoint(e, c.lease, {
			progress: "opaque runtime journal",
			artifacts: s.live.artifacts,
			evidence: ["check-v2"],
			questions: ["Review?"],
		});
		s.live.remaining = 85;
		s.live.held = 15;
		const host = createContext(db, memory, e, c.lease, async () => s);
		const medium = { ...wide, capacity: 3400 };
		const small = { ...wide, model: "replacement", capacity: 1900 };
		for (const w of [medium, small]) {
			const view = await host.compact(w);
			expect(view.metrics.before).toBeGreaterThan(w.capacity);
			expect(view.metrics.occupied + 300).toBeLessThanOrEqual(w.capacity);
			expect(view.request).toContain("latest observation");
			expect(view.request).toContain("Exclude provisional entries");
			expect(view.request).not.toContain("oldold");
			s.state.cursor++;
		}
		await expect(host.compact({ ...small, capacity: 301 })).rejects.toThrow(
			"Insufficient",
		);
		await db`alter table context_checkpoint add constraint fail_write check(generation<=2)`;
		await expect(host.compact(small)).rejects.toThrow();
		await db`alter table context_checkpoint drop constraint fail_write`;
		await db`update commitment_task set lease_end=now() where id=${task}`;
		const replacement = await claim(e, task, 2);
		const fresh = snapshot(replacement);
		let verifications = 0;
		const verify = async () => {
			verifications++;
			return true;
		};
		for (const malformed of [
			undefined,
			null,
			"overwrite",
			new Array(1),
			["valid", " "],
			[42],
		]) {
			await expect(
				recoverContext(
					goals,
					billing,
					e,
					replacement,
					Object.assign({ ...fresh.live }, { capabilities: malformed }),
					verify,
				),
			).rejects.toThrow("Invalid context");
			for (const field of ["artifacts", "evidence", "questions"]) {
				if (!replacement.checkpoint) throw Error("Missing test checkpoint");
				const checkpoint = { ...replacement.checkpoint, [field]: malformed };
				await expect(
					recoverContext(
						goals,
						billing,
						e,
						{ ...replacement, checkpoint },
						fresh.live,
						verify,
					),
				).rejects.toThrow("Invalid checkpoint");
			}
		}
		expect(verifications).toBe(0);
		const restricted = await recoverContext(
			goals,
			billing,
			e,
			replacement,
			{ ...fresh.live, capabilities: ["overwrite", "inspect"] },
			verify,
		);
		expect(restricted.capabilities).toEqual(["inspect"]);
		await expect(
			recoverContext(
				goals,
				billing,
				e,
				replacement,
				fresh.live,
				async () => false,
			),
		).rejects.toThrow("verification");
		await expect(
			recoverContext(
				goals,
				billing,
				e,
				replacement,
				fresh.live,
				async () => "false" as unknown as boolean,
			),
		).rejects.toThrow("verification");
		const unexpectedIO = async (): Promise<never> => {
			throw Error("Unexpected recovery I/O");
		};
		await expect(
			recoverContext(
				{ available: unexpectedIO },
				{ inspect: unexpectedIO },
				e,
				{ ...replacement, resource: "invalid" as never },
				fresh.live,
				unexpectedIO,
			),
		).rejects.toThrow("Invalid resource balance");
		for (const patch of [
			{ events: [42] },
			{ events: new Array(1) },
			{ events: null },
			{ lease: null },
			{ lease: { ...replacement.lease, revision: 0 } },
			{ lease: { ...replacement.lease, fence: " " } },
			{ lease: { ...replacement.lease, task: "" } },
		]) {
			await expect(
				recoverContext(
					{ available: unexpectedIO },
					{ inspect: unexpectedIO },
					e,
					Object.assign({ ...replacement }, patch),
					fresh.live,
					unexpectedIO,
				),
			).rejects.toThrow("Invalid context references");
		}
		for (const field of ["leaseEndsAt", "deadline", "mandateExpiresAt"]) {
			for (const date of [new Date(0), new Date(NaN)]) {
				await expect(
					recoverContext(
						{ available: unexpectedIO },
						{ inspect: unexpectedIO },
						e,
						{ ...replacement, [field]: date },
						fresh.live,
						unexpectedIO,
					),
				).rejects.toThrow("Expired context");
			}
		}
		const broken = await billing.inspect(e);
		broken.balances[0].available = NaN;
		await expect(
			recoverContext(
				goals,
				{ inspect: async () => broken },
				e,
				replacement,
				fresh.live,
				async () => true,
			),
		).rejects.toThrow("Invalid resource balance");
		fresh.live = await recoverContext(
			goals,
			billing,
			e,
			replacement,
			fresh.live,
			async (ref) =>
				(await workspace.download(e, ref)).toString() === "verified rows",
		);
		const restart = createContext(
			db,
			createMemory(pool, identity),
			e,
			replacement.lease,
			async (prior) => {
				if (!prior) throw Error("Lost checkpoint");
				expect(prior.cursor).toBe(6);
				expect(prior.pairs).toEqual(s.state.pairs);
				return { ...fresh, state: prior };
			},
		);
		const restored = JSON.parse((await restart.beforeModel(small)).request);
		expect(restored.current.assignment.outcome).toBe("Only verified rows");
		expect(restored.budget.deadlineMs).toBeLessThanOrEqual(120000);
		expect(restored.current.artifacts).toEqual([revision.revisionId]);
		expect(restored.budget.held).toBe(15);
		expect(restored.budget.remaining).toBe(85);
		expect(restored.required).toMatchObject({
			steering: s.state.steering,
			approvals: s.state.approvals,
			sources: s.state.sources,
			uncertainEffects: [operation],
			pendingCalls: ["check-2"],
		});
		let lookups = 0;
		for (let i = 0; i < 2; i++)
			expect(
				await goals.recover(
					operation,
					async () => {
						lookups++;
						return { actual: 7, evidence: "verified-2" };
					},
					task,
				),
			).toBe("verified-2");
		expect(lookups).toBe(1);
		expect(
			await recoverContext(
				goals,
				billing,
				e,
				replacement,
				fresh.live,
				async (ref) => ref === revision.revisionId,
			),
		).toMatchObject({ held: 0, spent: 7, unknown: 0, remaining: 93 });
		expect(await goals.available(e, replacement.lease)).toBe(93);
		await expect(
			goals.start(e, replacement.lease, crypto.randomUUID(), "write", 94),
		).rejects.toThrow("Share unavailable");
		const pair = { call: "check-2", result: "confirmed" };
		const recording = restart.afterOperation(pair);
		pair.call = "other";
		pair.result = "changed";
		await recording;
		const resumed = createContext(
			db,
			memory,
			e,
			replacement.lease,
			async (prior) => {
				if (!prior) throw Error("Missing state");
				return { ...fresh, state: prior };
			},
		);
		const next = JSON.parse((await resumed.beforeModel(wide)).request);
		expect(next.required.pendingCalls).toEqual([]);
		expect(next.history.pairs.at(-1)).toEqual({
			call: "check-2",
			result: "confirmed",
		});
		await expect(
			resumed.afterOperation({ call: "check-2", result: "changed" }),
		).rejects.toThrow("Conflicting");
		await resumed.settle();
	});
	test("A15 same-model compaction replaces prior history and keeps clocks last", async () => {
		const { e, task } = await person("compact");
		const c = await claim(e, task);
		const s = snapshot(c);
		s.live.recent = ["a".repeat(5000), "latest", "reply"];
		const ctx = createContext(
			db,
			createMemory(pool, identity),
			e,
			c.lease,
			async () => s,
		);
		const cold = await ctx.beforeModel(wide);
		expect(cold.acknowledge()).toBeTrue();
		s.state.cursor++;
		s.state.pendingCalls.push("waiting");
		s.state.wake = "event";
		const update = await ctx.beforeModel(wide);
		expect(update.reset).toBeFalse();
		expect(Object.keys(update.delta)).toEqual(["required"]);
		const retry = await ctx.beforeModel(wide);
		expect(retry.reset).toBeTrue();
		expect(retry.delta).toEqual(JSON.parse(retry.request));
		expect(update.acknowledge()).toBeFalse();
		expect(retry.acknowledge()).toBeTrue();
		const accepted = await ctx.beforeModel(wide);
		expect(accepted.delta).toEqual({});
		expect(accepted.acknowledge()).toBeTrue();
		s.state.steering.push("Recheck results");
		expect((await ctx.beforeModel(wide)).reset).toBeTrue();
		for (const view of [
			await ctx.compact(wide),
			await ctx.beforeModel({ ...wide, capacity: 3400 }),
		]) {
			expect(view.reset).toBeTrue();
			expect(view.delta).toEqual(JSON.parse(view.request));
		}
		expect(Object.keys(JSON.parse(cold.request)).at(-1)).toBe("budget");
	});
	test("A15 overlapping requests cannot race the delta base and large histories use bounded counts", async () => {
		const { e, task } = await person("overlap");
		const c = await claim(e, task);
		const s = snapshot(c);
		s.live.recent = [...Array(4096).fill("earlier"), "latest", "reply"];
		const ctx = createContext(
			db,
			createMemory(pool, identity),
			e,
			c.lease,
			async () => s,
		);
		let counts = 0;
		const first = ctx.beforeModel({
			...wide,
			count(request) {
				counts++;
				return wide.count(request);
			},
		});
		await expect(ctx.compact(wide)).rejects.toThrow(
			"Context request in progress",
		);
		const view = await first;
		expect(counts).toBeLessThanOrEqual(15);
		expect(view.metrics.occupied).toBeLessThanOrEqual(19700);
		expect(JSON.parse(view.request).history.recent.slice(-2)).toEqual([
			"latest",
			"reply",
		]);
		await expect(ctx.beforeModel({ ...wide, capacity: 1 })).rejects.toThrow(
			"Insufficient context",
		);
		expect((await ctx.beforeModel(wide)).request).toBe(view.request);
	});
	test("A31 steering preserves reconciliation handles without carrying approvals into a new revision", async () => {
		const { e, task } = await person("revision");
		const first = await claim(e, task);
		const memory = createMemory(pool, identity);
		const s = snapshot(first);
		s.state.cursor = 5;
		s.state.approvals = ["previous-approval"];
		s.state.uncertainEffects = ["unconfirmed"];
		await createContext(db, memory, e, first.lease, async () => s).compact(
			wide,
		);
		await goals.steer(e, 1, {
			outcome: "Changed",
			deadline: new Date(Date.now() + 120000),
		});
		const next = await claim(e, task, 2);
		const ctx = createContext(
			db,
			memory,
			e,
			next.lease,
			async (prior, superseded) => {
				expect(prior?.uncertainEffects).toEqual(["unconfirmed"]);
				expect(superseded).toEqual({ revision: 1, state: s.state });
				if (!prior) throw Error("Missing reconciliation handles");
				return { ...snapshot(next), state: prior };
			},
		);
		const view = JSON.parse((await ctx.beforeModel(wide)).request);
		expect(view.required).toMatchObject({
			approvals: [],
			cursor: 0,
			uncertainEffects: ["unconfirmed"],
		});
		const changed = createContext(
			db,
			memory,
			e,
			next.lease,
			async (prior, old) => {
				if (!prior || !old) throw Error("Missing prior");
				old.state.uncertainEffects.length = 0;
				prior.uncertainEffects.length = 0;
				const live = snapshot(next);
				live.live.recent = ["a".repeat(5000), "last", "reply"];
				return { ...live, state: prior };
			},
		);
		expect(
			(await changed.beforeModel({ ...wide, capacity: 3400 })).metrics
				.checkpointed,
		).toBeTrue();
	});
	test("A43 a replacement agent starts fresh under the current fence", async () => {
		const { id, origin, e, task } = await person("handoff");
		const first = await claim(e, task);
		const previous = journal(db, e, first.lease);
		await previous.save(0, {
			...snapshot(first).state,
			wake: "private",
			cursor: 5,
		});
		const [agent] =
			await db`insert into agent_identity(person_id,name,responsibility) values(${id},'Writer','Prepare') returning agent_id as "agentId",revision as "agentRevision"`;
		const writer = await identity.admit(origin, scope, null, agent);
		if (!writer) throw Error("Missing assignment");
		await db`update commitment_task set lease_end=now() where id=${task}`;
		await expect(claim(writer, task)).rejects.toThrow("Task access denied");
		// Simulate a trusted reassignment to exercise checkpoint isolation separately.
		await db`update agent_task set agent_id=${agent.agentId},root_id=${agent.agentId} where task=${task}`;
		const second = await claim(writer, task);
		const current = journal(db, writer, second.lease);
		const cold = await current.read();
		expect(cold.state).toBeNull();
		expect(cold.superseded).toBeNull();
		await current.save(cold.generation, snapshot(second).state);
		await expect(previous.save(1, snapshot(first).state)).rejects.toThrow(
			"Stale context lease",
		);
		expect((await current.read()).state).toEqual(snapshot(second).state);
	});
	test("A31 unrelated grant and source checkpoints stay private and newer revisions cannot be overwritten", async () => {
		const { e, task } = await person("grant");
		const c = await claim(e, task);
		const ctx = createContext(
			db,
			createMemory(pool, identity),
			e,
			c.lease,
			async (prior, superseded) => {
				expect(prior).toBeNull();
				expect(superseded).toBeNull();
				return snapshot(c);
			},
		);
		await ctx.settle();
		await db`update context_checkpoint set agent_revision=gen_random_uuid() where task=${task}`;
		await ctx.settle();
		await db`update context_checkpoint set grant_revision='other' where task=${task}`;
		await ctx.settle();
		await db`update context_checkpoint set source_id='other' where task=${task}`;
		await ctx.settle();
		const [saved] =
			await db`update context_checkpoint set revision=revision+1 where task=${task} returning *`;
		expect(saved.grant_revision).toBe(e.grantRevision);
		expect(saved.source_id).toBe(e.sourceId);
		await expect(ctx.settle()).rejects.toThrow("Invalid checkpoint revision");
		expect(
			(await db`select * from context_checkpoint where task=${task}`)[0],
		).toEqual(saved);
	});
	test("A15 host metadata stays out of requests, deltas and worker evidence", async () => {
		const { e, task } = await person("projection");
		const c = await claim(e, task);
		const current = snapshot(c);
		const memory = createMemory(pool, identity);
		const note = await memory.remember(
			e,
			{ collection: "private" },
			{ subject: "report", assertion: "checked", expiresAt },
		);
		current.query = { text: "report" };
		current.state.sources = [note.revision];
		const host = { internalNote: "host-only" };
		Object.assign(current.live, host);
		Object.assign(current.live.assignment, host);
		const ctx = createContext(
			db,
			{
				...memory,
				async payload(execution, query) {
					const result = await memory.payload(execution, query);
					if ("items" in result)
						for (const item of result.items) Object.assign(item, host);
					return Object.assign(result, host);
				},
				async readEvidence(execution, ids) {
					const result = await memory.readEvidence(execution, ids);
					if ("items" in result)
						for (const item of result.items) Object.assign(item, host);
					return result;
				},
			},
			e,
			c.lease,
			async () => current,
		);
		for (const render of [ctx.beforeModel, ctx.compact]) {
			const view = await render(wide);
			expect(view.request).not.toContain("host-only");
			expect(JSON.stringify(view.delta)).not.toContain("host-only");
			expect(JSON.parse(view.request).current.assignment).toMatchObject({
				outcome: "Prepare report",
				success: "Reviewed",
				audience: "owner",
			});
			expect(view.request).toContain("checked");
		}
		const worker = await ctx.beforeOperation([note.revision]);
		expect(worker.status).toBe("found");
		expect(JSON.stringify(worker)).not.toContain("host-only");
	});
	test("A15 model identity is captured before retrieval and invalid requests preserve the delta base", async () => {
		const { e, task } = await person("model");
		const c = await claim(e, task);
		const current = snapshot(c);
		const ctx = createContext(
			db,
			createMemory(pool, identity),
			e,
			c.lease,
			async () => current,
		);
		const window = { ...wide };
		const first = ctx.beforeModel(window);
		window.model = "other";
		expect((await first).acknowledge()).toBeTrue();
		for (const model of [undefined, null, 42, "", "  "]) {
			const invalid = Object.assign({ ...wide }, { model });
			await expect(ctx.beforeModel(invalid)).rejects.toThrow("Invalid model");
			await expect(ctx.compact(invalid)).rejects.toThrow("Invalid model");
		}
		expect(
			await db`select generation from context_checkpoint where task=${task}`,
		).toHaveLength(0);
		const next = await ctx.beforeModel(wide);
		expect(next.reset).toBeFalse();
		expect(next.delta).toEqual({});
	});
	test("A15 invalid request reasons cannot advance a checkpoint", async () => {
		const { e, task } = await person("reason");
		const c = await claim(e, task);
		const current = snapshot(c);
		const ctx = createContext(
			db,
			createMemory(pool, identity),
			e,
			c.lease,
			async () => current,
		);
		await ctx.compact(wide);
		const checkpoint = async () =>
			(
				await db`select generation, body from context_checkpoint where task=${task}`
			)[0];
		const before = await checkpoint();
		expect(before).toBeDefined();
		current.state.cursor++;
		for (const reason of [undefined, null, 42, "  "]) {
			Object.assign(current, { reason });
			await expect(ctx.compact(wide)).rejects.toThrow("Invalid context reason");
			expect(await checkpoint()).toEqual(before);
		}
	});
	test("A15 malformed stored checkpoints cannot be silently replaced", async () => {
		const { e, task } = await person("broken");
		const c = await claim(e, task);
		const ctx = createContext(
			db,
			createMemory(pool, identity),
			e,
			c.lease,
			async () => snapshot(c),
		);
		await ctx.settle();
		for (const state of [
			null,
			undefined,
			{ ...snapshot(c).state, pairs: [null] },
		]) {
			const payload = JSON.stringify({ version: 1, state });
			await db`update context_checkpoint set body=${payload}::text::jsonb where task=${task}`;
			await expect(ctx.settle()).rejects.toThrow("Invalid continuity");
		}
		const extra = JSON.stringify({
			version: 1,
			state: snapshot(c).state,
			extra: true,
		});
		await db`update context_checkpoint set body=${extra}::text::jsonb where task=${task}`;
		await expect(ctx.settle()).rejects.toThrow("Unsupported checkpoint");
		for (const json of ["false", "null", "0", '""']) {
			await db`update context_checkpoint set body=${json}::text::jsonb where task=${task}`;
			await expect(ctx.settle()).rejects.toThrow("Unsupported checkpoint");
			const [row] =
				await db`select body::text as value from context_checkpoint where task=${task}`;
			expect(row.value).toBe(json);
		}
	});
	test("A31 A32 recovery distinguishes every billing state and rejects missing or unknown states", async () => {
		const { e, task, id } = await person("receipts");
		const billing = new Billing(db);
		await billing.setLimit("workspace", "space", "tokens", 100);
		await billing.setLimit("person", id, "tokens", 100);
		const c = await claim(e, task);
		expect(
			await goals.start(e, c.lease, crypto.randomUUID(), "write", 15),
		).toBeTrue();
		const view = await billing.inspect(e);
		const receipt = view.receipts[0];
		const recoverView = (input: typeof view) =>
			recoverContext(
				goals,
				{
					inspect: async () => input,
				},
				e,
				c,
				snapshot(c).live,
				async () => true,
			);
		const recover = (changes: Record<string, unknown>) =>
			recoverView({ ...view, receipts: [{ ...receipt, ...changes }] });
		await expect(
			recoverView({ ...view, receipts: new Array(1) }),
		).rejects.toThrow("Invalid billing receipt");
		await expect(
			recoverView({ ...view, balances: view.balances.concat(new Array(1)) }),
		).rejects.toThrow("Invalid resource balance");
		for (const resource of [undefined, null, "invalid", {}, 42]) {
			await expect(recover({ resource, state: "pending" })).rejects.toThrow(
				"Invalid billing receipt",
			);
		}
		expect(
			await recover({ resource: "toolCalls", state: "pending" }),
		).toMatchObject({ held: 0, unknown: 0, spent: 0 });
		for (const state of [undefined, null, "unexpected", "toString"]) {
			await expect(recover({ state })).rejects.toThrow(
				"Invalid billing receipt",
			);
		}
		for (const [state, held, spent, unknown] of [
			["pool", 15, null, 0],
			["closed", 0, null, 0],
			["reserved", 15, null, 0],
			["started", 15, null, 0],
			["pending", 15, null, 15],
			["settled", 0, 7, 0],
			["cancelled", 0, null, 0],
		] as const) {
			expect(await recover({ state, held, spent })).toMatchObject({
				held,
				spent: spent ?? 0,
				unknown,
			});
		}
		for (const invalid of [
			{ maximum: Infinity },
			{ state: "pool", allocated: -1 },
			{ state: "pending", held: 1.5 },
			{ state: "settled", held: 0, spent: NaN },
			{ state: "settled", held: 0, spent: null },
			{ state: "pending", spent: 2 },
			{ state: "closed", held: 15 },
			{ state: "pending", held: 0 },
		])
			await expect(recover(invalid)).rejects.toThrow("Invalid billing receipt");
	});
	test("A32 invalid clocks and budgets prevent model access and settlement", async () => {
		const { e, task } = await person("clocks");
		const c = await claim(e, task);
		const current = snapshot(c);
		const ctx = createContext(
			db,
			createMemory(pool, identity),
			e,
			c.lease,
			async () => current,
		);
		for (const field of [
			"steering",
			"approvals",
			"pendingCalls",
			"uncertainEffects",
			"sources",
			"pairs",
		]) {
			current.state = { ...snapshot(c).state, [field]: new Array(1) };
			await expect(ctx.beforeModel(wide)).rejects.toThrow("Invalid continuity");
		}
		current.state = snapshot(c).state;
		for (const invalid of [undefined, null, new Array(1), "value", [42]]) {
			await expect(
				ctx.beforeOperation(invalid as unknown as string[]),
			).rejects.toThrow("Invalid operation references");
			current.live = Object.assign(snapshot(c).live, { recent: invalid });
			await expect(ctx.beforeModel(wide)).rejects.toThrow(
				"Invalid context references",
			);
		}
		const billing = new Billing(db);
		for (const patch of [
			{ outcome: undefined },
			{ outcome: "" },
			{ outcome: "  " },
			{ stop: " " },
			{ inputs: null },
			{ inputs: { key: " " } },
		]) {
			const assignment = Object.assign({ ...c.assignment }, patch);
			current.live = { ...snapshot(c).live, assignment };
			await expect(ctx.beforeModel(wide)).rejects.toThrow();
			await expect(ctx.beforeOperation([])).rejects.toThrow();
			await expect(
				recoverContext(
					goals,
					billing,
					e,
					{ ...c, assignment },
					current.live,
					async () => true,
				),
			).rejects.toThrow();
		}
		for (const resource of [undefined, null, "invalid", {}, 42]) {
			current.live = Object.assign(snapshot(c).live, { resource });
			await expect(ctx.beforeModel(wide)).rejects.toThrow(
				"Invalid resource balance",
			);
			await expect(ctx.settle()).rejects.toThrow("Invalid resource balance");
		}
		expect(
			await db`select generation from context_checkpoint where task=${c.lease.task}`,
		).toHaveLength(0);
		for (const field of ["remaining", "spent", "held", "unknown"]) {
			for (const value of [NaN, Infinity, -1, undefined, "1", 0.1]) {
				current.live = { ...snapshot(c).live, [field]: value };
				await expect(ctx.beforeModel(wide)).rejects.toThrow(
					"Invalid resource balance",
				);
				await expect(ctx.settle()).rejects.toThrow("Invalid resource balance");
			}
		}
		for (const clock of [
			"leaseMs",
			"mandateMs",
			"deadlineMs",
			"elapsedMs",
		] as const) {
			for (const value of [NaN, Infinity, undefined, "1", 0, -1]) {
				if (clock === "elapsedMs" && value === 0) continue;
				current.live = { ...snapshot(c).live, [clock]: value };
				await expect(ctx.beforeModel(wide)).rejects.toThrow("Expired context");
				await expect(ctx.settle()).rejects.toThrow("Expired context");
			}
		}
	});
	test("A15 final evidence reads count toward retrieval time and live limits", async () => {
		const { e, task } = await person("limits");
		const c = await claim(e, task);
		const memory = createMemory(pool, identity);
		const note = await memory.remember(
			e,
			{ collection: "private" },
			{ subject: "notes", assertion: "checked", expiresAt },
		);
		const live = snapshot(c);
		live.query = { text: "notes" };
		live.state.sources = [note.revision];
		let readMs = 0;
		let remainingMs = 4000;
		const ctx = createContext(
			db,
			{
				...memory,
				async readEvidence(execution, ids) {
					const start = performance.now();
					await Bun.sleep(10);
					const result = await memory.readEvidence(execution, ids);
					readMs = performance.now() - start;
					Object.assign(live.live, {
						leaseMs: remainingMs,
						remaining: 65,
						spent: 20,
					});
					return result;
				},
			},
			e,
			c.lease,
			async () => live,
		);
		for (const render of [ctx.beforeModel, ctx.compact]) {
			remainingMs = 4000;
			Object.assign(live.live, { leaseMs: 10000, remaining: 85, spent: 0 });
			const view = await render(wide);
			expect(JSON.parse(view.request).budget).toMatchObject({
				leaseMs: 4000,
				remaining: 65,
				spent: 20,
			});
			expect(readMs).toBeGreaterThan(0);
			expect(view.metrics.retrievalMs).toBeGreaterThanOrEqual(readMs);
			remainingMs = 0;
			await expect(render(wide)).rejects.toThrow("Expired context");
		}
	});
	test("A15 retrieval refreshes budgets and invalidates stale recall before rendering", async () => {
		const { e, task } = await person("retrieval");
		const c = await claim(e, task);
		const memory = createMemory(pool, identity);
		const live = snapshot(c);
		live.query = { text: "notes" };
		let change = () => {};
		const ctx = createContext(
			db,
			{
				...memory,
				async payload(execution, query) {
					const result = await memory.payload(execution, query);
					change();
					return result;
				},
			},
			e,
			c.lease,
			async () => live,
		);
		for (const render of [ctx.beforeModel, ctx.compact]) {
			live.query = { text: "notes" };
			Object.assign(live.live, { leaseMs: 10000, remaining: 85, spent: 0 });
			change = () =>
				Object.assign(live.live, { leaseMs: 4000, remaining: 65, spent: 20 });
			expect(JSON.parse((await render(wide)).request).budget).toMatchObject({
				leaseMs: 4000,
				remaining: 65,
				spent: 20,
			});
			change = () => {
				live.live.leaseMs = 0;
			};
			await expect(render(wide)).rejects.toThrow("Expired context");
			live.live.leaseMs = 10000;
			live.query = { text: "notes" };
			change = () => {
				live.query = { text: "different" };
			};
			await expect(render(wide)).rejects.toThrow("Context changed");
		}
	});
	test("A15 concurrent compaction cannot replace newer steering or persist a summary", async () => {
		const { e, task } = await person("reviewer");
		const c = await claim(e, task);
		const memory = createMemory(pool, identity);
		const newer = snapshot(c);
		newer.state.steering = ["Use revision three"];
		newer.state.cursor = 3;
		const current = createContext(db, memory, e, c.lease, async () => newer);
		const old = createContext(db, memory, e, c.lease, async () => {
			await current.settle();
			return snapshot(c);
		});
		await expect(old.compact(wide)).rejects.toThrow("Stale context checkpoint");
		const live = snapshot(c);
		const restored = createContext(db, memory, e, c.lease, async (prior) => {
			if (!prior) throw Error("Missing state");
			return { ...live, state: prior };
		});
		const recovered = await restored.beforeModel(wide);
		expect(recovered.request).toContain("Use revision three");
		recovered.acknowledge();
		Object.assign(newer.state, { summary: "Derived observation" });
		await expect(current.settle()).rejects.toThrow("Invalid continuity");
		expect((await restored.beforeModel(wide)).delta).toEqual({});
	});
	test("A16–18 A37 scope, discovery, warm cost and deletion", async () => {
		const a = await person("author"),
			b = await person("reader");
		const ac = await claim(a.e, a.task),
			bc = await claim(b.e, b.task);
		const workspace = createWorkspace(pool, identity, async () => ["Checked"]);
		const projectId = await workspace.createProject(a.e, "Tables");
		const path = "reports/items.csv";
		const file = Buffer.from(`${"item,0\n".repeat(900)}buried,729`);
		const baseId = (await workspace.importFile(a.e, projectId, path, file))
			.revision.revisionId;
		const shareId = await workspace.share(a.origin, scope, baseId, b.id);
		let calls = 0;
		const memory = createMemory(pool, identity, () => {
			calls++;
			return 0.8;
		});
		const fact = (assertion: string) => ({
			subject: "count",
			assertion,
			expiresAt,
		});
		const shared = await memory.remember(
			a.e,
			{ collection: "shared", original: baseId, shareId },
			fact("shared count"),
		);
		const project = await memory.remember(
			a.e,
			{ collection: "project", original: baseId },
			fact("old count"),
		);
		const privateFact = await memory.remember(
			a.e,
			{ collection: "private" },
			fact("private count"),
		);
		const sa = snapshot(ac),
			sb = snapshot(bc);
		sa.query = sb.query = { text: "how many", mode: "semantic" };
		sa.state.sources = [
			project.revision,
			privateFact.revision,
			shared.revision,
		];
		sb.state.sources = [shared.revision];
		const author = createContext(db, memory, a.e, ac.lease, async () => sa);
		const reader = createContext(db, memory, b.e, bc.lease, async () => sb);
		const cold = await author.beforeModel(wide);
		const other = await reader.beforeModel(wide);
		expect(other.request).toContain("shared count");
		expect(other.request).not.toContain("private count");
		expect(JSON.parse(cold.request).data.status).toBe("contradictory");
		expect(calls).toBe(4);
		cold.acknowledge();
		other.acknowledge();
		const warm = await author.beforeModel(wide);
		warm.acknowledge();
		expect(warm.delta).toEqual({});
		sa.live.elapsedMs++;
		expect(Object.keys((await author.beforeModel(wide)).delta)).toEqual([
			"budget",
		]);
		expect(warm.request).toEqual(cold.request);
		expect(warm.metrics.occupied).toBe(Buffer.byteLength(cold.request));
		expect(warm.metrics.deltaBytes).toBeLessThan(cold.metrics.deltaBytes);
		expect(calls).toBe(4);
		expect(
			JSON.parse(warm.request).prefix.tools.map(
				(t: { name: string }) => t.name,
			),
		).toEqual(["inspect", "write"]);
		const payload = await author.beforeOperation([shared.revision]);
		expect(JSON.stringify(payload)).toContain("shared count");
		expect(JSON.stringify(payload)).not.toContain("private count");
		expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(
			warm.metrics.occupied,
		);
		sa.query = { text: "count", limit: 1 };
		const limited = JSON.parse((await author.beforeModel(wide)).request);
		expect(limited.data.more).toBeTrue();
		const range = await author.open(shared.revision, file.length - 10, 10);
		if (range.status !== "found") throw Error("Cannot open");
		expect(range.file?.bytes.toString()).toBe("buried,729");
		expect(range.file?.more).toBeFalse();
		sa.query = { text: "absent" };
		expect(
			JSON.parse((await author.beforeModel(wide)).request).data.status,
		).toBe("missing");
		sa.query = { text: "how many", mode: "semantic" };
		const outage = createContext(
			db,
			createMemory(pool, identity),
			a.e,
			ac.lease,
			async () => sa,
		);
		expect(
			JSON.parse((await outage.beforeModel(wide)).request).data.status,
		).toBe("failed");
		expect(
			await memory.readEvidence(b.e, [shared.revision, privateFact.revision]),
		).toEqual({ status: "unavailable" });
		expect(await memory.readEvidence(b.e, ["invalid"])).toEqual({
			status: "unavailable",
		});
		const captured = await memory.payload(b.e, sb.query);
		const staleReader = createContext(
			db,
			{
				...memory,
				async payload() {
					await workspace.revoke(a.origin, scope, shareId);
					return captured;
				},
			},
			b.e,
			bc.lease,
			async () => sb,
		);
		await expect(staleReader.beforeModel(wide)).rejects.toThrow(
			"Context changed",
		);
		await expect(staleReader.compact(wide)).rejects.toThrow("Context changed");
		const revoked = await reader.beforeModel(wide);
		expect(revoked.reset).toBeTrue();
		expect(revoked.request).not.toContain("shared count");
		expect((await reader.beforeOperation([shared.revision])).status).toBe(
			"unavailable",
		);
		const change = await workspace.stage(a.e, {
			projectId,
			baseId,
			path,
			content: Buffer.from("new,5"),
			provenance: {
				procedure: "Update",
				inputs: [baseId],
				assumptions: [],
				limitations: [],
			},
		});
		expect(await workspace.publish(a.e, change.revisionId)).toBe("published");
		await memory.remember(
			a.e,
			{ collection: "project", original: change.revisionId },
			fact("new count"),
		);
		const edited = await author.beforeModel(wide);
		expect(edited.request).not.toContain("old count");
		expect(JSON.stringify(edited.delta)).toContain("new count");
		expect((await author.beforeOperation([project.revision])).status).toBe(
			"unavailable",
		);
		const prior = await memory.payload(a.e, sa.query);
		const corrected = await memory.correct(
			a.e,
			privateFact.revision,
			fact("corrected count"),
		);
		const superseded = createContext(
			db,
			{ ...memory, payload: async () => prior },
			a.e,
			ac.lease,
			async () => sa,
		);
		await expect(superseded.beforeModel(wide)).rejects.toThrow(
			"Context changed",
		);
		await expect(superseded.compact(wide)).rejects.toThrow("Context changed");
		expect((await author.beforeOperation([privateFact.revision])).status).toBe(
			"unavailable",
		);
		await memory.derive(a.e, corrected.revision, {
			...fact("inferred count"),
			confidence: 0.6,
		});
		const revised = await author.beforeModel(wide);
		expect(revised.request).toContain("corrected count");
		expect(revised.request).not.toContain("private count");
		sa.state.sources.push(corrected.revision);
		const readCorrection = () => author.beforeOperation([corrected.revision]);
		expect(await readCorrection()).toMatchObject({
			status: "found",
			data: [{ revision: corrected.revision, assertion: "corrected count" }],
		});
		const cached = await memory.payload(a.e, sa.query);
		await memory.forget(a.e, corrected.revision);
		const staleAuthor = createContext(
			db,
			{ ...memory, payload: async () => cached },
			a.e,
			ac.lease,
			async () => sa,
		);
		await expect(staleAuthor.beforeModel(wide)).rejects.toThrow(
			"Context changed",
		);
		await expect(staleAuthor.compact(wide)).rejects.toThrow("Context changed");
		const erased = await author.beforeModel(wide);
		expect(erased.request).not.toContain("corrected count");
		expect(erased.request).not.toContain("inferred count");
		expect(await readCorrection()).toEqual({ status: "unavailable" });
		await db`update identity_member set active=false where person_id=${a.id}`;
		await expect(author.beforeModel(wide)).rejects.toThrow();
		await expect(author.beforeOperation([])).rejects.toThrow();
	});
	test("A43 warm and resumed worker evidence follows a named sibling share", async () => {
		const reader = await person("sibling");
		const lease = await claim(reader.e, reader.task);
		const [agent] =
			await db`insert into agent_identity(person_id,name,responsibility) values(${reader.id},'Writer','Prepare') returning agent_id as "agentId",revision as "agentRevision"`;
		const writer = await identity.admit(reader.origin, scope, null, agent);
		if (!writer || !reader.e.agentId) throw Error("Missing assignment");
		const workspace = createWorkspace(pool, identity, async () => ["checked"]);
		const memory = createMemory(pool, identity);
		const project = await workspace.createProject(writer, "Research");
		const { revision } = await workspace.importFile(
			writer,
			project,
			"data.txt",
			Buffer.from("approved"),
		);
		const shareId = await workspace.shareWithAgent(
			reader.origin.headers,
			scope,
			revision.revisionId,
			{ personId: reader.id, agentId: reader.e.agentId, expiresAt },
		);
		const shared = await memory.remember(
			writer,
			{ collection: "shared", original: revision.revisionId, shareId },
			{ subject: "report", assertion: "shared detail", expiresAt },
		);
		const secret = await memory.remember(
			writer,
			{ collection: "private" },
			{ subject: "report", assertion: "secret detail", expiresAt },
		);
		const live = snapshot(lease);
		live.query = { text: "report" };
		live.state.sources = [shared.revision, secret.revision];
		const reopen = () =>
			createContext(db, memory, reader.e, lease.lease, async (prior) => ({
				...live,
				state: prior ?? live.state,
			}));
		const ctx = reopen();
		const view = await ctx.beforeModel(wide);
		expect(view.request).toContain("shared detail");
		expect(view.request).not.toContain("secret detail");
		view.acknowledge();
		expect((await ctx.beforeOperation([secret.revision])).status).toBe(
			"unavailable",
		);
		expect((await ctx.beforeOperation([shared.revision])).status).toBe("found");
		await ctx.settle();
		await workspace.ownerRevoke(reader.origin.headers, scope, shareId);
		for (const current of [ctx, reopen()]) {
			expect((await current.beforeModel(wide)).request).not.toContain(
				"shared detail",
			);
			expect((await current.beforeOperation([shared.revision])).status).toBe(
				"unavailable",
			);
			expect((await current.open(shared.revision)).status).toBe("unavailable");
		}
		await db`update agent_identity set revision=default where agent_id=${reader.e.agentId}`;
		await expect(ctx.beforeOperation([shared.revision])).rejects.toThrow();
	});
});
