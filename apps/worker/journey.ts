// Offline synthetic team journey for PA-26–28 (A45/A46).
// Uses syntheticTeam, the actual worker runtime, local Delivery receipts, and
// disposable local PostgreSQL only. Never performs outbound transport or
// scripts terminal model choices.
import type { SQL } from "bun";
import { operations } from "../../packages/agents/handoffs";
import { Billing } from "../../packages/billing";
import { Goals } from "../../packages/commitments/goals";
import { pin } from "../../packages/commitments/goals/authority";
import { Delivery, type Judgment } from "../../packages/delivery";
import { type Execution, ExecutionDenied } from "../../packages/identity";
import type { Decision, EveModel, Turn } from "../../packages/runtime";
import { syntheticTeam } from "./handoff";
import { createWorker, type Host, runBranch } from "./index";

export interface SyntheticRootRequest {
	readonly outcome: string;
	readonly success: string;
	readonly stop: string;
	readonly audience: string;
	readonly resource: string;
	readonly artifact: string;
	readonly deliveryPolicy: {
		readonly evidence: string;
		readonly previous: string;
		readonly preferences: string;
		readonly interruptionCost: string;
		readonly zone: string;
	};
}

export const syntheticTeamRequest: SyntheticRootRequest = {
	outcome:
		"Verify the synthetic briefing citation with the team and report the verified finding or any unresolved gap.",
	success:
		"Verified citation or truthful gap recorded with authorized evidence.",
	stop: "Single verification cycle completed or paused for owner input.",
	audience: "owner",
	resource: "report",
	artifact: "Synthetic citation",
	deliveryPolicy: {
		evidence: "briefing-citation-v1",
		previous: "briefing-citation-v0",
		preferences: "Deliver verified findings or blocking gaps once.",
		interruptionCost: "Low during active verification",
		zone: "UTC",
	},
};

export type JourneyActor = "root" | "peer";

export type JourneyModel =
	| EveModel
	| Readonly<Record<JourneyActor, EveModel>>
	| ((actor: JourneyActor, turn: Turn) => EveModel);

export type JourneyRevocation =
	| "none"
	| "notify_grant"
	| "delivery_link"
	| "delivery_policy"
	| "reply_fence"
	| "peer_session"
	| "peer_retired"
	| "root_session_after_child";

export interface ChildSettleContext {
	readonly db: SQL;
	readonly root: Execution;
	readonly peer: Execution;
	readonly task: string;
	readonly version: string;
	readonly branch: string;
	readonly status: string;
}

export type TaskCorrectness = "passed" | "failed" | "pending";
export type JourneyGrader = (
	input: Readonly<{ evidence: string; answer: string }>,
) => TaskCorrectness;

export interface JourneyOptions {
	readonly grade?: JourneyGrader;
	readonly beforePeerRevocation?: (peerId: string) => void;
	readonly request?: Partial<SyntheticRootRequest>;
	readonly budget?: number;
	readonly leaseMs?: number;
	readonly deadlineMs?: number;
	readonly maxInferences?: number;
	readonly maxTurnInferences?: number;
	readonly maxCycles?: number;
	readonly revocation?: JourneyRevocation;
	readonly signal?: AbortSignal;
	readonly afterChildSettle?: (context: ChildSettleContext) => Promise<void>;
}

export type JourneyOutcome =
	| "completed"
	| "completed_with_gaps"
	| "yielded"
	| "waiting"
	| "denied"
	| "budget_exhausted"
	| "reassess"
	| "interrupted";

