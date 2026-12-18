import assert from "node:assert/strict";
import type { SQL } from "bun";
import { Billing } from "../../../packages/billing";
import { Goals } from "../../../packages/commitments/goals";
import {
	type Continuity,
	createContext,
	recoverContext,
} from "../../../packages/context";
import type { Execution } from "../../../packages/identity";
import type { Turn } from "../../../packages/runtime";

const unavailable = async (): Promise<never> => {
	throw Error("No memory query");
};
export const noMemory = {
	open: unavailable,
	payload: unavailable,
	readEvidence: unavailable,
};
export const wide = {
	model: "synthetic",
	capacity: 16000,
	output: 100,
	observation: 100,
	count: (s: string) => Buffer.byteLength(s),
};

async function portable(db: SQL, root: Execution, claim: Turn["claim"]) {
	const goals = new Goals(db);
	const { artifacts, effects } = await goals.inspect(root);
	const version = claim.assignment.inputs.report;
	const file = artifacts.find(
		(a: { version: string }) => a.version === version,
	);
	const live = await recoverContext(
		goals,
		new Billing(db),
		root,
		claim,
		{ capabilities: ["publish"], effort: ["default"], level: "default" },
		async (ref) =>
			ref === version &&
			file?.current &&
			!file.conflict &&
			file.resource === "report",
	);
	assert.deepEqual(live.artifacts, [version]);
	assert.equal(live.revision, 2);
	assert.deepEqual(live.recent, []);
	const approval = live.questions.at(-1);
	assert(approval === `share/${live.revision}/${version}`);
	function failure(state: Continuity) {
		assert.deepEqual(state.sources, [version]);
		const pair = state.pairs.at(-1);
		assert(pair && pair.call === pair.result);
		const prior = effects.find(
			(e: { operation_id: string }) => e.operation_id === pair.result,
		);
		assert(
			prior?.task === claim.lease.task &&
				prior.revision === 1 &&
				prior.capability === "decode" &&
				prior.state === "settled",
		);
		const result = JSON.parse(prior.evidence);
		assert.equal(result.artifact, version);
		assert.equal(result.evidence, live.evidence.at(-1));
		return result.evidence as string;
	}
	return {
		live,
		approval,
		version,
		original: file.artifact as string,
		failure,
		effects,
	};
}

export async function prepareCorrection(
	db: SQL,
	root: Execution,
	task: string,
) {
	const goals = new Goals(db);
	const claim = await goals.claim(root, task, 2, 60000);
	assert(claim?.checkpoint);
	const { lease, checkpoint } = claim;
	// A pending question for this revision is never permission to share.
	const approval = `share/${lease.revision}/${claim.assignment.inputs.report}`;
	checkpoint.questions.push(approval);
	await goals.checkpoint(root, lease, checkpoint);
	const { live, version, failure, effects } = await portable(db, root, claim);
	let failing = false;
	const context = createContext(
		db,
		noMemory,
		root,
		lease,
		async (prior, old) => {
			assert(prior);
			if (old) {
				assert.equal(old.revision, 1);
				assert.deepEqual(prior.approvals, []);
				assert.deepEqual(prior.uncertainEffects, []);
				assert.equal(old.state.pendingCalls.length, 1);
				failure(old.state);
				const [id] = old.state.pendingCalls;
				const settled = effects.find(
					(e: { operation_id: string }) => e.operation_id === id,
				);
				assert(
					settled?.task === task &&
						settled.revision === 1 &&
						settled.capability === "compute" &&
						settled.state === "settled" &&
						JSON.parse(settled.evidence).decision.kind === "yield",
				);
				prior.pairs = old.state.pairs;
				prior.sources = [version];
				prior.steering = [live.assignment.outcome];
				prior.approvals = [approval];
				prior.cursor = 1;
			}
			if (failing) prior.approvals = [];
			return {
				live,
				state: prior,
				reason: "Corrected venue",
				tools: new Map(),
			};
		},
	);
	const full = await context.beforeModel(wide);
	const small = await context.compact({
		...wide,
		capacity: full.metrics.occupied + wide.output + wide.observation - 1,
	});
	assert(
		small.metrics.checkpointed &&
			small.metrics.occupied < full.metrics.occupied,
	);
	// Fail the write after the new request was assembled.
	await db`alter table context_checkpoint add constraint reject_next check(generation<=2)`;
	try {
		failing = true;
		await assert.rejects(context.compact(wide), /reject_next/);
	} finally {
		await db`alter table context_checkpoint drop constraint reject_next`;
	}
	await db`update commitment_task set lease_end=clock_timestamp()-interval '1 second' where id=${task} and fence=${lease.fence}`;
	return { fence: lease.fence, approval };
}

export async function reopenCorrection(
	db: SQL,
	root: Execution,
	claim: Turn["claim"],
) {
	const { live, version, original, approval, failure } = await portable(
		db,
		root,
		claim,
	);
	const context = createContext(
		db,
		noMemory,
		root,
		claim.lease,
		async (state, old) => {
			assert(state && !old);
			assert.equal(state.cursor, 1);
			assert.deepEqual(state.pendingCalls, []);
			assert.deepEqual(state.uncertainEffects, []);
			return { live, state, reason: "Resume draft", tools: new Map() };
		},
	);
	const window = { ...wide, model: "small", capacity: 2048 };
	const view = await context.beforeModel(window);
	assert(view.reset && !view.metrics.checkpointed);
	assert(view.metrics.occupied + view.metrics.reserved <= window.capacity);
	const { current, required, history, budget } = JSON.parse(view.request);
	assert.deepEqual(required.steering, [current.assignment.outcome]);
	assert.deepEqual(required.approvals, [approval]);
	assert.deepEqual(current.artifacts, [version]);
	assert.equal(current.questions.at(-1), approval);
	assert.equal(budget.deadlineMs, live.deadlineMs);
	assert(budget.deadlineMs > 0 && budget.deadlineMs <= 120000);
	assert.equal(budget.remaining, 46);
	assert.equal(budget.spent, 3);
	assert.equal(budget.held, 1);
	assert.equal(budget.unknown, 0);
	return {
		outcome: current.assignment.outcome as string,
		failure: failure({ ...required, pairs: history.pairs }),
		original,
		version,
		approval,
		deadline: claim.deadline.toISOString(),
		capacity: window.capacity,
		reset: view.reset,
	};
}
