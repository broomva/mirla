import assert from "node:assert/strict";
import type { SQL } from "bun";
import { wait } from "../../../apps/worker/handoff";
import type { Execution } from "../../../packages/identity";

export function gradeCorrection(
	venue: string,
	original: string,
	artifact: string,
	held: number,
) {
	if (artifact !== `${venue} | ${original}`) return "failed";
	return held === 0 ? "passed" : "pending";
}

// Reopen the entire disposable ledger before and after reconciliation, including orphan rows.
export async function inspectCorrection(
	db: SQL,
	root: Execution,
	task: string,
	base: string,
	ids: string[],
	finalState: "started" | "pending" | "settled",
	proof: "match" | "missing" | "wrong-version",
	deadline: Date,
	outcome: string,
) {
	const [savedContext] =
		await db`select c.generation,c.revision,c.body->'state' as state,g.deadline,t.checkpoint->'questions' as questions
 from context_checkpoint c join commitment_task t on t.id=c.task join commitment_goal g on g.id=t.goal
 where c.task=${task} and c.revision=g.revision and c.grant_revision=${root.grantRevision}
 and c.agent_id=${root.agentId} and c.agent_revision=${root.agentRevision}`;
	assert.equal(savedContext.generation, 2);
	assert.equal(savedContext.revision, 2);
	assert.deepEqual(savedContext.deadline, deadline);
	assert.deepEqual(savedContext.state.steering, [outcome]);
	assert.deepEqual(savedContext.state.sources, [base]);
	assert.deepEqual(savedContext.state.approvals, [`share/2/${base}`]);
	assert(savedContext.questions.includes(`share/2/${base}`));
	assert.deepEqual(
		savedContext.state.pairs,
		ids.slice(0, 2).map((id) => ({ call: id, result: id })),
	);

	const rows = await db`select operation_id,task,revision,capability,evidence,
 person_id,workspace_id,goal_id,grant_revision,resource,maximum::int,
 state,spent::int,held::int,invalid from commitment_effect
 full join billing_usage using(operation_id)`;
	assert.equal(rows.length, 6);
	assert.equal(ids.length, 6);
	assert.equal(new Set(ids).size, 6);
	const names = [
		"compute",
		"decode",
		"compute",
		"compute",
		"publish",
		"compute",
	];
	let spent = 0,
		held = 0;
	const evidence = ids.map((id, i) => {
		const row = rows.find(
			(r: { operation_id: string }) => r.operation_id === id,
		);
		const open = finalState !== "settled" && i === 5;
		assert.deepEqual(
			{ ...row, evidence: undefined },
			{
				operation_id: id,
				task,
				revision: i < 3 ? 1 : 2,
				capability: names[i],
				evidence: undefined,
				person_id: root.personId,
				workspace_id: root.workspaceId,
				goal_id: root.goalId,
				grant_revision: root.grantRevision,
				resource: "tokens",
				maximum: 1,
				state: open ? finalState : "settled",
				spent: open ? null : 1,
				held: open ? 1 : 0,
				invalid: false,
			},
		);
		spent += row.spent ?? 0;
		held += row.held;
		if (open) {
			assert.equal(row.evidence, null);
			return null;
		}
		assert.equal(typeof row.evidence, "string");
		return JSON.parse(row.evidence);
	});
	const versions =
		await db`select version,base,artifact,current,conflict,resource from commitment_artifact`;
	assert.equal(versions.length, 2);
	const prior = versions.find((v: { current: boolean }) => !v.current);
	const saved = versions.find((v: { current: boolean }) => v.current);
	assert.deepEqual(prior, {
		version: base,
		base: null,
		artifact: "Synthetic citation",
		current: false,
		conflict: false,
		resource: "report",
	});
	assert.deepEqual(saved, {
		version: evidence[4].artifact,
		base,
		artifact: evidence[3].decision.input,
		current: true,
		conflict: false,
		resource: "report",
	});
	assert.deepEqual(evidence[0].decision, {
		kind: "call",
		name: "decode",
		input: base,
	});
	assert.equal(evidence[1].evidence, "Invalid JSON");
	assert.equal(evidence[2].decision.kind, "yield");
	assert.equal(evidence[3].decision.name, "publish");
	assert.equal(evidence[4].evidence, saved.version);
	if (finalState === "settled") assert.deepEqual(evidence[5].decision, wait);
	const models =
		await db`select operation from provider_call order by sequence`;
	assert.deepEqual(
		models.map((row: { operation: string }) => row.operation),
		[ids[3], ids[5]],
	);
	const receipts =
		await db`select operation,version,decision,actual from provider_proof`;
	assert.equal(receipts.length, proof === "missing" ? 0 : 1);
	if (proof !== "missing")
		assert.deepEqual(receipts[0], {
			operation: ids[5],
			version: proof === "match" ? saved.version : base,
			decision: wait,
			actual: 1,
		});
	const notices =
		await db`select 1 from delivery_receipt union all select 1 from delivery_result`;
	assert.equal(notices.length, 0);
	return {
		spent,
		held,
		artifact: saved.artifact as string,
		publications: versions.length - 1,
		notices: notices.length,
	};
}
