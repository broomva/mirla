import assert from "node:assert/strict";
import type { SQL } from "bun";
import { Goals } from "../../../packages/commitments/goals";
import { attentionProcess } from "./attention-worker";
import type { TimeCheck } from "./busy-reply";
import type { followUp } from "./responsive-proof";
import { gradeTime } from "./time-proof";

export const correctedCases = [
	"exact",
	"missing",
	"revoked",
	"unfunded",
] as const;
export type CorrectedCase = (typeof correctedCases)[number];

async function inspect(db: SQL, task: string, guarded = false) {
	const [goal] =
		await db`select g.revision,g.mandate,t.state,t.assignment,t.checkpoint from commitment_task t join commitment_goal g on g.id=t.goal where t.id=${task}`;
	const operations = [
		...(await db`select u.operation_id,u.goal_id,u.spent::int,u.held::int,u.state,u.invalid,f.task,f.revision,f.capability,f.evidence from billing_usage u full join commitment_effect f using(operation_id) order by u.operation_id`),
	];
	const receipts = [
		...(await db`select r.*,d.goal_revision,d.artifact,d.grant_revision from delivery_receipt r full join delivery_result d on d.id=r.result and d.goal=r.goal and d.evidence=r.evidence order by d.goal_revision`),
	];
	const attempts = [
		...(await db`select kind,operation,pid from attention_attempt order by pid,kind`),
	];
	const balances = [
		...(await db`select kind,spent,reserved from billing_balances where resource='tokens' order by kind`),
	];
	const settlements = [...(await db`select operation from reply_settlement`)];
	const contexts = [
		...(await db`select * from corrected_input order by ordinal`),
	];
	const denials = guarded
		? [...(await db`select proposal from time_denial order by ordinal`)]
		: [];
	return {
		denials,
		goal,
		operations,
		receipts,
		attempts,
		balances,
		settlements,
		contexts,
	};
}

