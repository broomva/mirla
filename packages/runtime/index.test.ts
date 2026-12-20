import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { Workbook } from "exceljs";
import { Billing } from "../billing";
import { createBroker } from "../capabilities/broker";
import { Goals } from "../commitments/goals";
import type { Authority, Execution } from "../identity";
import {
	brokerTool,
	type Context,
	type Decision,
	type EveTool,
	type Runtime,
	run,
	type Turn,
} from "./index";

const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !socket.startsWith("/")) throw Error("Local socket required");
const database = `runtime_${crypto.randomUUID().replaceAll("-", "")}`;
const options = { path: socket, database, username: "synthetic", port: 5432 };
let admin: SQL, db: SQL, goals: Goals, billing: Billing;
const deadline = new Date(Date.now() + 3600000);
const answer = (text: string): Decision => ({ kind: "answer", text });
const call = (name: string, input = ""): Decision => ({
	kind: "call",
	name,
	input,
});
const wait: Decision = { kind: "yield", question: "Review draft" };
function authority(): Authority {
	return {
		work: true,
		notify: true,
		initiative: true,
		role: "owner",
		state: "active",
		paused: false,
		expiresAt: deadline,
	};
}
test("A12 revoking a broker handle prevents further source reads", async () => {
	const source = {
		executionId: "session",
		sourceId: "files",
		personId: "owner",
		workspaceId: "space",
		goalId: "goal",
		grantRevision: "1",
	};
	const controller = new AbortController();
	let reads = 0;
	let revokeDuringCheck = false;
	const broker = createBroker(
		{
			async recheck() {
				if (revokeDuringCheck) controller.abort();
				return authority();
			},
		},
		() => {},
	);
	const route = { operation: "connector.read", destination: "file" } as const;
	const handle = await broker.issue(source, {
		...route,
		sourceId: "files",
		expiresAt: deadline.getTime(),
		signal: controller.signal,
		run: async () => reads++,
	});
	if (!handle) throw Error();
	const plugin = brokerTool(broker, source, { ...route, handle }, 1);
	const dispatch = {
		id: "op",
		maximum: 1,
		signal: new AbortController().signal,
		guard: async () => {},
	};
	expect((await plugin.run("", dispatch)).evidence).toContain("completed");
	revokeDuringCheck = true;
	const denied = await plugin.run("", { ...dispatch, id: "revoking" });
	expect(denied.actual).toBe(0);
	expect(denied.evidence).toContain("denied");
	expect((await plugin.run("", dispatch)).evidence).toContain("denied");
	expect(reads).toBe(1);
});

test("A12 broker forwards operation identity and in-flight cancellation independently of the grant", async () => {
	const source = {
		executionId: "session",
		sourceId: "files",
		personId: "owner",
		workspaceId: "space",
		goalId: "goal",
		grantRevision: "1/source",
	};
	const broker = createBroker({ recheck: async () => authority() }, () => {});
	const route = { operation: "connector.read", destination: "file" } as const;
	const ids: string[] = [];
	const receipts = new Set<string>();
	const cancel = new AbortController();
	let cancelled = false;
	const handle = await broker.issue(source, {
		...route,
		sourceId: "files",
		expiresAt: deadline.getTime(),
		signal: new AbortController().signal,
		run: async (receipt, signal, id) => {
			receipts.add(receipt);
			ids.push(id);
			if (ids.length === 3) {
				cancel.abort();
				cancelled = signal.aborted;
			}
		},
	});
	if (!handle) throw Error();
	const tool = brokerTool(broker, source, { ...route, handle }, 1);
	for (const alreadyAborted of [true, false]) {
		const early = new AbortController();
		if (alreadyAborted) early.abort();
		const pending = broker.use(
			source,
			{ ...route, handle },
			{ id: "cancelled", signal: early.signal },
		);
		early.abort();
		expect((await pending).outcome).toBe("denied");
		expect(ids).toEqual([]);
	}
	const skipped = await tool.run("", {
		id: "skip",
		signal: AbortSignal.abort(),
		maximum: 1,
		guard: async () => {},
	});
	expect(skipped.actual).toBe(0);
	expect(ids).toEqual([]);
	for (const id of ["one", "one", "two", "three"]) {
		const invocation = tool.run("", {
			id,
			signal: id === "two" ? cancel.signal : new AbortController().signal,
			maximum: 1,
			guard: async () => {},
		});
		if (id === "two")
			await expect(invocation).rejects.toThrow("requires reconciliation");
		else await invocation;
	}
	expect(
		(await broker.use(source, { ...route, handle }, null as never)).outcome,
	).toBe("denied");
	expect(receipts.size).toBe(4);
	expect(ids).toEqual(["one", "one", "two", "three"]);
	expect(cancelled).toBe(true);
});

