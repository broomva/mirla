import assert from "node:assert/strict";
import type { TimeCheck } from "./busy-reply";
import type { Inspection } from "./corrected-turn";

// Independent of the worker policy. Subtract the lead from fixture facts
// and compare the exact text reopened at the synthetic destination.
export function gradeTime(
	time: TimeCheck,
	status: string,
	after: Inspection,
	current: Inspection["operations"],
	fresh: Inspection["attempts"],
	original: { artifact: string },
	link: string,
	grant: string,
) {
	const { contexts, balances, receipts, denials, goal } = after;
	const [h, m] = time.departure.split(":").map(Number);
	const minutes = (h * 60 + m - time.early + 1440) % 1440;
	const pad = (n: number) => String(n).padStart(2, "0");
	const expected = `Leave at ${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`;
	const calls = contexts.length;
	assert(calls <= 2);
	const spent = 4 + calls;
	assert.deepEqual(
		balances,
		["person", "workspace"].map((kind) => ({ kind, spent, reserved: 0 })),
	);
	const proposals = contexts.map(({ operation, context }, index) => {
		assert.deepEqual(context.assignment, goal.mandate);
		assert.equal(context.revision, 2);
		assert.deepEqual(context.evidence, []);
		assert.deepEqual(context.artifacts, []);
		assert(!JSON.stringify(context).includes(original.artifact));
		if (index === 1) assert(context.recent.includes("Denied: notify"));
		const compute = current.find((x) => x.operation_id === operation);
		assert(
			compute &&
				compute.capability === "compute" &&
				compute.state === "settled" &&
				compute.spent === 1 &&
				compute.held === 0 &&
				!compute.invalid,
		);
		const decision = JSON.parse(compute.evidence).decision;
		assert.equal(decision.kind, "answer");
		return decision.text as string;
	});
	const rejected = denials.map((x) => x.proposal as string);
	assert.deepEqual(
		rejected,
		proposals.filter((text) => text !== expected),
	);
	const reply = receipts[1];
	const delivered = receipts.length === 2;
	assert.equal(receipts.length, 1 + Number(delivered));
	assert.equal(current.length, calls + Number(delivered));
	assert.equal(fresh.length, current.length);
	assert.equal(new Set(fresh.map((a) => a.pid)).size, Number(calls > 0));
	for (const op of current) {
		assert(
			fresh.some(
				(a) =>
					a.pid !== process.pid &&
					a.operation === op.operation_id &&
					a.kind === (op.capability === "compute" ? "model" : "notify"),
			),
		);
	}
	if (delivered) {
		assert.equal(status, "complete");
		assert.equal(goal.state, "complete");
		assert.equal(reply.goal_revision, 2);
		assert.equal(reply.goal, receipts[0].goal);
		assert.equal(reply.grant_revision, grant);
		assert.equal(reply.link, link);
		assert.equal(reply.channel, "local");
		assert.equal(reply.evidence, "changed");
		assert.equal(reply.outcome, "accepted");
		assert.equal(reply.artifact, proposals.at(-1));
		assert.equal(reply.artifact, expected);
		assert.equal(calls, rejected.length + 1);
		assert.notEqual(reply.operation_id, receipts[0].operation_id);
		assert.deepEqual(
			goal.checkpoint.evidence.map((v: string) => JSON.parse(v)),
			[{ operation: reply.operation_id, outcome: "accepted" }],
		);
		const effect = current.find((x) => x.operation_id === reply.operation_id);
		assert(
			effect &&
				effect.capability === "notify" &&
				effect.state === "settled" &&
				effect.spent === 0 &&
				effect.held === 0 &&
				!effect.invalid,
		);
		assert.deepEqual(JSON.parse(JSON.parse(effect.evidence).evidence), {
			operation: reply.operation_id,
			outcome: "accepted",
		});
	} else {
		assert.notEqual(goal.state, "complete");
		assert.deepEqual(goal.checkpoint.evidence, []);
		assert.deepEqual(goal.checkpoint.artifacts, []);
		assert.equal(
			status,
			time.control === "withdraw"
				? "execution-denied"
				: time.control === "tight" || time.control === "unfunded"
					? "budget"
					: "denied",
		);
		assert.equal(
			calls,
			time.control === "withdraw" || time.control === "unfunded"
				? 0
				: time.control === "tight"
					? 1
					: 2,
		);
		if (status === "denied") assert.equal(rejected.length, 2);
	}
	return {
		status,
		spent,
		held: 0,
		calls,
		proposals,
		rejected,
		answer: reply?.artifact ?? null,
		correct: delivered ? reply.artifact === expected : null,
		operation: reply?.operation_id ?? null,
	};
}