export interface JourneyLedger {
	readonly inferences: {
		readonly total: number;
		readonly root: number;
		readonly peer: number;
	};
	readonly spend: number;
	readonly held: number;
	readonly pendingReceipts: number;
	readonly billingReceipts: readonly {
		readonly operationId: string;
		readonly state: string;
		readonly spent: number | null;
		readonly held: number;
		readonly invalid: boolean;
	}[];
	readonly workerReceipts: number;
	readonly agentEvents: readonly {
		readonly id: string;
		readonly kind: string;
		readonly sender: string;
		readonly recipient: string;
		readonly branch: string;
		readonly cause: string | null;
		readonly requestId: string;
		readonly finalized: boolean;
		readonly resource: string | null;
		readonly version: string | null;
		readonly gap: string | null;
	}[];
	readonly commitmentEvents: readonly {
		readonly task: string;
		readonly eventId: string;
		readonly processed: boolean;
	}[];
	readonly notices: readonly {
		readonly operationId: string;
		readonly resultId: string | null;
		readonly outcome: string;
		readonly evidence: string | null;
		readonly channel: string | null;
		readonly text: string | null;
	}[];
	readonly deliveryPolicy: {
		readonly allowed: boolean;
		readonly replyExecution: string | null;
		readonly replyFence: string | null;
	} | null;
	readonly goalStatus: string;
	readonly rootTaskState: string;
	readonly rootQuestions: readonly string[];
	readonly branches: readonly {
		readonly id: string;
		readonly state: string;
		readonly recipient: string;
		readonly share: number;
	}[];
}

export interface JourneyReport {
	// Worker lifecycle only. Acceptance does not establish task correctness.
	readonly outcome: JourneyOutcome;
	readonly taskCorrectness: TaskCorrectness;
	readonly partial: boolean;
	readonly gaps: readonly string[];
	readonly request: SyntheticRootRequest;
	readonly version: string;
	readonly task: string;
	readonly rootAgentId: string;
	readonly peerAgentId: string;
	readonly turnBoundHit: boolean;
	readonly rootDispatches: readonly {
		readonly workerIndex: number;
		readonly mode: "request" | "wake";
		readonly status: string;
		readonly reason?: string;
	}[];
	readonly branchRuns: readonly {
		readonly branch: string;
		readonly recipient: string;
		readonly status: string;
	}[];
	readonly decisions: readonly {
		readonly actor: JourneyActor;
		readonly turn: number;
		readonly kind: Decision["kind"];
		readonly name?: string;
		readonly actual: number;
	}[];
	readonly storageVerification: {
		readonly goalAccessible: boolean;
		readonly goalError?: string;
		readonly peerBlockedFromGoal: boolean;
		readonly artifacts: readonly {
			readonly version: string;
			readonly resource: string;
			readonly artifact: string;
			readonly current: boolean;
			readonly conflict: boolean;
		}[];
		readonly citedEvidence: readonly {
			readonly eventId: string;
			readonly kind: string;
			readonly resource: string;
			readonly version: string;
			readonly verified: boolean;
			readonly current: boolean;
			readonly artifact: string | null;
		}[];
		readonly reopenedDeliveries: readonly {
			readonly resultId: string;
			readonly operationId: string;
			readonly outcome: string;
			readonly text: string;
			readonly reopened: boolean;
			readonly matchesText: boolean;
			readonly peerBlocked: boolean;
		}[];
	};
	readonly replay: {
		readonly rootIdleStatus: string;
		readonly branchReplayStatuses: readonly {
			readonly branch: string;
			readonly status: string;
		}[];
		readonly wrongReceiverStatuses: readonly {
			readonly branch: string;
			readonly status: string;
			readonly extraInferences: number;
		}[];
		readonly extraInferences: number;
		readonly extraSpend: number;
		readonly extraHeld: number;
		readonly extraReceipts: number;
		readonly extraEvents: number;
		readonly extraNotices: number;
	};
	readonly ledger: JourneyLedger;
}

function isEveModel(value: JourneyModel): value is EveModel {
	return (
		typeof value === "object" &&
		value !== null &&
		"stream" in value &&
		typeof value.stream === "function"
	);
}

function resolveModel(
	input: JourneyModel,
	actor: JourneyActor,
	turn: Turn,
): EveModel {
	if (typeof input === "function") return input(actor, turn);
	if (isEveModel(input)) return input;
	return input[actor];
}

// Placeholder passed only to syntheticTeam's default host; workerHost.start
// always resolves the caller-injected model per actor turn.
const unusedSeedModel: EveModel = {
	profile: "seed",
	levels: new Map([["default", 1]]),
	stream() {
		throw Error("Seed model must never run");
	},
};

