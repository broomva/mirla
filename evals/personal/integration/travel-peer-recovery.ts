import assert from "node:assert/strict";
import type { SQL } from "bun";
import type { Project } from "./travel-records";

export type RecoveryTrial =
	"recover" | "withdraw" | "missing" | "permission" | "expired";
export type ExitTrial = RecoveryTrial | "deadline";
export class PeerInterruption extends Error {}

// Independent snapshot for grading only. Never give a replacement the old
// worker's decision, operation ID or completion frame.
async function snapshot(db: SQL) {
	const rows =
		await db`select t.lease_end::text as lease_end,q.deadline::text as deadline,q.id as question,q.operation_id as request,q.result,p.task,f.operation_id as operation,b.spent::int,f.evidence,
 p.deadline::text as admitted,p.operation as linked,p.revision as exposed,q.revision,a.agent_id as actor,t.fence,t.lease_end>clock_timestamp() as live,
 t.checkpoint->>'progress' as progress,x.fence as original,
 exists(select from worker_receipt w where w.operation_id=q.operation_id) as received
 from agent_peer_question q join worker_peer_decision p on p.question=q.id
 join agent_finding_turn x on x.operation_id=q.operation_id and x.task=q.task
 join commitment_task t on t.id=q.task join commitment_task child on child.parent=t.id and child.id=p.task and child.state='cancelled'
 join agent_task a on a.task=p.task and a.agent_id=q.responder and a.root_id=q.requester
 join commitment_effect f on f.task=p.task and f.capability='compute'
 join billing_usage b on b.operation_id=f.operation_id and b.state='settled' and not b.invalid and b.held=0
 join commitment_effect r on r.task=q.task and r.operation_id=q.operation_id and r.capability='records.ask'
 join billing_usage u on u.operation_id=r.operation_id and u.state='settled' and not u.invalid and u.held=0 and u.spent=0`;
	assert.equal(rows.length, 1);
	const [row] = rows;
	const {
		question,
		request,
		task,
		operation,
		spent,
		actor,
		revision,
		evidence,
		original,
	} = row;
	assert.equal(row.exposed, revision);
	return {
		row,
		receipt: {
			admitted: row.admitted,
			deadline: row.deadline,
			linked: row.linked,
			question,
			request,
			task,
			operation,
			spent,
			actor,
			revision,
			evidence,
			original,
		},
	};
}
export async function interruptLease(
	p: Project,
	trial: ExitTrial,
	expiry: "forced" | "natural" = "forced",
) {
	const { db, task } = p.team;
	const { row, receipt: original } = await snapshot(db);
	const receipt = {
		...original,
		leaseEnd: new Date(row.lease_end).toISOString(),
	};
	assert.equal(receipt.deadline, receipt.admitted);
	assert(row.live && row.fence === receipt.original);
	assert.equal(row.result, null);
	assert.equal(row.received, false);
	assert.equal(row.linked, receipt.operation);
	const checkpoint = JSON.parse(row.progress);
	assert.equal(checkpoint.pending.id, receipt.request);
	assert.equal(checkpoint.pending.proposal.name, "records.ask");
	assert.equal((await db`select from travel_revision`).length, 0);
	if (trial === "withdraw") assert(await p.team.withdraw(p.ref.revision));
	if (trial === "missing") {
		assert.equal(
			(
				await db`update worker_peer_decision set operation=null where question=${receipt.question} and operation=${receipt.operation} returning question`
			).length,
			1,
		);
		receipt.linked = null;
	}
	if (trial === "permission")
		assert.equal(
			(
				await db`update identity_source set active=false where source_id='transit' and active returning source_id`
			).length,
			1,
		);
	if (trial === "expired" && expiry === "forced") {
		const rows =
			await db`update agent_peer_question set deadline=clock_timestamp() where id=${receipt.question} and deadline>clock_timestamp() returning deadline::text as deadline`;
		assert.equal(rows.length, 1);
		receipt.deadline = rows[0].deadline;
	}
	if (expiry === "natural") {
		// Permit one early timer wake. Eligibility always comes from PostgreSQL.
		const remaining = async () => {
			const [state] = await db`select q.deadline>clock_timestamp() as current,
 ceil(extract(epoch from t.lease_end-clock_timestamp())*1000)::int as ms
 from commitment_task t join agent_peer_question q on q.task=t.id
 where t.id=${task} and t.fence=${receipt.original} and q.id=${receipt.question}
 and t.lease_end::text=${row.lease_end} and q.deadline::text=${row.deadline}`;
			assert(state);
			return state;
		};
		let state = await remaining();
		assert(state.ms > 0 && state.ms <= 5000);
		for (let i = 0; i < 2 && state.ms > 0; i++) {
			assert(state.ms <= 5000);
			await Bun.sleep(state.ms + 20);
			state = await remaining();
		}
		assert(state.ms <= 0);
		assert.equal(state.current, trial !== "expired" && trial !== "deadline");
		return receipt;
	}
	// Force eligibility, not a wall-clock wait or a process kill.
	const [expired] =
		await db`update commitment_task set lease_end=clock_timestamp() where id=${task} and fence=${receipt.original} and lease_end>clock_timestamp() returning id`;
	assert(expired);
	return receipt;
}
export type Interrupted = Awaited<ReturnType<typeof interruptLease>>;
export async function inspectInterruption(db: SQL, before: Interrupted) {
	const { row, receipt } = await snapshot(db);
	const { leaseEnd, ...original } = before;
	assert.deepEqual(receipt, original);
	assert.equal(row.received, row.result === "answer");
	if (row.result !== null) assert.equal(row.linked, receipt.operation);
	const { question, request, task, operation, spent } = receipt;
	return {
		question,
		request,
		task,
		operation,
		spent,
		leaseEnd,
		deadline: new Date(receipt.deadline).toISOString(),
		result: row.result ?? "pending",
	};
}
