import type { SQL, TransactionSQL } from "bun";
import { Goals, type Lease } from "../../packages/commitments/goals";
import { pinTask } from "../../packages/commitments/goals/agents";
import { pin } from "../../packages/commitments/goals/authority";
import { type Execution, ExecutionDenied } from "../../packages/identity";
import { pinFinding } from "../../packages/memory/records";
import { joined } from "./tools";

type Finding = NonNullable<Awaited<ReturnType<typeof pinFinding>>>;

// Trusted host bindings. The caller must pin its own input and base artifact
// in this transaction. Neither the request nor the peer chooses the execution.
export interface PeerDecision {
	root: Execution;
	peer: Execution;
	lease: Lease;
	operation: string;
	cause: string;
	base: string;
	revision: string;
	current(tx: TransactionSQL): Promise<Finding | null>;
	accepts(finding: Finding): boolean;
}

// Keep the goal before the task in the lock order, including on takeover.
async function claim(tx: TransactionSQL, { root, lease: l }: PeerDecision) {
	const [goal] =
		await tx`select id from commitment_goal where id=(select goal from commitment_task where id=${l.task})
 and person_id=${root.personId} and workspace_id=${root.workspaceId} and goal_id=${root.goalId}
 and revision=${l.revision} and status='active' and deadline>clock_timestamp() for update`;
	if (!goal) return false;
	const [live] =
		await tx`select from commitment_task where id=${l.task} and goal=${goal.id} and parent is null
 and execution=${root.executionId} and revision=${l.revision} and fence=${l.fence} and lease_end>clock_timestamp()
 and assignment->'capabilities' ? 'records.ask' for update`;
	return !!live && (await pinTask(tx, root, goal.id, l.task, true)).initiative;
}

async function peerDependency(tx: TransactionSQL, r: PeerDecision) {
	const { root, peer, revision } = r;
	if (
		!root.agentId ||
		!peer.agentId ||
		root.agentId === peer.agentId ||
		root.personId !== peer.personId ||
		root.workspaceId !== peer.workspaceId ||
		root.goalId !== peer.goalId ||
		root.grantRevision !== peer.grantRevision
	)
		return null;
	const source = await r.current(tx);
	if (!source || source.author !== peer.agentId) return null;
	const [trigger] =
		await tx`select from agent_finding_subscription s join agent_finding_event e
 on e.correlation=s.record_id and e.project=s.project and e.cause=s.initial_revision and e.recipient=s.recipient
 join commitment_task t on t.id=s.task join commitment_artifact a on a.goal=t.goal and a.resource=s.target
 where s.task=${r.lease.task} and s.mandate=${r.lease.revision} and s.authority=${root.grantRevision}
 and s.agent_revision=${root.agentRevision ?? null} and e.id=${r.cause} and e.revision=${source.revision}
 and e.sender=${peer.agentId} and e.recipient=${root.agentId} and e.owner_id=${root.personId}
 and a.version=${r.base} and a.current and not a.conflict
 and least(e.expires_at,s.expires_at)>clock_timestamp() for share of s,e,a`;
	if (!trigger) return null;
	try {
		if (!(await pin(tx, peer, true)).initiative) return null;
	} catch (error) {
		if (error instanceof ExecutionDenied) return null;
		throw error;
	}
	const [lock] =
		await tx`select pg_try_advisory_xact_lock(hashtextextended(${peer.agentId},0)) as acquired`;
	if (!lock.acquired) return "busy" as const;
	const dependency = await pinFinding(tx, root, revision);
	if (
		!dependency ||
		dependency.author !== peer.agentId ||
		dependency.projectId !== source.projectId ||
		dependency.recordId === source.recordId ||
		dependency.subject === source.subject ||
		!r.accepts(dependency)
	)
		return null;
	const alternatives =
		await tx`select d.grant_id from memory_disclosure d join memory_record m on m.revision=d.summary and m.agent_id=d.author
 where d.project_id=${source.projectId} and d.reader=${root.agentId} and d.current and m.subject=${dependency.subject} and m.assertion<>${dependency.assertion}`;
	for (const other of alternatives)
		if (await pinFinding(tx, root, other.grant_id)) return null;
	return { source, dependency };
}

