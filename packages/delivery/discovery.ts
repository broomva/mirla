import type { TransactionSQL } from "bun";
import { pin } from "../commitments/goals/authority";
import { type Execution, matchesFileSource } from "../identity";
import { attentionWindow } from "./attention";
import { topicStatus } from "./topics";

// Only the worker supplies these references, inside the private save transaction.
export async function discoveryRoute(
	tx: TransactionSQL,
	batch: string,
	direct: Execution,
): Promise<string | null> {
	if (!direct.agentId) return null;
	const [schema] =
		await tx`select to_regclass('delivery_discovery_policy') is not null as installed`;
	if (!schema.installed) return null;
	const [policy] =
		await tx`select p.revision from delivery_discovery_policy p join personal_batch b on b.subscription=p.subscription
 join identity_link l on l.link_id=p.link and l.channel=p.channel and l.person_id=${direct.personId} and l.revoked_at is null
 join agent_roster a on a.person_id=l.person_id and a.primary_id=${direct.agentId}
 where b.id=${batch} and p.allowed`;
	return policy?.revision ?? null;
}

export async function deliverDiscovery(
	tx: TransactionSQL,
	direct: Execution,
	source: Execution,
	batch: string,
	policy: string,
	current: (tx: TransactionSQL) => Promise<boolean>,
	signal: AbortSignal,
) {
	if (!direct.agentId || !matchesFileSource(direct, source)) return "denied";
	const [route] = await tx`select p.* from delivery_discovery_policy p
 join personal_batch b on b.subscription=p.subscription
 join identity_link l on l.link_id=p.link and l.channel=p.channel and l.person_id=${direct.personId} and l.revoked_at is null
 join agent_roster a on a.person_id=l.person_id and a.primary_id=${direct.agentId}
 where b.id=${batch} and p.revision=${policy} and p.allowed for share of p,l,a`;
	if (!route) return "denied";
	const attention = await attentionWindow(tx, direct.personId);
	if (!attention) return "attention_pending";
	const topic = await topicStatus(tx, direct.personId, route.topic);
	if (topic === "pending") return "attention_pending";
	if (topic === "closed" || attention.full) return "limited";
	const a = await pin(tx, direct, true),
		b = await pin(tx, source);
	if (
		!a.notify ||
		!a.initiative ||
		!b.notify ||
		!b.initiative ||
		!(await current(tx))
	)
		return "denied";
	signal.throwIfAborted();
	const [accepted] =
		await tx`with instant as materialized (select clock_timestamp() as at_time)
 insert into delivery_discovery_receipt(batch,subscription,operation_id,revision,version,policy,suggestion_person,agent_id,link,channel,recorded_at,notice)
 select w.batch,s.id,w.operation,w.revision,w.version,p.revision,s.person_id,r.primary_id,p.link,p.channel,at_time,
 'A decision is waiting. Review your private request.'
 from worker_discovery w join worker_owner_decision q using(batch)
 join personal_batch b on b.id=w.batch join personal_commitment s on s.id=b.subscription
 join delivery_discovery_policy p on p.subscription=s.id
 join agent_roster r on r.person_id=s.person_id
 join billing_receipts u on u.operation_id=w.operation cross join instant
 where w.batch=${batch} and w.state='started' and q.owner_id=s.person_id and q.revision=w.revision
 and w.agent_id=r.primary_id::text and w.agent_revision=${direct.agentRevision}
 and s.person_id=${source.personId} and s.workspace_id=${source.workspaceId} and s.goal_id=${source.goalId}
 and s.source=${source.sourceId} and s.grant_revision=${source.grantRevision} and s.cursor=w.version
 and s.state='active' and s.kind='discovery' and s.expires_at>at_time
 and u.state='settled' and not u.invalid and u.grant_revision=s.grant_revision
 and u.person_id=s.person_id and u.workspace_id=s.workspace_id and u.goal_id=s.goal_id
 and p.revision=${policy} and p.allowed and at_time>=p.opens_at and at_time<p.closes_at
 and delivery_quiet(p.zone,p.quiet_start,p.quiet_end,at_time) is not true
 and at_time>=${attention.start}::timestamptz and at_time<${attention.end_time}::timestamptz
 and (at_time>=${attention.wait_until ?? null}::timestamptz) is not false
 on conflict do nothing returning batch`;
	if (!accepted) return "withheld";
	if (!(await current(tx)) || signal.aborted)
		throw Error("Discovery delivery expired");
	return "notified";
}