function mergeRequest(
	override?: Partial<SyntheticRootRequest>,
): SyntheticRootRequest {
	return {
		...syntheticTeamRequest,
		...override,
		deliveryPolicy: {
			...syntheticTeamRequest.deliveryPolicy,
			...override?.deliveryPolicy,
		},
	};
}

function positiveInt(value: number, label: string) {
	if (!Number.isSafeInteger(value) || value < 1)
		throw Error(`Invalid ${label}`);
	return value;
}

function requireDenial(error: unknown) {
	if (
		error instanceof ExecutionDenied ||
		(error instanceof Error && error.message === "Task access denied")
	)
		return error.message;
	throw error;
}

async function readLedgerCounts(db: SQL) {
	const [usage] =
		await db`select coalesce(sum(spent),0)::int as spend, coalesce(sum(held),0)::int as held from billing_usage`;
	const [receipts] =
		await db`select ((select count(*) from billing_receipts)+(select count(*) from worker_receipt))::int as n`;
	const [events] =
		await db`select ((select count(*) from agent_event)+(select count(*) from commitment_event))::int as n`;
	const [notices] = await db`select count(*)::int as n from delivery_receipt`;
	return {
		spend: usage.spend as number,
		held: usage.held as number,
		receipts: receipts.n as number,
		events: events.n as number,
		notices: notices.n as number,
	};
}

