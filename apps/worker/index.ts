import type { SQL, TransactionSQL } from "bun";
import { inbox } from "../../packages/agents/handoffs";
import { Billing } from "../../packages/billing";
import { type Change, Events } from "../../packages/commitments/events";
import { Goals } from "../../packages/commitments/goals";
import {
	CredentialExpired,
	pin,
} from "../../packages/commitments/goals/authority";
import { type Execution, matchesFileSource } from "../../packages/identity";
import { type Runtime, run, type Turn } from "../../packages/runtime";
import { type Discovery, discover } from "./discovery";
import { reconcileDiscovery } from "./discovery-usage";
import { beginWorkerTrace, type WorkerObservability } from "./observability";
import { readOwnerProgress } from "./owner-progress";
import { ownerDecisions } from "./owner-resolution";
import { joined, withCommitments } from "./tools";

export type { WorkerObservability } from "./observability";

export interface Host {
	// Bound by trusted intake for an authenticated owner request only.
	progressSession?: string;
	discovery?: Discovery;
	targets?: readonly Execution[];
	observability?: WorkerObservability;
	db: SQL;
	clock(): Date;
	key(scope: Execution): Uint8Array;
	leaseMs: number;
	start(turn: Turn): Omit<Runtime, "goals" | "billing">;
}

function turnGuard(
	turn: Turn,
	provider: Runtime["identity"],
	clock: Host["clock"],
	source: Execution | null,
	liveDeadline: () => Promise<
		{ now: Date; deadline: Date; cutoff: Date } | undefined
	>,
) {
	const { claim } = turn;
	let deadline = claim.deadline.getTime();
	let expired = false;
	let grantCutoff = claim.mandateExpiresAt.getTime();
	// The runtime checks the direct grant on every operation. A
	// source-bound turn also depends on the source remaining live.
	const identity: Runtime["identity"] = {
		async recheck(scope) {
			const bound = source && scope.sourceId === null;
			const grant = bound
				? await provider.recheck(structuredClone(source))
				: null;
			const current = await provider.recheck(scope);
			// Effort changes can start another inference without an intervening tool receipt.
			const live = await liveDeadline();
			if (!live) return null;
			// Renewal cannot move a pinned cutoff past any of the three clocks.
			const now = Math.max(live.now.getTime(), Date.now(), clock().getTime());
			// Preserve the reason for stopping even if the goal is later extended.
			deadline = Math.min(deadline, live.deadline.getTime());
			if (expired || !(now < deadline)) {
				expired = true;
				return null;
			}
			if (
				bound &&
				(grant?.work !== true ||
					grant.paused !== false ||
					grant.state !== "active" ||
					(grant.role !== "owner" && grant.role !== "editor") ||
					!(
						grant.expiresAt instanceof Date && grant.expiresAt.getTime() > now
					) ||
					(turn.trigger === "change" && grant.initiative !== true))
			)
				return null;
			if (!(current?.expiresAt instanceof Date)) return null;
			// A later read cannot extend authority already used by this turn.
			grantCutoff = Math.min(
				grantCutoff,
				live.cutoff.getTime(),
				current.expiresAt.getTime(),
				grant?.expiresAt.getTime() ?? Infinity,
			);
			return grantCutoff > now ? current : null;
		},
	};
	return {
		identity,
		cutoff(limit = Infinity) {
			grantCutoff = Math.min(grantCutoff, limit);
			return grantCutoff;
		},
		status: (status: Awaited<ReturnType<typeof run>>) =>
			expired && status === "denied" ? ("reassess" as const) : status,
	};
}

