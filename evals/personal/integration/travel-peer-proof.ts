import assert from "node:assert/strict";
import type { SQL } from "bun";
import type { Execution } from "../../../packages/identity";
import type { Decision } from "../../../packages/runtime";

export async function inspectPeer(
	db: SQL,
	root: Execution,
	task: string,
	child: string | undefined,
	spent: number,
	answers: number,
) {
	const rows =
		await db`select q.id,q.revision,q.responder,q.remaining::int,q.result,p.available::int,p.task,p.operation,p.maximum::int,p.revision as exposed
 from agent_peer_question q left join worker_peer_decision p on p.question=q.id where q.task=${task}`;
	const [q] = rows;
	if (!child) {
		assert.equal(spent + answers, 0);
		if (q) {
			assert.equal(q.result, "gap");
			assert.equal(q.task, null);
			assert.equal(q.operation, null);
			assert.equal(q.exposed, null);
			if (q.maximum !== null) assert(q.maximum > q.available);
		}
		return null;
	}
	assert(
		q &&
			q.task === child &&
			q.maximum <= q.available &&
			q.available <= q.remaining,
	);
	const effects =
		await db`select a.agent_id,a.attempts,a.root_id,t.state,t.assignment,t.share::int,f.operation_id,f.evidence::jsonb->'decision' as decision,b.spent::int
 from commitment_task t join agent_task a on a.task=t.id join commitment_effect f on f.task=t.id join billing_usage b using(operation_id)
 where t.id=${child} and t.parent=${task} and a.sender=${root.executionId} and f.capability='compute' and b.state='settled' and not b.invalid and b.held=0`;
	assert.equal(effects.length, 1);
	const [r] = effects;
	assert.equal(r.state, "cancelled");
	assert.equal(r.root_id, root.agentId);
	assert.equal(r.agent_id, q.responder);
	assert.equal(r.attempts, 1);
	assert.deepEqual(r.assignment.inputs, {});
	assert.deepEqual(r.assignment.capabilities, ["compute", "initiative"]);
	assert.equal(r.share, q.maximum);
	if (q.result === null && q.operation === null) {
		assert.equal(answers, 0);
		assert.equal(r.spent, spent);
		return null;
	}
	assert.equal(r.operation_id, q.operation);
	assert.equal(r.spent, spent);
	if (q.exposed === null) {
		assert.equal(answers, 0);
		assert.equal(spent, 0);
		assert.deepEqual(r.decision, { kind: "yield", question: "Unavailable" });
		return null;
	}
	assert.equal(q.exposed, q.revision);
	if (answers)
		assert.deepEqual(r.decision, { kind: "answer", text: "confirm" });
	return {
		actor: r.agent_id as string,
		operation: q.operation as string,
		task: child,
		revision: q.exposed as string,
		decision: r.decision as Decision,
		spent,
	};
}