export async function runSyntheticTeamJourney(
	model: JourneyModel,
	options: JourneyOptions = {},
): Promise<JourneyReport> {
	if (
		!/^\/tmp\/mirla\.[a-zA-Z0-9_-]+$/.test(process.env.MIRLA_TEST_SOCKET ?? "")
	)
		throw Error("Disposable local socket required");
	const request = mergeRequest(options.request);
	const budget = positiveInt(options.budget ?? 50, "budget");
	const leaseMs = positiveInt(options.leaseMs ?? 60_000, "leaseMs");
	const deadlineMs = positiveInt(options.deadlineMs ?? 300_000, "deadlineMs");
	const maxInferences = positiveInt(
		options.maxInferences ?? 16,
		"maxInferences",
	);
	const maxTurnInferences = positiveInt(
		options.maxTurnInferences ?? 8,
		"maxTurnInferences",
	);
	const maxCycles = positiveInt(options.maxCycles ?? 4, "maxCycles");
	const revocation = options.revocation ?? "none";
	const signal = options.signal ?? new AbortController().signal;

	let report: JourneyReport | undefined;

	await syntheticTeam(
		unusedSeedModel,
		async ({ db, root, peer, host, task, version }) => {
			// Isolate peer credentials onto a dedicated session so root and peer
			// sessions can be revoked independently (PA-26).
			const peerSession = `peer-${crypto.randomUUID()}`;
			await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId")
 values(${peerSession},clock_timestamp()+interval '1 day',${peerSession},now(),'owner')`;
			await db`update identity_execution set session_id=${peerSession} where execution_id=${peer.executionId}`;

			let activeRoot = root;
			let activePeer = peer;
			const grantNotify = revocation !== "notify_grant";
			if (grantNotify) {
				await db`update identity_person set notify=true where person_id='owner'`;
				await db`update identity_workspace set notify=true where workspace_id='space'`;
				await db`update identity_goal set notify=true where person_id='owner' and workspace_id='space' and goal_id='goal'`;
				const [{ revision: grantRevision }] =
					await db`select revision from identity_authority where person_id='owner' and workspace_id='space' and goal_id='goal'`;
				await db`update identity_execution set grant_revision=${grantRevision}`;
				activeRoot = { ...root, grantRevision };
				activePeer = { ...peer, grantRevision };
			}

			const capabilities = [
				"compute",
				"initiative",
				"schedule_followup",
				...(grantNotify ? ["notify"] : []),
				...operations,
			];
			const inputs = { [request.resource]: version };
			const mandate = {
				outcome: request.outcome,
				success: request.success,
				stop: request.stop,
				audience: request.audience,
				inputs,
				capabilities,
			};
			const assignment = {
				outcome: request.outcome,
				stop: request.stop,
				inputs,
				capabilities,
			};
			const deadline = new Date(Date.now() + deadlineMs);

			const billing = new Billing(db);
			await billing.setLimit("workspace", "space", "tokens", budget);
			await billing.setLimit("person", "owner", "tokens", budget);

			const [goalRow] =
				await db`update commitment_goal set mandate=${mandate},deadline=${deadline},ceiling=${budget} where goal_id='goal' returning id`;
			const goalKey = goalRow.id as string;
			await db`update commitment_revision set mandate=${mandate},deadline=${deadline} where goal=${goalKey} and revision=1`;
			await db`update commitment_task set assignment=${assignment},share=${budget} where id=${task}`;
			await db`update commitment_artifact set resource=${request.resource},artifact=${request.artifact} where version=${version}`;

			// Provision a local-only identity link and delivery policy. Never outbound.
			await db`insert into identity_link(person_id,channel,subject,proof_id)
 values('owner','local','owner-local',${crypto.randomUUID()})`;
			await db`insert into delivery_policy(goal,evidence,previous,preferences,interruption_cost,allowed,link,channel,opens_at,closes_at,fresh_until,zone)
 select ${goalKey},${request.deliveryPolicy.evidence},${request.deliveryPolicy.previous},${request.deliveryPolicy.preferences},${request.deliveryPolicy.interruptionCost},
 ${revocation !== "delivery_policy"},l.link_id,l.channel,
 now()-interval '2 hours',now()+interval '1 hour',now()+interval '1 hour',${request.deliveryPolicy.zone}
 from identity_link l where l.person_id='owner' and l.channel='local'`;

			if (revocation === "delivery_link") {
				await db`update identity_link set revoked_at=clock_timestamp() where person_id='owner' and channel='local'`;
			}
			if (revocation === "peer_session" || revocation === "peer_retired") {
				if (!activePeer.agentId) throw Error("Missing synthetic peer");
				options.beforePeerRevocation?.(activePeer.agentId);
			}
			if (revocation === "peer_session") {
				await db`update "session" set "expiresAt"=clock_timestamp()-interval '1 second' where id=${peerSession}`;
			}
			if (revocation === "peer_retired") {
				await db`update agent_identity set state='retired' where person_id='owner' and agent_id=${activePeer.agentId}`;
			}

			const delivery = new Delivery(db);
			const inferences = { total: 0, root: 0, peer: 0 };
			let turnBoundHit = false;
			let turnCounter = 0;
			const decisions: {
				actor: JourneyActor;
				turn: number;
				kind: Decision["kind"];
				name?: string;
				actual: number;
			}[] = [];
			const localCaptures: {
				operationId: string;
				resultId: string;
				text: string;
				outcome: string;
			}[] = [];

			const workerHost: Host = {
				...host,
				leaseMs,
				targets: [activePeer],
				start(turn) {
					const actor: JourneyActor =
						turn.claim.lease.task === task ? "root" : "peer";
					const selected = resolveModel(model, actor, turn);
					const turnIndex = ++turnCounter;
					let turnInferences = 0;

					const observedModel: EveModel = {
						profile: selected.profile,
						levels: selected.levels,
						async *stream(context, dispatch) {
							inferences[actor]++;
							inferences.total++;
							turnInferences++;
							const result = yield* selected.stream(context, dispatch);
							decisions.push({
								actor,
								turn: turnIndex,
								kind: result.decision.kind,
								name:
									result.decision.kind === "call"
										? result.decision.name
										: undefined,
								actual: result.actual,
							});
							return result;
						},
					};

					return {
						model: observedModel,
						profile: selected.profile,
						tools: new Map(),
						async policy(proposal) {
							if (
								proposal.kind === "model" &&
								(inferences.total >= maxInferences ||
									turnInferences >= maxTurnInferences)
							) {
								turnBoundHit = true;
								return "deny";
							}
							return "allow";
						},
						lookup: (id) => delivery.lookup(id),
						identity: {
							async recheck(scope) {
								try {
									const a = await db.begin((tx) =>
										pin(tx, scope, scope.sourceId === null),
									);
									return {
										...a,
										work: true,
										paused: false,
										state: "active",
										role: "owner",
										expiresAt: a.mandateExpiresAt,
									};
								} catch (error) {
									if (error instanceof ExecutionDenied) return null;
									throw error;
								}
							},
						},
						delivery: {
							maximum: 1,
							async run(text, dispatch) {
								if (actor !== "root") throw Error("Receiver cannot deliver");
								const replyFence =
									revocation === "reply_fence"
										? crypto.randomUUID()
										: turn.claim.lease.fence;
								await db`update delivery_policy set reply_execution=${turn.execution.executionId},reply_fence=${replyFence} where goal=${goalKey} and reply_execution is null and reply_fence is null`;
								const review = await delivery.review(turn.execution);
								const judgment: Judgment = {
									work: false,
									notify: true,
									reason:
										"Root agent produced a local response under active authority.",
									changed: request.deliveryPolicy.evidence,
									whyNow:
										"Verification cycle reached a response for owner review.",
									nextDecision: "Review the captured local response.",
								};
								const saved = await delivery.save(
									turn.execution,
									turn.claim.lease,
									review.revision,
									text,
									judgment,
								);
								const tool = delivery.tool(
									turn.execution,
									turn.claim.lease,
									saved,
								);
								const result = await tool.run(text, dispatch);
								const parsed = JSON.parse(result.evidence) as {
									operation: string;
									outcome: string;
								};
								localCaptures.push({
									operationId: parsed.operation,
									resultId: saved,
									text,
									outcome: parsed.outcome,
								});
								return result;
							},
						},
					};
				},
			};

			const rootDispatches: {
				workerIndex: number;
				mode: "request" | "wake";
				status: string;
				reason?: string;
			}[] = [];
			const branchRuns: {
				branch: string;
				recipient: string;
				status: string;
			}[] = [];
			const wrongReceiverStatuses: {
				branch: string;
				status: string;
				extraInferences: number;
			}[] = [];
			const checkedWrongReceiver = new Set<string>();
			let rootWorkerCount = 0;

			async function dispatchRoot(mode: "request" | "wake") {
				const workerIndex = ++rootWorkerCount;
				// Always construct a NEW worker instance per dispatch so cross-worker
				// durability and PostgreSQL-backed resumption are exercised.
				const worker = createWorker(workerHost, activeRoot);
				const res =
					mode === "request"
						? await worker.dispatch(signal, "request")
						: await worker.dispatch(signal);
				rootDispatches.push({
					workerIndex,
					mode,
					status: res.status,
					reason: "reason" in res ? res.reason : undefined,
				});
				return res;
			}

			await dispatchRoot("request");

			for (let cycle = 0; cycle < maxCycles; cycle++) {
				const openBranches =
					await db`select a.task as branch,a.receiver,ev.revision,ev.recipient
 from commitment_task t join agent_task a on a.task=t.id
 join agent_event ev on ev.branch=t.id and ev.cause is null
 where t.parent=${task} and t.state in ('ready','waiting')
 order by ev.sequence asc`;
				if (!openBranches.length) break;

				let settledAny = false;
				for (const row of openBranches) {
					const branch = row.branch as string;
					const revision = row.revision as number;
					const recipient = row.recipient as string;
					const targetExec =
						row.receiver === activePeer.executionId ? activePeer : activeRoot;
					const wrongExec =
						targetExec.executionId === activePeer.executionId
							? activeRoot
							: activePeer;

					if (!checkedWrongReceiver.has(branch)) {
						checkedWrongReceiver.add(branch);
						const beforeWrong = inferences.total;
						const wrongStatus = await runBranch(
							workerHost,
							wrongExec,
							branch,
							revision,
							signal,
						);
						wrongReceiverStatuses.push({
							branch,
							status: wrongStatus,
							extraInferences: inferences.total - beforeWrong,
						});
					}

					const status = await runBranch(
						workerHost,
						targetExec,
						branch,
						revision,
						signal,
					);
					branchRuns.push({ branch, recipient, status });

					if (status === "complete" || status === "declined") {
						settledAny = true;
						if (options.afterChildSettle) {
							await options.afterChildSettle({
								db,
								root: activeRoot,
								peer: activePeer,
								task,
								version,
								branch,
								status,
							});
						}
					}
				}

				if (settledAny && revocation === "root_session_after_child") {
					const [expired] =
						await db`update "session" s set "expiresAt"=clock_timestamp()-interval '1 second'
 from identity_execution x where x.execution_id=${activeRoot.executionId}
 and x.person_id=${activeRoot.personId} and s.id=x.session_id and s."userId"=x.person_id returning s.id`;
					if (!expired) throw Error("Root session unavailable for revocation");
				}

				const [pendingRootEvent] =
					await db`select from commitment_event where task=${task} and not processed limit 1`;
				if (settledAny || pendingRootEvent) {
					await dispatchRoot("wake");
				} else {
					break;
				}
			}

			// Snapshot ledger counts before replay/idempotency and idle probes.
			const inferencesBeforeReplay = inferences.total;
			const countsBeforeReplay = await readLedgerCounts(db);

			const settledBranches =
				await db`select a.task as branch,a.receiver,ev.revision
 from commitment_task t join agent_task a on a.task=t.id
 join agent_event ev on ev.branch=t.id and ev.cause is null
 where t.parent=${task} and t.state in ('complete','cancelled')
 order by ev.sequence asc`;
			const branchReplayStatuses: { branch: string; status: string }[] = [];
			for (const row of settledBranches) {
				const targetExec =
					row.receiver === activePeer.executionId ? activePeer : activeRoot;
				const replayStatus = await runBranch(
					workerHost,
					targetExec,
					row.branch as string,
					row.revision as number,
					signal,
				);
				branchReplayStatuses.push({
					branch: row.branch as string,
					status: replayStatus,
				});
			}

			// Idle check on a NEW root worker instance.
			const rootIdleStatus = (
				await createWorker(workerHost, activeRoot).dispatch(signal)
			).status;
			const countsAfterReplay = await readLedgerCounts(db);

			// Reopen and independently verify versioned evidence through authorized storage.
			const goals = new Goals(db);
			let goalAccessible = false;
			let goalError: string | undefined;
			let reopenedArtifacts: {
				version: string;
				resource: string;
				artifact: string;
				current: boolean;
				conflict: boolean;
			}[] = [];
			try {
				const snapshot = await goals.inspect(activeRoot);
				goalAccessible = true;
				reopenedArtifacts = snapshot.artifacts.map(
					(a: {
						version: string;
						resource: string;
						artifact: string;
						current: boolean;
						conflict: boolean;
					}) => ({
						version: a.version,
						resource: a.resource,
						artifact: a.artifact,
						current: Boolean(a.current),
						conflict: Boolean(a.conflict),
					}),
				);
			} catch (error) {
				goalError = requireDenial(error);
			}

			let peerBlockedFromGoal = false;
			try {
				await goals.inspect(activePeer);
			} catch (error) {
				requireDenial(error);
				peerBlockedFromGoal = true;
			}

			const agentEvents =
				await db`select id,kind,sender,recipient,branch,cause,request_id as "requestId",finalized,
 request->>'resource' as resource,request->>'version' as version,request->>'gap' as gap
 from agent_event order by sequence asc`;

			const citedEvidence = agentEvents
				.filter(
					(ev: { resource: string | null; version: string | null }) =>
						ev.resource && ev.version,
				)
				.map(
					(ev: {
						id: string;
						kind: string;
						resource: string;
						version: string;
					}) => {
						const match = reopenedArtifacts.find(
							(a) => a.resource === ev.resource && a.version === ev.version,
						);
						return {
							eventId: ev.id,
							kind: ev.kind,
							resource: ev.resource,
							version: ev.version,
							verified:
								!!match &&
								!match.conflict &&
								match.version === version &&
								match.resource === request.resource &&
								match.artifact === request.artifact,
							current: Boolean(match?.current),
							artifact: match?.artifact ?? null,
						};
					},
				);

			const reopenedDeliveries = [];
			let acceptedAnswer: string | undefined;
			for (const capture of localCaptures) {
				let reopened = false;
				let matchesText = false;
				let peerBlocked = false;
				try {
					const retrieved = await delivery.retrieve(
						activeRoot,
						capture.resultId,
					);
					reopened = retrieved !== null;
					matchesText = retrieved?.artifact === capture.text;
					if (capture.outcome === "accepted" && matchesText)
						acceptedAnswer = retrieved?.artifact;
				} catch (error) {
					requireDenial(error);
					reopened = false;
				}
				try {
					await delivery.retrieve(activePeer, capture.resultId);
				} catch (error) {
					requireDenial(error);
					peerBlocked = true;
				}
				reopenedDeliveries.push({
					...capture,
					reopened,
					matchesText,
					peerBlocked,
				});
			}

			// Collect full durable ledger for inspection.
			const billingReceipts =
				await db`select operation_id as "operationId",state,spent::int as spent,held::int as held,invalid
 from billing_usage order by operation_id asc`;
			const pendingReceipts = billingReceipts.filter((r: { state: string }) =>
				["reserved", "started", "pending"].includes(r.state),
			).length;
			const [workerReceiptCount] =
				await db`select count(*)::int as n from worker_receipt`;
			const commitmentEvents =
				await db`select task,event_id as "eventId",processed from commitment_event order by event_id asc`;
			const noticeRows =
				await db`select r.operation_id as "operationId",r.result as "resultId",r.outcome,r.evidence,r.channel,res.artifact as text
 from delivery_receipt r left join delivery_result res on res.id=r.result order by r.recorded_at asc`;
			const [policyRow] =
				await db`select allowed,reply_execution as "replyExecution",reply_fence as "replyFence" from delivery_policy where goal=${goalKey}`;
			const [goalState] =
				await db`select status from commitment_goal where id=${goalKey}`;
			const [rootTaskRow] =
				await db`select state,checkpoint from commitment_task where id=${task}`;
			const branchRows =
				await db`select t.id,t.state,a.agent_id as recipient,t.share::int as share
 from commitment_task t join agent_task a on a.task=t.id
 where t.parent=${task} order by t.id asc`;

			const rootQuestions: string[] = Array.isArray(
				rootTaskRow?.checkpoint?.questions,
			)
				? (rootTaskRow.checkpoint.questions as string[])
				: [];

			// Derive truthful gaps and outcome strictly from recorded state.
			const gaps: string[] = [];
			for (const ev of agentEvents) {
				if (ev.gap) gaps.push(ev.gap as string);
			}
			for (const citation of citedEvidence) {
				if (!citation.verified || !citation.current) {
					gaps.push(
						`Cited evidence unavailable or superseded: ${citation.resource}@${citation.version}`,
					);
				}
			}
			// A successful sibling cannot supply a missing completion or citation.
			let evidence: string | undefined;
			for (const branch of branchRows) {
				const completion = agentEvents.find(
					(ev: JourneyLedger["agentEvents"][number]) =>
						ev.branch === branch.id &&
						ev.sender === branch.recipient &&
						ev.recipient === activeRoot.agentId &&
						ev.kind === "work.completed" &&
						ev.finalized,
				);
				const citation = citedEvidence.find(
					(c: JourneyReport["storageVerification"]["citedEvidence"][number]) =>
						c.eventId === completion?.id && c.verified && c.current,
				);
				if (branch.state !== "complete" || !citation?.artifact) {
					gaps.push(
						`Missing verified completion for branch ${branch.id} (${branch.state})`,
					);
				} else if (branch.recipient === activePeer.agentId) {
					evidence = citation.artifact;
				}
			}
			if (turnBoundHit) {
				gaps.push("Turn bound reached before completion");
			}

			const acceptedNotices = noticeRows.filter(
				(n: { outcome: string }) => n.outcome === "accepted",
			);
			if (
				acceptedNotices.length &&
				!agentEvents.some(
					(event: JourneyLedger["agentEvents"][number]) =>
						event.sender === activePeer.agentId &&
						event.recipient === activeRoot.agentId &&
						event.finalized &&
						(event.kind === "work.completed" || event.kind === "work.declined"),
				)
			)
				gaps.push("No teammate result was observed");
			if (
				acceptedNotices.length &&
				(acceptedNotices.length !== 1 ||
					!peerBlockedFromGoal ||
					!reopenedDeliveries.some(
						(d) =>
							d.operationId === acceptedNotices[0].operationId &&
							d.resultId === acceptedNotices[0].resultId &&
							d.matchesText &&
							d.peerBlocked,
					))
			)
				gaps.push("Local reply verification incomplete");
			const deniedNotices = noticeRows.filter(
				(n: { outcome: string }) => n.outcome === "denied",
			);
			if (deniedNotices.length) {
				gaps.push("Local delivery denied by policy or authority");
			}

			const lastRootStatus = rootDispatches.at(-1)?.status ?? "idle";
			const declinedBranches = branchRuns.filter(
				(b) => b.status === "declined",
			);
			const goalStatus = goalState.status as string;
			const rootTaskState = rootTaskRow.state as string;

			let outcome: JourneyOutcome;
			if (
				deniedNotices.length > 0 ||
				lastRootStatus === "denied" ||
				!goalAccessible
			) {
				outcome = "denied";
			} else if (lastRootStatus === "budget") {
				outcome = "budget_exhausted";
			} else if (lastRootStatus === "reassess") {
				outcome = "reassess";
			} else if (lastRootStatus === "interrupted") {
				outcome = "interrupted";
			} else if (goalStatus === "complete" && acceptedNotices.length > 0) {
				outcome =
					gaps.length > 0 || declinedBranches.length > 0
						? "completed_with_gaps"
						: "completed";
			} else if (rootQuestions.length > 0 && rootTaskState === "waiting") {
				outcome = "yielded";
			} else {
				outcome = "waiting";
			}

			// The grader sees only values reopened under the root's current authority.
			let taskCorrectness: TaskCorrectness = "pending";
			if (
				options.grade &&
				outcome === "completed" &&
				typeof evidence === "string" &&
				acceptedAnswer !== undefined
			) {
				const grade = options.grade({ evidence, answer: acceptedAnswer });
				if (grade === "passed" || grade === "failed") taskCorrectness = grade;
			}
			const partial = taskCorrectness !== "passed";

			report = {
				outcome,
				taskCorrectness,
				partial,
				gaps,
				request,
				version,
				task,
				rootAgentId: activeRoot.agentId ?? "",
				peerAgentId: activePeer.agentId ?? "",
				turnBoundHit,
				rootDispatches,
				branchRuns,
				decisions,
				storageVerification: {
					goalAccessible,
					...(goalError ? { goalError } : {}),
					peerBlockedFromGoal,
					artifacts: reopenedArtifacts,
					citedEvidence,
					reopenedDeliveries,
				},
				replay: {
					rootIdleStatus,
					branchReplayStatuses,
					wrongReceiverStatuses,
					extraInferences: inferences.total - inferencesBeforeReplay,
					extraSpend: countsAfterReplay.spend - countsBeforeReplay.spend,
					extraHeld: countsAfterReplay.held - countsBeforeReplay.held,
					extraReceipts:
						countsAfterReplay.receipts - countsBeforeReplay.receipts,
					extraEvents: countsAfterReplay.events - countsBeforeReplay.events,
					extraNotices: countsAfterReplay.notices - countsBeforeReplay.notices,
				},
				ledger: {
					inferences: { ...inferences },
					spend: countsAfterReplay.spend,
					held: countsAfterReplay.held,
					pendingReceipts,
					billingReceipts,
					workerReceipts: workerReceiptCount.n as number,
					agentEvents,
					commitmentEvents,
					notices: noticeRows,
					deliveryPolicy: policyRow
						? {
								allowed: Boolean(policyRow.allowed),
								replyExecution:
									(policyRow.replyExecution as string | null) ?? null,
								replyFence: (policyRow.replyFence as string | null) ?? null,
							}
						: null,
					goalStatus,
					rootTaskState,
					rootQuestions,
					branches: branchRows,
				},
			};
		},
	);

	if (!report) throw Error("Synthetic team journey did not produce a report");
	return report;
}
