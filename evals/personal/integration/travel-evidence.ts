import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { SQL } from "bun";
import type { Execution } from "../../../packages/identity";
import { checkPlan, initialPlan } from "./replan-grade";

// Reopen the entire disposable assignment without the planner's inputs or output.
export async function inspectTravel(db: SQL, root: Execution, peer: Execution) {
	const [{ active: peerActive }] =
		await db`select state='active' as active from agent_identity where agent_id=${peer.agentId ?? null}`;
	const goals =
		await db`select id,ceiling::int,revision from commitment_goal where goal_id=${root.goalId}`;
	assert.equal(goals.length, 1);
	const [{ id: goal, ceiling, revision }] = goals;
	assert.equal(ceiling, 16);
	assert.equal(revision, 1);
	const tasks =
		await db`select id,parent,assignment,share::int,state from commitment_task where goal=${goal} order by parent nulls first`;
	assert.equal(tasks.length, 2);
	const [planner, child] = tasks;
	assert.equal(planner.parent, null);
	assert.equal(planner.state, "waiting");
	assert.equal(planner.share, ceiling);
	assert.equal(child.parent, planner.id);
	assert.equal(child.state, "complete");
	assert.deepEqual(child.assignment.capabilities, [
		"compute",
		"initiative",
		"agents.message",
	]);
	const events = await db`select * from agent_event order by sequence`;
	assert.equal(events.length, 2);
	const [request, completion] = events;
	assert.equal(request.kind, "delegation.requested");
	assert.equal(request.sender, root.agentId);
	assert.equal(request.recipient, peer.agentId);
	assert.equal(request.correlation, planner.id);
	assert.equal(request.branch, child.id);
	assert.equal(completion.kind, "work.completed");
	assert.equal(completion.cause, request.id);
	assert.equal(completion.sender, peer.agentId);
	assert.equal(completion.recipient, root.agentId);
	assert.equal(completion.branch, child.id);
	assert.equal(completion.correlation, planner.id);
	assert.equal(request.revision, revision);
	assert.equal(completion.revision, revision);
	assert.equal(completion.finalized, true);
	assert.equal(completion.request.resource, "report");
	const report: string = completion.request.version;
	assert.deepEqual(child.assignment.inputs, { report });
	assert.deepEqual(planner.assignment.inputs, { report });
	const [source] =
		await db`select artifact,current,conflict from commitment_artifact where goal=${goal} and version=${report} and resource='report'`;
	assert(!source.conflict);
	const observations =
		await db`select b.id,s.id as subscription,c.event_id from personal_commitment s join personal_batch b on b.subscription=s.id
 join personal_evidence e on e.batch=b.id and e.subscription=s.id
 join personal_change c on c.version=e.version and c.resource=s.resource and c.source=s.source
 and c.person_id=s.person_id and c.workspace_id=s.workspace_id and c.goal_id=s.goal_id and c.grant_revision=s.grant_revision
 join commitment_event w on w.event_id=b.id::text and w.task=s.task and w.revision=s.revision and w.processed
 where s.task=${planner.id} and s.kind='watch' and s.resource='venue' and s.source='calendar' and c.version=1`;
	assert.equal(observations.length, 1);
	const [{ id: batch, subscription, event_id: event }] = observations;
	assert.equal(
		event,
		createHash("sha256")
			.update(report + source.artifact)
			.digest("hex"),
	);
	const wakeups =
		await db`select event_id from commitment_event where task=${planner.id} and revision=${revision} and processed order by event_id`;
	assert.deepEqual(
		wakeups.map((row: { event_id: string }) => row.event_id).sort(),
		[batch, `child/${child.id}`].sort(),
	);
	const ledger =
		await db`select operation_id,b.state,b.invalid,b.spent::int,b.held::int,b.person_id,b.workspace_id,b.goal_id,f.task,f.capability,f.evidence
 from billing_usage b full join commitment_effect f using(operation_id) order by operation_id`;
	let spent = 0,
		peerSpent = 0;
	for (const row of ledger) {
		assert.equal(row.state, "settled");
		assert.equal(row.invalid, false);
		assert(row.evidence);
		assert(Number.isSafeInteger(row.spent) && row.spent >= 0);
		assert.equal(row.held, 0);
		assert.equal(row.person_id, root.personId);
		assert.equal(row.workspace_id, root.workspaceId);
		assert.equal(row.goal_id, root.goalId);
		assert([planner.id, child.id].includes(row.task));
		assert(
			(row.task === child.id
				? child
				: planner
			).assignment.capabilities.includes(row.capability),
		);
		spent += row.spent;
		if (row.task === child.id) peerSpent += row.spent;
	}
	assert(spent <= ceiling && peerSpent <= child.share);
	// Totals alone cannot show that each actor actually paid for its own turn.
	for (const [task, capability, receipt] of [
		[planner.id, "watch_resource", { id: subscription }],
		[
			planner.id,
			"agents.delegate",
			{ branch: child.id, event: request.id, kind: request.kind },
		],
		[
			child.id,
			"agents.message",
			{ branch: child.id, event: completion.id, kind: completion.kind },
		],
	] as const) {
		const effects = ledger.filter(
			(row: { task: string; capability: string }) =>
				row.task === task && row.capability === capability,
		);
		assert.equal(effects.length, 1);
		const [effect] = effects;
		const [worker] =
			await db`select evidence from worker_receipt where operation_id=${effect.operation_id}`;
		assert(worker, "Missing worker receipt");
		assert.equal(worker.evidence, JSON.parse(effect.evidence).evidence);
		assert.deepEqual(JSON.parse(worker.evidence), receipt);
		assert(
			ledger.some(
				(row: { task: string; capability: string; evidence: string }) =>
					row.task === task &&
					row.capability === "compute" &&
					JSON.parse(row.evidence).decision?.name === capability,
			),
		);
	}
	const [counts] =
		await db`select (select count(*) from delivery_receipt)::int as notices,(select count(*) from delivery_result)::int as results,
 (select count(*) from personal_commitment)::int as watches,(select count(*) from personal_change)::int as changes,
 (select count(*) from personal_batch)::int as batches,(select count(*) from commitment_event where not processed)::int as pending`;
	assert.deepEqual(counts, {
		notices: 0,
		results: 0,
		watches: 1,
		changes: 1,
		batches: 1,
		pending: 0,
	});
	const plans =
		await db`select version,base,artifact,current,conflict from commitment_artifact where goal=${goal} and resource='itinerary' order by base nulls first`;
	const [prior, plan] = plans;
	assert.equal(prior.artifact, initialPlan);
	assert.equal(prior.base, null);
	assert(!prior.conflict);
	const publications = await db`select * from travel_revision`;
	assert.equal(plans.length, 1 + publications.length);
	assert(publications.length <= 1);
	assert.equal(prior.current, !plan);
	if (plan) {
		assert(peerActive && source.current && plan.current && !plan.conflict);
		assert.equal(plan.base, prior.version);
		const [proof] = publications;
		assert.equal(proof.batch, batch);
		assert.equal(proof.completion, completion.id);
		assert.equal(proof.plan, plan.version);
		const effect = ledger.find(
			(row: { operation_id: string }) => row.operation_id === proof.operation,
		);
		assert.equal(effect.task, planner.id);
		assert.equal(effect.capability, "publish");
		assert.equal(JSON.parse(effect.evidence).artifact, plan.version);
	}
	const checks = plan
		? checkPlan(plan.artifact, JSON.parse(source.artifact))
		: null;
	return {
		goal,
		current: source.current,
		peerActive,
		ledger: [...ledger],
		task: planner.id,
		branch: child.id,
		event,
		batch,
		report,
		completion: completion.id,
		version: (plan ?? prior).version,
		artifact: (plan ?? prior).artifact,
		checks,
		grade: checks === null ? "pending" : checks.feasible ? "passed" : "failed",
		spent,
		peerSpent,
		held: 0,
		ceiling,
		notices: counts.notices,
		operations: ledger.length,
		publications: publications.length,
	};
}