// Admit once while the zero-cost ask still has its temporary hold. An explicit
// original request deadline can outlive this claim. It is never reset on retry.
export async function admitPeerDecision(
	tx: TransactionSQL,
	r: PeerDecision,
	deadline?: Date,
) {
	const { root, peer, lease: l, operation, cause, base, revision } = r;
	if (deadline && !Number.isFinite(deadline.getTime())) return false;
	if (!(await claim(tx, r))) return false;
	const scope = await peerDependency(tx, r);
	if (!scope || scope === "busy") return false;
	const remaining = await new Goals(joined(tx)).available(root, l);
	const [row] = await tx`with eligible as (
 select t.id,least(coalesce(${deadline ?? null}::timestamptz,t.lease_end),g.deadline,${scope.source.expiresAt},${scope.dependency.expiresAt},e.expires_at,s.expires_at) as until_at,b.held,t.lease_end
 from commitment_task t join commitment_goal g on t.goal=g.id join commitment_effect f on f.task=t.id and f.revision=t.revision
 join billing_usage b using(operation_id) join agent_finding_subscription s on s.task=t.id and s.mandate=t.revision
 join agent_finding_event e on e.id=${cause} and e.project=s.project and e.correlation=s.record_id and e.cause=s.initial_revision
 where t.id=${l.task} and t.fence=${l.fence} and f.operation_id=${operation} and f.capability='records.ask'
 and e.revision=${scope.source.revision} and e.sender=${peer.agentId ?? null} and e.recipient=${root.agentId ?? null}
 and b.state='started' and not b.invalid
 ), turn as (
 insert into agent_finding_turn(task,mandate,event,operation_id,fence,base)
 select id,${l.revision},${cause},${operation},${l.fence},${base} from eligible where least(until_at,lease_end)>clock_timestamp()
 on conflict do nothing returning task
 ), question as (
 insert into agent_peer_question(operation_id,task,cause,requester,responder,revision,deadline,remaining)
 select ${operation},task,${cause},${root.agentId ?? null},${peer.agentId ?? null},${revision},until_at,${remaining}+held
 from turn join eligible on task=id returning id,deadline
 ) insert into worker_peer_decision(question,deadline) select id,deadline from question returning question`;
	return !!row;
}

function asked(r: PeerDecision) {
	return JSON.stringify({ asked: r.operation });
}

async function request(tx: TransactionSQL, r: PeerDecision) {
	if (!(await claim(tx, r))) return null;
	const { root, peer, lease: l, operation, cause, base, revision } = r;
	const [row] =
		await tx`select q.id,q.result,q.deadline>clock_timestamp() as timely,t.outcome,t.fence=${l.fence} as original,
 q.remaining,j.task,j.maximum,j.available,j.operation
 from agent_peer_question q join worker_peer_decision j on j.question=q.id
 join agent_finding_turn t using(operation_id) join commitment_effect f on f.operation_id=q.operation_id and f.task=q.task
 join billing_receipts b on b.operation_id=q.operation_id
 where q.operation_id=${operation} and q.task=${l.task} and q.cause=${cause} and q.revision=${revision} and q.deadline<=j.deadline
 and t.task=q.task and t.event=q.cause and t.mandate=${l.revision} and f.revision=t.mandate and t.base=${base}
 and q.requester=${root.agentId ?? null} and q.responder=${peer.agentId ?? null}
 and f.capability='records.ask' and f.evidence::jsonb->>'evidence'=${asked(r)} and b.state='settled' and not b.invalid and b.spent=0
 for update of q,t,j for share of f,b`;
	return row;
}

