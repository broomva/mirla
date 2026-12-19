import assert from "node:assert/strict";
import type { SQL } from "bun";
import type { Execution } from "../../../packages/identity";

// Reconstruct the grant and both tool receipts independently of the adapter.
export async function inspectProject(
	db: SQL,
	root: Execution,
	task: string,
	expected: string,
	withAppointment = false,
) {
	const grants =
		await db`select d.grant_id,d.record_id,d.project_id,d.base,d.author,d.reader,d.current,e.id as publication,d.withdrawn_at is not null as withdrawn,
 m.assertion,m.subject,least(d.expires_at,m.expires_at,e.expires_at)>clock_timestamp() as unexpired
 from memory_disclosure d join memory_record m on m.revision=d.summary and m.agent_id=d.author
 join agent_finding_event e on e.revision=d.grant_id and e.kind='evidence.published'
 and e.cause is not distinct from d.base and e.owner_id=d.person_id and e.sender=d.author and e.recipient=d.reader and e.project=d.project_id and e.correlation=d.record_id
 join agent_identity a on a.agent_id=d.author and a.revision=d.author_revision and a.state='active'
 join agent_identity r on r.agent_id=d.reader and r.revision=d.reader_revision and r.state='active'
 join workspace_project p on p.project_id=d.project_id and p.agent_id=d.author and p.deleted_at is null
 join workspace_head h on h.project_id=d.project_id and h.revision_id=m.original
 where d.person_id=${root.personId} and d.workspace_id=${root.workspaceId} and d.goal_id=${root.goalId}
 and d.authority=${root.grantRevision} and (not ${withAppointment} or m.subject<>'appointment') and d.published_at is not null order by d.base nulls first`;
	const [grant, successor] = grants;
	assert(grant);
	assert.equal(grant.base, null);
	assert.equal(grants.length, grant.current ? 1 : 2);
	assert.equal(grant.reader, root.agentId);
	assert.notEqual(grant.author, root.agentId);
	assert.equal(grant.subject, "transit");
	assert.equal(grant.assertion, expected);
	if (successor) {
		assert(
			successor.current && !successor.withdrawn && successor.unexpired,
			"Invalid or expired successor finding",
		);
		assert.equal(successor.base, grant.grant_id);
		for (const key of [
			"record_id",
			"author",
			"reader",
			"project_id",
			"subject",
		])
			assert.equal(successor[key], grant[key]);
		assert.deepEqual(JSON.parse(successor.assertion), { closed: "rail" });
	}
	const receipts =
		await db`select w.operation_id,w.evidence,f.capability,f.evidence::jsonb->>'evidence' as journal,b.spent::int
 from worker_receipt w join commitment_effect f using(operation_id) join billing_usage b using(operation_id)
 where f.task=${task} and f.revision=1 and f.capability in ('records.discover','records.open')`;
	const discoveries = receipts.filter(
		(r: { capability: string }) => r.capability === "records.discover",
	);
	const opens = receipts.filter(
		(r: { capability: string }) => r.capability === "records.open",
	);
	assert(opens.length <= discoveries.length && discoveries.length <= 1);
	const discovery = discoveries[0]?.operation_id;
	const opened = opens[0]?.operation_id;
	for (const row of receipts) {
		assert.equal(row.evidence, row.journal);
		const listing = row.capability === "records.discover";
		assert.equal(row.spent, listing ? 0 : 1);
		assert.deepEqual(
			JSON.parse(row.evidence),
			listing
				? {
						discovery,
						subject: grant.subject,
						recordId: grant.record_id,
						revision: grant.grant_id,
					}
				: { opened, discovery, revision: grant.grant_id },
		);
	}
	const views =
		await db`select l.operation,l.discovery,t.operation as turn from travel_listing l left join travel_turn t on t.operation=l.operation order by l.operation`;
	for (const view of views) {
		assert.equal(view.operation, view.turn);
		assert.equal(view.discovery, discovery);
	}
	if (opened) assert(views.length);
	return {
		metadataViews: views.map((v: { operation: string }) => v.operation),
		discovery,
		opened,
		revision: grant.grant_id,
		publication: grant.publication,
		successor: successor?.grant_id ?? null,
		recordCurrent: grant.current && !grant.withdrawn && grant.unexpired,
		withdrawn: grant.withdrawn,
	};
}
