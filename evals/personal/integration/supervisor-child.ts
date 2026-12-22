// Disposable local child entry point for supervisor A3/A7/A31/A38 integration tests.
// Reuses createAgent, createWorker, Delivery, and pickupDecision without modifying shared files.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import { createWorker, type Host } from "../../../apps/worker";
import type {
	ChildWireRequest,
	ChildWireResponse,
} from "../../../apps/worker/supervisor-process";
import { Billing } from "../../../packages/billing";
import type { Change } from "../../../packages/commitments/events";
import { Delivery } from "../../../packages/delivery";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import type { Decision } from "../../../packages/runtime";
import { pickupDecision } from "./agent-owner";
import { decodeDecision, MissingDecision } from "./initiative-decision";
import {
	applyReview,
	hasReviewCommitTime,
	matchesReviewSnapshot,
	type ReviewUpdate,
	validReview,
} from "./review-event";

export type DiscoveryChildConfig = {
	mode: "discovery";
	mandateId: string;
	database: string;
	direct: Execution;
	source: Execution;
	hex: string;
	outreach: boolean;
	attempt: number;
	reviewDeadline?: number;
	experiment?: {
		reviewEvent?: {
			key: string;
			update: ReviewUpdate;
			next?: ReviewUpdate;
			expire: boolean;
			duringFresh?: "cancel" | "revoked";
		};
		reviewChanges?: readonly (number | null)[];
		plannerModule?: string;
		fault?: "cancel" | "revoked" | "unavailable";
	};
	crash?: "after-intake" | "during-decide";
};

export type AssignedChildConfig = {
	mode: "assigned";
	mandateId: string;
	database: string;
	direct: Execution;
	source: Execution | null;
	hex: string;
	attempt: number;
	leaseMs: number;
	behavior:
		| "watch-timer-and-deliver"
		| "deliver-once"
		| "crash-after-intake"
		| "crash-during-delivery"
		| "crash-during-uncertain"
		| "unavailable-then-recover"
		| "always-unavailable"
		| "busy-until-released"
		| "cancel-hang";
	timerDelayMs?: number;
	unavailableUntilAttempt?: number;
	replyBinding?: boolean;
};

export type SupervisorChildConfig = DiscoveryChildConfig | AssignedChildConfig;

