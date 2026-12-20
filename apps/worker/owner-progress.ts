import type { SQL } from "bun";
import { pin } from "../../packages/commitments/goals/authority";
import { type Execution, ExecutionDenied } from "../../packages/identity";
import { ownerExpiry } from "./owner-resolution";

// A started operation and a current lease are observable. Neither proves
// liveness, progress towards completion, or an answer from the peer.
export async function readOwnerProgress(
	db: SQL,
	clock: () => Date,
	root: Execution,
	session: string | undefined,
	revision: number,
) {
	if (
		typeof session !== "string" ||
		!session.trim() ||
		session.includes("\0") ||
		!root.agentId ||
		root.sourceId !== null ||
		!Number.isSafeInteger(revision) ||
		revision < 1 ||
		revision > 2147483647
	)
		return null;
	try {
		return await db.begin(async (tx) => {
			const [goal] = await tx`select id,deadline,resource from commitment_goal
 where person_id=${root.personId} and workspace_id=${root.workspaceId} and goal_id=${root.goalId}
 and revision=${revision} and status='active' for share`;
			if (!goal) return null;
			const owner = await ownerExpiry(tx, session, root);
			if (owner === null) return null;
			const primary = await pin(tx, root, true);
			if (!primary.initiative) return null;
			// The goal lock serializes steering, lease changes and effect admission.
			// Require one direct branch of the waiting primary and its original request.
			// No operation-to-lease link survives takeover. Withhold on later attempts.
			const branches =
				await tx`select c.id,c.lease_end,q.expires_at,a.receiver,b.agent_id,b.agent_revision
 from commitment_task p join agent_task r on r.task=p.id
 join agent_roster roster on roster.person_id=${root.personId} and roster.primary_id=r.agent_id
 join commitment_task c on c.parent=p.id and c.goal=p.goal
 join agent_task a on a.task=c.id and a.root_id=r.agent_id and a.attempts=1 and a.sender=${root.executionId} and a.receiver=c.execution
 join agent_assignment b on b.execution_id=a.receiver and b.agent_id=a.agent_id and b.person_id=roster.person_id
 join agent_event q on q.branch=c.id and q.correlation=p.id and q.kind='delegation.requested'
 and q.revision=c.revision and q.sender=r.agent_id and q.recipient=a.agent_id and q.owner_id=roster.person_id
 where p.goal=${goal.id} and p.parent is null and p.revision=${revision} and p.state='waiting' and p.execution is null and p.fence is null
 and r.agent_id=${root.agentId} and r.root_id=r.agent_id and a.agent_id<>r.agent_id
 and c.state='ready' and c.revision=p.revision and c.fence is not null and c.lease_end is not null
 and not exists(select from commitment_task t where t.goal=p.goal and t.id<>c.id and t.parent is not null and t.state in ('ready','waiting'))
 and not exists(select from agent_event e where e.branch=c.id and e.kind in ('work.completed','work.declined'))
 limit 2 for share of roster,q,a,b,r,c,p`;
			if (branches.length !== 1) return null;
			const [child] = branches;
			const peer = await pin(
				tx,
				{
					...root,
					executionId: child.receiver,
					agentId: child.agent_id,
					agentRevision: String(child.agent_revision),
				},
				true,
			);
			if (!peer.initiative) return null;
			const cutoff = Math.min(
				owner,
				goal.deadline.getTime(),
				child.lease_end.getTime(),
				child.expires_at.getTime(),
				primary.mandateExpiresAt.getTime(),
				primary.sessionExpiresAt?.getTime() ?? Infinity,
				peer.mandateExpiresAt.getTime(),
				peer.sessionExpiresAt?.getTime() ?? Infinity,
			);
			// Count each side before matching. An orphan hold or an unresolved
			// effect with missing billing evidence must withhold the entire view.
			const effects =
				await tx`select f.operation_id,f.task,f.revision,f.capability
 from commitment_task t join commitment_effect f on f.task=t.id
 where t.goal=${goal.id} and f.evidence is null limit 2 for share of f`;
			const [effect] = effects;
			if (
				effects.length !== 1 ||
				effect.task !== child.id ||
				effect.revision !== revision ||
				effect.capability !== "compute"
			)
				return null;
			const holds =
				await tx`select operation_id,state,maximum::float8 as held,resource,grant_revision,invalid
 from billing_receipts where person_id=${root.personId} and workspace_id=${root.workspaceId} and goal_id=${root.goalId}
 and state in ('started','pending','reserved') limit 2 for share`;
			const [work] = holds;
			if (
				holds.length !== 1 ||
				work.operation_id !== effect.operation_id ||
				work.invalid ||
				work.state !== "started" ||
				work.resource !== goal.resource ||
				work.grant_revision !== root.grantRevision ||
				!Number.isSafeInteger(work.held) ||
				work.held <= 0
			)
				return null;
			const [now] = await tx`select clock_timestamp() as at`;
			if (!(Math.max(now.at.getTime(), Date.now(), clock().getTime()) < cutoff))
				return null;
			return {
				revision,
				primary: "waiting",
				activity: "compute-started",
				resource: goal.resource as string,
				held: work.held as number,
			} as const;
		});
	} catch (error) {
		if (error instanceof ExecutionDenied) return null;
		throw error;
	}
}
