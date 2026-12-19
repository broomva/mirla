import assert from "node:assert/strict";
import type { SQL } from "bun";
import type { Execution } from "../../../packages/identity";

export async function inspectQuestion(
	db: SQL,
	root: Execution,
	task: string,
	enabled: boolean | undefined,
	appointment: string,
	revision: string | undefined,
	citation: string | undefined,
	executed = false,
	pending = false,
) {
	const empty = {
		attempts: 0,
		sent: 0,
		answers: 0,
		views: 0,
		cited: false,
		scripted: true,
		answer: undefined as string | undefined,
	};
	if (enabled === undefined) return empty;
	const attempts =
		await db`select f.operation_id,w.evidence,f.evidence::jsonb->>'evidence' as journal,b.spent::int from commitment_effect f join billing_usage b using(operation_id) left join worker_receipt w using(operation_id) where f.task=${task} and f.capability='records.ask'`;
	for (const a of attempts) assert.equal(a.spent, 0);
	const causes =
		await db`select e.id,e.sender,h.version from agent_finding_subscription s join agent_finding_event e on e.correlation=s.record_id and e.cause=s.initial_revision and e.project=s.project and e.recipient=s.recipient
 join memory_disclosure d on d.grant_id=e.revision and d.author=e.sender and d.reader=e.recipient and d.current and d.withdrawn_at is null
 join memory_record m on m.revision=d.summary and m.subject='appointment' and m.assertion=${appointment}
 join memory_disclosure dep on dep.grant_id=${revision ?? null} and dep.author=e.sender and dep.project_id=e.project and dep.record_id<>d.record_id
 join commitment_task t on t.id=s.task join commitment_artifact h on h.goal=t.goal and h.version::text=t.assignment->'inputs'->>'itinerary' and h.resource=s.target and h.base is null
 where s.task=${task} and s.mandate=1 and s.target='itinerary' and s.recipient=${root.agentId ?? null} and e.owner_id=${root.personId}`;
	assert.equal(causes.length, 1);
	const turns = await db`select * from agent_finding_turn`;
	if (!enabled) {
		assert.equal(attempts.length + turns.length, 0);
		return empty;
	}
	const questions = await db`select * from agent_peer_question`;
	assert.equal(questions.length, turns.length);
	assert(questions.length <= 1);
	const [q] = questions;
	const answered = attempts.filter(
		(a: { evidence: string | null }) => a.evidence !== null,
	);
	assert.equal(answered.length, q?.result === "answer" ? 1 : 0);
	if (!q) return { ...empty, attempts: attempts.length };
	assert.equal(q.task, task);
	assert.equal(q.revision, revision);
	assert.equal(q.cause, causes[0].id);
	assert.equal(q.requester, root.agentId);
	assert.equal(q.responder, causes[0].sender);
	assert.equal(turns[0].operation_id, q.operation_id);
	assert.equal(turns[0].event, q.cause);
	assert.equal(turns[0].base, causes[0].version);
	assert.equal(turns[0].mandate, 1);
	assert(
		attempts.some(
			(a: { operation_id: string }) => a.operation_id === q.operation_id,
		),
	);
	assert.equal(
		turns[0].outcome,
		answered.length ? "yielded" : pending ? null : "stale",
	);
	if (!answered.length) assert.equal(q.result, pending ? null : "gap");
	else {
		assert.equal(answered[0].operation_id, q.operation_id);
		assert.equal(answered[0].evidence, answered[0].journal);
		assert.deepEqual(JSON.parse(answered[0].evidence), {
			[executed ? "asked" : "answered"]: q.operation_id,
		});
	}
	const views =
		await db`select o.operation from travel_observation o join travel_turn t on t.operation=o.operation where o.task=${task} and o.citation=${q.operation_id}`;
	if (views.length || citation === q.operation_id)
		assert.equal(answered.length, 1);
	return {
		...empty,
		attempts: attempts.length,
		sent: 1,
		answers: answered.length,
		answer: answered[0]?.operation_id as string | undefined,
		views: views.length,
		cited: citation === q.operation_id,
	};
}
