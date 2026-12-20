import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { SQL } from "bun";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { Goals } from "../../../packages/commitments/goals";
import { Delivery } from "../../../packages/delivery";
import { type AttentionRace, replayAttention } from "./attention";
import { attentionProcess } from "./attention-worker";

type Trial = "limited" | "lost" | "restore" | "withdraw" | "stale";

export async function reviewAttention(
	db: SQL,
	trial: Trial,
	planner?: string,
	race?: AttentionRace,
) {
	const { input, results, ledger, receipts } = await replayAttention(
		db,
		trial === "restore" ? "missing" : trial === "lost" ? "lost" : "limited",
		planner,
		race,
	);
	const i = results.findIndex(
		(x) =>
			x.outcome === (trial === "restore" ? "attention_pending" : "limited"),
	);
	assert(i >= 0);
	const route = input.routes[i];
	const e = route.execution;
	const [task] =
		await db`select t.id,t.goal from commitment_task t join commitment_goal g on t.goal=g.id where g.goal_id=${e.goalId}`;
	const goals = new Goals(db);
	const wake = () => goals.wake(e, task.id, 1, "allowance-review");
	const snapshot = async () => ({
		ledger: await ledger(),
		receipts: await receipts(),
		attempts: [
			...(await db`select * from attention_attempt order by operation,kind`),
		],
		saved: [...(await db`select * from delivery_result order by id`)],
	});
	const idle = async (before: Awaited<ReturnType<typeof snapshot>>) => {
		assert.deepEqual(await attentionProcess({ ...input, phase: "idle" }), [
			"idle",
			"idle",
		]);
		assert.deepEqual(await snapshot(), before);
	};
	const original = await snapshot();
	if (trial === "restore")
		await db`update delivery_attention set history_complete=true where person_id='owner'`;
	else
		await db`update delivery_attention set starts_at=clock_timestamp() where person_id='owner'`;
	assert.equal(await goals.wake(e, task.id, 1, e.goalId), false);
	await race?.observe?.(input);
	await idle(original);
	if (race) {
		await race.afterReset();
		await idle(original);
	}
	assert(await wake());
	assert.equal(await wake(), false);
	// A queued wake cannot preserve a withdrawn permission to contact.
	if (trial === "withdraw")
		await db`update delivery_policy set allowed=false where goal=${task.goal}`;
	const status = await attentionProcess({
		...input,
		routes: [route],
		phase: "send",
		planner,
		supersedeAfterSave: trial === "stale",
	});
	assert(status);
	const after = await snapshot();
	assert.equal(await wake(), false);
	await idle(after);
	for (const key of ["ledger", "receipts", "attempts", "saved"] as const) {
		const rows = after[key];
		assert.equal(
			rows.length,
			original[key].length + (key === "ledger" || key === "attempts" ? 2 : 1),
		);
		for (const old of original[key])
			assert(
				rows.some((row) => isDeepStrictEqual(row, old)),
				`Changed original ${key}`,
			);
	}
	const deferred = trial === "stale" || race?.expected === "limited";
	const [end] =
		await db`select state,wake_at from commitment_task where id=${task.id}`;
	assert.deepEqual(end, {
		state: deferred ? "waiting" : "complete",
		wake_at: null,
	});
	const fresh = after.ledger.filter(
		(x) => !original.ledger.some((y) => y.operation_id === x.operation_id),
	);
	assert.equal(fresh.length, 2);
	assert(
		fresh.every(
			(x) =>
				x.goal_id === e.goalId &&
				x.state === "settled" &&
				!x.invalid &&
				x.held === 0,
		),
	);
	const model = fresh.find((x) => x.capability === "compute");
	const send = fresh.find((x) => x.capability === "notify");
	assert(model && send && model.spent === 1 && send.spent === 0);
	const attempts = after.attempts.filter(
		(x) =>
			x.operation === model.operation_id || x.operation === send.operation_id,
	);
	assert.equal(attempts.length, 2);
	assert.deepEqual(
		attempts.map((x) => [x.goal_id, x.kind, x.operation]).sort(),
		[
			[e.goalId, "model", model.operation_id],
			[e.goalId, "notify", send.operation_id],
		],
	);
	const receipt = after.receipts.find(
		(x) => x.operation_id === send.operation_id,
	);
	assert(
		receipt &&
			receipt.goal === task.goal &&
			receipt.suggestion_person === e.personId,
	);
	assert(
		!original.saved.some(
			(x) => x.id === receipt.result || x.fence === receipt.fence,
		),
	);
	const [policy] =
		await db`select revision,evidence,allowed from delivery_policy where goal=${task.goal}`;
	assert.equal(policy.allowed, trial !== "withdraw");
	assert.equal(policy.evidence === receipt.evidence, trial !== "stale");
	assert.equal(policy.revision === receipt.policy, trial !== "stale");
	if (race) assert.equal(receipt.outcome, race.expected);
	assert.equal(JSON.parse(model.evidence).decision.text, receipt.artifact);
	const proof = JSON.parse(send.evidence);
	assert.deepEqual(JSON.parse(proof.evidence), {
		operation: send.operation_id,
		outcome: receipt.outcome,
	});
	assert.equal(proof.deferred, deferred ? true : undefined);
	const delivery = new Delivery(db);
	for (const row of after.receipts) {
		const actor = row.goal === task.goal ? route : input.routes[1 - i];
		assert.equal(
			(await delivery.retrieve(actor.execution, row.result))?.artifact,
			row.artifact,
		);
	}
	await db`update identity_goal set state='revoked' where goal_id=${e.goalId}`;
	for (const row of after.receipts.filter((x) => x.goal === task.goal))
		await assert.rejects(
			delivery.retrieve(e, row.result),
			/Goal access denied/,
		);
	return {
		original: results,
		goal: e.goalId,
		status: status[0],
		artifact: receipt.artifact,
		operation: send.operation_id,
		outcome: receipt.outcome,
		spent: after.ledger.reduce((n, x) => n + x.spent, 0),
		held: after.ledger.reduce((n, x) => n + x.held, 0),
	};
}

export async function runAttentionReset(
	trial: Trial = "limited",
	planner?: string,
) {
	assert(["limited", "lost", "restore", "withdraw", "stale"].includes(trial));
	if (planner !== undefined) assert(isAbsolute(planner));
	let result!: Awaited<ReturnType<typeof reviewAttention>>;
	await syntheticTeam(
		scripted(() => wait),
		async ({ db }) => {
			result = await reviewAttention(db, trial, planner);
		},
		false,
		true,
	);
	return result;
}