// Never infer a decision from an answer-shaped string or a missing operation.
async function decision(tx: TransactionSQL, r: PeerDecision, id: string) {
	const { root, peer, lease: l } = r;
	const [proof] =
		await tx`select f.evidence::jsonb->'decision' as proposal,j.revision,b.spent::float8 as spent
 from worker_peer_decision j join commitment_task child on child.id=j.task and child.parent=${l.task} and child.revision=${l.revision} and child.state='cancelled'
 join agent_task a on a.task=j.task and a.receiver=${peer.executionId} and a.sender=${root.executionId}
 and a.agent_id=${peer.agentId ?? null} and a.root_id=${root.agentId ?? null}
 join commitment_effect f on f.operation_id=j.operation and f.task=j.task and f.revision=child.revision and f.capability='compute'
 join billing_receipts b on b.operation_id=f.operation_id
 where j.question=${id} and j.maximum=child.share and j.maximum=b.maximum and b.state='settled' and not b.invalid
 for share of j,child,a,f,b`;
	const d = proof?.proposal;
	// Both allowed variants contain exactly the tag and one string field.
	if (!d || typeof d !== "object" || Object.keys(d).length !== 2) return null;
	if (
		d.kind === "yield" &&
		typeof d.question === "string" &&
		(proof.revision === r.revision ||
			(proof.revision === null && proof.spent === 0))
	)
		return false;
	if (
		d.kind !== "answer" ||
		typeof d.text !== "string" ||
		proof.revision !== r.revision
	)
		return null;
	return d.text === "confirm";
}

type Open = (lease: Lease, operation: string) => Promise<string | null>;
export interface PeerWork {
	maximum: number;
	outcome: string;
	run(task: string, open: Open): Promise<void>;
}

// Bind the exact started child operation before exposing the approved projection.
// A denied read still leaves a trace of the zero-cost runtime operation.
async function expose(
	tx: TransactionSQL,
	r: PeerDecision,
	task: string,
	l: Lease,
	operation: string,
) {
	const q = await request(tx, r);
	if (
		!q?.original ||
		q.task !== task ||
		l.task !== task ||
		q.operation ||
		q.result ||
		q.outcome
	)
		return null;
	const [bound] =
		await tx`update worker_peer_decision j set operation=${operation}
 from commitment_task t join commitment_effect f on f.task=t.id and f.revision=t.revision
 join billing_receipts b using(operation_id)
 where j.question=${q.id} and t.id=j.task and t.parent=${r.lease.task} and t.execution=${r.peer.executionId}
 and t.revision=${r.lease.revision} and t.fence=${l.fence} and t.lease_end>clock_timestamp()
 and f.operation_id=${operation} and f.capability='compute' and b.state='started' and not b.invalid and b.maximum=j.maximum
 returning t.goal`;
	if (!bound || !q.timely) return null;
	try {
		if (!(await pinTask(tx, r.peer, bound.goal, task, true)).initiative)
			return null;
	} catch (error) {
		if (error instanceof ExecutionDenied) return null;
		throw error;
	}
	const scope = await peerDependency(tx, r);
	if (!scope || scope === "busy") return null;
	const { subject, revision, assertion } = scope.dependency;
	const [exposed] =
		await tx`update worker_peer_decision j set revision=${revision}
 from commitment_task t join commitment_task c on c.parent=t.id join agent_peer_question q on q.task=t.id
 where j.question=q.id and q.id=${q.id} and q.result is null and j.operation=${operation} and j.task=c.id and j.revision is null
 and t.fence=${r.lease.fence} and c.fence=${l.fence} and least(t.lease_end,c.lease_end,q.deadline)>clock_timestamp() returning j.task`;
	return exposed ? JSON.stringify({ subject, revision, assertion }) : null;
}

