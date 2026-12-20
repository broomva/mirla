import assert from "node:assert/strict";
import type { SQL } from "bun";
import { Goals } from "../../../packages/commitments/goals";
import { Delivery } from "../../../packages/delivery";
import type { Execution } from "../../../packages/identity";
import type { Decision } from "../../../packages/runtime";

export async function followUp(
	db: SQL,
	root: Execution,
	hour: number,
	allowed: boolean,
	ceiling = 2,
) {
	const [{ database }] = await db`select current_database() as database`;
	await db`create table attention_attempt(goal_id text,kind text,operation text,pid int)`;
	const [link] =
		await db`insert into identity_link(person_id,channel,subject,proof_id) values(${root.personId},'local','private','verified') returning link_id`;
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,notify,expires_at)
 values(${root.personId},${root.workspaceId},'departure',true,true,now()+interval '1 hour')`;
	const [x] =
		await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'session' from identity_authority where goal_id='departure' and person_id=${root.personId} and workspace_id=${root.workspaceId}
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	const [a] =
		await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${x.executionId},person_id,agent_id,revision from agent_identity where agent_id=${root.agentId}
 returning agent_id as "agentId",agent_revision as "agentRevision"`;
	const execution: Execution = { ...x, ...a };
	assert.equal(execution.agentId, root.agentId);
	assert.equal(execution.agentRevision, root.agentRevision);
	assert.equal(execution.personId, root.personId);
	const task = await new Goals(db).create(
		execution,
		{
			outcome: `Train at ${hour}:00. When should I leave to arrive 30 minutes early? Reply Leave at HH:MM`,
			success: "Correct time",
			stop: "One reply",
			audience: "owner",
			inputs: {},
			capabilities: ["compute", "notify"],
		},
		new Date(Date.now() + 120000),
		"tokens",
		ceiling,
	);
	await db`insert into delivery_policy(goal,evidence,preferences,interruption_cost,allowed,link,channel,opens_at,closes_at,fresh_until,zone)
 select t.goal,'departure','Direct','Requested',${allowed},l.link_id,l.channel,now()-interval '1 hour',now()+interval '1 hour',now()+interval '1 hour','UTC'
 from commitment_task t cross join identity_link l where t.id=${task} and l.link_id=${link.link_id} and l.person_id=${root.personId}`;
	return {
		linkId: link.link_id,
		database,
		routes: [{ execution, reply: true }],
	};
}

export async function verifyHeld(
	db: SQL,
	actor: Execution,
	branch: string,
	operation: string,
) {
	const live =
		await db`select from commitment_task t join agent_task a on a.task=t.id join commitment_effect f on f.task=t.id join billing_usage b using(operation_id)
where t.id=${branch} and t.execution=${actor.executionId} and a.agent_id=${actor.agentId} and t.lease_end>clock_timestamp() and f.operation_id=${operation} and f.capability='compute' and b.state='started' and b.held=1 and f.evidence is null
and not exists(select from agent_event where cause is not null)`;
	assert.equal(live.length, 1);
}
export async function observe(db: SQL, e: Execution, linkId: string) {
	const rows =
		await db`select d.operation_id,d.outcome,r.artifact,r.id from delivery_receipt d join delivery_result r on r.id=d.result and r.goal=d.goal join commitment_goal g on g.id=d.goal join identity_link l on l.link_id=d.link where d.link=${linkId} and g.workspace_id=${e.workspaceId} and g.goal_id=${e.goalId} and l.person_id=${e.personId} and d.channel='local' and r.grant_revision=${e.grantRevision} and g.person_id=l.person_id
 and exists(select from agent_roster where person_id=g.person_id and primary_id=${e.agentId})`;
	assert.equal(rows.length, 1);
	const [row] = rows;
	assert.equal(
		(await new Delivery(db).retrieve(e, row.id))?.artifact,
		row.artifact,
	);
	return row;
}

