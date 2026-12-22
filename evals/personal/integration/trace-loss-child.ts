import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { SQL } from "bun";
import { createWorker, type Host, runBranch } from "../../../apps/worker";
import { call, messages, scripted, wait } from "../../../apps/worker/handoff";
import { Goals } from "../../../packages/commitments/goals";
import { pin } from "../../../packages/commitments/goals/authority";
import { Delivery } from "../../../packages/delivery";
import {
	createAuth,
	createIdentity,
	type Execution,
} from "../../../packages/identity";
import {
	createLocalTraceSink,
	type LocalTraceSink,
} from "../../../packages/observability";
import type { Context, Decision, EveTool } from "../../../packages/runtime";
import { createWorkspace } from "../../../packages/workspace";
import { fixtureForArm } from "./trace-loss-fixtures";
import type {
	ChildPhase,
	LeaseSnapshot,
	ProcessReceipt,
	TraceLossArm,
	TraceLossFault,
	TraceLossMode,
} from "./trace-loss-types";

interface ChildInput {
	readonly database: string;
	readonly arm: TraceLossArm;
	readonly phase: ChildPhase;
	readonly traceMode: TraceLossMode;
	readonly tracePath: string | null;
	readonly faultMode: TraceLossFault;
	readonly proofAvailable: boolean;
	readonly root: Execution;
	readonly peer: Execution | null;
	readonly branch: string | null;
	readonly baseArtifactVersion: string;
	readonly staleLease: LeaseSnapshot | null;
}

const CRASH_EXIT_CODE = 86;

function emitReceipt(receipt: ProcessReceipt) {
	process.stdout.write(`${JSON.stringify(receipt)}\n`);
}

function makeTraceSink(
	traceMode: TraceLossMode,
	tracePath: string | null,
): LocalTraceSink | undefined {
	if (traceMode === "absent") return undefined;
	assert(tracePath, "Trace path required for normal or failing trace mode");
	return createLocalTraceSink({
		enabled: true,
		sink: { kind: "fs", dir: tracePath },
	});
}

async function recordAttempt(
	db: SQL,
	phase: ChildPhase,
	kind: "model" | "revision" | "delivery" | "lookup",
	operationId: string,
	executionId: string,
	fence: string,
	detail: Record<string, unknown> = {},
) {
	await db`
		insert into trace_loss_attempt(phase,kind,operation_id,execution_id,fence,detail)
		values(${phase},${kind},${operationId},${executionId},${fence},${detail})`;
}