async function fixture(
	choose: (c: Context) => Decision,
	limit = 30,
	connection = db,
) {
	const goals = new Goals(connection),
		billing = new Billing(connection);
	const goal = crypto.randomUUID();
	await connection`insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at) values('owner','space',${goal},true,true,true,now()+interval '1 day')`;
	const [row] =
		await connection`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'session' from identity_authority where goal_id=${goal}
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	const execution: Execution = row;
	const task = await goals.create(
		execution,
		{
			outcome: "Prepare meeting",
			success: "Editable",
			stop: "Done",
			audience: "owner",
			inputs: { sheet: "v1" },
			capabilities: [
				"compute",
				"notify",
				"initiative",
				"sheet",
				"skill",
				"plugin",
				"publish",
			],
		},
		deadline,
		"tokens",
		limit,
	);
	const grant = authority();
	const controller = new AbortController();
	const sent: string[] = [],
		contexts: Context[] = [],
		chunks: string[] = [];
	const tools = new Map<string, () => EveTool>();
	const runtime: Runtime = {
		goals,
		billing,
		identity: { recheck: async () => grant },
		profile: "local",
		model: {
			profile: "local",
			levels: new Map([
				["default", 1],
				["deep", 10],
			]),
			async *stream(c) {
				contexts.push(c);
				yield "partial";
				return { actual: 1, decision: choose(c) };
			},
		},
		tools,
		delivery: {
			maximum: 1,
			async run(text, d) {
				await d.guard();
				sent.push(text);
				return { actual: 1, evidence: "delivered" };
			},
		},
		policy: async () => "allow",
		lookup: async () => null,
		delta: (chunk) => chunks.push(chunk),
	};
	async function turn(
		revision = 1,
		trigger: Turn["trigger"] = "request",
	): Promise<Turn> {
		const claim = await goals.claim(execution, task, revision, 60000);
		if (!claim) throw Error("Missing claim");
		return { execution, claim, signal: controller.signal, trigger };
	}
	return {
		runtime,
		tools,
		turn,
		contexts,
		sent,
		chunks,
		controller,
		task,
		execution,
		grant,
	};
}
async function setup(db: SQL) {
	const billing = new Billing(db);
	for (const file of [
		"identity/migrations/001_identity.sql",
		"billing/migrations/002_billing.sql",
		...Array.from(
			new Bun.Glob("commitments/goals/migrations/*.sql").scanSync({
				cwd: `${import.meta.dir}/..`,
			}),
		).sort(),
	])
		await db.file(`${import.meta.dir}/../${file}`);
	await db
		.unsafe(`insert into "user"(id,name,email,"emailVerified") values('owner','Owner','owner@example.test',true);
 insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('session',now()+interval '1 day','synthetic',now(),'owner');
 insert into identity_person(person_id,work,notify,initiative) values('owner',true,true,true);
 insert into identity_workspace(workspace_id,work,notify,initiative) values('space',true,true,true);
 insert into identity_member(person_id,workspace_id,role) values('owner','space','owner');`)
		.simple();
	for (const kind of ["person", "workspace"] as const)
		await billing.setLimit(
			kind,
			kind === "person" ? "owner" : "space",
			"tokens",
			1000,
		);
}
describe.skipIf(!socket)("PA-02/13/16/21–23 local runtime", () => {
	beforeAll(async () => {
		admin = new SQL({ ...options, database: "postgres" });
		await admin`create database ${admin(database)}`.simple();
		db = new SQL(options);
		goals = new Goals(db);
		billing = new Billing(db);
		await setup(db);
	});
	afterAll(async () => {
		await db.close();
		await admin`drop database ${admin(database)}`.simple();
		await admin.close();
	});

	for (const upgrade of [true, false])
		test(`A47 ${upgrade ? "upgrade" : "pause and resume"} reconciles the original agent's pending delivery once`, async () => {
			const name = database + "_upgrade";
			await admin`create database ${admin(name)}`.simple();
			const store = new SQL({ ...options, database: name });
			try {
				await setup(store);
				const f = await fixture(() => answer("ready"), 30, store);
				async function migrate() {
					await store.begin(async (tx) => {
						for (const file of [
							"011_agents",
							"014_agent_limits",
							"014_agent_limits",
						])
							await tx.file(
								`${import.meta.dir}/../agents/migrations/${file}.sql`,
							);
					});
				}
				async function bind() {
					const [binding] =
						await store`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
select ${f.execution.executionId},person_id,agent_id,revision from agent_identity where person_id='owner'
returning agent_id as "agentId",agent_revision as "agentRevision"`;
					Object.assign(f.execution, binding);
					return binding;
				}

				if (!upgrade) {
					await migrate();
					await bind();
				}
				let operation = "";
				f.runtime.delivery.run = async (text, d) => {
					await d.guard();
					operation = d.id;
					f.sent.push(text);
					throw Error("Lost reply");
				};
				expect(await run(f.runtime, await f.turn())).toBe("uncertain");
				const goals = new Goals(store);
				await goals.wake(f.execution, f.task, 1, "resume");
				if (upgrade) await migrate();
				else {
					await store`update agent_identity set state='paused' where agent_id=${f.execution.agentId}`;
					await store`update agent_identity set state='active' where agent_id=${f.execution.agentId}`;
					const [fresh] =
						await store`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
select person_id,workspace_id,goal_id,grant_revision,session_id from identity_execution where execution_id=${f.execution.executionId} returning execution_id as "executionId"`;
					Object.assign(f.execution, fresh);
				}
				const binding = await bind();
				const [inspected] = (await goals.inspect(f.execution)).tasks;
				const turn = await f.turn();
				expect(inspected.checkpoint).toEqual(turn.claim.checkpoint);
				expect(Object.keys(inspected.checkpoint).sort()).toEqual([
					"artifacts",
					"evidence",
					"progress",
					"questions",
				]);
				if (upgrade)
					expect(
						await run(f.runtime, {
							...turn,
							claim: { ...turn.claim, legacyAgentId: undefined },
						}),
					).toBe("incompatible");
				expect(
					await run(f.runtime, {
						...turn,
						execution: { ...f.execution, agentId: crypto.randomUUID() },
					}),
				).toBe("incompatible");
				const lookedUp: string[] = [];
				f.runtime.lookup = async (id) => {
					lookedUp.push(id);
					return { actual: 1, result: { evidence: "Accepted before upgrade" } };
				};
				expect(await run(f.runtime, turn)).toBe("complete");
				expect(lookedUp).toEqual([operation]);
				expect(f.sent).toEqual(["ready"]);
				expect(f.contexts).toHaveLength(1);
				const [row] =
					await store`select checkpoint from commitment_task where id=${f.task}`;
				expect(row.checkpoint.legacyAgentId).toBeUndefined();
				expect(row.checkpoint.evidence).toContain("Accepted before upgrade");
				expect(JSON.parse(row.checkpoint.progress).agentRevision).toBe(
					binding.agentRevision,
				);
			} finally {
				await store.close();
				await admin`drop database ${admin(name)}`.simple();
			}
		});
	for (const crash of [false, true]) {
		test(`A46 a deferred answer waits for new evidence and is never replayed, crash=${crash}`, async () => {
			const f = await fixture((c) =>
				answer(c.events.includes("resolved") ? "updated" : "early"),
			);
			const delivery = f.runtime.delivery;
			f.runtime.delivery = {
				maximum: 1,
				async run(_, d) {
					await d.guard();
					return { actual: 0, evidence: "deferred receipt", deferred: true };
				},
			};
			if (crash) {
				f.runtime.goals = {
					start: goals.start.bind(goals),
					available: goals.available.bind(goals),
					recover: goals.recover.bind(goals),
					async checkpoint(...args) {
						if (args[3]) throw Error("Worker lost");
						return goals.checkpoint(...args);
					},
				};
				await expect(run(f.runtime, await f.turn())).rejects.toThrow(
					"Worker lost",
				);
				await db`update commitment_task set lease_end=now() where id=${f.task}`;
				f.runtime.goals = goals;
			} else {
				expect(await run(f.runtime, await f.turn())).toBe("waiting");
				expect(await goals.claim(f.execution, f.task, 1, 60000)).toBeNull();
			}
			expect(f.sent).toEqual([]);
			expect(await goals.wake(f.execution, f.task, 1, "resolved")).toBe(true);
			f.runtime.delivery = delivery;
			expect(await run(f.runtime, await f.turn())).toBe("complete");
			expect(f.sent).toEqual(["updated"]);
			expect(f.contexts).toHaveLength(2);
			expect(f.contexts[1].evidence).toEqual(["deferred receipt"]);
		});
	}
	test("A46 delivery samples the current host clock and cannot extend a claim", async () => {
		const f = await fixture(() => answer("Ready"));
		const turn = await f.turn();
		const pinned = Math.min(
			turn.claim.deadline.getTime(),
			turn.claim.mandateExpiresAt.getTime(),
		);
		let now = Date.now();
		let cutoff = pinned + 1000;
		f.runtime.commitWindow = () => ({ now, cutoff });
		const samples: Array<{ now: number; cutoff: number } | undefined> = [];
		f.runtime.delivery.run = async (_, d) => {
			await d.guard();
			now = pinned - 2000;
			samples.push(d.commitWindow?.());
			cutoff = now + 1000;
			now = cutoff;
			samples.push(d.commitWindow?.());
			return { actual: 0, evidence: "stale" };
		};
		expect(await run(f.runtime, turn)).toBe("complete");
		expect(samples).toEqual([
			{ now: pinned - 2000, cutoff: pinned },
			{ now: cutoff, cutoff },
		]);
	});
	test("A13/A32 direct answer finishes early and still requires funded delivery", async () => {
		for (const limit of [1, 30]) {
			const f = await fixture(() => answer("Four"), limit);
			f.tools.set("plugin", () => {
				throw Error("Eager discovery");
			});
			expect(await run(f.runtime, await f.turn())).toBe(
				limit === 1 ? "budget" : "complete",
			);
			expect(f.sent).toEqual(limit === 1 ? [] : ["Four"]);
			expect(f.chunks).toEqual(["partial"]);
			expect(f.contexts).toHaveLength(1);
		}
	});
	test("A11 alternate schemas and optional skill lead to editable meeting rows", async () => {
		for (const skill of [true, false]) {
			const row = skill ? { owner: "A", hour: 9 } : { person: "A", start: 9 };
			const files = new Map<
				string,
				Awaited<ReturnType<Workbook["xlsx"]["writeBuffer"]>>
			>();
			const f = await fixture((c) => {
				if (c.artifacts.length) return answer(c.artifacts[0]);
				if (!c.capabilities.includes("skill") && !c.recent.length)
					return call("suggested");
				if (c.capabilities.includes("skill") && !c.evidence.length)
					return call("skill");
				return call(
					"sheet",
					JSON.stringify([
						"owner" in row ? row.owner : row.person,
						"hour" in row ? row.hour : row.start,
					]),
				);
			});
			if (skill)
				f.tools.set("skill", () => ({
					maximum: 1,
					run: async () => ({ actual: 1, evidence: "Use owner and hour" }),
				}));
			f.tools.set("sheet", () => ({
				maximum: 1,
				async run(input) {
					const book = new Workbook();
					book.addWorksheet("Meeting").addRow(JSON.parse(input));
					files.set("draft", await book.xlsx.writeBuffer());
					return { actual: 1, evidence: "row 1", artifact: "draft" };
				},
			}));
			expect(await run(f.runtime, await f.turn())).toBe("complete");
			const bytes = files.get(f.sent[0]);
			if (!bytes) throw Error("Missing meeting");
			const opened = new Workbook();
			await opened.xlsx.load(bytes);
			const sheet = opened.worksheets[0];
			expect(sheet.getCell("A1").value).toBe("A");
			expect(sheet.getCell("B1").value).toBe(9);
			sheet.getCell("B1").value = 10;
			expect(sheet.getCell("B1").value).toBe(10);
		}
	});
	test("A12 plugin denial allows another route and approval blocks publication", async () => {
		const f = await fixture((c) =>
			c.evidence.length
				? answer("publish")
				: c.recent.length
					? call("plugin")
					: call("publish"),
		);
		f.tools.set("publish", () => {
			throw Error("Denied tool loaded");
		});
		f.tools.set("plugin", () => ({
			maximum: 1,
			run: async () => ({ actual: 1, evidence: "private result" }),
		}));
		f.runtime.policy = async (p) =>
			p.kind === "answer"
				? "approval"
				: p.kind === "call" && p.name === "publish"
					? "deny"
					: "allow";
		expect(await run(f.runtime, await f.turn())).toBe("approval");
		expect(f.contexts.at(-1)?.evidence).toEqual(["private result"]);
		expect(f.sent).toEqual([]);
	});
	test("A13 steering fences an in-flight response and retains the corrected intent", async () => {
		let attempts = 0;
		const f = await fixture((c) =>
			++attempts <= 10 ? call("unavailable") : answer(c.assignment.outcome),
		);
		const original = f.runtime.model.stream;
		f.runtime.model.stream = async function* () {
			yield "old";
			await goals.steer(f.execution, 1, { outcome: "Corrected", deadline });
			f.controller.abort();
			return { decision: answer("stale"), actual: 1 };
		};
		expect(await run(f.runtime, await f.turn())).toBe("interrupted");
		f.runtime.model.stream = original;
		f.runtime.lookup = async () => ({
			actual: 1,
			result: { failure: "Interrupted" },
		});
		const next = await f.turn(2);
		next.signal = new AbortController().signal;
		expect(await run(f.runtime, next)).toBe("complete");
		expect(f.sent).toEqual(["Corrected"]);
		expect(f.contexts.at(-1)?.recent).toHaveLength(8);
	});
	for (const partial of [true, false])
		test(`A31 a crash after reservation releases the hold (partial billing=${partial})`, async () => {
			const f = await fixture(() => answer("original"), 2);
			let reserved = "";
			f.runtime.goals = {
				available: goals.available.bind(goals),
				checkpoint: goals.checkpoint.bind(goals),
				recover: goals.recover.bind(goals),
				async start(...args) {
					const started = await goals.start(...args);
					if (args[3] === "notify") {
						reserved = args[2];
						throw Error("Worker lost");
					}
					return started;
				},
			};
			await expect(run(f.runtime, await f.turn())).rejects.toThrow(
				"Worker lost",
			);
			await db`update commitment_task set lease_end=now() where id=${f.task}`;
			f.runtime.goals = goals;
			if (partial)
				f.runtime.billing = {
					async inspect(e) {
						const view = await billing.inspect(e);
						return {
							...view,
							receipts: view.receipts.filter((r) => r.operationId !== reserved),
						};
					},
				};
			await expect(
				goals.recover(
					reserved,
					async () => ({ actual: 1, evidence: "Wrong task" }),
					crypto.randomUUID(),
				),
			).rejects.toThrow("Goal access denied");
			let lookups = 0;
			f.runtime.lookup = async () => {
				lookups++;
				return null;
			};
			if (partial) {
				f.runtime.goals = {
					available: goals.available.bind(goals),
					start: goals.start.bind(goals),
					checkpoint: goals.checkpoint.bind(goals),
					async recover() {
						throw Error("Usage requires reconciliation");
					},
				};
				expect(await run(f.runtime, await f.turn())).toBe("uncertain");
				await goals.wake(f.execution, f.task, 1, "retry settlement");
				f.runtime.goals = goals;
			}
			expect(await run(f.runtime, await f.turn())).toBe("complete");
			f.runtime.billing = billing;
			const { receipts } = await billing.inspect(f.execution);
			expect(receipts.find((r) => r.operationId === reserved)).toMatchObject({
				spent: 0,
				held: 0,
			});
			expect(receipts.every((r) => r.held === 0)).toBe(true);
			expect(lookups).toBe(0);
			expect(f.sent).toEqual(["original"]);
			expect(f.contexts).toHaveLength(1);
			expect(
				(await billing.inspect(f.execution)).receipts
					.map((r) => r.spent)
					.sort(),
			).toEqual([0, 1, 1]);
		});
	for (const proof of [
		'{"failure":"Timeout","evidence":"Delivered"}',
		"invalid JSON",
	])
		test(`A31 invalid settled proof never repeats delivery: ${proof}`, async () => {
			const f = await fixture(() => answer("result"));
			let delivered = "";
			f.runtime.delivery.run = async (text, d) => {
				await d.guard();
				delivered = d.id;
				f.sent.push(text);
				throw Error("Disconnected");
			};
			expect(await run(f.runtime, await f.turn())).toBe("uncertain");
			await goals.recover(delivered, async () => ({
				actual: 1,
				evidence: proof,
			}));
			await goals.wake(f.execution, f.task, 1, "settled");
			expect(await run(f.runtime, await f.turn())).toBe("uncertain");
			expect(f.contexts).toHaveLength(1);
			expect(f.sent).toEqual(["result"]);
		});
	test("A31 a crash before reservation preserves a funded answer", async () => {
		const f = await fixture(() => answer("original"), 2);
		f.runtime.goals = {
			available: goals.available.bind(goals),
			checkpoint: goals.checkpoint.bind(goals),
			recover: goals.recover.bind(goals),
			async start(...args) {
				if (args[3] === "notify") throw Error("Worker lost");
				return goals.start(...args);
			},
		};
		await expect(run(f.runtime, await f.turn())).rejects.toThrow("Worker lost");
		await db`update commitment_task set lease_end=now() where id=${f.task}`;
		f.runtime.goals = goals;
		expect(await run(f.runtime, await f.turn())).toBe("complete");
		expect(f.sent).toEqual(["original"]);
		expect(f.contexts).toHaveLength(1);
	});
	test("A13 steering preserves unresolved deep receipts without replaying stale decisions", async () => {
		const f = await fixture((c) =>
			c.revision === 1
				? { kind: "effort", level: "deep" }
				: answer(c.assignment.outcome),
		);
		const stream = f.runtime.model.stream;
		f.runtime.model.stream = async function* (c, d) {
			if (c.level === "deep") throw Error("Lost response");
			return yield* stream(c, d);
		};
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		await goals.steer(f.execution, 1, { outcome: "Corrected", deadline });
		await goals.wake(f.execution, f.task, 2, "corrected-input");
		expect(await run(f.runtime, await f.turn(2))).toBe("uncertain");
		f.runtime.lookup = async () => ({
			actual: 10,
			result: { decision: answer("stale") },
		});
		await goals.wake(f.execution, f.task, 2, "resolved");
		expect(await run(f.runtime, await f.turn(2))).toBe("complete");
		expect(f.sent).toEqual(["Corrected"]);
		expect(f.contexts.at(-1)?.events).toContain("corrected-input");
	});
	test("A13 interrupt during authorization preserves a funded answer", async () => {
		const f = await fixture(() => answer("kept"), 2);
		let checks = 0;
		f.runtime.identity.recheck = async () => {
			if (f.contexts.length && ++checks === 2) f.controller.abort();
			return f.grant;
		};
		expect(await run(f.runtime, await f.turn())).toBe("interrupted");
		expect(f.sent).toEqual([]);
		await goals.wake(f.execution, f.task, 1, "resume");
		const next = await f.turn();
		next.signal = new AbortController().signal;
		expect(await run(f.runtime, next)).toBe("complete");
		expect(f.contexts).toHaveLength(1);
		expect(f.sent).toEqual(["kept"]);
	});
	for (const source of ["direct", "lookup"]) {
		for (const [reported, evidence] of [
			[2, " "],
			[null, " "],
			[null, "confirmed"],
		] as const) {
			test(`A32 invalid ${source} usage ${reported} freezes spending with ${evidence.trim() || "blank"} evidence`, async () => {
				const actual = reported as number;
				let deliveries = 0;
				const f = await fixture(() => answer("ready"));
				f.runtime.delivery.run = async (_, d) => {
					await d.guard();
					deliveries++;
					return source === "direct"
						? { actual, evidence }
						: { actual: 1, evidence: " " };
				};
				expect(await run(f.runtime, await f.turn())).toBe("uncertain");
				if (source === "lookup") {
					f.runtime.lookup = async () => ({
						actual,
						result: { evidence },
					});
					await goals.wake(f.execution, f.task, 1, "lookup");
					expect(await run(f.runtime, await f.turn())).toBe("uncertain");
				}
				expect(
					(await billing.inspect(f.execution)).receipts.some(
						(r) => r.invalid && r.held === 1,
					),
				).toBe(true);
				f.runtime.lookup = async () => ({
					actual: 1,
					result: { evidence: "confirmed" },
				});
				await goals.wake(f.execution, f.task, 1, "verified");
				expect(await run(f.runtime, await f.turn())).toBe("complete");
				expect(deliveries).toBe(1);
				expect(
					(await billing.inspect(f.execution)).receipts.some((r) => r.invalid),
				).toBe(false);
			});
		}
	}
	test("A31 conflicting lookup cannot resubmit a delivered answer", async () => {
		const f = await fixture(() => answer("ready"));
		let operation = "";
		f.runtime.delivery.run = async (text, d) => {
			await d.guard();
			operation = d.id;
			f.sent.push(text);
			throw Error("Lost reply");
		};
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		for (const conflict of [true, false]) {
			f.runtime.lookup = async (id) => {
				expect(id).toBe(operation);
				return {
					actual: 1,
					result: conflict
						? { failure: "Timeout", evidence: "Delivered" }
						: { evidence: "Delivered" },
				};
			};
			await goals.wake(f.execution, f.task, 1, String(conflict));
			expect(await run(f.runtime, await f.turn())).toBe(
				conflict ? "uncertain" : "complete",
			);
			expect(f.contexts).toHaveLength(1);
			expect(f.sent).toEqual(["ready"]);
		}
	});
	for (const malformed of [true, false]) {
		test(`A31 invalid model receipt remains recoverable with ${malformed ? "excess" : "valid"} usage`, async () => {
			const f = await fixture(() => wait);
			let calls = 0,
				operation = "";
			f.runtime.model.stream = async function* (_, d) {
				calls++;
				operation = d.id;
				yield "partial";
				return {
					actual: malformed ? 2 : 1,
					decision: (malformed
						? { ...answer("ready"), extra: () => {} }
						: null) as unknown as Decision,
				};
			};
			expect(await run(f.runtime, await f.turn())).toBe("uncertain");
			const receipt = (await billing.inspect(f.execution)).receipts.find(
				(r) => r.operationId === operation,
			);
			expect(receipt?.invalid).toBe(malformed);
			expect(receipt?.held).toBe(1);
			for (const corrected of [false, true]) {
				f.runtime.lookup = async (id) => {
					expect(id).toBe(operation);
					return {
						actual: 1,
						result: {
							decision: corrected ? wait : (null as unknown as Decision),
						},
					};
				};
				await goals.wake(f.execution, f.task, 1, String(corrected));
				expect(await run(f.runtime, await f.turn())).toBe(
					corrected ? "waiting" : "uncertain",
				);
				expect(calls).toBe(1);
			}
		});
	}
	test("A32 out-of-bounds delivery usage freezes spending until verified recovery", async () => {
		const f = await fixture(() => answer("sent"));
		f.runtime.delivery.run = async (text, d) => {
			await d.guard();
			f.sent.push(text);
			return { actual: 2, evidence: "submitted" };
		};
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		expect(
			(await billing.inspect(f.execution)).receipts.some((r) => r.invalid),
		).toBe(true);
		for (const actual of [Number.NaN, -1, 1]) {
			f.runtime.lookup = async () => ({
				actual,
				result: { evidence: "confirmed" },
			});
			await goals.wake(f.execution, f.task, 1, String(actual));
			expect(await run(f.runtime, await f.turn())).toBe(
				actual === 1 ? "complete" : "uncertain",
			);
		}
		expect(f.sent).toEqual(["sent"]);
		expect(
			(await billing.inspect(f.execution)).receipts.some((r) => r.invalid),
		).toBe(false);
	});
	test("A32 an effect cannot borrow an inference bound", async () => {
		for (const maximum of [null, undefined]) {
			const f = await fixture(() => answer("private"));
			Object.assign(f.runtime.delivery, { maximum });
			await expect(run(f.runtime, await f.turn())).rejects.toThrow(
				"Invalid bound",
			);
			expect(f.sent).toEqual([]);
			expect((await billing.inspect(f.execution)).receipts).toHaveLength(1);
		}
	});
	test("A32 recovered deep inference spends its effort selection once", async () => {
		const f = await fixture(
			(c) =>
				c.evidence.length ? answer("ready") : { kind: "effort", level: "deep" },
			14,
		);
		const stream = f.runtime.model.stream;
		f.runtime.model.stream = async function* (c, d) {
			if (c.level === "deep") throw Error("Lost response");
			return yield* stream(c, d);
		};
		f.tools.set("plugin", () => ({
			maximum: 1,
			run: async () => ({ actual: 1, evidence: "checked" }),
		}));
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		f.runtime.lookup = async () => ({
			actual: 3,
			result: { decision: call("plugin") },
		});
		await goals.wake(f.execution, f.task, 1, "replacement");
		expect(await run(f.runtime, await f.turn())).toBe("complete");
		expect(f.contexts.at(-1)?.remaining).toBe(8);
		expect(f.contexts.map((c) => c.level)).toEqual(["default", "default"]);
	});
	test("A27 first guard policy outages propagate after releasing the hold", async () => {
		const f = await fixture(() => answer("original"), 2);
		const unavailable = new Error("Policy unavailable");
		f.runtime.delivery.run = async (_, d) => {
			f.runtime.policy = async () => {
				throw unavailable;
			};
			await d.guard();
			throw Error("Unexpected delivery");
		};
		await expect(run(f.runtime, await f.turn())).rejects.toThrow(
			"Policy unavailable",
		);
		expect(
			(await billing.inspect(f.execution)).receipts.map((r) => r.spent).sort(),
		).toEqual([0, 1]);
	});
	test("A31 malformed direct and recovered delivery evidence retains the hold", async () => {
		const f = await fixture(() => answer("private"));
		let attempts = 0;
		f.runtime.delivery.run = async () => {
			attempts++;
			return { actual: 1, evidence: null as unknown as string };
		};
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		f.runtime.lookup = async () => ({ actual: 1, result: { evidence: " " } });
		await goals.wake(f.execution, f.task, 1, "bad-proof");
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		expect(
			(await billing.inspect(f.execution)).receipts.some((r) => r.held === 1),
		).toBe(true);
		f.runtime.lookup = async () => ({
			actual: 1,
			result: { evidence: "confirmed" },
		});
		await goals.wake(f.execution, f.task, 1, "receipt");
		expect(await run(f.runtime, await f.turn())).toBe("complete");
		expect(attempts).toBe(1);
	});
	test("A27 rejects missing and blank profiles before reservation", async () => {
		const f = await fixture(() => answer("ready"));
		const turn = await f.turn();
		for (const profile of ["", "   ", undefined as unknown as string]) {
			const model = { ...f.runtime.model, profile };
			expect(await run({ ...f.runtime, profile, model }, turn)).toBe(
				"incompatible",
			);
		}
		expect(f.contexts).toHaveLength(0);
		expect((await billing.inspect(f.execution)).receipts).toHaveLength(0);
	});
	test("A27/A31 interrupted dispatch recovers once under compatible replacement", async () => {
		const f = await fixture((c) =>
			c.artifacts.length ? answer(c.artifacts[0]) : call("sheet"),
		);
		let writes = 0;
		const files = new Map<string, string>();
		f.tools.set("sheet", () => ({
			maximum: 1,
			async run(_, d) {
				writes++;
				files.set(d.id, "A,9");
				throw Error("Lost receipt");
			},
		}));
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		await goals.wake(f.execution, f.task, 1, "recovery");
		const next = await f.turn();
		expect(
			await run(
				{ ...f.runtime, model: { ...f.runtime.model, profile: "remote" } },
				next,
			),
		).toBe("incompatible");
		f.runtime.lookup = async (id) =>
			files.has(id)
				? { actual: 1, result: { evidence: "row", artifact: id } }
				: null;
		expect(
			await run({ ...f.runtime, model: { ...f.runtime.model } }, next),
		).toBe("complete");
		expect(files.get(f.sent[0])).toBe("A,9");
		expect(writes).toBe(1);
		const { receipts } = await billing.inspect(f.execution);
		expect(receipts.map((r) => r.spent)).toEqual([1, 1, 1, 1]);
	});
	test("A27 lost broker response retains the operation until verified lookup", async () => {
		const f = await fixture((c) => (c.evidence.length ? wait : call("plugin")));
		const source = {
			...f.execution,
			sourceId: "files",
			grantRevision: f.execution.grantRevision + "/source",
		};
		const broker = createBroker({ recheck: async () => authority() }, () => {});
		const route = { operation: "connector.read", destination: "file" } as const;
		let calls = 0,
			operation = "";
		const handle = await broker.issue(source, {
			...route,
			sourceId: "files",
			expiresAt: deadline.getTime(),
			signal: f.controller.signal,
			run: async (_, __, id) => {
				calls++;
				operation = id;
				throw Error("Disconnected");
			},
		});
		if (!handle) throw Error();
		f.tools.set("plugin", () =>
			brokerTool(broker, source, { ...route, handle }, 1),
		);
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		expect(
			(await billing.inspect(f.execution)).receipts.find(
				(r) => r.operationId === operation,
			)?.held,
		).toBe(1);
		f.runtime.lookup = async (id) =>
			id === operation ? { actual: 1, result: { evidence: "verified" } } : null;
		await goals.wake(f.execution, f.task, 1, "verify");
		expect(await run(f.runtime, await f.turn())).toBe("waiting");
		expect(calls).toBe(1);
	});
	test("A13 interrupt a stalled check and retry the check without repeating the tool", async () => {
		const f = await fixture((c) => (c.evidence.length ? wait : call("sheet")));
		let calls = 0;
		f.tools.set("sheet", () => ({
			maximum: 1,
			run: async () => {
				calls++;
				return { actual: 1, evidence: "row" };
			},
		}));
		f.runtime.check = async () => {
			f.controller.abort();
			return new Promise<never>(() => {});
		};
		expect(
			await Promise.race([
				run(f.runtime, await f.turn()),
				Bun.sleep(1000).then(() => "stalled"),
			]),
		).toBe("interrupted");
		let checks = 0;
		f.runtime.check = async () => {
			checks++;
			return null;
		};
		await goals.wake(f.execution, f.task, 1, "verify");
		expect(
			await run(f.runtime, {
				...(await f.turn()),
				signal: new AbortController().signal,
			}),
		).toBe("waiting");
		expect(checks).toBe(1);
		expect(calls).toBe(1);
		expect(f.contexts.at(-1)?.evidence).toEqual(["row"]);
	});
	test("A31 independent discrepancy, provider failure and revised solution", async () => {
		const f = await fixture((c) =>
			c.recent.includes("Wrong hour")
				? call("sheet", "10")
				: c.artifacts.includes("10")
					? answer("10")
					: call("sheet", "9"),
		);
		f.tools.set("sheet", () => ({
			maximum: 1,
			run: async (input) => ({ actual: 1, evidence: "row", artifact: input }),
		}));
		f.runtime.check = async (result) =>
			result.artifact === "9" ? "Wrong hour" : null;
		const model = f.runtime.model;
		f.runtime.model = {
			...model,
			async *stream(c, d) {
				if (c.artifacts.includes("10")) {
					yield "unfinished";
					throw Error("Offline");
				}
				return yield* model.stream(c, d);
			},
		};
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		expect(f.sent).toEqual([]);
		await goals.steer(f.execution, 1, { outcome: "Keep hour 10", deadline });
		f.runtime.lookup = async () => ({
			actual: 1,
			result: { failure: "Offline" },
		});
		f.runtime.model = model;
		expect(await run(f.runtime, await f.turn(2))).toBe("complete");
		expect(f.sent).toEqual(["10"]);
		expect(f.contexts.at(-1)?.artifacts).toEqual(["9", "10"]);
	});
	test("A32 unsupported effort, denied renewal and retained partial work", async () => {
		const f = await fixture(
			(c) =>
				c.recent.includes("Denied effort: deep")
					? wait
					: !c.evidence.length
						? call("sheet")
						: !c.recent.length
							? { kind: "effort", level: "other" }
							: { kind: "effort", level: "deep" },
			5,
		);
		f.tools.set("sheet", () => ({
			maximum: 1,
			run: async () => ({ actual: 1, evidence: "partial" }),
		}));
		expect(await run(f.runtime, await f.turn())).toBe("budget");
		expect(f.contexts.at(-1)?.recent).toContain("Unsupported effort");
		await goals.wake(f.execution, f.task, 1, "resume");
		const resumed = await f.turn();
		expect(resumed.claim.checkpoint?.evidence).toEqual(["partial"]);
		expect(await run(f.runtime, resumed)).toBe("waiting");
		expect(f.contexts.at(-1)?.level).toBe("default");
		expect(f.contexts.at(-1)?.recent).toContain("Denied effort: deep");
		expect(f.contexts.at(-1)?.evidence).toEqual(["partial"]);
	});
	test("Malformed grants and unknown triggers cannot start work or deliver", async () => {
		const f = await fixture(() =>
			f.contexts.length === 1 ? answer("private") : wait,
		);
		const turn = await f.turn(1, "change");
		expect(
			await run(f.runtime, { ...turn, trigger: "unknown" as Turn["trigger"] }),
		).toBe("denied");
		const original = { ...f.grant };
		for (const invalid of [
			{ paused: undefined },
			{ work: "false" },
			{ initiative: 1 },
			{ expiresAt: 1 },
		]) {
			Object.assign(f.grant, original, invalid);
			expect(await run(f.runtime, turn)).toBe("denied");
		}
		expect(f.contexts).toHaveLength(0);
		Object.assign(f.grant, original, { notify: "false" });
		expect(await run(f.runtime, turn)).toBe("waiting");
		expect(f.sent).toEqual([]);
	});

	test("A38 noise and revoked initiative stay silent, useful change yields private evidence", async () => {
		const f = await fixture((c) => (c.evidence.length ? wait : call("plugin")));
		f.tools.set("plugin", () => ({
			maximum: 1,
			run: async () => ({ actual: 1, evidence: "Useful change" }),
		}));
		const turn = await f.turn(1, "change");
		expect(await run(f.runtime, { ...turn, trigger: "idle" })).toBe("idle");
		f.grant.initiative = false;
		expect(await run(f.runtime, turn)).toBe("denied");
		expect(f.contexts).toHaveLength(0);
		f.grant.initiative = true;
		expect(await run(f.runtime, turn)).toBe("waiting");
		expect(f.contexts.at(-1)?.evidence).toEqual(["Useful change"]);
		expect(f.sent).toEqual([]);
	});

	for (const phase of [1, 2])
		test(`A13 interrupt stalled policy at check ${phase}`, async () => {
			const f = await fixture(() => answer("ignored"));
			let checks = 0;
			f.runtime.policy = async (_, __, signal) => {
				if (++checks !== phase) return "allow";
				f.controller.abort();
				expect(signal.aborted).toBe(true);
				return new Promise<never>(() => {});
			};
			expect(
				await Promise.race([
					run(f.runtime, await f.turn()),
					Bun.sleep(1000).then(() => "stalled"),
				]),
			).toBe("interrupted");
			expect(
				(await billing.inspect(f.execution)).receipts.map((r) => r.spent),
			).toEqual(phase === 1 ? [] : [0]);
		});
	test("A13 interrupted tool permission resumes without a false denial", async () => {
		const f = await fixture(
			(c) => (c.evidence.length ? answer("done") : call("sheet")),
			4,
		);
		let checks = 0,
			writes = 0;
		f.runtime.policy = async (p) => {
			if (p.kind !== "call" || ++checks !== 2) return "allow";
			f.controller.abort();
			return new Promise<never>(() => {});
		};
		f.tools.set("sheet", () => ({
			maximum: 1,
			async run(_, d) {
				await d.guard();
				writes++;
				return { actual: 1, evidence: "written" };
			},
		}));
		expect(await run(f.runtime, await f.turn())).toBe("interrupted");
		expect(writes).toBe(0);
		await goals.wake(f.execution, f.task, 1, "resume");
		const signal = new AbortController().signal;
		expect(await run(f.runtime, { ...(await f.turn()), signal })).toBe(
			"complete",
		);
		expect(writes).toBe(1);
		expect(f.contexts).toHaveLength(2);
		expect(f.contexts.at(-1)?.recent).not.toContain("Denied: sheet");
		expect(f.sent).toEqual(["done"]);
	});
	test("A27 first model guard requests approval before provider contact", async () => {
		const f = await fixture(() => answer("ready"));
		const stream = f.runtime.model.stream;
		f.runtime.model.stream = async function* (c, d) {
			f.runtime.policy = async () => "approval";
			await d.guard();
			return yield* stream(c, d);
		};
		expect(await run(f.runtime, await f.turn())).toBe("approval");
		expect(f.contexts).toHaveLength(0);
		expect(
			(await billing.inspect(f.execution)).receipts.map((r) => r.spent),
		).toEqual([0]);
	});
	for (const phase of ["entry", "reserved"])
		test(`A13 stalled identity at ${phase} cannot prevent interruption`, async () => {
			const f = await fixture(() => answer("ignored"));
			let reserved = false;
			f.runtime.goals = {
				available: goals.available.bind(goals),
				checkpoint: goals.checkpoint.bind(goals),
				recover: goals.recover.bind(goals),
				async start(...args) {
					reserved = await goals.start(...args);
					return reserved;
				},
			};
			f.runtime.identity.recheck = async () => {
				if (phase === "reserved" && !reserved) return authority();
				f.controller.abort();
				return new Promise<never>(() => {});
			};
			expect(
				await Promise.race([
					run(f.runtime, await f.turn()),
					Bun.sleep(1000).then(() => "stalled"),
				]),
			).toBe("interrupted");
			expect(f.contexts).toHaveLength(0);
			expect(
				(await billing.inspect(f.execution)).receipts.map((r) => r.spent),
			).toEqual(phase === "entry" ? [] : [0]);
		});
	test("A13 aborting a delta closes the stream without another pull", async () => {
		const f = await fixture(() => answer("ignored"));
		let resumed = false;
		let released = false;
		f.runtime.delta = () => f.controller.abort();
		f.runtime.model.stream = async function* () {
			try {
				yield "draft";
				resumed = true;
				return { actual: 1, decision: answer("late") };
			} finally {
				released = true;
			}
		};
		expect(await run(f.runtime, await f.turn())).toBe("interrupted");
		expect(resumed).toBe(false);
		expect(released).toBe(true);
		expect(f.sent).toEqual([]);
		expect((await billing.inspect(f.execution)).receipts[0].state).toBe(
			"pending",
		);
	});
	test("A13 cancellation interrupts a stalled stream without sending provisional text", async () => {
		const f = await fixture(() => answer("ignored"));
		f.runtime.model.stream = async function* () {
			yield "draft";
			f.controller.abort();
			await new Promise<void>(() => {});
			return { decision: answer("late"), actual: 1 };
		};
		expect(await run(f.runtime, await f.turn())).toBe("interrupted");
		expect(f.sent).toEqual([]);
		expect((await billing.inspect(f.execution)).receipts[0].state).toBe(
			"pending",
		);
	});
	test("A13 cancellation during dispatch checkpoint skips the source recheck", async () => {
		const f = await fixture(() => call("plugin"));
		let guarding = false,
			checks = 0;
		f.runtime.identity.recheck = async (e) => {
			if (e.sourceId) checks++;
			return authority();
		};
		f.runtime.goals = {
			start: goals.start.bind(goals),
			available: goals.available.bind(goals),
			recover: goals.recover.bind(goals),
			async checkpoint(...args) {
				const result = await goals.checkpoint(...args);
				if (guarding && JSON.parse(args[2].progress).reason === "dispatch")
					f.controller.abort();
				return result;
			},
		};
		f.tools.set("plugin", () => ({
			maximum: 1,
			async run(_, dispatch) {
				guarding = true;
				await dispatch.guard({
					...f.execution,
					sourceId: "files",
					grantRevision: f.execution.grantRevision + "/source",
				});
				throw Error("Unexpected access");
			},
		}));
		expect(await run(f.runtime, await f.turn())).toBe("interrupted");
		expect(checks).toBe(0);
		expect(
			(await billing.inspect(f.execution)).receipts.map((r) => r.spent).sort(),
		).toEqual([0, 1]);
	});
	test("A12 denied source returns control to the model on the next wake", async () => {
		const f = await fixture((c) =>
			c.recent.includes("Denied: plugin")
				? answer("alternate")
				: call("plugin"),
		);
		let attempts = 0;
		f.runtime.identity.recheck = async (e) => (e.sourceId ? null : authority());
		f.tools.set("plugin", () => ({
			maximum: 1,
			async run(_, dispatch) {
				attempts++;
				await dispatch.guard({
					...f.execution,
					sourceId: "files",
					grantRevision: f.execution.grantRevision + "/revoked",
				});
				throw Error("Unexpected access");
			},
		}));
		expect(await run(f.runtime, await f.turn())).toBe("denied");
		f.runtime.billing = {
			async inspect(e) {
				return { ...(await billing.inspect(e)), receipts: [] };
			},
		};
		await goals.wake(f.execution, f.task, 1, "partial");
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		f.runtime.billing = billing;
		await goals.wake(f.execution, f.task, 1, "retry");
		expect(await run(f.runtime, await f.turn())).toBe("complete");
		expect(attempts).toBe(1);
		expect(f.sent).toEqual(["alternate"]);
		expect(
			(await billing.inspect(f.execution)).receipts.map((r) => r.spent).sort(),
		).toEqual([0, 1, 1, 1]);
	});
	for (const mismatch of [
		{ goalId: "another" },
		{ agentId: "another" },
		{ agentRevision: "stale" },
	])
		test(`A12/A44 broker guard rejects a different ${Object.keys(mismatch)[0]} before source access`, async () => {
			const f = await fixture(() => call("plugin"));
			let attempts = 0;
			f.tools.set("plugin", () =>
				brokerTool(
					{
						use: async () => {
							attempts++;
							throw Error("Unexpected access");
						},
					},
					{ ...f.execution, ...mismatch },
					{
						operation: "connector.read",
						destination: "file",
						handle: "unused",
					},
					1,
				),
			);
			expect(await run(f.runtime, await f.turn())).toBe("denied");
			expect(attempts).toBe(0);
			expect(
				(await billing.inspect(f.execution)).receipts
					.map((r) => r.spent)
					.sort(),
			).toEqual([0, 1]);
		});
	for (const [sourceId, suffix] of [
		["files", ""],
		["files", "revoked"],
		[" ", "valid"],
		["", "valid"],
	]) {
		test(`A12 reject invalid source ${JSON.stringify(sourceId)} with revision ${suffix} before charging`, async () => {
			const f = await fixture((c) =>
				c.evidence.length ? wait : call("plugin"),
			);
			let reads = 0;
			f.runtime.identity.recheck = async (e) =>
				e.sourceId && suffix === "revoked" ? null : authority();
			f.tools.set("plugin", () => ({
				maximum: 1,
				async run(_, d) {
					await d.guard({
						...f.execution,
						sourceId,
						grantRevision: f.execution.grantRevision + "/" + suffix,
					});
					reads++;
					return { actual: 1, evidence: "read" };
				},
			}));
			expect(await run(f.runtime, await f.turn())).toBe("denied");
			expect(reads).toBe(0);
			const { receipts } = await billing.inspect(f.execution);
			expect(receipts.map((r) => r.spent).sort()).toEqual([0, 1]);
			expect(receipts.every((r) => r.held === 0)).toBe(true);
		});
	}
	test("A12 a source grant extends the current goal revision only", async () => {
		for (const current of [false, true]) {
			const f = await fixture((c) =>
				c.evidence.length ? wait : call("plugin"),
			);
			f.tools.set("plugin", () => ({
				maximum: 1,
				async run(_, d) {
					await d.guard({
						...f.execution,
						sourceId: "files",
						grantRevision:
							(current ? f.execution.grantRevision : "stale") + "/source",
					});
					return { actual: 1, evidence: "read" };
				},
			}));
			expect(await run(f.runtime, await f.turn())).toBe(
				current ? "waiting" : "denied",
			);
		}
	});
	test("A27 a second guard rejection cannot release an earlier possible commit", async () => {
		const f = await fixture(() => answer("draft"));
		f.runtime.delivery.run = async (_, d) => {
			await d.guard();
			f.grant.notify = false;
			await d.guard();
			throw Error("Unexpected delivery");
		};
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		expect(
			(await billing.inspect(f.execution)).receipts.some((r) => r.held === 1),
		).toBe(true);
	});
	test("A27 denied delivery guard releases the hold and allows a fresh wake", async () => {
		const f = await fixture(() => answer("ready"), 2);
		const deliver = f.runtime.delivery.run;
		f.runtime.delivery.run = async (text, d) => {
			f.grant.notify = false;
			return deliver(text, d);
		};
		expect(await run(f.runtime, await f.turn())).toBe("denied");
		expect(f.sent).toEqual([]);
		expect(
			(await billing.inspect(f.execution)).receipts.map((r) => r.spent).sort(),
		).toEqual([0, 1]);
		f.grant.notify = true;
		f.runtime.delivery.run = deliver;
		await goals.wake(f.execution, f.task, 1, "permission");
		expect(await run(f.runtime, await f.turn())).toBe("complete");
		expect(f.sent).toEqual(["ready"]);
		expect(f.contexts).toHaveLength(1);
	});
	test("A13 cancellation inside the first delivery guard releases the undelivered hold", async () => {
		const f = await fixture(() => answer("original"), 2);
		const deliver = f.runtime.delivery.run;
		f.runtime.delivery.run = async (text, d) => {
			f.runtime.identity.recheck = async () => {
				f.controller.abort();
				return f.grant;
			};
			return deliver(text, d);
		};
		expect(await run(f.runtime, await f.turn())).toBe("interrupted");
		expect(f.sent).toEqual([]);
		expect(
			(await billing.inspect(f.execution)).receipts.map((r) => r.spent).sort(),
		).toEqual([0, 1]);
		f.runtime.identity.recheck = async () => f.grant;
		f.runtime.delivery.run = deliver;
		await goals.wake(f.execution, f.task, 1, "resume");
		expect(
			await run(f.runtime, {
				...(await f.turn()),
				signal: new AbortController().signal,
			}),
		).toBe("complete");
		expect(f.sent).toEqual(["original"]);
		expect(f.contexts).toHaveLength(1);
	});
	test("A13 abort after reservation retries the answer only after fresh approval", async () => {
		const f = await fixture(() => answer("original"), 2);
		f.runtime.goals = {
			available: goals.available.bind(goals),
			checkpoint: goals.checkpoint.bind(goals),
			recover: goals.recover.bind(goals),
			async start(...args) {
				const result = await goals.start(...args);
				if (args[3] === "notify") f.controller.abort();
				return result;
			},
		};
		expect(await run(f.runtime, await f.turn())).toBe("interrupted");
		f.runtime.goals = goals;
		f.runtime.policy = async (p) =>
			p.kind === "answer" ? "approval" : "allow";
		await goals.wake(f.execution, f.task, 1, "check");
		const signal = new AbortController().signal;
		expect(await run(f.runtime, { ...(await f.turn()), signal })).toBe(
			"approval",
		);
		expect(f.sent).toEqual([]);
		f.runtime.policy = async () => "allow";
		await goals.wake(f.execution, f.task, 1, "approved");
		expect(await run(f.runtime, { ...(await f.turn()), signal })).toBe(
			"complete",
		);
		expect(f.contexts).toHaveLength(1);
		expect(f.sent).toEqual(["original"]);
	});
	test("A31 crash after zero settlement retains the original answer", async () => {
		const f = await fixture(() => answer("original"), 2);
		const delivery = f.runtime.delivery;
		f.runtime.delivery = {
			maximum: 1,
			async run(text, d) {
				f.grant.notify = false;
				return delivery.run(text, d);
			},
		};
		f.runtime.goals = {
			available: goals.available.bind(goals),
			start: goals.start.bind(goals),
			checkpoint: goals.checkpoint.bind(goals),
			async recover(...args) {
				const proof = await goals.recover(...args);
				if (!f.grant.notify) throw Error("Worker lost");
				return proof;
			},
		};
		await expect(run(f.runtime, await f.turn())).rejects.toThrow("Worker lost");
		await db`update commitment_task set lease_end=now() where id=${f.task}`;
		f.runtime.goals = goals;
		f.grant.notify = true;
		f.runtime.delivery = delivery;
		expect(await run(f.runtime, await f.turn())).toBe("complete");
		expect(f.contexts).toHaveLength(1);
		expect(f.sent).toEqual(["original"]);
	});
	test("A13 abort during model input preparation costs zero", async () => {
		const f = await fixture(() => wait);
		let reads = 0;
		f.runtime.billing = {
			async inspect(e) {
				const view = await billing.inspect(e);
				if (++reads === 3) f.controller.abort();
				return view;
			},
		};
		expect(await run(f.runtime, await f.turn())).toBe("interrupted");
		expect(f.contexts).toHaveLength(0);
		expect(
			(await billing.inspect(f.execution)).receipts.map((r) => r.spent),
		).toEqual([0]);
	});
	test("A31 malformed portable state fails before inference", async () => {
		const f = await fixture(() => wait);
		const turn = await f.turn();
		const { lease } = turn.claim;
		const checkpoint = {
			progress: JSON.stringify({
				version: 1,
				task: lease.task,
				profile: "local",
				grant: f.execution.grantRevision,
				revision: lease.revision,
			}),
			evidence: [],
			artifacts: [],
			questions: [],
		};
		expect(
			await run(f.runtime, { ...turn, claim: { ...turn.claim, checkpoint } }),
		).toBe("incompatible");
		expect(f.contexts).toHaveLength(0);
	});
	test("A31 ambiguous stream completion cannot authorize delivery", async () => {
		const f = await fixture(() => wait);
		let operation = "";
		f.runtime.model.stream = async function* (_, d) {
			operation = d.id;
			yield "partial";
			return {
				actual: 1,
				decision: answer("send"),
				failure: "Incomplete response",
			};
		};
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		expect(f.sent).toEqual([]);
		expect(
			(await billing.inspect(f.execution)).receipts.find(
				(r) => r.operationId === operation,
			)?.held,
		).toBe(1);
		f.runtime.lookup = async (id) =>
			id === operation ? { actual: 1, result: { decision: wait } } : null;
		await goals.wake(f.execution, f.task, 1, "corrected");
		expect(await run(f.runtime, await f.turn())).toBe("waiting");
		expect(f.sent).toEqual([]);
	});
	for (const stage of ["identity", "billing", "lookup"])
		test(`A13 interrupt stalled ${stage} recovery and resume without a second delivery`, async () => {
			const f = await fixture(() => answer("ready"));
			let operation = "";
			f.runtime.delivery.run = async (text, d) => {
				await d.guard();
				operation = d.id;
				f.sent.push(text);
				throw Error("Lost reply");
			};
			expect(await run(f.runtime, await f.turn())).toBe("uncertain");
			const cancel = new AbortController();
			const stall = async () => {
				cancel.abort();
				return new Promise<never>(() => {});
			};
			const original = f.runtime.identity.recheck;
			if (stage === "identity") f.runtime.identity.recheck = stall;
			else if (stage === "billing") f.runtime.billing = { inspect: stall };
			else f.runtime.lookup = stall;
			await goals.wake(f.execution, f.task, 1, "retry");
			const result = run(f.runtime, {
				...(await f.turn()),
				signal: cancel.signal,
			});
			expect(
				await Promise.race([result, Bun.sleep(1000).then(() => "stalled")]),
			).toBe("interrupted");
			expect(
				(await billing.inspect(f.execution)).receipts.find(
					(r) => r.operationId === operation,
				)?.held,
			).toBe(1);
			f.runtime.identity.recheck = original;
			f.runtime.billing = billing;
			f.runtime.lookup = async (id) =>
				id === operation
					? { actual: 1, result: { evidence: "Delivered" } }
					: null;
			await goals.wake(f.execution, f.task, 1, "confirmed");
			expect(await run(f.runtime, await f.turn())).toBe("complete");
			expect(f.sent).toEqual(["ready"]);
			expect(f.contexts).toHaveLength(1);
		});
	test("A27 incomplete billing views cannot replay a settled delivery", async () => {
		const f = await fixture(() => answer("result"));
		let delivered = "";
		f.runtime.delivery.run = async (text, d) => {
			await d.guard();
			delivered = d.id;
			f.sent.push(text);
			throw Error("Disconnected");
		};
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		await goals.recover(delivered, async () => ({
			actual: 1,
			evidence: JSON.stringify({ evidence: "Delivered" }),
		}));
		f.runtime.billing = {
			async inspect(e) {
				const view = await billing.inspect(e);
				return {
					...view,
					receipts: view.receipts.filter((r) => r.operationId !== delivered),
				};
			},
		};
		await goals.wake(f.execution, f.task, 1, "partial");
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		expect(f.sent).toEqual(["result"]);
		f.runtime.billing = billing;
		await goals.wake(f.execution, f.task, 1, "full");
		expect(await run(f.runtime, await f.turn())).toBe("complete");
		expect(f.sent).toEqual(["result"]);
		expect(f.contexts).toHaveLength(1);
	});
	test("A7 A15 A31 recovered answer on an older revision stays out of current evidence", async () => {
		const f = await fixture((c) => answer(c.assignment.outcome));
		const send = f.runtime.delivery.run;
		f.runtime.delivery.run = async (text, d) => {
			await d.guard();
			f.sent.push(text);
			throw Error("Lost acknowledgement");
		};
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		await goals.steer(f.execution, 1, { outcome: "Corrected", deadline });
		await goals.wake(f.execution, f.task, 2, "owner");
		f.runtime.delivery.run = send;
		f.runtime.lookup = async () => ({
			actual: 1,
			result: { evidence: "Previous delivery", artifact: "Previous artifact" },
		});
		expect(await run(f.runtime, await f.turn(2))).toBe("complete");
		expect(f.sent).toEqual(["Prepare meeting", "Corrected"]);
		expect(f.contexts[1].evidence).toEqual([]);
		expect(f.contexts[1].artifacts).toEqual([]);
	});
	test("A27 recover a lost delivery receipt without sending or inferring twice", async () => {
		const f = await fixture(() => answer("result"));
		let delivered = "";
		f.runtime.delivery.run = async (text, d) => {
			await d.guard();
			delivered = d.id;
			f.sent.push(text);
			throw Error("Disconnected");
		};
		expect(await run(f.runtime, await f.turn())).toBe("uncertain");
		f.runtime.lookup = async (id) =>
			id === delivered
				? { actual: 1, result: { evidence: "Delivered" } }
				: null;
		await goals.wake(f.execution, f.task, 1, "lookup");
		expect(await run(f.runtime, await f.turn())).toBe("complete");
		expect(f.contexts).toHaveLength(1);
		expect(f.sent).toEqual(["result"]);
	});
	test("A32 concurrent workers contend for the same last unit", async () => {
		const pair = await Promise.all([fixture(() => wait), fixture(() => wait)]);
		const balance = (await billing.inspect(pair[0].execution)).balances.find(
			(b) => b.kind === "workspace" && b.resource === "tokens",
		);
		if (!balance) throw Error("Missing shared balance");
		await billing.setLimit(
			"workspace",
			"space",
			"tokens",
			balance.spent + balance.reserved + 1,
		);
		try {
			const outcomes = await Promise.all(
				pair.map(async (f) => run(f.runtime, await f.turn())),
			);
			expect(outcomes.sort()).toEqual(["budget", "waiting"]);
			expect(pair.flatMap((f) => f.contexts)).toHaveLength(1);
		} finally {
			await billing.setLimit("workspace", "space", "tokens", 1000);
		}
	});
	for (const target of ["model", "answer"]) {
		test(`A32 late approval for ${target} preserves the proposal without holding funds`, async () => {
			const f = await fixture((c) =>
				c.level === "deep"
					? answer("ready")
					: { kind: "effort", level: "deep" },
			);
			let checks = 0;
			f.runtime.policy = async (p) =>
				p.kind === target &&
				(p.kind !== "model" || p.level === "deep") &&
				++checks === (target === "model" ? 2 : 3)
					? "approval"
					: "allow";
			expect(await run(f.runtime, await f.turn())).toBe("approval");
			expect(f.sent).toEqual([]);
			expect(
				(await billing.inspect(f.execution)).receipts.every(
					(r) => r.held === 0,
				),
			).toBe(true);
			await goals.wake(f.execution, f.task, 1, "approved");
			expect(await run(f.runtime, await f.turn())).toBe("complete");
			expect(f.contexts.map((c) => c.level)).toEqual(["default", "deep"]);
			expect(f.sent).toEqual(["ready"]);
		});
	}
	test("A32 blocked effort returns control at default after the block clears", async () => {
		const f = await fixture((c) =>
			c.recent.includes("Blocked effort: deep")
				? answer("replanned")
				: { kind: "effort", level: "deep" },
		);
		f.runtime.goals = {
			available: goals.available.bind(goals),
			checkpoint: goals.checkpoint.bind(goals),
			recover: goals.recover.bind(goals),
			async start(...args) {
				if (args[4] === 10) return false;
				return goals.start(...args);
			},
		};
		expect(await run(f.runtime, await f.turn())).toBe("blocked");
		expect(f.contexts).toHaveLength(1);
		f.runtime.goals = goals;
		await goals.wake(f.execution, f.task, 1, "reconciled");
		expect(await run(f.runtime, await f.turn())).toBe("complete");
		expect(f.contexts.map((c) => c.level)).toEqual(["default", "default"]);
		expect(f.sent).toEqual(["replanned"]);
	});
	test("A31/A32 crash after settling a denied effort retains feedback", async () => {
		let requests = 0,
			deepChecks = 0;
		const f = await fixture(() =>
			++requests === 1 ? { kind: "effort", level: "deep" } : answer("done"),
		);
		f.runtime.policy = async (p) =>
			p.kind === "model" && p.level === "deep" && ++deepChecks === 2
				? "deny"
				: "allow";
		f.runtime.goals = {
			available: goals.available.bind(goals),
			start: goals.start.bind(goals),
			checkpoint: goals.checkpoint.bind(goals),
			async recover(...args) {
				const proof = await goals.recover(...args);
				if (deepChecks === 2) throw Error("Worker lost");
				return proof;
			},
		};
		await expect(run(f.runtime, await f.turn())).rejects.toThrow("Worker lost");
		await db`update commitment_task set lease_end=now() where id=${f.task}`;
		f.runtime.goals = goals;
		f.runtime.policy = async () => "allow";
		expect(await run(f.runtime, await f.turn())).toBe("complete");
		expect(f.contexts.map((c) => c.level)).toEqual(["default", "default"]);
		expect(f.contexts.at(-1)?.recent).toContain("Denied effort: deep");
	});
	test("A32 denied effort falls back on a fresh wake without bypassing policy", async () => {
		for (const denyAt of [1, 2]) {
			let requests = 0,
				deepChecks = 0;
			const f = await fixture(() =>
				++requests === 1 ? { kind: "effort", level: "deep" } : answer("done"),
			);
			f.runtime.policy = async (p) =>
				p.kind === "model" && p.level === "deep" && ++deepChecks >= denyAt
					? "deny"
					: "allow";
			expect(await run(f.runtime, await f.turn())).toBe("denied");
			expect(f.sent).toEqual([]);
			await goals.wake(f.execution, f.task, 1, "retry");
			expect(await run(f.runtime, await f.turn())).toBe("complete");
			expect(f.contexts.at(-1)?.recent).toContain("Denied effort: deep");
			expect(f.contexts.map((c) => c.level)).toEqual(["default", "default"]);
		}
	});
	test("A12 discovery hides reserved names even when registered", async () => {
		const f = await fixture(() => wait);
		for (const name of ["compute", "notify", "initiative", "plugin"])
			f.tools.set(name, () => {
				throw Error("Eager load");
			});
		expect(await run(f.runtime, await f.turn())).toBe("waiting");
		expect(f.contexts[0].capabilities).toEqual(["plugin"]);
	});
	test("A32 supported effort reserves its upper bound once and returns unused units", async () => {
		const f = await fixture((c) =>
			c.level === "deep" ? answer("done") : { kind: "effort", level: "deep" },
		);
		expect(await run(f.runtime, await f.turn())).toBe("complete");
		expect(f.contexts.at(-1)?.held).toBe(10);
		expect(f.contexts.at(-1)?.remaining).toBe(19);
		expect(
			(await billing.inspect(f.execution)).receipts.map((r) => r.spent),
		).toEqual([1, 1, 1]);
	});
});