export type Inspection = Awaited<ReturnType<typeof inspect>>;
export async function correctedTurn(
	db: SQL,
	input: Awaited<ReturnType<typeof followUp>>,
	task: string,
	original: { operation_id: string; artifact: string },
	mode: CorrectedCase,
	planner: string,
	correction: string,
	time?: TimeCheck,
) {
	const direct = input.routes[0].execution;
	const idle = () =>
		attentionProcess({ ...input, phase: "recover", ownerRecovery: "missing" });
	await db`create table corrected_input(ordinal serial,operation text primary key, context jsonb)`;
	if (time) await db`create table time_denial(ordinal serial,proposal text)`;
	const before = await inspect(db, task, !!time);
	assert.deepEqual(await idle(), ["idle"]);
	assert.deepEqual(await inspect(db, task, !!time), before);
	const goals = new Goals(db);
	const wake = () => goals.wake(direct, task, 2, "owner-correction");
	assert(await wake());
	assert.equal(await wake(), false);
	// The synthetic owner explicitly requests another reply. Settlement did not renew permission.
	const policy =
		await db`update delivery_policy set allowed=true,evidence='changed' where goal=(select goal from commitment_task where id=${task}) and not allowed and reply_execution is null and reply_fence is null returning goal`;
	assert.equal(policy.length, 1);
	if (time?.control === "tight")
		await db`update billing_limits set ceiling=5 where kind='workspace' and resource='tokens'`;
	if (mode === "unfunded")
		await db`update billing_limits set ceiling=4 where kind='workspace' and resource='tokens'`;
	if (mode === "revoked")
		await db`update identity_goal set work=false where goal_id='departure'`;
	const request = () =>
		attentionProcess({
			...input,
			phase: "correct",
			guardTime: !!time,
			ownerRecovery: "missing",
			planner,
		});
	const statuses = await request();
	const expected = {
		exact: "complete",
		missing: "uncertain",
		unfunded: "budget",
		revoked: "execution-denied",
	}[mode];
	if (!time || mode !== "exact") assert.deepEqual(statuses, [expected]);
	const after = await inspect(db, task, !!time);
	if (mode !== "revoked") {
		assert.equal(await wake(), false);
		assert.deepEqual(await idle(), ["idle"]);
	} else assert.deepEqual(await request(), ["execution-denied"]);
	assert.deepEqual(await inspect(db, task, !!time), after);
	const {
		goal,
		operations,
		receipts,
		attempts,
		balances,
		settlements,
		contexts,
	} = after;
	assert.equal(goal.revision, 2);
	assert.equal(goal.mandate.outcome, correction);
	assert.deepEqual(goal.assignment, goal.mandate);
	const exact = mode === "exact";
	const missing = mode === "missing";
	const current = operations.filter((x) => x.task === task && x.revision === 2);
	assert.deepEqual(
		operations.filter((x) => !current.includes(x)),
		before.operations,
	);
	assert.deepEqual(
		settlements,
		missing ? [] : [{ operation: original.operation_id }],
	);
	if (!time) assert.equal(receipts.length, exact ? 2 : 1);
	assert.deepEqual(receipts[0], before.receipts[0]);
	assert.equal(receipts[0].operation_id, original.operation_id);
	const spent = exact ? 5 : 4,
		held = missing ? 1 : 0;
	if (!time)
		assert.deepEqual(
			balances,
			["person", "workspace"].map((kind) => ({ kind, spent, reserved: held })),
		);
	const fresh = attempts.filter(
		(a) => !before.attempts.some((b) => b.pid === a.pid),
	);
	assert.deepEqual(
		attempts.filter((a) => !fresh.includes(a)),
		before.attempts,
	);
	if (time) {
		assert(statuses?.length === 1);
		return gradeTime(
			time,
			statuses[0],
			after,
			current,
			fresh,
			original,
			input.linkId,
			direct.grantRevision,
		);
	}
	assert.equal(contexts.length, exact ? 1 : 0);
	assert.equal(current.length, exact ? 2 : 0);
	if (!exact) {
		assert.deepEqual(
			fresh.map((a) => [a.kind, a.operation]),
			missing ? [["lookup", original.operation_id]] : [],
		);
		return { status: expected, spent, held, answer: null, correct: null };
	}
	const [{ context, operation }] = contexts;
	assert.equal(context.revision, 2);
	assert.deepEqual(context.assignment, goal.assignment);
	assert(context.events.includes("owner-correction"));
	assert.deepEqual(context.evidence, []);
	assert.deepEqual(context.artifacts, []);
	assert(!JSON.stringify(context).includes(original.artifact));
	const reply = receipts[1];
	assert.equal(reply.goal_revision, 2);
	assert.equal(reply.goal, receipts[0].goal);
	assert.equal(reply.grant_revision, direct.grantRevision);
	assert.equal(reply.link, input.linkId);
	assert.equal(reply.channel, "local");
	assert.equal(reply.evidence, "changed");
	assert.equal(reply.outcome, "accepted");
	assert.equal(goal.state, "complete");
	assert.equal(JSON.parse(goal.checkpoint.progress).pending, undefined);
	assert.deepEqual(
		goal.checkpoint.evidence.map((v: string) => JSON.parse(v)),
		[{ operation: reply.operation_id, outcome: "accepted" }],
	);
	assert.notEqual(reply.operation_id, original.operation_id);
	assert.deepEqual(
		fresh.map((a) => [a.kind, a.operation]),
		[
			["model", operation],
			["notify", reply.operation_id],
		],
	);
	assert.equal(fresh[0].pid, fresh[1].pid);
	assert.notEqual(fresh[0].pid, process.pid);
	const compute = current.find((x) => x.operation_id === operation);
	const notify = current.find((x) => x.operation_id === reply.operation_id);
	assert(compute && notify);
	assert.deepEqual(JSON.parse(compute.evidence).decision, {
		kind: "answer",
		text: reply.artifact,
	});
	assert.deepEqual(JSON.parse(JSON.parse(notify.evidence).evidence), {
		operation: reply.operation_id,
		outcome: "accepted",
	});
	assert.deepEqual(
		[compute, notify].map((x) => [
			x.capability,
			x.state,
			x.spent,
			x.held,
			x.invalid,
		]),
		[
			["compute", "settled", 1, 0, false],
			["notify", "settled", 0, 0, false],
		],
	);
	return {
		status: expected,
		spent,
		held,
		answer: reply.artifact,
		correct:
			reply.artifact ===
			(correction.startsWith("Train at 17:00")
				? "Leave at 16:30"
				: "Leave at 13:30"),
		context,
		operation: reply.operation_id,
	};
}
