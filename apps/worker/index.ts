import type { SQL } from "bun";
import { Billing } from "../../packages/billing";
import { type Change, Events } from "../../packages/commitments/events";
import { Goals } from "../../packages/commitments/goals";
import { pin } from "../../packages/commitments/goals/authority";
import type { Execution } from "../../packages/identity";
import { type Runtime, run, type Turn } from "../../packages/runtime";
import { joined, withCommitments } from "./tools";

interface Host {
	db: SQL;
	clock(): Date;
	key(scope: Execution): Uint8Array;
	leaseMs: number;
	start(turn: Turn): Omit<Runtime, "goals" | "billing">;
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
		(source &&
			(!source.sourceId ||
				source.personId !== direct.personId ||
				source.workspaceId !== direct.workspaceId ||
				source.goalId !== direct.goalId ||
				!source.grantRevision.startsWith(`${direct.grantRevision}/`)))
	)
		throw Error("Invalid worker scope");
	const { db, clock, key } = host;
	const events = new Events(db, key, clock);
	return {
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
			const admission = await db.begin(async (tx) => {
				const client = joined(tx);
				const sweep = new Events(client, key, clock);
				const { gaps } = await sweep.due(direct);
				if (source) gaps.push(...(await sweep.due(source)).gaps);
				const [root] =
					await tx`select t.id,g.revision,g.deadline,t.reason,t.lease_end,t.assignment,
 g.deadline<=clock_timestamp() as expired,
 exists(select from commitment_event ev where ev.task=t.id and ev.revision=g.revision and not ev.processed) as pending
 from commitment_goal g join commitment_task t on t.goal=g.id and t.parent is null
 where g.person_id=${direct.personId} and g.workspace_id=${direct.workspaceId}
 and g.goal_id=${direct.goalId} and g.status='active'`;
				if (!root) return { status: "idle", gaps };
				if (root.expired || root.deadline <= clock())
					return { status: "reassess", gaps };
				if (mode !== "request" && !root.pending && !root.lease_end)
					return { status: "idle", gaps };
				const autonomous = mode !== "request" || root.pending;
				if (
					autonomous &&
					(!root.assignment.capabilities.includes("initiative") ||
						!(await pin(tx, direct, true)).initiative)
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
				return { claim, gaps };
			});
			if (!admission.claim) return admission;
			const { claim, gaps } = admission;
			const deadline = claim.deadline.getTime();
			let expired = false;
			let grantCutoff = Number.POSITIVE_INFINITY;
			const turn: Turn = {
				claim,
				signal,
				execution: direct,
				trigger:
					mode === "request" && !claim.events.length ? "request" : "change",
			};
			const adapters = host.start({
				...turn,
				execution: structuredClone(direct),
				claim: structuredClone(claim),
			});
			const runtime = withCommitments(
				{
					...adapters,
					// The runtime checks the direct grant on every operation. A
					// source-bound turn also depends on the source remaining live.
					identity: {
						async recheck(scope) {
							const bound = source && scope.sourceId === null;
							const grant = bound
								? await adapters.identity.recheck(structuredClone(source))
								: null;
							const current = await adapters.identity.recheck(scope);
							// Neither clock can extend a grant beyond the other's cutoff.
							const now = Math.max(Date.now(), clock().getTime());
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
										grant.expiresAt instanceof Date &&
										grant.expiresAt.getTime() > now
									) ||
									(turn.trigger === "change" && grant.initiative !== true))
							)
								return null;
							if (!(current?.expiresAt instanceof Date)) return null;
							// A later read cannot extend authority already used by this turn.
							grantCutoff = Math.min(
								grantCutoff,
								current.expiresAt.getTime(),
								grant?.expiresAt.getTime() ?? Infinity,
							);
							return grantCutoff > now ? current : null;
						},
					},
					model: {
						profile: adapters.model.profile,
						levels: adapters.model.levels,
						stream(context, dispatch) {
							context.recent.push(JSON.stringify({ wake: claim.reason }));
							return adapters.model.stream(context, dispatch);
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
				() => grantCutoff,
			);
			const status = await run(runtime, turn);
			return {
				status: expired && status === "denied" ? "reassess" : status,
				reason: claim.reason,
				gaps,
			};
		},
	};
}
