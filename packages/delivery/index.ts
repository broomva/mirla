import type { SQL, TransactionSQL } from "bun";
import type { Lease } from "../commitments/goals";
import { pinTask } from "../commitments/goals/agents";
import { pin } from "../commitments/goals/authority";
import {
	type Execution,
	ExecutionDenied,
	matchesFileSource,
} from "../identity";
import type { EveTool, Proof } from "../runtime";
import { attentionWindow } from "./attention";
import { deliverDiscovery, discoveryRoute } from "./discovery";

import { topicStatus } from "./topics";

export { recordOfferReply } from "./attention";
export { recordTopicDecision } from "./topics";

export interface Review {
	revision: string;
	evidence: string;
	previous: string | null;
	preferences: string;
	interruptionCost: string;
	acknowledged: boolean;
}

export type Judgment = {
	work: boolean;
	reason: string;
} & (
	| { notify: false }
	| { notify: true; changed: string; whyNow: string; nextDecision: string }
);

function required(value: string) {
	if (typeof value !== "string" || !value.trim())
		throw Error("Missing delivery detail");
}

async function lock(tx: TransactionSQL, e: Execution) {
	const [goal] =
		await tx`select id,status from commitment_goal where person_id=${e.personId}
 and workspace_id=${e.workspaceId} and goal_id=${e.goalId} for update`;
	if (!goal) throw Error("Unknown goal");
	return goal;
}

function proof(
	id: string,
	outcome: string,
): Proof & { result: { evidence: string } } {
	return {
		actual: 0,
		result: {
			evidence: JSON.stringify({ operation: id, outcome }),
			...(outcome === "stale" ||
			outcome === "attention_pending" ||
			outcome === "limited"
				? { deferred: true as const }
				: {}),
		},
	};
}

// Trusted server API. No scheduling, inference or outbound transport.
export class Delivery {
	static readonly discoveryRoute = discoveryRoute;
	static readonly deliverDiscovery = deliverDiscovery;
	constructor(private readonly db: SQL) {}

	async review(execution: Execution): Promise<Review> {
		const e = structuredClone(execution);
		return this.db.begin(async (tx) => {
			const g = await lock(tx, e);
			await pinTask(tx, e, g.id, undefined, true);
			const [row] =
				await tx`select revision,evidence,previous,preferences,interruption_cost as "interruptionCost",acknowledged from delivery_policy where goal=${g.id}`;
			if (!row || g.status !== "active") throw Error("Review unavailable");
			return row;
		});
	}

	// Persist before asking for notify authority or reserving a send.
	async save(
		execution: Execution,
		lease: Lease,
		revision: string,
		artifact: string,
		judgment: Judgment,
	): Promise<string> {
		const [e, l, j] = structuredClone([execution, lease, judgment] as const);
		required(artifact);
		required(j.reason);
		if (typeof j.work !== "boolean" || typeof j.notify !== "boolean")
			throw Error("Invalid judgment");
		if (j.notify)
			for (const detail of [j.changed, j.whyNow, j.nextDecision])
				required(detail);
		return this.db.begin(async (tx) => {
			const g = await lock(tx, e);
			await pinTask(tx, e, g.id, undefined, true);
			const [saved] =
				await tx`insert into delivery_result(goal,goal_revision,fence,grant_revision,policy,evidence,artifact,judgment)
 select g.id,g.revision,t.fence,${e.grantRevision},p.revision,p.evidence,${artifact},${j}
 from commitment_goal g join commitment_task t on t.goal=g.id join delivery_policy p on p.goal=g.id
 where g.id=${g.id} and g.status='active' and g.revision=${l.revision} and t.id=${l.task} and t.parent is null
 and t.fence=${l.fence} and t.execution=${e.executionId} and p.revision=${revision}
 and clock_timestamp()<least(g.deadline,t.lease_end) for share of p returning id`;
			if (!saved) throw Error("Stale review");
			return saved.id;
		});
	}

