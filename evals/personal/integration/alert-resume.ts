import type { TransactionSQL } from "bun";
import { joined } from "../../../apps/worker/tools";
import { Goals } from "../../../packages/commitments/goals";
import type { Execution } from "../../../packages/identity";
import { fundingProof } from "./alert-funding";

// A settled rollback identifies one wake. The worker must reserve new
// compute and publication charges independently of the original attempt.
async function rollback(
	tx: TransactionSQL,
	watch: string,
	request: { change: string } | { wake: string },
) {
	const [row] =
		await tx`select f.task,f.revision,p.operation_id,p.change_id,b.id as batch,
 'resume/'||p.operation_id as wake
 from alert_publication p join commitment_effect f using(operation_id)
 join billing_receipts u using(operation_id)
 join commitment_task t on t.id=f.task join commitment_goal g on g.id=t.goal
 join personal_commitment s on s.task=t.id and s.revision=g.revision and s.resource=p.watch
 join personal_change c on c.resource=p.watch and c.event_id=p.change_id
 and c.person_id=s.person_id and c.workspace_id=s.workspace_id and c.goal_id=s.goal_id
 and c.source=s.source and c.grant_revision=s.grant_revision
 join personal_evidence e on e.subscription=s.id and e.version=c.version
 join personal_batch b on b.id=e.batch and b.subscription=s.id
 join commitment_event original on original.task=t.id and original.revision=g.revision
 and original.event_id=b.id::text and original.processed
 where p.watch=${watch} and p.version is null and pg_xact_status(p.writer)='aborted'
 and f.capability='publish' and f.revision=g.revision and g.status='active'
 and f.evidence=${JSON.stringify({ evidence: "rolled-back" })}
 and u.state='settled' and u.spent=1 and not u.invalid
 and s.state='active' and s.expires_at>clock_timestamp()
 and not exists(select from alert_publication x where x.watch=p.watch and x.change_id=p.change_id and x.version is not null)
 and not exists(select from commitment_artifact a where a.goal=g.id and a.resource='alert/'||(c.event_id::jsonb->>0))
 and (${
		"change" in request
			? tx`p.change_id=${request.change} and t.fence is null
 and not exists(select from alert_resume r where r.operation_id=p.operation_id)`
			: tx`'resume/'||p.operation_id=${request.wake}
 and exists(select from alert_resume r where r.operation_id=p.operation_id and r.change_id=p.change_id and r.batch=b.id)`
 })
 for share of p,f,u,s,c,e,b,original`;
	return row;
}

async function stoppedTurn(
	tx: TransactionSQL,
	watch: string,
	request: { change: string } | { wake: string },
) {
	const row = await fundingProof(tx, watch, request);
	if (!row) return null;
	if (row.original !== row.batch) {
		const prior = await rollback(tx, watch, { wake: row.original });
		if (
			!prior ||
			prior.batch !== row.batch ||
			prior.change_id !== row.change_id
		)
			return null;
	}
	return row;
}

export function resumeProof(tx: TransactionSQL, watch: string, wake: string) {
	return wake.startsWith("fund/")
		? stoppedTurn(tx, watch, { wake })
		: rollback(tx, watch, { wake });
}

export async function queueResume(
	tx: TransactionSQL,
	root: Execution,
	watch: string,
	change: string,
) {
	const [ready] =
		await tx`select from commitment_goal g join commitment_task t on t.goal=g.id
 where t.parent is null and g.person_id=${root.personId} and g.workspace_id=${root.workspaceId}
 and g.goal_id=${root.goalId} and t.fence is null and g.status='active'
 and not exists(select from commitment_event where not processed)
 and not exists(select from commitment_effect where evidence is null)
 and (select count(*) from billing_balances where resource=g.resource and available>=3
 and ((kind='person' and owner_id=g.person_id) or (kind='workspace' and owner_id=g.workspace_id)))=2
 and t.share >= 3+(select coalesce(sum(spent+held),0) from billing_usage)
 for update of g,t`;
	if (!ready) return false;
	const stopped = await stoppedTurn(tx, watch, { change });
	if (stopped) {
		if (
			!(await new Goals(joined(tx)).wake(
				root,
				stopped.task,
				stopped.revision,
				stopped.retry,
			))
		)
			return false;
		await tx`update alert_turn set requeued=true where fence=${stopped.fence}`;
		return true;
	}
	const old = await rollback(tx, watch, { change });
	if (
		!old ||
		!(await new Goals(joined(tx)).wake(root, old.task, old.revision, old.wake))
	)
		return false;
	await tx`insert into alert_resume(operation_id,change_id,batch) values(${old.operation_id},${change},${old.batch})`;
	return true;
}