function reply(payload: ChildWireResponse) {
	process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function classifyError(error: unknown): ChildWireResponse {
	if (error instanceof ExecutionDenied) return { ok: false, error: "denied" };
	if (error instanceof Error && error.name === "ProviderUnavailableError")
		return { ok: false, error: "unavailable" };
	return { ok: false, error: "error" };
}

class LocalProviderUnavailable extends Error {
	constructor(message = "Synthetic provider unavailable") {
		super(message);
		this.name = "ProviderUnavailableError";
	}
}

function createDiscoverySession(db: SQL, config: DiscoveryChildConfig) {
	let seen: { minutes: number; version: number } | undefined;
	const key = Buffer.from(config.hex, "hex");
	const agent = createAgent(
		{
			db,
			clock: () => new Date(),
			key: () => key,
			leaseMs: 5_000,
			start() {
				throw Error("Unexpected task");
			},
			discovery: {
				maximum: 1,
				outreach: config.outreach,
				async ownerDecision(tx, input) {
					if (
						config.experiment?.reviewChanges ||
						config.experiment?.reviewEvent
					) {
						const [current] =
							await tx`select minutes,version from outreach_review where person=${config.source.personId} for share`;
						// Fence stale evidence without imposing an urgency threshold on Delivery.
						const left = JSON.parse(input.body).minutesLeft;
						if (config.experiment.reviewEvent) {
							const [active] =
								await tx`select * from outreach_review where person=${config.source.personId} and expires>clock_timestamp() and minutes is not null for share`;
							if (!active) return null;
							if (active.version === 1) {
								if (input.revision !== active.base) return null;
							} else if (
								!validReview(
									config.source,
									config.experiment.reviewEvent.key,
									active,
								) ||
								!matchesReviewSnapshot(input.body, active)
							)
								return null;
						}
						if (
							!seen ||
							!current ||
							current.version !== seen.version ||
							current.minutes !== seen.minutes ||
							!Number.isSafeInteger(left) ||
							left <= 0
						)
							return null;
					}
					const question = await pickupDecision(config.source.personId)(
						tx,
						input,
					);
					if (
						config.reviewDeadline !== undefined &&
						!hasReviewCommitTime(config.reviewDeadline, Date.now())
					)
						return null;
					return question;
				},
				async read(id) {
					const [row] =
						await db`select body from snapshot where revision=${id}`;
					return row?.body ?? null;
				},
				async decide(input, _signal, request) {
					await db`insert into supervisor_inference_log(mandate_id,kind,operation_id,pid)
						values(${config.mandateId},'discovery',${request.operationId},${process.pid})`;
					if (config.crash === "during-decide" && config.attempt === 1) {
						await db.close();
						process.exit(82);
					}
					if (config.experiment) {
						const { plannerModule, fault } = config.experiment;
						const facts = {
							...JSON.parse(input.body),
							notifyAllowed: input.notifyAllowed === true,
						};
						const changes = config.experiment.reviewEvent
							? []
							: config.experiment.reviewChanges;
						const reviewEvent = config.experiment.reviewEvent;
						if (reviewEvent) delete facts.reviewSignature;
						if (changes) {
							[seen] = await db<
								{ minutes: number; version: number }[]
							>`select minutes,version from outreach_review where person=${config.source.personId}`;
							facts.reviewIn = seen?.minutes ?? null;
							await db`update supervisor_inference_log set seen=${facts.reviewIn},seen_version=${seen?.version ?? null},allowed=${facts.notifyAllowed} where operation_id=${request.operationId}`;
						}
						if (fault === "unavailable")
							throw Error("Synthetic unavailable inference");
						// Pin the input, then change the owner row before consuming the answer.
						const plan = async () => {
							return decodeDecision(
								plannerModule
									? await (await import(plannerModule)).decide(facts)
									: facts.current === "Closed" &&
											facts.choices.length > 1 &&
											facts.minutesLeft !== null &&
											facts.reviewIn !== null &&
											facts.minutesLeft <= facts.reviewIn &&
											facts.notifyAllowed
										? { note: null, ask: facts.choices, notify: true }
										: changes && facts.minutesLeft !== null
											? { note: `Hold expires in ${facts.minutesLeft} min` }
											: { note: "Review the changed pickup privately." },
							);
						};
						const changeReview = async () => {
							if (reviewEvent) {
								if (seen?.version === 1) {
									await applyReview(
										db,
										config.source,
										reviewEvent.key,
										reviewEvent.update,
										input.body,
									);
								} else if (seen?.version === 2 && reviewEvent.next) {
									if (!matchesReviewSnapshot(input.body, reviewEvent.update))
										throw Error("Unverified prior pickup");
									const { reviewSignature: _, ...facts } = JSON.parse(
										input.body,
									);
									if (
										!(await applyReview(
											db,
											config.source,
											reviewEvent.key,
											reviewEvent.next,
											JSON.stringify(facts),
										))
									)
										throw Error("Review sequence interrupted");
								} else if (reviewEvent.expire) {
									await db`update outreach_review set expires=clock_timestamp() where person=${config.source.personId} and version=${seen?.version ?? null}`;
								}
								return;
							}
							if (changes) {
								for (const minutes of changes) {
									if (minutes === null)
										await db`delete from outreach_review where person=${config.source.personId}`;
									else
										await db`update outreach_review set minutes=${minutes},version=version+1 where person=${config.source.personId}`;
								}
							}
						};
						const [planned, changed] = await Promise.allSettled([
							plan(),
							changeReview(),
						]);
						if (changed.status === "rejected") throw changed.reason;
						if (planned.status === "rejected") throw planned.reason;
						const decision = planned.value;
						const proposal =
							decision instanceof MissingDecision
								? decision.reason
								: decision.notify
									? "ask"
									: decision.note === null
										? "silent"
										: "note";
						await db`update supervisor_inference_log set proposal=${proposal} where operation_id=${request.operationId}`;
						if (decision instanceof MissingDecision) {
							if (decision.actual === null) throw Error("Missing decision");
							return { note: "", actual: decision.actual };
						}
						if (changes) {
							await db`update supervisor_inference_log set answer=${JSON.stringify(decision)}::text::jsonb where operation_id=${request.operationId}`;
						}
						// Simulate a change in authority after planning, before the worker commits.
						const effectFault =
							seen?.version === (reviewEvent?.next ? 3 : 2) && reviewEvent
								? reviewEvent.duringFresh
								: fault;
						if (effectFault === "cancel")
							await new Billing(db).cancel(config.source);
						if (effectFault === "revoked")
							await db`update identity_goal set notify=false where person_id=${config.source.personId} and workspace_id=${config.source.workspaceId} and goal_id=${config.source.goalId}`;
						return { ...decision, actual: 1 };
					}
					const parsed = JSON.parse(input.body) as {
						current: string;
						choices?: string[];
					};
					const proposal =
						parsed.current === "Closed"
							? {
									note: null,
									ask: parsed.choices ?? ["East", "West"],
									notify: true as const,
								}
							: { note: null };
					return { ...proposal, actual: 1 };
				},
			},
		},
		config.direct,
		{
			file: {
				async export() {
					throw Error("Unexpected export");
				},
			},
		},
		config.source,
	);

	return {
		async receive(change: Change, signature: Uint8Array) {
			const accepted = await agent.receive(change, signature);
			if (
				config.crash === "after-intake" &&
				(!config.experiment?.reviewEvent ||
					change.version === (config.experiment.reviewEvent.next ? 4 : 3)) &&
				config.attempt === 1 &&
				accepted.wakes.length > 0
			) {
				await db.close();
				process.exit(81);
			}
			return accepted;
		},
		dispatch: (signal: AbortSignal, mode: "request" | "wake" | "defer") =>
			agent.dispatch(signal, mode),
		next: () => agent.next(),
		async recovery() {
			return null;
		},
	};
}

function createAssignedSession(db: SQL, config: AssignedChildConfig) {
	const key = Buffer.from(config.hex, "hex");
	const delivery = new Delivery(db);
	let localModelTurns = 0;
	let dispatchAttempts = 0;

	const host: Host = {
		db,
		clock: () => new Date(),
		key: () => key,
		leaseMs: config.leaseMs,
		start(turn) {
			const { lease } = turn.claim;
			return {
				profile: "synthetic",
				identity: {
					async recheck(scope) {
						const [row] = await db`
							select role,state,paused,work,notify,initiative,expires_at as "expiresAt"
							from identity_authority
							where person_id=${scope.personId} and workspace_id=${scope.workspaceId} and goal_id=${scope.goalId}`;
						if (!row) return null;
						if (scope.sourceId !== null) {
							const [src] = await db`
								select 1 from identity_source
								where person_id=${scope.personId} and workspace_id=${scope.workspaceId}
								and goal_id=${scope.goalId} and source_id=${scope.sourceId} and active`;
							if (!src) return null;
						}
						return row;
					},
				},
				policy: async () => "allow",
				lookup: async (operationId) => {
					if (config.behavior === "crash-during-uncertain") return null;
					return delivery.lookup(operationId);
				},
				tools: new Map(),
				model: {
					profile: "synthetic",
					levels: new Map([["default", 1]]),
					async *stream(context, dispatch) {
						yield "";
						localModelTurns++;
						// Exercise a turn longer than the old 350 ms lease before the delivery crash.
						if (config.behavior === "crash-during-delivery")
							await Bun.sleep(420);
						await db`insert into supervisor_inference_log(mandate_id,kind,operation_id,pid)
							values(${config.mandateId},'model',${dispatch.id},${process.pid})`;

						if (
							config.behavior === "crash-during-uncertain" &&
							config.attempt === 1
						) {
							await db.close();
							process.exit(82);
						}

						if (config.behavior === "cancel-hang") {
							await db`insert into supervisor_marker(mandate_id,marker,pid)
								values(${config.mandateId},'busy',${process.pid})
								on conflict(mandate_id,marker) do update set pid=excluded.pid`;
							await new Promise<never>((_, reject) => {
								dispatch.signal.addEventListener("abort", () =>
									reject(dispatch.signal.reason ?? Error("Aborted")),
								);
							});
						}

						if (config.behavior === "busy-until-released") {
							await db`insert into supervisor_marker(mandate_id,marker,pid)
								values(${config.mandateId},'busy',${process.pid})
								on conflict(mandate_id,marker) do update set pid=excluded.pid`;
							// Poll lightweight local release flag in disposable DB only while busy.
							while (!dispatch.signal.aborted) {
								const [released] = await db`
									select 1 from supervisor_marker
									where mandate_id=${config.mandateId} and marker='release'`;
								if (released) break;
								await Bun.sleep(20);
							}
							dispatch.signal.throwIfAborted();
							const decision: Decision = {
								kind: "answer",
								text: `Completed ${config.mandateId}`,
							};
							return { decision, actual: 1 };
						}

						if (config.behavior === "watch-timer-and-deliver") {
							const [existing] = await db`
								select count(*)::int as n from personal_commitment
								where person_id=${config.direct.personId} and workspace_id=${config.direct.workspaceId}
								and goal_id=${config.direct.goalId} and booking='watch-a3'`;
							if (existing.n === 0) {
								const dueAt = new Date(
									Date.now() + (config.timerDelayMs ?? 180),
								).toISOString();
								const decision: Decision = {
									kind: "call",
									name: "watch_resource",
									input: JSON.stringify({
										action: "create",
										key: "watch-a3",
										resource: "itinerary",
										cursor: 0,
										reason: "Watch itinerary",
										at: dueAt,
										expiresAt: new Date(Date.now() + 300_000).toISOString(),
									}),
								};
								return { decision, actual: 1 };
							}
							const [changed] = await db`
								select count(*)::int as n from personal_change
								where person_id=${config.direct.personId} and workspace_id=${config.direct.workspaceId}
								and goal_id=${config.direct.goalId}`;
							if (changed.n === 0) {
								return {
									decision: { kind: "yield", question: "Await signed change" },
									actual: 1,
								};
							}
							return {
								decision: {
									kind: "answer",
									text: `Updated itinerary (${context.events.length} events, turn ${localModelTurns})`,
								},
								actual: 1,
							};
						}

						return {
							decision: {
								kind: "answer",
								text: `Delivered ${config.mandateId}`,
							},
							actual: 1,
						};
					},
				},
				delivery: {
					maximum: 1,
					async run(text, dispatch) {
						await dispatch.guard();
						if (config.replyBinding) {
							await db`update delivery_policy set reply_execution=${config.direct.executionId},reply_fence=${lease.fence}
								where goal=(select goal from commitment_task where id=${lease.task})`;
						}
						const review = await delivery.review(config.direct);
						const saved = await delivery.save(
							config.direct,
							lease,
							review.revision,
							text,
							{
								work: false,
								notify: true,
								reason: "Local synthetic update",
								changed: review.evidence,
								whyNow: "Committed update ready",
								nextDecision: "Review synthetic artifact",
							},
						);
						const lose =
							config.behavior === "crash-during-delivery" &&
							config.attempt === 1;
						const tool = delivery.tool(
							config.direct,
							lease,
							saved,
							lose ? "lose-response" : "accept",
						);
						if (!lose) return tool.run(text, dispatch);
						await assert.rejects(
							tool.run(text, dispatch),
							/^Error: Unknown delivery outcome$/,
						);
						// Destination accepted the delivery, then child dies before runtime checkpoints.
						await db.close();
						process.exit(82);
					},
				},
			};
		},
	};

	const worker = createWorker(host, config.direct, config.source);
	return {
		async receive(change: Change, signature: Uint8Array) {
			const accepted = await worker.receive(change, signature);
			if (
				(config.behavior === "crash-after-intake" ||
					config.behavior === "watch-timer-and-deliver") &&
				config.attempt === 1 &&
				accepted.wakes.length > 0
			) {
				await db.close();
				process.exit(81);
			}
			return accepted;
		},
		async dispatch(signal: AbortSignal, mode: "request" | "wake" | "defer") {
			if (
				mode === "request" &&
				(config.behavior === "always-unavailable" ||
					config.behavior === "unavailable-then-recover")
			) {
				dispatchAttempts++;
				if (
					config.behavior === "always-unavailable" ||
					dispatchAttempts <= (config.unavailableUntilAttempt ?? 2)
				) {
					throw new LocalProviderUnavailable(
						`Provider unavailable on dispatch ${dispatchAttempts}`,
					);
				}
			}
			return worker.dispatch(signal, mode);
		},
		next: () => worker.next(),
		async recovery() {
			const [row] = await db`
				select t.lease_end as "leaseEnd"
				from commitment_task t join commitment_goal g on g.id=t.goal
				where g.person_id=${config.direct.personId} and g.workspace_id=${config.direct.workspaceId}
				and g.goal_id=${config.direct.goalId} and g.status='active' and t.parent is null
				and t.lease_end is not null`;
			return row?.leaseEnd ? new Date(row.leaseEnd).toISOString() : null;
		},
	};
}

async function main() {
	const path = process.env.MIRLA_TEST_SOCKET;
	const config = JSON.parse(
		process.env.SUPERVISOR_CHILD_CONFIG ?? "{}",
	) as SupervisorChildConfig;
	assert(
		path &&
			/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(path) &&
			/^(?:sup|pickup)_[a-f0-9]{32}$/.test(config.database),
		"Disposable local database required",
	);
	const db = new SQL({
		path,
		database: config.database,
		username: "synthetic",
		port: 5432,
	});
	const session =
		config.mode === "discovery"
			? createDiscoverySession(db, config)
			: createAssignedSession(db, config);

	const shutdown = new AbortController();
	const lines = createInterface({ input: process.stdin });
	const onSignal = () => {
		shutdown.abort(Error("Terminated"));
		lines.close();
	};
	process.on("SIGTERM", onSignal);
	process.on("SIGINT", onSignal);

	try {
		process.stdout.write(
			`${JSON.stringify({ ready: true, pid: process.pid })}\n`,
		);

		try {
			for await (const line of lines) {
				if (shutdown.signal.aborted) break;
				if (!line.trim()) continue;
				const request = JSON.parse(line) as ChildWireRequest;
				if (request.op === "shutdown") {
					reply({ ok: true, result: "stopped" });
					break;
				}
				try {
					if (request.op === "receive") {
						const change: Change = {
							...request.change,
							occurredAt: new Date(request.change.occurredAt),
						};
						const sig = Buffer.from(request.signature, "base64");
						const result = await session.receive(change, sig);
						reply({ ok: true, result });
					} else if (request.op === "dispatch") {
						// Shutdown grace must not give a late review permission to notify.
						const remaining =
							config.mode === "discovery" && config.reviewDeadline !== undefined
								? config.reviewDeadline - Date.now()
								: 10_000;
						const signal = AbortSignal.any([
							shutdown.signal,
							remaining <= 0
								? AbortSignal.abort()
								: AbortSignal.timeout(Math.min(10_000, remaining)),
						]);
						const result = await session.dispatch(signal, request.mode);
						reply({ ok: true, result });
					} else if (request.op === "next") {
						const items = await session.next();
						reply({
							ok: true,
							result: items.map((item) => ({
								id: item.id,
								at: item.at ? item.at.toISOString() : null,
								expiresAt: item.expiresAt.toISOString(),
							})),
						});
					} else if (request.op === "recovery") {
						reply({ ok: true, result: await session.recovery() });
					}
				} catch (error) {
					reply(classifyError(error));
				}
			}
		} finally {
			lines.close();
		}
	} finally {
		process.off("SIGTERM", onSignal);
		process.off("SIGINT", onSignal);
		await db.close();
	}
}

if (import.meta.main) await main();