	async retrieve(
		execution: Execution,
		id: string,
	): Promise<{ artifact: string; judgment: Judgment } | null> {
		const e = structuredClone(execution);
		return this.db.begin(async (tx) => {
			const g = await lock(tx, e);
			await pinTask(tx, e, g.id, undefined, true);
			const [row] =
				await tx`select artifact,judgment from delivery_result where goal=${g.id} and id=${id} and grant_revision=${e.grantRevision}`;
			return row ?? null;
		});
	}

	// Recovery only. The goal lock excludes a late send while sealing an absent
	// local receipt. A remote provider would need independent proof of absence.
	async lookup(id: string): Promise<Proof | null> {
		return this.db.begin(async (tx) => {
			const [g] =
				await tx`select g.id from commitment_goal g join commitment_task t on t.goal=g.id
 join commitment_effect f on f.task=t.id where f.operation_id=${id} and f.capability='notify'
 and t.parent is null for update of g`;
			if (!g) return null;
			await tx`insert into delivery_receipt(operation_id,goal,outcome)
 values(${id},${g.id},'abandoned') on conflict(operation_id) do nothing`;
			const [row] =
				await tx`select outcome from delivery_receipt where operation_id=${id}`;
			return proof(id, row.outcome);
		});
	}

	tool(
		execution: Execution,
		lease: Lease,
		result: string,
		simulate: "accept" | "reject" | "lose-response" = "accept",
	): EveTool {
		const [e, l] = structuredClone([execution, lease] as const);
		return {
			maximum: 1,
			run: async (text, d) => {
				const id = d.id;
				const supplied = structuredClone(d.deliverySource);
				const validScope =
					supplied === undefined || matchesFileSource(e, supplied);
				const source = validScope ? supplied : undefined;
				await d.guard();
				const receipt = await this.db.begin(async (tx) => {
					// Observe the original session without locking ahead of retirement.
					// Standalone callers may have no enclosing worker turn.
					const [initial] =
						await tx`select min(s."expiresAt") as expiry from identity_execution x
 join "session" s on s.id=x.session_id and s."userId"=x.person_id
 where x.execution_id in (${e.executionId},${source?.executionId ?? null}) and x.person_id=${e.personId}`;
					// Match retirement order and keep the primary stable through acceptance.
					const [roster] =
						await tx`select primary_id from agent_roster where person_id=${e.personId} for share`;
					const g = await lock(tx, e);
					const authority = await pinTask(tx, e, g.id, undefined, true);
					// Lock the bound source through receipt insertion. The earlier
					// guard cannot observe revocation or shortening during the wait.
					const files = source
						? await pin(tx, source).catch((error) => {
								if (error instanceof ExecutionDenied) return null;
								throw error;
							})
						: undefined;
					const [r] =
						await tx`select artifact from delivery_result where id=${result} and goal=${g.id} and grant_revision=${e.grantRevision}
 and fence=${l.fence} and goal_revision=${l.revision}`;
					if (!r || text !== r.artifact) throw Error("Result mismatch");
					d.signal.throwIfAborted();
					const [prior] =
						await tx`select result,outcome from delivery_receipt where operation_id=${id} and goal=${g.id}`;
					if (prior) {
						if (prior.result !== result) throw Error("Operation unavailable");
						return proof(id, prior.outcome);
					}
					const [op] =
						await tx`select from commitment_effect f join commitment_task t on t.id=f.task
 join billing_receipts b using(operation_id)
 where f.operation_id=${id} and f.capability='notify' and f.evidence is null and f.revision=${l.revision}
 and t.id=${l.task} and t.goal=${g.id} and t.parent is null and t.execution=${e.executionId}
 and t.fence=${l.fence} and b.grant_revision=${e.grantRevision} and b.state='started' and not b.invalid
 for update of b`;
					if (!op) throw Error("Operation unavailable");
					const [p] =
						await tx`select p.link,p.channel,to_jsonb(p) ? 'offer_topic' as topics,to_jsonb(p)->>'offer_topic' as topic,
 to_jsonb(p)->>'optional_suggestion' as optional,to_jsonb(p)->>'reply_execution' as reply,
 to_jsonb(p)->>'reply_fence' as reply_fence,to_jsonb(p)->>'proactive_agent' as proactive
 from delivery_policy p
 where p.goal=${g.id} for update`;
					const [link] =
						await tx`select link_id from identity_link where link_id=${p?.link ?? null}
 and channel=${p?.channel ?? null} and person_id=${e.personId} and revoked_at is null for share`;
					const eligible =
						validScope &&
						!!e.agentId &&
						!!roster &&
						(p?.reply != null || p?.reply_fence != null
							? p.reply === e.executionId && p.reply_fence === l.fence
							: authority.initiative &&
								(roster.primary_id === e.agentId ||
									p?.proactive === e.agentId));
					d.signal.throwIfAborted();
					const optional =
						p?.optional === "true" && p.reply == null && p.reply_fence == null;
					const attention = optional
						? await attentionWindow(tx, e.personId)
						: null;
					d.signal.throwIfAborted();
					const topic =
						attention && p.topics
							? await topicStatus(tx, e.personId, p.topic)
							: "open";
					d.signal.throwIfAborted();
					const window = d.commitWindow?.();
					const now = new Date(Math.max(Date.now(), window?.now ?? -Infinity));
					const cutoff = new Date(
						Math.min(
							authority.mandateExpiresAt.getTime(),
							authority.sessionExpiresAt?.getTime() ?? Infinity,
							files?.sessionExpiresAt?.getTime() ?? Infinity,
							files?.mandateExpiresAt.getTime() ?? Infinity,
							initial.expiry?.getTime() ?? Infinity,
							window?.cutoff ?? Infinity,
						),
					);
					const [row] =
						await tx`with instant as materialized (select clock_timestamp() as at_time)
 insert into delivery_receipt(operation_id,result,goal,evidence,link,channel,recorded_at,outcome
 ${optional ? tx`,suggestion_person` : tx``})
 select ${id},r.id,g.id,r.evidence,p.link,p.channel,at_time,
 case when ${files === null} or g.status<>'active' or g.revision<>r.goal_revision or p.revision is distinct from r.policy
 or greatest(at_time,${now}::timestamptz)>=least(g.deadline,t.lease_end,p.fresh_until,${cutoff}::timestamptz)
 or exists(select from commitment_task child where child.parent=t.id and child.revision=g.revision and child.state in ('ready','waiting'))
 or exists(select from commitment_event where task=t.id and not processed and revision=g.revision and observed_by is distinct from t.fence)
 then 'stale'
 when not ${authority.notify && eligible && !!link} or not p.allowed then 'denied'
 when p.acknowledged or p.evidence=p.previous or not (r.judgment->>'notify')::boolean then 'silent'
 when at_time<p.opens_at or at_time>=p.closes_at then 'window'
 when delivery_quiet(p.zone,p.quiet_start,p.quiet_end,at_time) then 'quiet'
 when exists(select from delivery_receipt where goal=g.id and evidence=r.evidence and outcome='accepted') then 'duplicate'
 when ${optional} and (${!attention || topic === "pending"} or at_time<${attention?.start ?? null}::timestamptz
 or at_time>=${attention?.end_time ?? null}::timestamptz) then 'attention_pending'
 when ${topic === "closed" || !!attention?.full} or at_time<${attention?.wait_until ?? null}::timestamptz then 'limited'
 else ${simulate === "reject" ? "rejected" : "accepted"} end
 ${optional ? tx`,${e.personId}` : tx``}
 from delivery_result r join commitment_goal g on g.id=r.goal join commitment_task t on t.goal=g.id
 left join delivery_policy p on p.goal=g.id cross join instant
 where r.id=${result} and t.id=${l.task} returning outcome`;
					d.signal.throwIfAborted();
					if (p?.reply && row.outcome === "accepted")
						await tx`update delivery_policy set allowed=false,reply_execution=null,reply_fence=null where goal=${g.id}`;
					return proof(id, row.outcome);
				});
				if (simulate === "lose-response")
					throw Error("Unknown delivery outcome");
				return { ...receipt.result, actual: receipt.actual };
			},
		};
	}
}
