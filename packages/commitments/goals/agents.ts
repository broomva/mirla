import type { TransactionSQL } from "bun";
import type { Execution } from "../../identity";
import { CredentialExpired, pin } from "./authority";

// The goal lock serializes handoffs. Pin both original credentials even
// after the sender yields its lease to wait for a result.
async function sender(tx: TransactionSQL, id: string) {
	const [e] =
		await tx`select x.person_id as "personId",x.workspace_id as "workspaceId",x.goal_id as "goalId",
 x.source_id as "sourceId",x.grant_revision as "grantRevision",x.execution_id as "executionId",
 b.agent_id as "agentId",b.agent_revision as "agentRevision"
 from identity_execution x join agent_assignment b using(execution_id,person_id) where x.execution_id=${id}`;
	if (!e) throw new CredentialExpired("Delegation revoked");
	const grant = await pin(tx, e);
	if (!grant.initiative) throw Error("Delegation revoked");
	return grant.sessionExpiresAt;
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
		// A receiver acts under both pinned credentials, including after a session is shortened.
		const expiry = await sender(tx, binding.sender);
		if (
			expiry &&
			(!authority.sessionExpiresAt || expiry < authority.sessionExpiresAt)
		)
			return { ...authority, sessionExpiresAt: expiry };
	}
	return authority;
}

export async function bindRoot(tx: TransactionSQL, e: Execution, task: string) {
	if (e.agentId)
		await tx`insert into agent_task(task,agent_id,root_id) values(${task},${e.agentId},${e.agentId})`;
}

export class DelegationDenied extends Error {}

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
		throw new DelegationDenied("Delegation denied");
	await tx`insert into agent_task(task,agent_id,root_id,sender,receiver)
 values(${task},${receiver.agentId},${e.agentId},${e.executionId},${receiver.executionId})`;
}

export async function takeAttempt(
	tx: TransactionSQL,
	e: Execution,
	task: string,
) {
	if (!e.agentId) return true;
	const [updated] =
		await tx`update agent_task set attempts=attempts+1 where task=${task} and attempts<8 returning task`;
	return !!updated;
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
