import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { SQL } from "bun";
import type { Execution } from "../../../packages/identity";
import { checkPlan, initialPlan } from "./replan-grade";
import { inspectPeer } from "./travel-peer-proof";
import { type Interrupted, inspectInterruption } from "./travel-peer-recovery";
import { inspectQuestion } from "./travel-question-proof";
import { inspectProject } from "./travel-record-proof";

// A receipt shows that verification happened. Only the saved publication
// establishes which verification the planner used.
export function publicationCitation(
	publication: { completion: string | null } | undefined,
	direct: string | undefined,
	handoff: string | undefined,
	answer?: string,
) {
	if (!publication) return answer ?? handoff ?? direct ?? null;
	const id = publication.completion;
	assert(
		typeof id === "string" && id.length > 0,
		"Missing publication citation",
	);
	assert(
		id === direct || id === handoff || id === answer,
		"Unknown publication citation",
	);
	return id;
}

// Reopen the entire disposable assignment without the planner's inputs or output.
export async function inspectTravel(
	db: SQL,
	root: Execution,
	peer: Execution | null,
	choice?: {
		team: boolean;
		questions?: boolean;
		executed?: boolean;
		interrupted?: Interrupted;
		records?: boolean;
		resumed?: boolean;
	},
) {
	const [{ active: peerActive }] = !peer
		? [{ active: null }]
		: await db`select state='active' as active from agent_identity where agent_id=${peer.agentId ?? null}`;
	const goals =
		await db`select id,ceiling::int,revision,mandate from commitment_goal where goal_id=${root.goalId}`;
	assert.equal(goals.length, 1);
	const [{ id: goal, ceiling, revision }] = goals;
	assert.equal(ceiling, 16);
	assert.equal(revision, 1);
	const tasks =
		await db`select id,parent,assignment,share::int,state,reason from commitment_task where goal=${goal} order by parent nulls first`;
	assert.equal(tasks.length, peer || (choice?.executed && tasks[1]) ? 2 : 1);
	const [planner, child] = tasks;
	assert.equal(planner.parent, null);
	assert.deepEqual(goals[0].mandate, planner.assignment);
	assert.equal(planner.state, "waiting");
	assert.equal(planner.share, ceiling);
	const events = await db`select * from agent_event order by sequence`;
	const [request, completion] = events;
	const declined = choice?.team && completion?.kind === "work.declined";
	const handoff = declined ? undefined : completion?.id;
	const report: string = planner.assignment.inputs.report;
	if (peer) {
		assert.equal(child.parent, planner.id);
		assert.equal(child.state, declined ? "cancelled" : "complete");
		assert.deepEqual(child.assignment.capabilities, [
			"compute",
			"initiative",
			"agents.message",
		]);

		assert.equal(events.length, 2);

		assert.equal(request.kind, "delegation.requested");
		assert.equal(request.sender, root.agentId);
		assert.equal(request.recipient, peer.agentId);
		assert.equal(request.correlation, planner.id);
		assert.equal(request.branch, child.id);
		assert.equal(
			completion.kind,
			declined ? "work.declined" : "work.completed",
		);
		assert.equal(completion.cause, request.id);
		assert.equal(completion.sender, peer.agentId);
		assert.equal(completion.recipient, root.agentId);
		assert.equal(completion.branch, child.id);
		assert.equal(completion.correlation, planner.id);
		assert.equal(request.revision, revision);
		assert.equal(completion.revision, revision);
		assert.equal(completion.finalized, true);
		if (declined) assert(completion.request.gap);
		else {
			assert.equal(completion.request.resource, "report");
			assert.equal(completion.request.version, report);
		}
		assert.deepEqual(child.assignment.inputs, { report });
	} else {
		assert.equal(events.length, 0);
		if (!choice?.team)
			assert(
				!planner.assignment.capabilities.some((name: string) =>
					name.startsWith("agents."),
				),
			);
		const bindings =
			await db`select agent_id from agent_task where task=${planner.id} or not ${!!choice?.executed}`;
		assert.deepEqual([...bindings], [{ agent_id: root.agentId }]);
	}
	const paired = choice?.questions !== undefined;
	assert.deepEqual(planner.assignment.inputs, {
		report,
		...(paired ? { itinerary: planner.assignment.inputs.itinerary } : {}),
	});
	const [source] =
		await db`select artifact,current,conflict from commitment_artifact where goal=${goal} and version=${report} and resource='report'`;
	assert(!source.conflict);
	const turns = choice
		? await db`select t.*,f.task,f.evidence from travel_turn t join commitment_effect f on f.operation_id=t.operation where f.capability='compute' order by t.sequence`
		: [];
	const appointment = choice ? turns[0]?.appointment : source.artifact;
	const transit = choice
		? (
				await db`select closed,private_note from travel_transit where version=${report}`
			)[0]
		: null;
	if (choice) {
		assert(turns.length > 0);
		assert.deepEqual(JSON.parse(source.artifact), { closed: transit.closed });
		for (const t of turns) {
			assert.equal(t.task, planner.id);
			assert.equal(t.appointment, appointment);
			assert(t.tools.includes("transit.read"));
			assert.equal(t.tools.includes("records.ask"), !!choice.questions);
			assert.equal(t.tools.includes("agents.delegate"), choice.team);
			for (const tool of ["records.discover", "records.open"])
				assert.equal(t.tools.includes(tool), !!choice.records);
		}
	}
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
			.update(report + appointment)
			.digest("hex"),
	);
	const wakeups =
		await db`select event_id from commitment_event where task=${planner.id} and revision=${revision} and processed order by event_id`;
	assert.deepEqual(
		wakeups.map((row: { event_id: string }) => row.event_id).sort(),
		peer
			? [batch, `child/${child.id}`].sort()
			: [
					batch,
					...(paired ? ["travel/start"] : []),
					...(choice?.resumed && !choice.interrupted ? ["travel/recheck"] : []),
				].sort(),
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
		assert(tasks.some((t: { id: string }) => t.id === row.task));
		assert(
			(row.task === child?.id
				? child
				: planner
			).assignment.capabilities.includes(row.capability),
		);
		spent += row.spent;
		if (row.task === child?.id) peerSpent += row.spent;
	}
	assert(spent <= ceiling && peerSpent <= (child?.share ?? 0));
	// Totals alone cannot show that each actor actually paid for its own turn.
	const required: [string, string, object][] = [
		[planner.id, "watch_resource", { id: subscription }],
	];
	const method = choice ? "transit.read" : "calendar.read";
	const reads =
		await db`select w.operation_id from worker_receipt w join commitment_effect f using(operation_id) where f.capability=${method}`;
	assert(reads.length <= (peer && !choice ? 0 : 1));
	const direct = reads[0]?.operation_id;
	const publications = await db`select * from travel_revision`;
	const project = choice?.records
		? await inspectProject(db, root, planner.id, source.artifact, paired)
		: null;
	const interruption = choice?.interrupted
		? await inspectInterruption(db, choice.interrupted)
		: undefined;
	const question = await inspectQuestion(
		db,
		root,
		planner.id,
		choice?.questions,
		appointment,
		project?.revision,
		publications[0]?.completion,
		choice?.executed,
		interruption?.result === "pending",
	);
	const peerDecision = choice?.executed
		? await inspectPeer(
				db,
				root,
				planner.id,
				child?.id,
				peerSpent,
				question.answers,
			)
		: null;
	if (choice?.executed) question.scripted = false;
	if (question.cited) assert(project?.recordCurrent);
	const citation = publicationCitation(
		publications[0],
		direct,
		project?.opened ?? handoff,
		question.answer,
	);
	if (project?.opened && publications.length && citation === project.opened)
		assert(project.recordCurrent);

	if (peer) {
		required.push(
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
		);
	}
	if (direct) {
		required.push([
			planner.id,
			method,
			{ read: direct, version: report, batch },
		]);
	}
	const exposures =
		await db`select o.*,f.capability,f.task as actor from travel_observation o left join commitment_effect f on f.operation_id=o.operation order by o.operation,o.citation`;
	// A read may settle without enough budget for the next inference.
	if (!peer && citation && !exposures.length)
		assert.equal(planner.reason, "budget");
	else assert.equal(exposures.length > 0, !!citation);
	for (const row of exposures) {
		assert(row.task === planner.id || row.task === child?.id);
		assert.equal(row.actor, row.task);
		assert.equal(row.capability, "compute");
		assert.equal(row.report, report);
		if (row.task === child?.id) assert.equal(row.citation, request.id);
		else
			assert(
				row.citation === handoff ||
					row.citation === direct ||
					row.citation === project?.opened ||
					row.citation === question.answer,
			);
	}
	const plannerViews = new Set(
		exposures
			.filter((row: { task: string }) => row.task === planner.id)
			.map((x: { operation: string }) => x.operation),
	).size;
	const verifierViews = exposures.filter(
		(x: { task: string }) => x.task === child?.id,
	).length;
	if (declined) {
		assert(!source.current && direct && plannerViews > 0);
		assert.equal(verifierViews, 0);
	} else if (peer) assert(verifierViews > 0);
	else assert.equal(verifierViews, 0);
	for (const [task, capability, receipt] of required) {
		const effects = ledger.filter(
			(row: { task: string; capability: string; operation_id: string }) =>
				row.task === task &&
				row.capability === capability &&
				(capability !== method || row.operation_id === direct),
		);
		assert.equal(effects.length, 1);
		const [effect] = effects;
		if (capability === method) assert.equal(effect.spent, 1);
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
	if (paired) assert.equal(planner.assignment.inputs.itinerary, prior.version);
	assert.equal(prior.artifact, initialPlan);
	assert.equal(prior.base, null);
	assert(!prior.conflict);
	assert.equal(plans.length, 1 + publications.length);
	assert(publications.length <= 1);
	assert.equal(prior.current, !plan);
	if (plan) {
		assert(
			citation &&
				plannerViews > 0 &&
				(!peer || peerActive) &&
				source.current &&
				plan.current &&
				!plan.conflict,
		);
		assert.equal(plan.base, prior.version);
		const [proof] = publications;
		assert.equal(proof.batch, batch);
		assert(
			exposures.some(
				(x: { task: string; citation: string }) =>
					x.task === planner.id && x.citation === citation,
			),
		);
		assert.equal(proof.plan, plan.version);
		const effect = ledger.find(
			(row: { operation_id: string }) => row.operation_id === proof.operation,
		);
		assert.equal(effect.task, planner.id);
		assert.equal(effect.capability, "publish");
		assert.equal(JSON.parse(effect.evidence).artifact, plan.version);
	}
	const checks = plan
		? checkPlan(plan.artifact, JSON.parse(appointment))
		: null;
	if (choice) {
		assert(!JSON.stringify(ledger).includes(transit.private_note));
		assert.equal(
			turns.length,
			ledger.filter(
				(r: { task: string; capability: string }) =>
					r.task === planner.id && r.capability === "compute",
			).length - 2,
		);
		if (plan) {
			assert(transit.closed);
			assert(!JSON.parse(plan.artifact).legs.includes(transit.closed));
		}
	}
	const { outcome, success, stop, audience } = planner.assignment;
	return {
		conditions: {
			outcome,
			success,
			stop,
			audience,
			ceiling,
			prior: prior.artifact,
			update: appointment,
			finding: choice ? source.artifact : null,
		},
		goal,
		current: source.current,
		peerActive,
		turns: turns.map(
			(t: { operation: string; tools: string[]; evidence: string }) => ({
				operation: t.operation,
				opportunity: t.tools,
				choice: JSON.parse(t.evidence).decision,
			}),
		),
		ledger: [...ledger],
		task: planner.id,
		branch: child?.id ?? null,
		branchOutcome: completion?.kind ?? null,
		event,
		batch,
		report,
		completion: citation,
		stopReason: planner.reason,
		directReads: reads.length,
		discoveries: project?.discovery ? 1 : 0,
		opens: project?.opened ? 1 : 0,
		project,
		...(paired ? { question } : {}),
		...(choice?.executed ? { peerDecision } : {}),
		...(interruption ? { interruption } : {}),
		resumed: !!choice?.resumed,
		publishedCitation: publications[0]?.completion ?? null,
		plannerViews,
		verifierViews,
		exposures: [...exposures],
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
