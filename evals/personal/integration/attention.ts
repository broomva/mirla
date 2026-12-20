import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import type { SQL } from "bun";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { Goals } from "../../../packages/commitments/goals";
import { Delivery } from "../../../packages/delivery";
import type { Execution } from "../../../packages/identity";
import {
	attentionProcess,
	type Route,
	senderLeaseMs,
} from "./attention-worker";

type Trial = "default" | "limited" | "lost" | "missing" | "routes" | "denied";
export type AttentionRace = {
	arm: "solo" | "team";
	topic: string;
	expected: "accepted" | "limited" | "denied";
	afterCommit(): Promise<void>;
	afterReset(): Promise<void>;
	observe?(input: { database: string; routes: Route[] }): Promise<void>;
};
async function prepare(db: SQL, trial: Trial, race?: AttentionRace) {
	await db.file(
		`${import.meta.dir}/../../../packages/delivery/migrations/025_attention.sql`,
	);
	await db`create table attention_attempt(goal_id text,kind text,operation text,pid int)`;
	await db`insert into identity_link(person_id,channel,subject,proof_id) values('owner','local','private','verified')`;
	const hours = race?.observe ? 26 : 1;
	const controls = trial === "routes" || trial === "denied";
	if (trial !== "default")
		await db`insert into delivery_attention values('owner',now()-interval '1 hour',now()+make_interval(hours=>${hours}),${controls ? 0 : 1},${trial !== "missing"})`;
	if (race) {
		for (const migration of ["026_backoff", "027_topics"])
			await db.file(
				`${import.meta.dir}/../../../packages/delivery/migrations/${migration}.sql`,
			);
		await db`insert into identity_link(person_id,channel,subject,proof_id) values('owner','alternate','second','verified')`;
		await db`insert into delivery_topic values('owner',${race.topic},true)`;
	}
	const goals = new Goals(db);
	const routes: Route[] = [];
	for (const item of ["train", "ferry"]) {
		const teammate = race?.arm === "team" && item === "ferry";
		const reply = controls && item === "train";
		await db`insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at)
 values('owner','space',${item},true,true,true,now()+make_interval(hours=>${hours}))`;
		const [e] =
			await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'session' from identity_authority where goal_id=${item}
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
		const [a] =
			await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${e.executionId},person_id,agent_id,revision from agent_identity where name=${teammate ? "Scout" : "Mirla"}
 returning agent_id as "agentId",agent_revision as "agentRevision"`;
		const execution: Execution = { ...e, ...a };
		const task = await goals.create(
			execution,
			{
				outcome: `Review ${item} change`,
				success: "Reviewed",
				stop: "One decision",
				audience: "owner",
				inputs: {},
				capabilities: ["compute", "initiative", "notify"],
			},
			new Date(Date.now() + (race?.observe ? 25 * 3600000 : 300000)),
			"tokens",
			4,
		);
		await db`insert into delivery_policy(goal,evidence,preferences,interruption_cost,allowed,link,channel,opens_at,closes_at,fresh_until,zone,optional_suggestion)
 select t.goal,${item},'Travel changes','Busy',${trial !== "denied"},l.link_id,l.channel,now()-interval '1 hour',now()+make_interval(hours=>${hours}),now()+make_interval(hours=>${hours}),'UTC',${trial !== "default" && (!controls || reply)}
 from commitment_task t cross join identity_link l where t.id=${task} and l.channel=${race && item === "ferry" ? "alternate" : "local"}`;
		if (race)
			await db`update delivery_policy set offer_topic=${race.topic},proactive_agent=${teammate ? execution.agentId : null} where goal=(select goal from commitment_task where id=${task})`;
		if (!reply) assert(await goals.wake(execution, task, 1, item));
		routes.push({ execution, reply });
	}
	return routes;
}

export async function replayAttention(
	db: SQL,
	trial: Trial,
	planner?: string,
	race?: AttentionRace,
) {
	const routes = await prepare(db, trial, race);
	const [{ database }] = await db`select current_database() as database`;
	const input = { database, routes };
	const lost = trial === "lost" || trial === "missing";
	let statuses = await attentionProcess({
		...input,
		planner,
		phase: lost ? "lose" : "send",
	});
	const ledger = async () => [
		...(await db`select b.goal_id,b.operation_id,f.capability,b.state,b.spent::int,b.held::int,b.invalid,f.evidence
 from billing_usage b full join commitment_effect f using(operation_id) order by b.operation_id`),
	];
	const receipts = async () => [
		...(await db`select d.*,r.artifact,r.fence,r.policy from delivery_receipt d
 join delivery_result r on r.id=d.result and r.goal=d.goal and r.evidence=d.evidence order by d.operation_id`),
	];
	const original = await receipts();
	assert.equal(original.length, 2);
	const before = await ledger();
	assert.equal(before.length, 4);
	await race?.afterCommit();
	if (lost) {
		assert.deepEqual(await attentionProcess({ ...input, phase: "idle" }), [
			"idle",
			"idle",
		]);
		const [clock] =
			await db`select count(*)::int as live,ceil(extract(epoch from max(lease_end)-clock_timestamp())*1000)::int as ms
 from commitment_task where lease_end>clock_timestamp()`;
		assert(clock.live === 2 && clock.ms > 0 && clock.ms <= senderLeaseMs);
		assert.deepEqual(await ledger(), before);
		await Bun.sleep(clock.ms + 30);
		statuses = await attentionProcess({ ...input, phase: "recover" });
	}
	assert(statuses);
	const after = await ledger();
	assert.equal(after.length, 4);
	const results = [];
	for (const [i, { execution: e }] of routes.entries()) {
		const [row] =
			await db`select t.id,t.state,g.status as goal_state,r.id as result,r.artifact,d.outcome,d.operation_id,d.suggestion_person,p.reply_execution,p.allowed
 from commitment_goal g join commitment_task t on t.goal=g.id join delivery_result r on r.goal=g.id
 join delivery_receipt d on d.result=r.id join delivery_policy p on p.goal=g.id where g.goal_id=${e.goalId}`;
		const delivery = new Delivery(db);
		const artifact = await delivery.retrieve(e, row.result);
		assert.equal(
			await delivery.retrieve(routes[1 - i].execution, row.result),
			null,
		);
		const controlled = trial === "routes" || trial === "denied";
		assert.equal(
			row.suggestion_person,
			controlled || trial === "default" ? null : e.personId,
		);
		if (routes[i].reply) {
			assert.equal(
				row.reply_execution,
				trial === "denied" ? e.executionId : null,
			);
			assert.equal(row.allowed, false);
		}
		assert.equal(artifact?.artifact, row.artifact);
		assert.equal(artifact?.judgment.notify, true);
		const model = after.find(
			(x) => x.goal_id === e.goalId && x.capability === "compute",
		);
		const send = after.find(
			(x) => x.goal_id === e.goalId && x.capability === "notify",
		);
		assert(model && send && model.spent === 1 && send.spent === 0);
		assert.equal(send.operation_id, row.operation_id);
		const observed = JSON.parse(send.evidence);
		assert.deepEqual(JSON.parse(observed.evidence), {
			operation: row.operation_id,
			outcome: row.outcome,
		});
		assert.equal(
			observed.deferred,
			["limited", "attention_pending"].includes(row.outcome) ? true : undefined,
		);
		const decision = JSON.parse(model.evidence).decision;
		assert.equal(decision.kind, "answer");
		assert.equal(decision.text, row.artifact);
		assert.deepEqual(
			before.find((x) => x.operation_id === model.operation_id),
			model,
		);
		const previous = before.find((x) => x.operation_id === send.operation_id);
		assert.equal(previous.state, lost ? "started" : "settled");
		assert.equal(previous.held, lost ? 1 : 0);
		const attempts =
			await db`select kind,operation,pid from attention_attempt where goal_id=${e.goalId} order by kind`;
		assert.deepEqual(
			attempts.map((x: { kind: string; operation: string }) => [
				x.kind,
				x.operation,
			]),
			lost
				? [
						["lookup", send.operation_id],
						["model", model.operation_id],
						["notify", send.operation_id],
					]
				: [
						["model", model.operation_id],
						["notify", send.operation_id],
					],
		);
		if (lost) assert.notEqual(attempts[0].pid, attempts[1].pid);
		assert.equal(await new Goals(db).wake(e, row.id, 1, e.goalId), false);
		results.push({
			goal: e.goalId,
			status: statuses[i],
			goalState: row.goal_state,
			accepted: row.outcome === "accepted",
			state: row.state,
			artifact: row.artifact,
			outcome: row.outcome,
			operation: send.operation_id,
			spent: model.spent + send.spent,
			held: model.held + send.held,
		});
	}
	assert(
		after.every((x) => x.state === "settled" && !x.invalid && x.held === 0),
	);
	assert.deepEqual(await attentionProcess({ ...input, phase: "idle" }), [
		"idle",
		"idle",
	]);
	assert.deepEqual(await ledger(), after);
	assert.deepEqual(await receipts(), original);
	const [audit] =
		await db`select (select count(*)::int from attention_attempt) as attempts,(select count(*)::int from delivery_result) as results,(select count(*)::int from delivery_receipt) as receipts`;
	assert.deepEqual(audit, { attempts: lost ? 6 : 4, results: 2, receipts: 2 });
	return { input, results, ledger, receipts };
}

export async function runWorkerAttention(
	trial: Trial = "lost",
	planner?: string,
) {
	assert(
		["default", "limited", "lost", "missing", "routes", "denied"].includes(
			trial,
		),
	);
	if (planner !== undefined) assert(isAbsolute(planner));
	let report!: Awaited<ReturnType<typeof replayAttention>>["results"];
	await syntheticTeam(
		scripted(() => wait),
		async ({ db }) => {
			const {
				input: { routes },
				results,
			} = await replayAttention(db, trial, planner);
			// After the positive reads, retiring each grant must block even the
			// owner who originally saved the result.
			for (const { execution: e } of routes) {
				const [saved] =
					await db`select r.id from delivery_result r join commitment_goal g on g.id=r.goal where g.goal_id=${e.goalId}`;
				await db`update identity_goal set state='revoked' where goal_id=${e.goalId}`;
				await assert.rejects(
					new Delivery(db).retrieve(e, saved.id),
					/Goal access denied/,
				);
			}
			report = results;
		},
		false,
		true,
	);
	return report;
}