export async function accounting(
	db: SQL,
	scope: {
		root: Execution;
		peer: Execution;
		solo: boolean;
		recovery?: "exact" | "missing";
		lateLookups?: number;
		interrupted: boolean;
		operation: string;
		branch: string;
		proposal: Decision;
		receipt: { operation_id: string; artifact: string; outcome: string };
	},
) {
	const {
		root,
		peer,
		solo,
		interrupted,
		operation,
		branch,
		proposal,
		receipt: { operation_id: replyOperation, artifact, outcome },
	} = scope;
	const rows = [
		...(await db`select u.operation_id,u.goal_id,a.agent_id,f.task,f.capability,u.spent::int,u.held::int,u.state,u.invalid,f.evidence
 from billing_usage u full join commitment_effect f using(operation_id) left join agent_task a on a.task=f.task order by u.operation_id`),
	];
	const missing = scope.recovery === "missing";
	const expected = solo ? 2 : 4;
	assert.equal(rows.length, solo ? 3 : interrupted ? 6 : 7);
	assert(
		rows.every((x) =>
			missing && x.operation_id === replyOperation
				? x.state === "pending" &&
					x.held === 1 &&
					x.spent === null &&
					x.evidence === null &&
					!x.invalid
				: x.state === "settled" &&
					!x.invalid &&
					x.held === 0 &&
					x.spent === (x.capability === "compute" ? 1 : 0),
		),
	);
	const held = rows.find((x) => x.operation_id === operation);
	assert(held && held.task === branch && held.capability === "compute");
	// Steering can invalidate publication while the original decision still costs one unit.
	assert.deepEqual(JSON.parse(held.evidence).decision, proposal);
	const reply = rows.filter((x) => x.goal_id === "departure");
	assert.equal(reply.length, 2);
	const answer = reply.find((x) => x.capability === "compute");
	const notify = reply.find((x) => x.capability === "notify");
	assert(answer && notify && notify.operation_id === replyOperation);
	assert.deepEqual(JSON.parse(answer.evidence).decision, {
		kind: "answer",
		text: artifact,
	});
	if (!missing)
		assert.deepEqual(JSON.parse(JSON.parse(notify.evidence).evidence), {
			operation: replyOperation,
			outcome,
		});
	const attempts =
		await db`select kind,operation,pid from attention_attempt order by kind`;
	assert.deepEqual(
		attempts.map((x: { kind: string; operation: string }) => [
			x.kind,
			x.operation,
		]),
		[
			...Array.from(
				{ length: scope.recovery ? 1 + (scope.lateLookups ?? 0) : 0 },
				() => ["lookup", replyOperation],
			),
			["model", answer.operation_id],
			["notify", notify.operation_id],
		],
	);
	assert(
		attempts.at(-1).pid === attempts.at(-2).pid &&
			attempts.at(-1).pid !== process.pid,
	);
	if (scope.recovery)
		assert.equal(
			new Set([process.pid, ...attempts.map((a: { pid: number }) => a.pid)])
				.size,
			attempts.length,
		);
	const primary = rows.filter(
		(x) => x.agent_id === root.agentId && x.goal_id === root.goalId,
	);
	assert.deepEqual(
		primary.map((x) => x.capability).sort(),
		solo ? ["compute"] : ["agents.delegate", "compute", "compute"],
	);
	assert(reply.every((x) => x.agent_id === root.agentId));
	const receiver = rows.filter((x) => x.agent_id === peer.agentId);
	assert(receiver.every((x) => x.task === branch && x.goal_id === root.goalId));
	assert.deepEqual(
		receiver.map((x) => x.capability).sort(),
		solo ? [] : interrupted ? ["compute"] : ["agents.message", "compute"],
	);
	const balances =
		await db`select kind,spent,reserved,ceiling from billing_balances where resource='tokens' order by kind`;
	assert.deepEqual(
		[...balances],
		["person", "workspace"].map((kind) => ({
			kind,
			spent: expected,
			reserved: missing ? 1 : 0,
			ceiling: 50,
		})),
	);
	return {
		operations: rows.map(({ evidence, ...rest }) => rest),
		spent: balances[0].spent,
		held: balances[0].reserved,
		peerSpent: receiver.reduce((n, x) => n + x.spent, 0),
	};
}
