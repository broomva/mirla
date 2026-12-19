import type { TransactionSQL } from "bun";
import { pinTask } from "../../packages/commitments/goals/agents";
import { pinFinding, type RecordRef } from "../../packages/memory/records";
import type { Turn } from "../../packages/runtime";

export interface AgentRecords extends RecordRef {
	projectId: string;
	author: string;
}

export interface RecordRead {
	discovery: string;
	opened?: string;
}

// The disclosure revision identifies the approved projection. Neither its
// contents nor the underlying workspace reference belong in the receipt.
export function recordMarker(
	{ discovery, opened }: RecordRead,
	revision: string,
) {
	return JSON.stringify({ recordGrant: revision, discovery, opened });
}

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function parseRecordMarker(value: string) {
	try {
		const { recordGrant, discovery, opened } = JSON.parse(value);
		const ref = { discovery, opened };
		if (
			typeof recordGrant !== "string" ||
			!uuid.test(recordGrant) ||
			typeof discovery !== "string" ||
			!uuid.test(discovery) ||
			(opened !== undefined &&
				(typeof opened !== "string" || !uuid.test(opened))) ||
			recordMarker(ref, recordGrant) !== value
		)
			return null;
		return { ref, revision: recordGrant };
	} catch {
		return null;
	}
}

export async function settledRecord(
	tx: TransactionSQL,
	l: { task: string; revision: number },
	handle: RecordRead,
	revision: string,
) {
	const [proof] =
		await tx`select from worker_receipt w join commitment_effect f using(operation_id) join billing_receipts b using(operation_id)
 where f.task=${l.task} and f.revision=${l.revision} and f.operation_id=${handle.opened ?? handle.discovery}
 and f.capability=${handle.opened ? "records.open" : "records.discover"}
 and w.evidence=${recordMarker(handle, revision)} and f.evidence::jsonb->>'evidence'=w.evidence
 and b.state='settled' and not b.invalid and b.spent=${handle.opened ? 1 : 0} for share of w,f,b`;
	return !!proof;
}
export async function recordRead(
	tx: TransactionSQL,
	turn: Turn,
	scope: AgentRecords,
	ref: RecordRead,
	write: boolean,
) {
	const {
		execution: e,
		claim: { lease: l },
	} = turn;
	if (!e.agentId || e.sourceId !== null) return null;
	const [goal] =
		await tx`select id,deadline from commitment_goal where id=(select goal from commitment_task where id=${l.task})
 and person_id=${e.personId} and workspace_id=${e.workspaceId} and goal_id=${e.goalId}
 and status='active' and revision=${l.revision} and deadline>clock_timestamp() for update`;
	if (!goal) return null;
	const [task] =
		await tx`select lease_end from commitment_task where id=${l.task} and goal=${goal.id} and parent is null and execution=${e.executionId}
 and revision=${l.revision} and fence=${l.fence} and lease_end>clock_timestamp()
 and assignment->'capabilities' ? 'records.discover'
 and (not ${!!ref.opened} or assignment->'capabilities' ? 'records.open') for update`;
	if (!task) return null;
	const grant = await pinTask(tx, e, goal.id, l.task, true);
	if (turn.trigger !== "request" && !grant.initiative) return null;

	if (
		(!write || ref.opened) &&
		!(await settledRecord(tx, l, { discovery: ref.discovery }, scope.revision))
	)
		return null;
	if (
		!write &&
		ref.opened &&
		!(await settledRecord(tx, l, ref, scope.revision))
	)
		return null;
	const finding = await pinFinding(tx, e, scope.revision);
	if (
		!finding ||
		finding.recordId !== scope.recordId ||
		finding.projectId !== scope.projectId ||
		finding.author !== scope.author ||
		finding.reader !== e.agentId
	)
		return null;
	const cutoff = new Date(
		Math.min(
			goal.deadline.getTime(),
			task.lease_end.getTime(),
			finding.expiresAt.getTime(),
			grant.mandateExpiresAt.getTime(),
			grant.sessionExpiresAt?.getTime() ?? Infinity,
		),
	);
	turn.signal.throwIfAborted();
	if (write) {
		// The task lock serializes duplicate calls. A lost receipt cannot justify a
		// second charge for a read already recorded by the runtime.
		const marker = recordMarker(ref, scope.revision);
		const [saved] = await tx`insert into worker_receipt(operation_id,evidence)
 select f.operation_id,${marker} from commitment_effect f join billing_receipts b using(operation_id)
 where f.operation_id=${ref.opened ?? ref.discovery} and f.task=${l.task} and f.revision=${l.revision}
 and f.capability=${ref.opened ? "records.open" : "records.discover"} and f.evidence is null
 and b.state='started' and not b.invalid and b.maximum=1 and clock_timestamp()<${cutoff}
 and not exists(select from commitment_effect old left join worker_receipt w using(operation_id)
 where old.task=f.task and old.revision=f.revision and old.capability=f.capability
 and (w.operation_id is not null or old.evidence::jsonb->>'evidence' like '{"recordGrant":%')) returning operation_id`;
		return saved ? marker : null;
	}
	const [live] = await tx`select where clock_timestamp()<${cutoff}`;
	return live
		? JSON.stringify({
				...ref,
				subject: finding.subject,
				assertion: ref.opened ? finding.assertion : undefined,
			})
		: null;
}