async function runChild(input: ChildInput): Promise<void> {
	const socket = process.env.MIRLA_TEST_SOCKET;
	assert(
		socket && /^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(socket),
		"Disposable local socket required",
	);
	assert(
		/^trace_loss_[a-f0-9]{32}$/.test(input.database),
		"Disposable trace_loss database required",
	);

	const fixture = fixtureForArm(input.arm);
	const db = new SQL({
		path: socket,
		database: input.database,
		username: "synthetic",
		port: 5432,
		max: 3,
	});
	const { Pool } = createRequire(
		import.meta.resolve("../../../packages/identity/index.ts"),
	)("pg") as {
		Pool: new (
			config: Record<string, unknown>,
		) => Parameters<typeof createIdentity>[0];
	};
	const pool =
		input.phase === "send"
			? new Pool({
					host: socket,
					database: input.database,
					user: "synthetic",
					port: 5432,
					max: 2,
				})
			: null;

	const sink = makeTraceSink(input.traceMode, input.tracePath);
	const signal = new AbortController().signal;
	const delivery = new Delivery(db);
	const goals = new Goals(db);

	let activeFence: string | null = null;
	let senderLease: LeaseSnapshot | null = null;
	let staleLeaseRejected = false;
	const lookups: string[] = [];
	const rejectLookup =
		(actor: Execution, fence: string) =>
		async (id: string): Promise<never> => {
			lookups.push(id);
			await recordAttempt(
				db,
				input.phase,
				"lookup",
				id,
				actor.executionId,
				fence,
			);
			throw Error(`Unexpected lookup during ${input.phase}`);
		};
	let faultInjected = false;

	const baseIdentity = {
		async recheck(scope: Execution) {
			const pinned = await db.begin((tx) => pin(tx, scope, true));
			return {
				...pinned,
				work: true,
				paused: false,
				state: "active" as const,
				role: "owner" as const,
				expiresAt: pinned.mandateExpiresAt,
			};
		},
	};

	const workspace = pool
		? createWorkspace(
				pool,
				createIdentity(
					pool,
					createAuth(
						pool,
						"http://localhost:3000",
						crypto.randomUUID() + crypto.randomUUID(),
					),
					{ message: async () => null, link: async () => null },
				),
				async ({ content }) => (content.length > 0 ? ["nonempty"] : null),
			)
		: null;

	try {
		if (input.phase === "delegate") {
			assert(input.peer, "Peer execution required for team delegation");
			const peerId = input.peer.agentId;
			assert(peerId, "Peer agentId required");
			let currentFence = "";
			const baseModel = scripted((c: Context): Decision => {
				if (!c.evidence.length) {
					return call("agents.delegate", {
						recipient: peerId,
						requestId: "verify-itinerary",
						inputs: c.assignment.inputs,
						outcome: fixture.peerOutcome ?? "Verify synthetic itinerary",
						stop: fixture.peerStop ?? "Confirm once",
						share: fixture.peerShare,
					});
				}
				return wait;
			});
			const host: Host = {
				db,
				clock: () => new Date(),
				key: () => new Uint8Array(32),
				targets: [input.peer],
				leaseMs: 60000,
				observability: sink,
				start(turn) {
					activeFence = turn.claim.lease.fence;
					currentFence = turn.claim.lease.fence;
					return {
						profile: baseModel.profile,
						identity: baseIdentity,
						policy: async () => "allow",
						lookup: rejectLookup(input.root, currentFence),
						tools: new Map(),
						delivery: {
							maximum: 1,
							async run() {
								throw Error("Delegate phase must not deliver");
							},
						},
						model: {
							...baseModel,
							async *stream(c, d) {
								await recordAttempt(
									db,
									"delegate",
									"model",
									d.id,
									input.root.executionId,
									currentFence,
								);
								return yield* baseModel.stream(c, d);
							},
						},
					};
				},
			};
			const result = await createWorker(host, input.root).dispatch(
				signal,
				"request",
			);
			const [delegation] =
				await db`select branch from agent_event where cause is null order by sequence asc limit 1`;
			emitReceipt({
				phase: "delegate",
				pid: process.pid,
				exitCode: 0,
				status: result.status,
				fence: activeFence,
				senderLease: null,
				branch: delegation?.branch ?? null,
				staleLeaseRejected: false,
				lookups,
				sinkFailures: sink?.failures() ?? 0,
				faultInjected: false,
				error: null,
			});
			return;
		}

		if (input.phase === "peer") {
			assert(input.peer && input.branch, "Peer and branch required");
			const peerExec = input.peer;
			let currentFence = "";
			const baseModel = scripted((c: Context): Decision => {
				const inboxMessages = messages(c);
				assert(
					Array.isArray(inboxMessages) && inboxMessages.length > 0,
					"Missing delegation message for peer",
				);
				return call("agents.message", {
					kind: "work.completed",
					cause: inboxMessages[0].id,
					requestId: "peer-verified",
					resource: "report",
					version: c.assignment.inputs.report,
				});
			});
			const host: Host = {
				db,
				clock: () => new Date(),
				key: () => new Uint8Array(32),
				leaseMs: 60000,
				observability: sink,
				start(turn) {
					activeFence = turn.claim.lease.fence;
					currentFence = turn.claim.lease.fence;
					return {
						profile: baseModel.profile,
						identity: baseIdentity,
						policy: async () => "allow",
						lookup: rejectLookup(peerExec, currentFence),
						tools: new Map(),
						delivery: {
							maximum: 1,
							async run() {
								throw Error("Peer phase must not deliver");
							},
						},
						model: {
							...baseModel,
							async *stream(c, d) {
								await recordAttempt(
									db,
									"peer",
									"model",
									d.id,
									peerExec.executionId,
									currentFence,
								);
								return yield* baseModel.stream(c, d);
							},
						},
					};
				},
			};
			const status = await runBranch(host, peerExec, input.branch, 1, signal);
			emitReceipt({
				phase: "peer",
				pid: process.pid,
				exitCode: 0,
				status,
				fence: activeFence,
				senderLease: null,
				branch: input.branch,
				staleLeaseRejected: false,
				lookups,
				sinkFailures: sink?.failures() ?? 0,
				faultInjected: false,
				error: null,
			});
			return;
		}

		if (input.phase === "send") {
			assert(workspace, "Workspace required for send phase");
			let currentFence = "";
			let savedResultId: string | null = null;
			let toolError: string | null = null;
			const baseModel = scripted((c: Context): Decision => {
				if (input.arm === "team" && c.evidence.length === 1) {
					const inboxMessages = messages(c);
					assert(
						Array.isArray(inboxMessages) &&
							inboxMessages.some(
								(m: { kind?: string }) => m.kind === "work.completed",
							),
						"Expected completed peer handoff before revision",
					);
				}
				const hasRevision = c.evidence.some((entry) => {
					try {
						const parsed = JSON.parse(entry) as { revisionId?: string };
						return typeof parsed.revisionId === "string";
					} catch {
						return false;
					}
				});
				if (!hasRevision) {
					return call("workspace.revise", {
						revisedText: fixture.revisedText,
						summary: fixture.summary,
					});
				}
				return { kind: "answer", text: fixture.revisedText };
			});

			const host: Host = {
				db,
				clock: () => new Date(),
				key: () => new Uint8Array(32),
				targets: input.peer ? [input.peer] : undefined,
				leaseMs: 60000,
				observability: sink,
				start(turn) {
					const { lease, assignment } = turn.claim;
					activeFence = lease.fence;
					currentFence = lease.fence;
					senderLease = {
						task: lease.task,
						revision: lease.revision,
						fence: lease.fence,
					};

					const reviseTool: EveTool = {
						maximum: 1,
						async run(rawInput, d) {
							try {
								await d.guard();
								await recordAttempt(
									db,
									"send",
									"revision",
									d.id,
									input.root.executionId,
									lease.fence,
								);
								const parsed = JSON.parse(rawInput) as {
									revisedText: string;
									summary: string;
								};
								const projectId = assignment.inputs.projectId;
								const baseRevisionId = assignment.inputs.baseRevisionId;
								const filePath = assignment.inputs.filePath;
								const staged = await workspace.stage(input.root, {
									projectId,
									baseId: baseRevisionId,
									path: filePath,
									content: Buffer.from(parsed.revisedText, "utf8"),
									provenance: {
										inputs: [baseRevisionId],
										procedure: "synthetic-trace-loss-revision",
										assumptions: [],
										limitations: [parsed.summary],
									},
								});
								const published = await workspace.publish(
									input.root,
									staged.revisionId,
								);
								assert.equal(published, "published");
								const artifactVersion = await goals.publish(
									input.root,
									lease,
									"report",
									input.baseArtifactVersion,
									parsed.revisedText,
								);
								assert(
									artifactVersion,
									"Expected published commitment artifact",
								);
								await db`
									update delivery_policy
									set evidence=${staged.revisionId}, allowed=true
									where goal=(select goal from commitment_task where id=${lease.task})`;
								const review = await delivery.review(input.root);
								const resultId = await delivery.save(
									input.root,
									lease,
									review.revision,
									parsed.revisedText,
									{
										work: false,
										notify: true,
										changed: fixture.changed,
										whyNow: fixture.whyNow,
										nextDecision: fixture.nextDecision,
										reason: fixture.reason,
									},
								);
								savedResultId = resultId;
								return {
									actual: 1,
									evidence: JSON.stringify({
										revisionId: staged.revisionId,
										digest: staged.digest,
										resultId,
										artifactVersion,
									}),
									artifact: staged.revisionId,
								};
							} catch (error) {
								toolError = "Revision failed";
								throw error;
							}
						},
					};

					return {
						profile: baseModel.profile,
						identity: baseIdentity,
						policy: async () => "allow",
						lookup: rejectLookup(input.root, currentFence),
						tools: new Map<string, () => EveTool>([
							["workspace.revise", () => reviseTool],
						]),
						model: {
							...baseModel,
							async *stream(c, d) {
								await recordAttempt(
									db,
									"send",
									"model",
									d.id,
									input.root.executionId,
									currentFence,
								);
								return yield* baseModel.stream(c, d);
							},
						},
						delivery: {
							maximum: 1,
							async run(text, d) {
								await recordAttempt(
									db,
									"send",
									"delivery",
									d.id,
									input.root.executionId,
									lease.fence,
									{ faultMode: input.faultMode },
								);
								let resultId = savedResultId;
								if (!resultId) {
									const [row] = await db`
										select id from delivery_result
										where fence=${lease.fence} and goal_revision=${lease.revision}
										order by saved_at desc limit 1`;
									resultId = row?.id ?? null;
								}
								assert(resultId, "Saved delivery_result required before send");

								const simulate =
									input.faultMode === "delivery-lose-response"
										? "lose-response"
										: "accept";
								const tool = delivery.tool(
									input.root,
									lease,
									resultId,
									simulate,
								);

								if (input.faultMode === "delivery-lose-response") {
									faultInjected = true;
									return await tool.run(text, d);
								}

								const outcome = await tool.run(text, d);

								if (input.faultMode === "worker-exit-after-commit") {
									// The local delivery receipt committed in PostgreSQL. Terminate
									// abruptly before returning acknowledgement to packages/runtime.
									emitReceipt({
										phase: "send",
										pid: process.pid,
										exitCode: CRASH_EXIT_CODE,
										status: "crashed",
										fence: activeFence,
										senderLease,
										branch: null,
										staleLeaseRejected: false,
										lookups,
										sinkFailures: sink?.failures() ?? 0,
										faultInjected: true,
										error: "Abrupt worker exit after local delivery commit",
									});
									process.exit(CRASH_EXIT_CODE);
								}

								// billing-settle-fault: delivery committed and returns normally;
								// the armed PostgreSQL trigger must reject settlement before we report a fault.
								return outcome;
							},
						},
					};
				},
			};

			try {
				const result = await createWorker(host, input.root).dispatch(
					signal,
					input.arm === "solo" ? "request" : "wake",
				);
				emitReceipt({
					phase: "send",
					pid: process.pid,
					exitCode: 0,
					status: result.status,
					fence: activeFence,
					senderLease,
					branch: null,
					staleLeaseRejected: false,
					lookups,
					sinkFailures: sink?.failures() ?? 0,
					faultInjected,
					error: toolError,
				});
			} catch (error) {
				if (
					input.faultMode === "billing-settle-fault" &&
					error instanceof Error &&
					error.message.includes("Injected billing settlement fault")
				) {
					emitReceipt({
						phase: "send",
						pid: process.pid,
						exitCode: 0,
						status: "error",
						fence: activeFence,
						senderLease,
						branch: null,
						staleLeaseRejected: false,
						lookups,
						sinkFailures: sink?.failures() ?? 0,
						faultInjected: true,
						error: "Injected billing settlement fault",
					});
					return;
				}
				throw error;
			}
			return;
		}

		if (input.phase === "recover") {
			let currentFence = "";
			const host: Host = {
				db,
				clock: () => new Date(),
				key: () => new Uint8Array(32),
				targets: input.peer ? [input.peer] : undefined,
				leaseMs: 60000,
				observability: sink,
				start(turn) {
					const { lease } = turn.claim;
					activeFence = lease.fence;
					currentFence = lease.fence;
					return {
						profile: "synthetic",
						identity: baseIdentity,
						policy: async () => "allow",
						tools: new Map<string, () => EveTool>([
							[
								"workspace.revise",
								() => ({
									maximum: 1,
									async run(_raw, d) {
										await recordAttempt(
											db,
											"recover",
											"revision",
											d.id,
											input.root.executionId,
											currentFence,
										);
										throw Error("Unexpected revision during recovery");
									},
								}),
							],
						]),
						model: {
							profile: "synthetic",
							levels: new Map([["default", 1]]),
							async *stream(_c, d) {
								await recordAttempt(
									db,
									"recover",
									"model",
									d.id,
									input.root.executionId,
									currentFence,
								);
								yield "";
								throw Error("Unexpected inference during recovery");
							},
						},
						delivery: {
							maximum: 1,
							async run(_text, d) {
								await recordAttempt(
									db,
									"recover",
									"delivery",
									d.id,
									input.root.executionId,
									currentFence,
								);
								throw Error("Unexpected delivery during recovery");
							},
						},
						async lookup(id) {
							lookups.push(id);
							await recordAttempt(
								db,
								"recover",
								"lookup",
								id,
								input.root.executionId,
								currentFence,
								{ proofAvailable: input.proofAvailable },
							);
							if (input.staleLease) {
								assert.notEqual(
									lease.fence,
									input.staleLease.fence,
									"Recovery must claim a fresh lease fence",
								);
								await assert.rejects(
									goals.publish(
										input.root,
										input.staleLease,
										"report",
										input.baseArtifactVersion,
										"stale-write",
									),
									/Stale lease/,
								);
								staleLeaseRejected = true;
							}
							if (!input.proofAvailable) return null;
							return await delivery.lookup(id);
						},
					};
				},
			};

			const result = await createWorker(host, input.root).dispatch(signal);
			emitReceipt({
				phase: "recover",
				pid: process.pid,
				exitCode: 0,
				status: result.status,
				fence: activeFence,
				senderLease: null,
				branch: null,
				staleLeaseRejected,
				lookups,
				sinkFailures: sink?.failures() ?? 0,
				faultInjected: false,
				error: null,
			});
			return;
		}

		if (input.phase === "idle") {
			let currentFence = "";
			const host: Host = {
				db,
				clock: () => new Date(),
				key: () => new Uint8Array(32),
				targets: input.peer ? [input.peer] : undefined,
				leaseMs: 60000,
				observability: sink,
				start(turn) {
					activeFence = turn.claim.lease.fence;
					currentFence = turn.claim.lease.fence;
					return {
						profile: "synthetic",
						identity: baseIdentity,
						policy: async () => "allow",
						tools: new Map(),
						model: {
							profile: "synthetic",
							levels: new Map([["default", 1]]),
							async *stream(_c, d) {
								await recordAttempt(
									db,
									"idle",
									"model",
									d.id,
									input.root.executionId,
									currentFence,
								);
								yield "";
								throw Error("Unexpected inference during idle replay");
							},
						},
						delivery: {
							maximum: 1,
							async run(_text, d) {
								await recordAttempt(
									db,
									"idle",
									"delivery",
									d.id,
									input.root.executionId,
									currentFence,
								);
								throw Error("Unexpected delivery during idle replay");
							},
						},
						lookup: rejectLookup(input.root, currentFence),
					};
				},
			};

			const result = await createWorker(host, input.root).dispatch(signal);
			emitReceipt({
				phase: "idle",
				pid: process.pid,
				exitCode: 0,
				status: result.status,
				fence: activeFence,
				senderLease: null,
				branch: null,
				staleLeaseRejected: false,
				lookups,
				sinkFailures: sink?.failures() ?? 0,
				faultInjected: false,
				error: null,
			});
		}
	} finally {
		await pool?.end();
		await db.close();
	}
}

if (import.meta.main) {
	const raw = await Bun.stdin.text();
	assert(raw, "Missing trace-loss child payload");
	const input = JSON.parse(raw) as ChildInput;
	await runChild(input);
}