// One personal root and its optional file source. The host delivers startup,
// clock and capacity signals independently of any institutional scheduler.
export function createWorker(
	host: Host,
	execution: Execution,
	files: Execution | null = null,
) {
	const [direct, source] = structuredClone([execution, files] as const);
	if (
		direct.sourceId !== null ||
		(source !== null && !matchesFileSource(direct, source))
	)
		throw Error("Invalid worker scope");
	const { db, clock, key } = host;
	const targets = structuredClone(host.targets);
	const progressSession = source ? undefined : host.progressSession;
	const configured = host.discovery;
	const discovery = configured && {
		maximum: configured.maximum,
		outreach: configured.outreach === true,
		ownerSession: configured.ownerSession,
		ownerDecision: configured.ownerDecision?.bind(configured),
		ownerContext: configured.ownerContext?.bind(configured),
		lookupUsage: configured.lookupUsage?.bind(configured),
		read: configured.read.bind(configured),
		decide: configured.decide.bind(configured),
	};
	if (
		discovery &&
		(!source ||
			!Number.isSafeInteger(discovery.maximum) ||
			discovery.maximum < 1)
	)
		throw Error("Invalid discovery configuration");
	if (targets && !direct.agentId) throw Error("Missing agent assignment");
	const events = new Events(db, key, clock);
	return {
		...ownerDecisions(db, clock, direct, source, discovery),
		async ownerProgress(revision: number) {
			return readOwnerProgress(db, clock, direct, progressSession, revision);
		},
		async reconcileDiscovery(operationId: string) {
			if (!discovery?.lookupUsage || !source) return "disabled";
			return reconcileDiscovery(db, source, operationId, discovery.lookupUsage);
		},
		async receive(change: Change, signature: Uint8Array) {
			if (!source) throw Error("No authenticated source");
			return events.ingest(source, change, signature);
		},
		async next() {
			const records = await events.list(direct);
			if (source) records.push(...(await events.list(source)));
			return records
				.filter((s) => s.state === "active")
				.map((s) => ({
					id: s.id,
					at: s.next,
					expiresAt: s.expiresAt,
					reason: s.reason,
				}));
		},
		async dispatch(
			signal: AbortSignal,
			mode: "request" | "wake" | "defer" = "wake",
		) {
			signal.throwIfAborted();
			const elapsed = Error("Goal deadline reached");
			const tracer = beginWorkerTrace(host.observability, {
				mode,
				execution: direct,
				source,
				clock,
			});

			try {
				const admission = await db
					.begin(async (tx) => {
						// Serialize the sweep, source binding check and claim with event intake.
						const [goal] = await tx`select id,deadline from commitment_goal
 where person_id=${direct.personId} and workspace_id=${direct.workspaceId}
 and goal_id=${direct.goalId} and status='active' for update`;
						const authority = await pin(tx, direct, true);
						const bound = source ? await pin(tx, source) : null;
						const credentialLimit = Math.min(
							authority.mandateExpiresAt.getTime(),
							authority.sessionExpiresAt?.getTime() ?? Infinity,
							bound?.sessionExpiresAt?.getTime() ?? Infinity,
							bound?.mandateExpiresAt.getTime() ?? Infinity,
						);
						async function checkDeadline() {
							const [row] = await tx`select clock_timestamp() as now`;
							const now = Math.max(
								row.now.getTime(),
								Date.now(),
								clock().getTime(),
							);
							if (goal && !(now < goal.deadline.getTime())) throw elapsed;
							if (!(now < credentialLimit)) throw new CredentialExpired();
						}
						await checkDeadline();
						if (!goal) return { status: "idle", gaps: [], unassigned: true };
						async function admit() {
							const client = joined(tx);
							const sweep = new Events(client, key, clock);
							const { gaps } = await sweep.due(direct);
							if (source) gaps.push(...(await sweep.due(source)).gaps);
							const [root] =
								await tx`select t.id,g.revision,t.reason,t.lease_end<=clock_timestamp() as recoverable,t.assignment,
 exists(select from commitment_event ev where ev.task=t.id and ev.revision=g.revision and not ev.processed) as pending
 from commitment_goal g join commitment_task t on t.goal=g.id and t.parent is null
 where g.id=${goal.id}`;
							if (!root) throw Error("Missing root task");
							if (mode !== "request" && !root.pending && !root.recoverable)
								return { status: "idle", gaps };

							if (
								mode !== "request" &&
								(!root.assignment.capabilities.includes("initiative") ||
									!authority.initiative)
							)
								return { status: "denied", gaps };
							const [unbound] =
								await tx`select from commitment_event ev join personal_batch b on b.id::text=ev.event_id
 join personal_commitment s on s.id=b.subscription
 where ev.task=${root.id} and ev.revision=${root.revision} and not ev.processed
 and s.source<>'' and (s.source<>${source?.sourceId ?? ""} or s.grant_revision<>${source?.grantRevision ?? ""}) limit 1`;
							if (unbound) return { status: "denied", gaps };
							if (mode === "defer")
								return { status: "deferred", reason: root.reason, gaps };
							const claim = await new Goals(client).claim(
								direct,
								root.id,
								root.revision,
								host.leaseMs,
							);
							if (!claim) return { status: "idle", gaps };
							return {
								claim: {
									...claim,
									mandateExpiresAt: new Date(credentialLimit),
								},
								gaps,
							};
						}
						const result = await admit();
						await checkDeadline();
						return result;
					})
					.catch((error) => {
						if (error instanceof CredentialExpired)
							return { status: "denied", gaps: [], claim: undefined };
						if (error !== elapsed) throw error;
						return { status: "reassess", gaps: [], claim: undefined };
					});
				if ("unassigned" in admission) {
					const status =
						discovery && source && mode === "wake"
							? await discover(
									{ db, key, clock },
									direct,
									source,
									discovery,
									signal,
								)
							: "idle";
					await tracer?.finish({
						status,
						gapsCount: admission.gaps.length,
						db,
					});
					return { status, gaps: admission.gaps };
				}
				if (!("claim" in admission) || !admission.claim) {
					await tracer?.finish({
						status: admission.status,
						gapsCount: admission.gaps.length,
						db,
					});
					return admission;
				}
				const { claim, gaps } = admission;
				const turn: Turn = {
					claim,
					signal,
					execution: direct,
					trigger: mode === "request" ? "request" : "change",
				};
				tracer?.attachClaim(claim, turn.trigger, gaps.length);
				const adapters = host.start({
					...turn,
					execution: structuredClone(direct),
					claim: structuredClone(claim),
				});
				// Provider grants can outlive the direct or file session. Refresh both
				// independently of tool use and retain the earliest cutoff seen this turn.
				async function rootDeadline() {
					const [live] =
						await db`select clock_timestamp() as now, g.deadline, least(g.deadline,min(a.expires_at),min(s."expiresAt")) as cutoff
 from commitment_task t join commitment_goal g on g.id=t.goal
 join identity_execution x on x.person_id=g.person_id and x.workspace_id=g.workspace_id and x.goal_id=g.goal_id
 join identity_authority a on a.person_id=x.person_id and a.workspace_id=x.workspace_id and a.goal_id=x.goal_id
 left join "session" s on s.id=x.session_id and s."userId"=x.person_id
 left join identity_link link on link.link_id=x.link_id and link.person_id=x.person_id
 where t.id=${claim.lease.task} and g.status='active' and g.revision=${claim.lease.revision}
 and x.execution_id in (${direct.executionId},${source?.executionId ?? null})
 and (s.id is not null or (link.link_id is not null and link.revoked_at is null))
 group by g.deadline having count(*)=${source ? 2 : 1}`;
					return live;
				}
				const guard = turnGuard(
					turn,
					adapters.identity,
					clock,
					source,
					rootDeadline,
				);
				const runtime = withCommitments(
					{
						...adapters,
						async deferAnswer() {
							const [pending] =
								await db`select from commitment_task where parent=${claim.lease.task}
 and revision=${claim.lease.revision} and state in ('ready','waiting')
 union all select from commitment_event where task=${claim.lease.task} and revision=${claim.lease.revision}
 and not processed and observed_by is distinct from ${claim.lease.fence} limit 1`;
							return !!pending || (await adapters.deferAnswer?.()) === true;
						},
						delivery: source
							? {
									maximum: adapters.delivery.maximum,
									run(text, dispatch) {
										return adapters.delivery.run(text, {
											...dispatch,
											deliverySource: structuredClone(source),
										});
									},
								}
							: adapters.delivery,
						identity: guard.identity,
						commitWindow: () => ({
							now: clock().getTime(),
							cutoff: guard.cutoff(),
						}),
						model: {
							profile: adapters.model.profile,
							levels: adapters.model.levels,
							async *stream(context, dispatch) {
								const messages = targets
									? await inbox(db, direct, claim.lease, clock)
									: undefined;
								return yield* adapters.model.stream(
									{
										...context,
										recent: [
											...context.recent,
											JSON.stringify({ wake: claim.reason, messages }),
										],
									},
									dispatch,
								);
							},
						},
						goals: new Goals(db),
						billing: new Billing(db),
					},
					db,
					direct,
					source,
					claim.lease,
					clock,
					guard.cutoff,
					targets,
				);
				const tracedRuntime = tracer ? tracer.wrapRuntime(runtime) : runtime;
				const status = guard.status(await run(tracedRuntime, turn));
				await tracer?.finish({
					status,
					gapsCount: gaps.length,
					aborted: signal.aborted,
					db,
				});
				return {
					status,
					reason: claim.reason,
					gaps,
				};
			} catch (error) {
				await tracer?.finish({
					status: "error",
					error,
					aborted: signal.aborted,
					db,
				});
				throw error;
			}
		},
	};
}

