import assert from "node:assert/strict";
import type { SQL } from "bun";
import { joined } from "../../../apps/worker/tools";
import { Goals } from "../../../packages/commitments/goals";
import { pinTask } from "../../../packages/commitments/goals/agents";
import { billingIsolation } from "../../../packages/commitments/goals/authority";
import { Delivery } from "../../../packages/delivery";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import type { accounting } from "./responsive-proof";

export const historicalCases = [
	"exact",
	"missing",
	"wrong-operation",
	"wrong-revision",
	"wrong-evidence",
	"revoked",
	"invalid-execution",
] as const;
export type HistoricalCase = (typeof historicalCases)[number];

type Reference = {
	task: string;
	operation: string;
	revision: number;
	signal: string;
};

// Trusted local observation only. Never let Delivery.lookup seal an absent receipt.
async function reconcile(db: SQL, e: Execution, ref: Reference) {
	const { task, operation, revision, signal } = ref;
	return db.begin(billingIsolation, async (tx) => {
		const [goal] =
			await tx`select g.id from commitment_goal g join commitment_task t on t.goal=g.id
 where t.id=${task} and t.parent is null and g.person_id=${e.personId} and g.workspace_id=${e.workspaceId}
 and g.goal_id=${e.goalId} and g.status='active' and g.deadline>clock_timestamp()
 and g.revision=t.revision and g.revision>${revision} for update of g`;
		if (!goal) return false;
		const grant = await pinTask(tx, e, goal.id, task, true);
		if (!grant.notify) return false;
		const [match] = await tx`select from delivery_receipt r
 join reply_proof p on p.signal=${signal} and p.receipt=to_jsonb(r)
 join identity_link l on l.link_id=r.link and l.person_id=${e.personId} and l.channel=r.channel and l.revoked_at is null
 join delivery_result d on d.id=r.result and d.goal=r.goal and d.evidence=r.evidence
 join commitment_effect f on f.operation_id=r.operation_id and f.task=${task} and f.revision=d.goal_revision
 join billing_receipts b on b.operation_id=r.operation_id and b.grant_revision=d.grant_revision
 where r.operation_id=${operation} and r.goal=${goal.id} and r.channel='local' and r.outcome='accepted'
 and f.capability='notify' and f.evidence is null and f.revision=${revision} and d.grant_revision=${e.grantRevision}
 and b.person_id=${e.personId} and b.workspace_id=${e.workspaceId} and b.goal_id=${e.goalId}
 and b.state='pending' and not b.invalid for share of r,p,l,d`;
		if (!match) return false;
		// Goals.recover reads with a tagged query before opening its own transaction.
		const local = Object.assign(tx.bind(tx), joined(tx));
		const proof = await new Delivery(local).lookup(operation);
		if (proof?.actual !== 0) return false;
		const evidence = JSON.stringify(proof.result);
		const result = await new Goals(local).recover(
			operation,
			async () => ({ actual: proof.actual, evidence }),
			task,
		);
		assert.equal(result, evidence);
		assert((await pinTask(tx, e, goal.id, task, true)).notify);
		return true;
	});
}

type Ledger = Awaited<ReturnType<typeof accounting>>;
export async function historicalReply(
	db: SQL,
	direct: Execution,
	task: string,
	operation: string,
	mode: HistoricalCase,
	audit: (lookups: number, missing: boolean) => Promise<Ledger>,
	initial: Ledger,
	correction = "Recheck a different departure",
) {
	const signal = `history/${operation}`;
	if (mode !== "missing") {
		const rows =
			await db`insert into reply_proof(signal,receipt) select ${signal},
 case when ${mode === "wrong-operation"} then jsonb_set(to_jsonb(r),'{operation_id}',to_jsonb(gen_random_uuid()::text))
 when ${mode === "wrong-evidence"} then jsonb_set(to_jsonb(r),'{evidence}','"obsolete"'::jsonb)
 else to_jsonb(r) end from delivery_receipt r where operation_id=${operation} returning signal`;
		assert.equal(rows.length, 1);
	}
	if (mode === "revoked") {
		const links =
			await db`update identity_link set revoked_at=clock_timestamp() where link_id=(select link from delivery_receipt where operation_id=${operation}) returning link_id`;
		assert.equal(links.length, 1);
	}
	const snapshot = async () => {
		const [row] = await db`select to_jsonb(g) as goal,to_jsonb(t) as task,
 (select count(*)::int from commitment_effect f where f.task=t.id and f.revision=g.revision) as current_effects,
 (select jsonb_agg(ev order by enqueue_order) from commitment_event ev where ev.task=t.id) as events,
 (select jsonb_agg(a order by a.person_id,a.workspace_id,a.goal_id) from identity_authority a where a.goal_id=g.goal_id) as grants,
 (select jsonb_agg(r order by r.operation_id) from delivery_receipt r) as receipts,
 (select jsonb_agg(d order by d.id) from delivery_result d) as results
 from commitment_task t join commitment_goal g on g.id=t.goal where t.id=${task}`;
		return row;
	};
	const before = await snapshot();
	assert.equal(before.goal.revision, 2);
	assert.equal(before.goal.status, "active");
	assert.equal(before.goal.mandate.outcome, correction);
	assert.equal(before.current_effects, 0);
	assert.equal(before.task.state, "waiting");
	assert.equal(before.task.revision, 2);
	assert.equal(before.task.wake_at, null);
	const journal = JSON.parse(before.task.checkpoint.progress);
	assert.equal(journal.pending.id, operation);
	assert.equal(journal.pending.revision, 1);
	assert.equal(journal.decision, undefined);
	assert.deepEqual(before.task.checkpoint.evidence, []);
	assert.equal(before.results.length, 1);
	assert.equal(before.results[0].goal_revision, 1);
	const actor =
		mode === "invalid-execution"
			? { ...direct, executionId: crypto.randomUUID() }
			: direct;
	const attempt = () =>
		reconcile(db, actor, {
			task,
			operation,
			revision: mode === "wrong-revision" ? 2 : 1,
			signal,
		});
	const check = async () => {
		if (mode !== "invalid-execution") return attempt();
		await assert.rejects(attempt, ExecutionDenied);
		return false;
	};
	const settled = mode === "exact";
	const outcomes = await Promise.all([check(), check()]);
	assert.equal(outcomes.filter(Boolean).length, settled ? 1 : 0);
	assert.equal(await check(), false);
	assert.deepEqual(await snapshot(), before);
	const ledger = await audit(1, !settled);
	const other = (l: Ledger) =>
		l.operations.filter((x) => x.operation_id !== operation);
	assert.deepEqual(other(ledger), other(initial));
	const changes = await db`select operation from reply_settlement`;
	assert.deepEqual([...changes], settled ? [{ operation }] : []);
	return {
		operation,
		settlements: changes.length,
		revision: before.goal.revision,
		status: before.goal.status,
		state: before.task.state,
		...ledger,
	};
}