// Allocate once under the original fence. Never open a model or delegate on takeover.
export async function settlePeerDecision(
	db: SQL,
	r: PeerDecision,
	prepare: () => PeerWork,
) {
	const start = await db.begin(async (tx) => {
		const q = await request(tx, r);
		if (
			!q?.original ||
			q.result ||
			q.outcome ||
			q.maximum !== null ||
			!q.timely
		)
			return null;
		const scope = await peerDependency(tx, r);
		if (!scope || scope === "busy") return null;
		const work = prepare();
		const { maximum, outcome } = work;
		if (!Number.isSafeInteger(maximum) || maximum <= 0)
			throw Error("Invalid peer maximum");
		const goals = new Goals(joined(tx));
		const available = Math.min(
			Number(q.remaining),
			await goals.available(r.root, r.lease),
		);
		const task =
			maximum <= available
				? await goals.delegate(
						r.root,
						r.lease,
						{
							outcome,
							stop: "One local decision",
							inputs: {},
							capabilities: ["compute", "initiative"],
						},
						maximum,
						r.peer,
					)
				: null;
		const [allocated] =
			await tx`update worker_peer_decision j set task=${task},maximum=${maximum},available=${available}
 from commitment_task t join agent_peer_question q on q.task=t.id
 where j.question=q.id and q.id=${q.id} and j.maximum is null and t.fence=${r.lease.fence}
 and least(t.lease_end,q.deadline)>clock_timestamp() returning j.question`;
		if (!allocated) throw Error("Peer allocation expired");
		return task ? { task, work } : null;
	});
	if (start)
		await start.work.run(start.task, (l, operation) =>
			db.begin((tx) => expose(tx, r, start.task, l, operation)),
		);
	return db.begin(async (tx) => {
		const q = await request(tx, r);
		if (!q || q.result || q.outcome) return;
		// Allocation and its journal update commit together. An unallocated
		// request can close on loss of authority or expiry. A missing operation
		// on an allocated task, by contrast, is never proof of refusal.
		if (
			!q.task &&
			q.maximum === null &&
			q.timely &&
			(await peerDependency(tx, r))
		)
			return;
		if (
			!q.task &&
			q.maximum !== null &&
			Number(q.maximum) <= Number(q.available)
		)
			return;
		const proposed = q.task ? await decision(tx, r, q.id) : false;
		if (proposed === null) return;
		const scope = proposed && q.timely && (await peerDependency(tx, r));
		// Contention is temporary. Leave the original question open for reconciliation.
		if (scope === "busy") return;
		const [row] =
			await tx`update agent_peer_question q set result=case when ${!!scope} and q.deadline>clock_timestamp() then 'answer' else 'gap' end
 from commitment_task t join commitment_goal g on g.id=t.goal
 where q.id=${q.id} and q.result is null and t.id=q.task and t.fence=${r.lease.fence} and least(t.lease_end,g.deadline)>clock_timestamp() returning q.result`;
		if (!row) return;
		const ok = row.result === "answer";
		await tx`update agent_finding_turn set outcome=${ok ? "yielded" : "stale"} where operation_id=${r.operation}`;
		if (ok)
			await tx`insert into worker_receipt(operation_id,evidence) values(${r.operation},${asked(r)})`;
	});
}

// Call inside the same transaction as each exposure or effect.
export async function confirmedPeer(tx: TransactionSQL, r: PeerDecision) {
	const q = await request(tx, r);
	if (
		!q?.timely ||
		q.result !== "answer" ||
		q.outcome !== "yielded" ||
		!(await decision(tx, r, q.id))
	)
		return null;
	const scope = await peerDependency(tx, r);
	if (!scope || scope === "busy") return null;
	const [row] =
		await tx`select from worker_receipt w join agent_peer_question q using(operation_id) join commitment_task t on t.id=q.task
 where w.operation_id=${r.operation} and w.evidence=${asked(r)} and t.fence=${r.lease.fence} and least(t.lease_end,q.deadline)>clock_timestamp() for share of w`;
	if (!row) return null;
	const { subject, revision, assertion } = scope.dependency;
	return { subject, revision, assertion };
}