// Explicit host dispatch only. A child can report to its parent or decline.
// It cannot inherit the host's delivery, source tools or roster operations.
export async function runBranch(
	host: Host,
	execution: Execution,
	branch: string,
	revision: number,
	signal: AbortSignal,
) {
	signal.throwIfAborted();
	const e = structuredClone(execution);
	if (!e.agentId || e.sourceId !== null) throw Error("Invalid receiver");
	const { db, clock } = host;
	const goals = new Goals(db);
	const tracer = beginWorkerTrace(host.observability, {
		mode: "branch",
		execution: e,
		source: null,
		clock,
		taskId: branch,
		revision,
	});
	let running = false;
	try {
		async function branchDeadline(tx: TransactionSQL) {
			// Count both endpoints even when a temporary worker shares its sender's execution.
			const [live] =
				await tx`select clock_timestamp() as now, g.deadline, least(g.deadline,ev.expires_at,min(s."expiresAt")) as cutoff
 from commitment_task t join commitment_goal g on g.id=t.goal join agent_task a on a.task=t.id
 join agent_event ev on ev.branch=t.id and ev.cause is null
 cross join lateral (values (a.sender),(a.receiver)) endpoint(id)
 join identity_execution x on x.execution_id=endpoint.id and x.person_id=g.person_id
 left join "session" s on s.id=x.session_id and s."userId"=x.person_id
 left join identity_link link on link.link_id=x.link_id and link.person_id=x.person_id
 where t.id=${branch} and g.revision=${revision} and g.status='active'
 and (s.id is not null or (link.link_id is not null and link.revoked_at is null))
 group by g.deadline,ev.expires_at having count(*)=2`;
			return live;
		}

		const claim = await db
			.begin(async (tx) => {
				const [row] =
					await tx`select from commitment_task t join agent_task a on a.task=t.id
 join agent_event ev on ev.branch=t.id and ev.cause is null
 where t.id=${branch} and t.parent is not null and a.receiver=${e.executionId}
 and ev.revision=${revision} and ev.expires_at>greatest(clock_timestamp(),${new Date(Math.max(Date.now(), clock().getTime()))}::timestamptz)`;
				if (!row) return null;
				const acquired = await new Goals(joined(tx)).claim(
					e,
					branch,
					revision,
					host.leaseMs,
				);

				// Both credentials are now pinned. Roll back even the attempt if a lock wait crossed expiry.
				const limit = Math.min(
					(await branchDeadline(tx))?.cutoff.getTime() ?? 0,
					acquired?.mandateExpiresAt.getTime() ?? Infinity,
				);
				const [time] = await tx`select clock_timestamp() as now`;
				if (
					!(Math.max(time.now.getTime(), Date.now(), clock().getTime()) < limit)
				)
					throw new CredentialExpired();
				return acquired
					? { ...acquired, mandateExpiresAt: new Date(limit) }
					: null;
			})
			.catch((error) => {
				if (error instanceof CredentialExpired) return null;
				throw error;
			});
		if (!claim) {
			await tracer?.finish({ status: "idle", gapsCount: 0, db });
			return "idle";
		}
		const turn: Turn = { claim, execution: e, signal, trigger: "change" };
		tracer?.attachClaim(claim, turn.trigger, 0);
		const adapters = host.start({
			...turn,
			claim: structuredClone(claim),
			execution: structuredClone(e),
		});
		const l = claim.lease;
		const guard = turnGuard(turn, adapters.identity, clock, null, () =>
			db.begin(branchDeadline),
		);
		const runtime = withCommitments(
			{
				...adapters,
				identity: guard.identity,
				goals,
				billing: new Billing(db),
				tools: new Map(),
				delivery: {
					maximum: 1,
					async run() {
						throw Error("Receiver delivery denied");
					},
				},
				model: {
					profile: adapters.model.profile,
					levels: adapters.model.levels,
					async *stream(context, d) {
						const messages = await inbox(db, e, l, clock);
						// A receiver must still have its authenticated request after waiting on the inbox lock.
						if (!messages.length) {
							guard.cutoff(0);
							await d.guard();
							throw Error("Missing delegation");
						}
						return yield* adapters.model.stream(
							{
								...context,
								recent: [...context.recent, JSON.stringify({ messages })],
							},
							d,
						);
					},
				},
				async finishCall(name, observation) {
					if (name !== "agents.message") return null;
					const { kind, event } = JSON.parse(observation.evidence);
					if (kind !== "work.completed" && kind !== "work.declined")
						return null;
					// Publish only in the same transaction as the receiver's verified close.
					return db.begin(async (tx) => {
						const scoped = new Goals(joined(tx));
						signal.throwIfAborted();
						if (kind === "work.declined")
							await scoped.cancelBranch(e, l, branch);
						else
							await scoped.checkpoint(
								e,
								l,
								{
									progress: "Reported to parent",
									evidence: [event],
									artifacts: [],
									questions: [],
								},
								"complete",
							);

						const [intent] =
							await tx`update agent_event set finalized=true where branch=${branch} and id=${event} and revision=${revision} and kind=${kind} and sender=${e.agentId ?? null} returning expires_at`;
						if (!intent) throw Error("Unverified terminal event");
						// Sample after all lock waits so expiry rolls back the close and parent wake.
						const authority = await pin(tx, e, true);
						// Goals pinned both assignments and their credentials during close.
						const live = await branchDeadline(tx);
						const cutoff = Math.min(
							live?.cutoff.getTime() ?? 0,
							authority.mandateExpiresAt.getTime(),
							intent.expires_at.getTime(),
							claim.deadline.getTime(),
							guard.cutoff(),
						);
						const [time] = await tx`select clock_timestamp() as now`;
						if (
							!(
								Math.max(time.now.getTime(), Date.now(), clock().getTime()) <
								cutoff
							)
						)
							throw Error("Stale lease");
						signal.throwIfAborted();
						return kind === "work.declined"
							? ("declined" as const)
							: ("complete" as const);
					});
				},
			},
			db,
			e,
			null,
			l,
			clock,
			guard.cutoff,
			[],
			true,
		);
		const tracedRuntime = tracer ? tracer.wrapRuntime(runtime) : runtime;
		running = true;
		const status = guard.status(await run(tracedRuntime, turn));
		await tracer?.finish({ status, aborted: signal.aborted, db });
		return status;
	} catch (error) {
		if (running && error instanceof CredentialExpired) {
			await tracer?.finish({
				status: "interrupted",
				error,
				aborted: signal.aborted,
				db,
			});
			return "interrupted";
		}
		await tracer?.finish({
			status: "error",
			error,
			aborted: signal.aborted,
			db,
		});
		throw error;
	}
}
