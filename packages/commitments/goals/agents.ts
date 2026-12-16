import type { TransactionSQL } from "bun";
import type { Execution } from "../../identity";
import { ledger, pin } from "./authority";

// The goal lock serializes handoffs. Pin both original credentials even
// after the sender yields its lease to wait for a result.
async function sender(tx: TransactionSQL, id: string) {
	const [e] =
		await tx`select x.person_id as "personId",x.workspace_id as "workspaceId",x.goal_id as "goalId",
 x.source_id as "sourceId",x.grant_revision as "grantRevision",x.execution_id as "executionId",
 b.agent_id as "agentId",b.agent_revision as "agentRevision"
 from identity_execution x join agent_assignment b using(execution_id,person_id) where x.execution_id=${id}`;
	if (!e || !(await pin(tx, e)).initiative) throw Error("Delegation revoked");
}

export async function pinTask(
	tx: TransactionSQL,
	e: Execution,
	goal: string,
	task?: string,
	direct = false,
) {
	const authority = await pin(tx, e, direct);
	if (!e.agentId) return authority;
	const [binding] =
		await tx`select a.sender,a.receiver from agent_task a join commitment_task t on t.id=a.task
 where t.goal=${goal} and a.agent_id=${e.agentId} and
 (case when ${task ?? null}::uuid is null then t.parent is null else t.id=${task ?? null} end)`;
	if (!binding) throw Error("Task access denied");
	if (binding.sender) {
		if (binding.receiver !== e.executionId || !authority.initiative)
			throw Error("Task access denied");
		await sender(tx, binding.sender);
	}
	return authority;
}

export async function bindRoot(tx: TransactionSQL, e: Execution, task: string) {
	if (e.agentId)
		await tx`insert into agent_task(task,agent_id,root_id) values(${task},${e.agentId},${e.agentId})`;
}

export async function bindChild(
	tx: TransactionSQL,
	e: Execution,
	task: string,
	target?: Execution,
) {
	if (!e.agentId && !target) return;
	const receiver = target ?? e;
	if (
		!e.agentId ||
		!receiver.agentId ||
		(target && receiver.agentId === e.agentId) ||
		receiver.personId !== e.personId ||
		receiver.workspaceId !== e.workspaceId ||
		receiver.goalId !== e.goalId ||
		receiver.sourceId !== e.sourceId ||
		receiver.grantRevision !== e.grantRevision ||
		!(await pin(tx, e)).initiative ||
		!(await pin(tx, receiver)).initiative
	)
		throw Error("Delegation denied");
	await tx`insert into agent_task(task,agent_id,root_id,sender,receiver)
 values(${task},${receiver.agentId},${e.agentId},${e.executionId},${receiver.executionId})`;
}

export async function countClaim(
	tx: TransactionSQL,
	e: Execution,
	task: string,
) {
	if (!e.agentId) return;
	const [updated] =
		await tx`update agent_task set attempts=attempts+1 where task=${task} and attempts<8 returning task`;
	if (!updated) throw Error("Delegation attempts exhausted");
}

export async function agentRemaining(
	tx: TransactionSQL,
	task: string,
	resource: string,
) {
	const [row] =
		await tx`select min(b.available) as available from agent_task a join agent_balance b
 on b.agent_id in (a.agent_id,a.root_id) where a.task=${task} and b.resource=${resource}`;
	return (row.available ?? Number.MAX_SAFE_INTEGER) as number;
}

// Owner retirement is terminal. The caller holds the retired identity row.
// Cancel only goals rooted here, never the sender of an incoming branch.
export async function retireRoots(
	tx: TransactionSQL,
	person: string,
	agent: string,
) {
	const [schema] =
		await tx`select to_regclass('agent_task') is not null as installed,
to_regclass('personal_commitment') is not null as events`;
	if (!schema.installed) return;
	const roots = await tx`select g.id,g.workspace_id,g.goal_id,i.revision
from commitment_goal g join commitment_task t on t.goal=g.id and t.parent is null
join agent_task a on a.task=t.id join agent_identity i on i.agent_id=a.agent_id
where g.person_id=${person} and i.person_id=g.person_id and i.agent_id=${agent}
and i.state='retired' and g.status in ('active','paused') order by g.id for update of g`;
	for (const root of roots) {
		await tx`update commitment_goal set status='cancelled',revision=revision+1 where id=${root.id}`;
		await tx`insert into commitment_revision select id,revision,person_id,'web',status,mandate,deadline from commitment_goal where id=${root.id}`;
		await tx`update commitment_task set state='cancelled',reason='agent retired',wake_at=null,
execution=null,lease_end=null,fence=null,revision=revision+1 where goal=${root.id} and parent is null`;
		if (schema.events)
			await tx`update personal_commitment set state='cancelled',next_at=null
where task in (select id from commitment_task where goal=${root.id}) and state in ('active','paused')`;
		await ledger(tx).cancel({
			personId: person,
			workspaceId: root.workspace_id,
			goalId: root.goal_id,
			grantRevision: root.revision,
		});
	}
}
