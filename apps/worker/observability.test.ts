import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { Billing } from "../../packages/billing";
import { Goals } from "../../packages/commitments/goals";
import type { Execution } from "../../packages/identity";
import {
	createLocalTraceSink,
	readLocalTraces,
	reconcileTracesWithLedger,
	WORKER_TRACE_SCHEMA,
} from "../../packages/observability";
import type {
	Context,
	Decision,
	EveModel,
	EveTool,
	Proof,
	Runtime,
} from "../../packages/runtime";
import { syntheticTeam } from "./handoff";
import { createWorker, runBranch, type WorkerObservability } from "./index";

import { beginWorkerTrace } from "./observability";

const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !socket.startsWith("/")) throw Error("Local socket required");
const database = `worker_obs_${crypto.randomUUID().replaceAll("-", "")}`;
const options = { path: socket, database, username: "synthetic", port: 5432 };
let db: SQL, admin: SQL;
const key = randomBytes(32);
const signal = new AbortController().signal;

async function setupGoal(options?: {
	limit?: number;
	initiative?: boolean;
	notify?: boolean;
	capabilities?: string[];
	outcome?: string;
}) {
	const limit = options?.limit ?? 60;
	const initiative = options?.initiative ?? true;
	const notify = options?.notify ?? true;
	const goal = crypto.randomUUID();
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,notify,expires_at) values('owner','space',${goal},true,${initiative},${notify},'2099-01-01')`;
	await db`insert into identity_source(person_id,workspace_id,goal_id,source_id) values('owner','space',${goal},'files')`;
	const [direct, source]: Execution[] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
 select a.person_id,a.workspace_id,a.goal_id,case when n=2 then s.source_id end,concat_ws('/',a.revision,case when n=2 then s.revision end),a.person_id
 from identity_authority a join identity_source s using(person_id,workspace_id,goal_id)
 cross join generate_series(1,2) n where a.goal_id=${goal} order by n
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	const goals = new Goals(db);
	const task = await goals.create(
		direct,
		{
			outcome: options?.outcome ?? "Synthetic work outcome",
			success: "Verified",
			stop: "Complete",
			inputs: {},
			audience: "owner",
			capabilities: options?.capabilities ?? [
				"compute",
				...(initiative ? ["initiative"] : []),
				...(notify ? ["notify"] : []),
				"publish",
			],
		},
		new Date("2032-06-01"),
		"tokens",
		limit,
	);
	return { direct, source, goals, task, goal };
}

function readRawJsonl(dir: string): string {
	const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
	return files.map((f) => readFileSync(join(dir, f), "utf8")).join("\n");
}

for (const exit of ["return", "throw", "missing", "reader-error"] as const) {
	test(`trace preserves stream cleanup and incomplete cache evidence on ${exit}`, async () => {
		const sink = createLocalTraceSink({
			enabled: true,
			sink: { kind: "memory" },
			readModelTelemetry: (id) =>
				id === "first"
					? { cache: { uncached: 3, read: 0, written: 1 } }
					: undefined,
		});
		if (exit === "reader-error") {
			const read = sink.readModelTelemetry;
			sink.readModelTelemetry = (id) => {
				if (id === "second") throw Error("private-canary");
				return read(id);
			};
		}
		const tracer = beginWorkerTrace(sink, {
			mode: "request",
			execution: {
				executionId: "exec",
				personId: "person",
				workspaceId: "space",
				goalId: "goal",
				grantRevision: "1",
				sourceId: null,
			},
			source: null,
			clock: () => new Date(),
		});
		if (!tracer) throw Error("Expected trace");
		let closed = 0;
		const model: EveModel = {
			profile: "local",
			levels: new Map([["default", 10]]),
			async *stream() {
				try {
					yield "delta";
					return {
						actual: 1,
						decision: { kind: "call", name: "private-canary", input: "" },
					};
				} finally {
					closed++;
				}
			},
		};
		const runtime = tracer.wrapRuntime({
			model,
			tools: new Map(),
			delivery: { maximum: 1 },
			policy: async () => "deny",
		} as unknown as Runtime);
		const ctx = {} as Context;
		const open = (id: string) =>
			runtime.model.stream(ctx, { id, maximum: 10, signal, async guard() {} });
		const first = open("first");
		await first.next();
		await first.next();
		await runtime.policy(
			{ kind: "call", name: "private-canary", input: "" },
			ctx,
			signal,
		);
		const second: AsyncGenerator<string, unknown> = open("second");
		await second.next();
		if (exit === "return") await second.return(undefined);
		else if (exit === "throw")
			await expect(second.throw(Error("stop"))).rejects.toThrow("stop");
		else await second.next();
		await tracer.finish({ status: "error" });
		const [trace] = await sink.read();
		expect(closed).toBe(2);
		expect(trace.context.status).toBe("unknown");
		expect(trace.cache).toEqual({
			status: "unknown",
			uncached: null,
			read: null,
			written: null,
		});
		expect(trace.model.usage.unknownOperations).toBe(
			exit === "missing" || exit === "reader-error" ? 0 : 1,
		);
		expect(JSON.stringify(trace)).not.toContain("private-canary");
	});
}

test("discovery outcomes survive tracing and a later guard denial remains visible", async () => {
	const sink = createLocalTraceSink({
		enabled: true,
		sink: { kind: "memory" },
	});
	for (const status of ["pending", "notified", "denied"] as const) {
		const tracer = beginWorkerTrace(sink, {
			mode: "wake",
			execution: {
				executionId: "exec",
				personId: "person",
				workspaceId: "space",
				goalId: "goal",
				grantRevision: "1",
				sourceId: null,
			},
			source: null,
			clock: () => new Date(),
		});
		if (!tracer) throw Error("Expected trace");
		if (status !== "denied") {
			await tracer.finish({ status });
			expect((await sink.read()).at(-1)?.decision.outcome).toBe(status);
			continue;
		}
		const model: EveModel = {
			profile: "local",
			levels: new Map(),
			async *stream(_ctx, d) {
				await d.guard();
				yield "first";
				await d.guard();
				return { actual: 1, decision: { kind: "answer", text: "unused" } };
			},
		};
		const runtime = tracer.wrapRuntime({
			model,
			tools: new Map(),
			delivery: { maximum: 1 },
		} as unknown as Runtime);
		const denied = runtime.model.stream({} as Context, {
			id: "before",
			maximum: 5,
			signal,
			async guard() {
				throw Error("denied");
			},
		});
		await expect(denied.next()).rejects.toThrow("denied");
		let checked = false;
		const stream = runtime.model.stream({} as Context, {
			id: "op",
			maximum: 1,
			signal,
			async guard() {
				if (checked) throw Error("withdrawn");
				checked = true;
			},
		});
		await stream.next();
		await expect(stream.next()).rejects.toThrow("withdrawn");
		await tracer.finish({ status });
		const event = (await sink.read()).at(-1);
		expect(event?.decision.outcome).toBe(status);
		expect(event?.effects.operations.map((op) => op.guardPassed)).toEqual([
			"no",
			"no",
		]);
		expect(event?.model.inferences).toBe(1);
		expect(event?.model.usage.maximum).toBe(1);
		expect(event?.model.usage.unknownOperations).toBe(1);
	}
});
test("concurrent finish saturation reports the dropped trace once", async () => {
	let failures = 0;
	const sink = createLocalTraceSink({
		enabled: true,
		sink: { kind: "memory" },
		onFailure() {
			failures++;
		},
	});
	await Promise.all(
		Array.from({ length: 17 }, () =>
			beginWorkerTrace(sink, {
				mode: "wake",
				execution: {
					executionId: "exec",
					personId: "person",
					workspaceId: "space",
					goalId: "goal",
					grantRevision: "1",
					sourceId: null,
				},
				source: null,
				clock: () => new Date(),
			})?.finish({ status: "idle" }),
		),
	);
	expect((await sink.read()).length).toBe(16);
	expect(sink.failures()).toBe(1);
	expect(failures).toBe(1);
});
describe.skipIf(!socket)("PA-11/12 worker opt-in evlog observability", () => {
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
		await db`insert into identity_workspace(workspace_id,work,initiative,notify) values('space',true,true,true)`;
		await billing.setLimit("workspace", "space", "tokens", 2000);
		await db`insert into "user"(id,name,email,"emailVerified") values('owner','owner','owner@example.test',true)`;
		await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('owner','2099-01-01','owner',now(),'owner')`;
		await db`insert into identity_person(person_id,work,initiative,notify) values('owner',true,true,true)`;
		await db`insert into identity_member(person_id,workspace_id,role) values('owner','space','owner')`;
		await billing.setLimit("person", "owner", "tokens", 2000);
	});

	afterAll(async () => {
		await db.close();
		await admin`drop database ${admin(database)}`.simple();
		await admin.close();
	});

	test("adapter startup failure preserves the original error and emits a redacted trace", async () => {
		const { direct, source } = await setupGoal();
		const sink = createLocalTraceSink({
			enabled: true,
			sink: { kind: "memory" },
		});
		const worker = createWorker(
			{
				db,
				key: () => key,
				clock: () => new Date("2032-03-05T12:00:00Z"),
				leaseMs: 60000,
				observability: sink,
				start() {
					throw Error("private-start-failure");
				},
			},
			direct,
			source,
		);
		await expect(worker.dispatch(signal, "request")).rejects.toThrow(
			"private-start-failure",
		);
		const events = await sink.read();
		expect(events).toHaveLength(1);
		expect(events[0].decision.outcome).toBe("error");
		expect(JSON.stringify(events)).not.toContain("private-start-failure");
	});

	test("real local work reopens evlog/fs trace vs billing ledger with zero content leakage", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-worker-work-"));
		try {
			const secretOutcome = "TOP_SECRET_USER_PROMPT_DO_NOT_LOG";
			const secretAnswer = "PRIVATE_OUTBOUND_ANSWER_BODY";
			const secretInput = "SENSITIVE_TOOL_INPUT_PAYLOAD";
			const secretEvidence = "RAW_TOOL_EVIDENCE_TEXT";
			const { direct, source, goals, task } = await setupGoal({
				outcome: secretOutcome,
			});
			const now = new Date("2032-03-05T12:00:00Z");
			const gatewayTelemetry = new Map<
				string,
				{
					provider: string;
					modelVersion: string;
					cache: { uncached: number; read: number; written: number };
				}
			>();
			let step = 0;

			const worker = createWorker(
				{
					db,
					key: () => key,
					clock: () => now,
					leaseMs: 60000,
					observability: {
						enabled: true,
						service: "mirla-worker",
						provider: "synthetic-gateway",
						sink: { kind: "fs", dir, maxFiles: 7 },
						readModelTelemetry: (opId) => gatewayTelemetry.get(opId),
					},
					start(turn) {
						return {
							profile: "local-synthetic",
							identity: {
								async recheck() {
									return {
										work: true,
										initiative: true,
										notify: true,
										paused: false,
										state: "active",
										role: "owner",
										expiresAt: new Date("2099-01-01"),
									};
								},
							},
							model: {
								profile: "local-synthetic",
								levels: new Map([["default", 10]]),
								async *stream(_ctx: Context, dispatch) {
									await dispatch.guard();
									step++;
									yield "STREAMED_CHUNK_SECRET_NEVER_LOG";
									if (step === 1) {
										gatewayTelemetry.set(dispatch.id, {
											provider: "ai-gateway",
											modelVersion: "synthetic/model-v1",
											cache: { uncached: 40, read: 20, written: 10 },
										});
										return {
											actual: 3,
											decision: {
												kind: "call",
												name: "publish",
												input: JSON.stringify({ secret: secretInput }),
											},
										};
									}
									gatewayTelemetry.set(dispatch.id, {
										provider: "ai-gateway",
										modelVersion: "synthetic/model-v1",
										cache: { uncached: 15, read: 35, written: 0 },
									});
									return {
										actual: 4,
										decision: { kind: "answer", text: secretAnswer },
									};
								},
							},
							policy: async () => "allow",
							lookup: async () => null,
							tools: new Map<string, () => EveTool>([
								[
									"publish",
									() => ({
										maximum: 5,
										async run(_input, dispatch) {
											await dispatch.guard();
											await goals.publish(
												direct,
												turn.claim.lease,
												"draft",
												null,
												secretEvidence,
											);
											return {
												actual: 2,
												evidence: secretEvidence,
												artifact: "ARTIFACT_BODY_SECRET",
											};
										},
									}),
								],
							]),
							delivery: {
								maximum: 5,
								async run(_text, dispatch) {
									await dispatch.guard();
									return { actual: 1, evidence: "DELIVERY_BODY_SECRET" };
								},
							},
						};
					},
				},
				direct,
				source,
			);

			const result = await worker.dispatch(signal, "request");
			expect(result.status).toBe("complete");

			// Reopen persisted NDJSON trace from disk and verify zero leakage.
			const raw = readRawJsonl(dir);
			for (const forbidden of [
				secretOutcome,
				secretAnswer,
				secretInput,
				secretEvidence,
				"STREAMED_CHUNK_SECRET_NEVER_LOG",
				"ARTIFACT_BODY_SECRET",
				"DELIVERY_BODY_SECRET",
			]) {
				expect(raw).not.toContain(forbidden);
			}

			const traces = await readLocalTraces({ dir });
			expect(traces).toHaveLength(1);
			const trace = traces[0];
			expect(trace.schema).toBe(WORKER_TRACE_SCHEMA);
			expect(trace.operation).toBe(trace.lineage.turnId);
			expect(trace.trigger.mode).toBe("request");
			expect(trace.trigger.turnTrigger).toBe("request");
			expect(trace.lineage.taskId).toBe(task);
			expect(trace.lineage.parentTaskId).toBeNull();
			expect(trace.lineage.operationIds).toHaveLength(4);
			expect(trace.context.status).toBe("observed");
			expect(trace.context.resource).toBe("tokens");
			expect(trace.context.capabilitiesCount).toBe(1);
			expect(trace.decision.status).toBe("answer");
			expect(trace.decision.outcome).toBe("complete");
			expect(trace.decision.malformedCount).toBe(0);
			expect(trace.decision.policy.allow).toBeGreaterThanOrEqual(4);
			expect(trace.model.profile).toBe("synthetic/model-v1");
			expect(trace.model.provider).toBe("ai-gateway");
			expect(trace.model.inferences).toBe(2);
			expect(trace.model.chunks).toBe(2);
			expect(trace.model.usage).toEqual({
				status: "known",
				reportedActual: 7,
				maximum: 20,
				unknownOperations: 0,
			});
			expect(trace.timing.firstTokenMs).not.toBeNull();
			expect(trace.timing.durationMs).toBeGreaterThanOrEqual(0);
			expect(trace.cache).toEqual({
				status: "known",
				uncached: 55,
				read: 55,
				written: 10,
			});
			expect(trace.tools.callCount).toBe(1);
			expect(trace.tools.deliveryCount).toBe(1);
			expect(trace.tools.calls[0].name).toBe("publish");
			expect(trace.tools.calls[0].guardPassed).toBe("yes");
			expect(trace.tools.calls[0].evidencePresent).toBe(true);
			expect(trace.tools.calls[0].artifactPresent).toBe(true);
			expect(trace.effects.ledgerReadStatus).toBe("verified");
			expect(trace.effects.attempted).toBe(4);
			expect(trace.effects.verified).toBe(4);
			expect(trace.effects.missingEvidence).toBe(0);

			const reconciled = await reconcileTracesWithLedger(db, direct, traces);
			expect(reconciled.matched).toHaveLength(4);
			expect(reconciled.missingInLedger).toEqual([]);
			expect(reconciled.missingInTraces).toEqual([]);
			expect(reconciled.mismatches).toEqual([]);
			expect(reconciled.unknownUsage).toEqual([]);
			expect(reconciled.totals.settledSpent).toBe(10); // 3 + 2 + 4 + 1
			expect(reconciled.totals.held).toBe(0);
			// Reuse a real settled ID across each mismatched principal dimension.
			for (const field of ["personId", "workspaceId", "goalId"] as const) {
				const isolated = createLocalTraceSink({
					enabled: true,
					sink: { kind: "memory" },
				});
				const observer = beginWorkerTrace(isolated, {
					mode: "request",
					execution: { ...direct, [field]: "unrelated" },
					source: null,
					clock: () => now,
				});
				if (!observer) throw Error("Expected observer");
				const runtime = observer.wrapRuntime({
					tools: new Map(),
					delivery: { maximum: 1 },
					model: {
						async *stream() {
							yield* [];
							return { actual: 1, decision: { kind: "yield" } };
						},
					},
				} as unknown as Runtime);
				await runtime.model
					.stream({} as Context, {
						id: trace.lineage.operationIds[0],
						maximum: 10,
						signal,
						async guard() {},
					})
					.next();
				await observer.finish({ status: "waiting", db });
				const [other] = await isolated.read();
				expect(other.effects.ledgerReadStatus).toBe("verified");
				expect(other.effects.operations[0].ledgerSpent).toBeNull();
				expect(other.effects.operations[0].evidencePresent).toBeNull();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("parent/child delegated branch links opaque parentTaskId and childTaskIds against ledger", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-worker-branch-"));
		try {
			let step = 0;
			let peerAgentId = "";
			let causeEventId = "";
			let reportVersion = "";
			const model: EveModel = {
				profile: "team-synthetic",
				levels: new Map([["default", 1]]),
				async *stream(_ctx, dispatch) {
					await dispatch.guard();
					step++;
					yield "team-chunk";
					if (step === 1) {
						return {
							actual: 1,
							decision: {
								kind: "call",
								name: "agents.delegate",
								input: JSON.stringify({
									requestId: "review",
									outcome: "Check report",
									stop: "One citation",
									share: 15,
									inputs: { report: reportVersion },
									recipient: peerAgentId,
								}),
							},
						};
					}
					if (step === 2) {
						return {
							actual: 1,
							decision: { kind: "yield", question: "Waiting on peer" },
						};
					}
					return {
						actual: 1,
						decision: {
							kind: "call",
							name: "agents.message",
							input: JSON.stringify({
								kind: "work.completed",
								cause: causeEventId,
								requestId: "result",
								resource: "report",
								version: reportVersion,
							}),
						},
					};
				},
			};

			await syntheticTeam(
				model,
				async ({ db: teamDb, root, peer, host, task, version }) => {
					peerAgentId = peer.agentId ?? "";
					reportVersion = version;
					const sink = createLocalTraceSink({
						enabled: true,
						sink: { kind: "fs", dir },
					});
					const tracedHost = { ...host, observability: sink };
					const rootWorker = createWorker(tracedHost, root, null);
					const rootResult = await rootWorker.dispatch(signal, "request");
					expect(rootResult.status).toBe("waiting");

					const [child] =
						await teamDb`select t.id, g.revision, ev.id as cause from commitment_task t join commitment_goal g on g.id = t.goal join agent_event ev on ev.branch = t.id and ev.cause is null where t.parent = ${task}`;
					expect(child?.id).toBeTruthy();
					causeEventId = child.cause;
					const deniedSink = createLocalTraceSink({
						enabled: true,
						sink: { kind: "memory" },
					});
					expect(
						await runBranch(
							{ ...host, observability: deniedSink },
							peer,
							child.id,
							child.revision + 1,
							signal,
						),
					).toBe("idle");
					const [idle] = await deniedSink.read();
					expect(idle.lineage.parentTaskId).toBeNull();
					expect(idle.lineage.taskId).toBeNull();
					expect(idle.lineage.revision).toBeNull();
					expect(idle.lineage.childTaskIds).toEqual([]);
					expect(idle.effects.ledgerReadStatus).toBe("skipped");

					const branchResult = await runBranch(
						tracedHost,
						peer,
						child.id,
						child.revision,
						signal,
					);
					expect(branchResult).toBe("complete");

					const traces = await readLocalTraces({ dir });
					expect(traces).toHaveLength(2);
					const rootTrace = traces.find((t) => t.lineage.taskId === task);
					const childTrace = traces.find((t) => t.lineage.taskId === child.id);
					expect(rootTrace).toBeDefined();
					expect(childTrace).toBeDefined();
					expect(rootTrace?.lineage.parentTaskId).toBeNull();
					expect(rootTrace?.lineage.childTaskIds).toContain(child.id);
					expect(childTrace?.trigger.mode).toBe("branch");
					expect(childTrace?.lineage.parentTaskId).toBe(task);
					expect(childTrace?.cache.status).toBe("unknown");

					const reconciled = await reconcileTracesWithLedger(
						teamDb,
						root,
						traces,
					);
					expect(reconciled.missingInLedger).toEqual([]);
					expect(reconciled.missingInTraces).toEqual([]);
					expect(reconciled.mismatches).toEqual([]);
					expect(reconciled.totals.settledSpent).toBeGreaterThan(0);
				},
			);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("denial traces policy and admission denials with zero ledger charges", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-worker-denial-"));
		try {
			const { direct, source } = await setupGoal({ initiative: false });
			const now = new Date("2032-03-05T12:00:00Z");
			const sink = createLocalTraceSink({
				enabled: true,
				sink: { kind: "fs", dir },
			});
			const worker = createWorker(
				{
					db,
					key: () => key,
					clock: () => now,
					leaseMs: 60000,
					observability: sink,
					start() {
						return {
							profile: "local",
							identity: {
								async recheck() {
									return {
										work: true,
										initiative: false,
										notify: false,
										paused: false,
										state: "active",
										role: "owner",
										expiresAt: new Date("2099-01-01"),
									};
								},
							},
							model: {
								profile: "local",
								levels: new Map([["default", 10]]),
								async *stream() {
									yield "unreachable";
									throw Error("Must not run when policy denies");
								},
							},
							policy: async () => "deny",
							lookup: async () => null,
							tools: new Map(),
							delivery: {
								maximum: 1,
								async run() {
									throw Error("No delivery");
								},
							},
						};
					},
				},
				direct,
				source,
			);

			// 1. Policy denial on explicit request
			const reqResult = await worker.dispatch(signal, "request");
			expect(reqResult.status).toBe("denied");

			// 2. Admission denial on automatic wake when initiative is disabled
			const {
				direct: wakeDirect,
				source: wakeSource,
				goals: wakeGoals,
				task: wakeTask,
			} = await setupGoal({ initiative: false });
			await wakeGoals.wake(wakeDirect, wakeTask, 1, crypto.randomUUID());
			const wakeWorker = createWorker(
				{
					db,
					key: () => key,
					clock: () => now,
					leaseMs: 60000,
					observability: sink,
					start() {
						throw Error("Admission denial must not start runtime");
					},
				},
				wakeDirect,
				wakeSource,
			);
			const wakeResult = await wakeWorker.dispatch(signal, "wake");
			expect(wakeResult.status).toBe("denied");

			const traces = await readLocalTraces({ dir });
			expect(traces).toHaveLength(2);
			expect(traces[0].decision.outcome).toBe("denied");
			expect(traces[0].decision.policy.deny).toBe(1);
			expect(traces[0].model.inferences).toBe(0);
			expect(traces[0].effects.attempted).toBe(0);

			expect(traces[1].trigger.mode).toBe("wake");
			expect(traces[1].decision.outcome).toBe("denied");
			expect(traces[1].context.status).toBe("unknown");
			expect(traces[1].effects.attempted).toBe(0);

			const reconciledReq = await reconcileTracesWithLedger(db, direct, [
				traces[0],
			]);
			expect(reconciledReq.totals.ledgerReceipts).toBe(0);
			expect(reconciledReq.totals.settledSpent).toBe(0);
			expect(reconciledReq.totals.held).toBe(0);

			const reconciledWake = await reconcileTracesWithLedger(db, wakeDirect, [
				traces[1],
			]);
			expect(reconciledWake.totals.ledgerReceipts).toBe(0);
			expect(reconciledWake.totals.settledSpent).toBe(0);
			expect(reconciledWake.totals.held).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("unknown usage and missing evidence remain explicit and reconcile with pending ledger hold", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-worker-unknown-"));
		try {
			const { direct, source, goals, task } = await setupGoal();
			const now = new Date("2032-03-05T12:00:00Z");
			const sink = createLocalTraceSink({
				enabled: true,
				sink: { kind: "fs", dir },
			});
			let modelCalls = 0;

			const worker = createWorker(
				{
					db,
					key: () => key,
					clock: () => now,
					leaseMs: 60000,
					observability: sink,
					start() {
						return {
							profile: "local",
							identity: {
								async recheck() {
									return {
										work: true,
										initiative: true,
										notify: false,
										paused: false,
										state: "active",
										role: "owner",
										expiresAt: new Date("2099-01-01"),
									};
								},
							},
							model: {
								profile: "local",
								levels: new Map([["default", 10]]),
								async *stream(_ctx, dispatch) {
									await dispatch.guard();
									modelCalls++;
									// Emit a chunk so commit is authorized, then fail mid-stream.
									yield "partial";
									throw new Error("provider disconnect with sk-secret-999");
								},
							},
							policy: async () => "allow",
							// Missing evidence: lookup cannot verify the pending operation.
							lookup: async () => null,
							tools: new Map(),
							delivery: {
								maximum: 1,
								async run() {
									throw Error("No delivery");
								},
							},
						};
					},
				},
				direct,
				source,
			);

			const first = await worker.dispatch(signal, "request");
			expect(first.status).toBe("uncertain");
			expect(modelCalls).toBe(1);

			// Second turn attempts recovery, but lookup still returns null (missing evidence).
			await goals.wake(direct, task, 1, crypto.randomUUID());
			const second = await worker.dispatch(signal, "request");
			expect(second.status).toBe("uncertain");
			expect(modelCalls).toBe(1);

			const raw = readRawJsonl(dir);
			expect(raw).not.toContain("sk-secret-999");
			expect(raw).not.toContain("provider disconnect");

			const traces = await readLocalTraces({ dir });
			expect(traces).toHaveLength(2);

			const [t1, t2] = traces;
			expect(t1.decision.outcome).toBe("uncertain");
			expect(t1.decision.status).toBe("error");
			expect(t1.model.usage.status).toBe("unknown");
			expect(t1.model.usage.reportedActual).toBeNull();
			expect(t1.cache.status).toBe("unknown");
			expect(t1.effects.pendingUnknown).toBe(1);
			expect(t1.effects.missingEvidence).toBe(1);
			expect(t1.effects.operations[0].effectStatus).toBe("pending_unknown");

			const pendingId = t1.lineage.operationIds[0];
			expect(t2.retries.recovery).toBe(true);
			expect(t2.retries.pendingOperationId).toBe(pendingId);
			expect(t2.retries.lookupCount).toBe(1);
			expect(t2.retries.lookups[0].operationId).toBe(pendingId);
			expect(t2.retries.lookups[0].status).toBe("missing_evidence");
			expect(t2.effects.pendingUnknown).toBe(1);
			expect(t2.effects.missingEvidence).toBe(1);

			const reconciled = await reconcileTracesWithLedger(db, direct, traces);
			expect(reconciled.matched).toHaveLength(1);
			expect(reconciled.matched[0].ledgerState).toBe("pending");
			expect(reconciled.matched[0].ledgerSpent).toBeNull();
			expect(reconciled.matched[0].ledgerHeld).toBe(10);
			expect(reconciled.matched[0].evidencePresent).toBe(false);
			expect(reconciled.unknownUsage).toHaveLength(1);
			expect(reconciled.totals.missingEvidenceCount).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("malformed decision fails closed, recovers failure receipt, and retries cleanly", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-worker-malformed-"));
		try {
			const { direct, source, goals, task } = await setupGoal();
			const now = new Date("2032-03-05T12:00:00Z");
			let attempt = 0;
			let malformedOpId: string | null = null;

			const worker = createWorker(
				{
					db,
					key: () => key,
					clock: () => now,
					leaseMs: 60000,
					observability: {
						enabled: true,
						sink: { kind: "fs", dir },
					},
					start() {
						return {
							profile: "local",
							identity: {
								async recheck() {
									return {
										work: true,
										initiative: true,
										notify: false,
										paused: false,
										state: "active",
										role: "owner",
										expiresAt: new Date("2099-01-01"),
									};
								},
							},
							model: {
								profile: "local",
								levels: new Map([["default", 10]]),
								async *stream(_ctx, dispatch) {
									await dispatch.guard();
									attempt++;
									yield "delta";
									if (attempt === 1) {
										malformedOpId = dispatch.id;
										return {
											actual: 3,
											decision: {
												kind: "malformed_kind",
											} as unknown as Decision,
										};
									}
									return {
										actual: 4,
										decision: {
											kind: "yield",
											question: "Confirm next step",
										},
									};
								},
							},
							policy: async () => "allow",
							lookup: async (id) =>
								id === malformedOpId
									? {
											actual: 3,
											result: { failure: "Malformed model decision" },
										}
									: null,
							tools: new Map(),
							delivery: {
								maximum: 1,
								async run() {
									throw Error("No delivery");
								},
							},
						};
					},
				},
				direct,
				source,
			);

			// Turn 1: malformed decision fails closed to uncertain with pending receipt.
			const first = await worker.dispatch(signal, "request");
			expect(first.status).toBe("uncertain");
			expect(attempt).toBe(1);

			// Turn 2: wake recovers malformed failure receipt at actual=3 and retries inference at actual=4.
			await goals.wake(direct, task, 1, crypto.randomUUID());
			const second = await worker.dispatch(signal, "request");
			expect(second.status).toBe("waiting");
			expect(attempt).toBe(2);

			const traces = await readLocalTraces({ dir });
			expect(traces).toHaveLength(2);
			const [t1, t2] = traces;
			expect(t1.decision.malformedCount).toBe(1);
			expect(t1.decision.status).toBe("malformed");
			expect(t1.decision.outcome).toBe("uncertain");
			expect(t1.retries.retryReason).toBe("malformed_decision");
			expect(t1.effects.pendingUnknown).toBe(1);
			expect(t1.effects.missingEvidence).toBe(1);

			expect(t2.retries.recovery).toBe(true);
			expect(t2.retries.pendingOperationId).toBe(malformedOpId);
			expect(t2.retries.lookupCount).toBe(1);
			expect(t2.retries.lookups[0].status).toBe("verified");
			expect(t2.decision.status).toBe("yield");
			expect(t2.decision.outcome).toBe("waiting");
			expect(t2.model.inferences).toBe(1);
			expect(t2.model.usage.reportedActual).toBe(4);
			expect(t2.effects.verified).toBe(2);

			const reconciled = await reconcileTracesWithLedger(db, direct, traces);
			expect(reconciled.matched).toHaveLength(2);
			expect(reconciled.mismatches).toEqual([]);
			expect(reconciled.totals.settledSpent).toBe(7);
			expect(reconciled.totals.held).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("recovery settles pending operation from verified lookup with no duplicate charge", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-worker-recovery-"));
		try {
			const { direct, source, goals, task } = await setupGoal();
			const now = new Date("2032-03-05T12:00:00Z");
			const sink = createLocalTraceSink({
				enabled: true,
				sink: { kind: "fs", dir },
			});
			let modelCalls = 0;
			let pendingOp: string | null = null;
			let recoveredProof: Proof | null = null;

			const worker = createWorker(
				{
					db,
					key: () => key,
					clock: () => now,
					leaseMs: 60000,
					observability: sink,
					start() {
						return {
							profile: "local",
							identity: {
								async recheck() {
									return {
										work: true,
										initiative: true,
										notify: false,
										paused: false,
										state: "active",
										role: "owner",
										expiresAt: new Date("2099-01-01"),
									};
								},
							},
							model: {
								profile: "local",
								levels: new Map([["default", 10]]),
								async *stream(_ctx, dispatch) {
									await dispatch.guard();
									modelCalls++;
									pendingOp = dispatch.id;
									yield "partial";
									throw new Error("process lost before settlement");
								},
							},
							policy: async () => "allow",
							lookup: async (id) => (id === pendingOp ? recoveredProof : null),
							tools: new Map(),
							delivery: {
								maximum: 1,
								async run() {
									throw Error("No delivery");
								},
							},
						};
					},
				},
				direct,
				source,
			);

			const first = await worker.dispatch(signal, "request");
			expect(first.status).toBe("uncertain");
			expect(modelCalls).toBe(1);
			expect(pendingOp).toBeTruthy();

			// Provide verified proof on recovery turn.
			recoveredProof = {
				actual: 6,
				result: { decision: { kind: "yield", question: "Recovered safely" } },
			};
			await goals.wake(direct, task, 1, crypto.randomUUID());
			const second = await worker.dispatch(signal, "request");
			expect(second.status).toBe("waiting");
			expect(modelCalls).toBe(1);

			const traces = await readLocalTraces({ dir });
			expect(traces).toHaveLength(2);
			const recoveryTrace = traces[1];
			expect(recoveryTrace.retries.recovery).toBe(true);
			expect(recoveryTrace.retries.pendingOperationId).toBe(pendingOp);
			expect(recoveryTrace.retries.retryReason).toBe("recovery");
			expect(recoveryTrace.retries.lookupCount).toBe(1);
			expect(recoveryTrace.retries.lookups[0]).toMatchObject({
				operationId: pendingOp,
				status: "verified",
				actual: 6,
			});
			expect(recoveryTrace.effects.verified).toBe(1);
			expect(recoveryTrace.effects.missingEvidence).toBe(0);

			const reconciled = await reconcileTracesWithLedger(db, direct, traces);
			expect(reconciled.matched).toHaveLength(1);
			expect(reconciled.matched[0].ledgerState).toBe("settled");
			expect(reconciled.matched[0].ledgerSpent).toBe(6);
			expect(reconciled.matched[0].evidencePresent).toBe(true);
			expect(reconciled.mismatches).toEqual([]);
			expect(reconciled.totals.settledSpent).toBe(6);
			expect(reconciled.totals.held).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("logger failure never changes worker behavior or billing charges", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-worker-failiso-"));
		const blocker = join(dir, "blocker-file");
		writeFileSync(blocker, "not-a-directory");
		try {
			async function runVariant(
				observability: WorkerObservability | undefined,
			) {
				const { direct, source } = await setupGoal();
				const now = new Date("2032-03-05T12:00:00Z");
				const worker = createWorker(
					{
						db,
						key: () => key,
						clock: () => now,
						leaseMs: 60000,
						observability,
						start() {
							return {
								profile: "local",
								identity: {
									async recheck() {
										return {
											work: true,
											initiative: true,
											notify: true,
											paused: false,
											state: "active",
											role: "owner",
											expiresAt: new Date("2099-01-01"),
										};
									},
								},
								model: {
									profile: "local",
									levels: new Map([["default", 10]]),
									async *stream(_ctx, dispatch) {
										await dispatch.guard();
										yield "chunk";
										return {
											actual: 5,
											decision: { kind: "answer", text: "Done" },
										};
									},
								},
								policy: async () => "allow",
								lookup: async () => null,
								tools: new Map(),
								delivery: {
									maximum: 4,
									async run(_text, dispatch) {
										await dispatch.guard();
										return { actual: 2, evidence: "delivered" };
									},
								},
							};
						},
					},
					direct,
					source,
				);
				const result = await worker.dispatch(signal, "request");
				const rows: Array<{
					resource: string;
					state: string;
					maximum: number;
					spent: number | null;
					held: number;
					released: number;
				}> = await db`
					SELECT resource, state, maximum::float8 AS maximum, spent::float8 AS spent, held::float8 AS held, released::float8 AS released
					FROM billing_usage
					WHERE person_id = ${direct.personId}
					  AND workspace_id = ${direct.workspaceId}
					  AND goal_id = ${direct.goalId}
					ORDER BY maximum DESC, spent DESC`;
				return { status: result.status, rows };
			}

			const baseline = await runVariant(undefined);
			const healthyDir = join(dir, "healthy");
			const healthy = await runVariant({
				enabled: true,
				sink: { kind: "fs", dir: healthyDir },
			});
			const failingCustom = createLocalTraceSink({
				enabled: true,
				sink: {
					kind: "custom",
					async write() {
						throw new Error("simulated logger failure");
					},
				},
			});
			const failedCustom = await runVariant(failingCustom);
			const stalled = Promise.withResolvers<never>();
			let attempts = 0;
			try {
				const blocked = await runVariant({
					...failingCustom,
					async emit() {
						attempts++;
						return stalled.promise;
					},
				});
				expect(blocked).toEqual(baseline);
			} finally {
				stalled.reject(Error("Late failure"));
			}
			await Bun.sleep(1);
			expect(attempts).toBe(1);
			const failingFs = createLocalTraceSink({
				enabled: true,
				sink: { kind: "fs", dir: blocker },
			});
			const failedFs = await runVariant(failingFs);

			expect(baseline.status).toBe("complete");
			expect(healthy).toEqual(baseline);
			expect(failedCustom).toEqual(baseline);
			expect(failedFs).toEqual(baseline);
			expect(failingCustom.failures()).toBe(1);
			expect(failingFs.failures()).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
