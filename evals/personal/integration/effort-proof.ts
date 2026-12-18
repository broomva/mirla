import assert from "node:assert/strict";
import type { SQL } from "bun";
import type { Execution } from "../../../packages/identity";

export function gradeTotal(values: readonly number[], artifact: string | null) {
	if (artifact === null) return "pending";
	const total = values.reduce((sum, value) => sum + BigInt(value), 0n);
	return /^[+-]?[0-9]+$/.test(artifact) && BigInt(artifact) === total
		? "passed"
		: "failed";
}

export type Operation =
	| { id: string; level: string; maximum: number }
	| { id: string; resource: string; text: string };

// The fixture has no unrelated charges. Include orphan reservations and
// orphan effects, and match each dispatch to a separate settled receipt.
export async function verifySpend(
	db: SQL,
	actor: Execution,
	task: string,
	operations: Operation[],
) {
	const rows = await db`select operation_id,task,capability,evidence,revision,
 person_id,workspace_id,goal_id,grant_revision,resource,maximum::int,
 state,spent::int,held::int,invalid from commitment_effect
 full join billing_usage using(operation_id)`;
	assert.equal(rows.length, operations.length);
	assert.equal(new Set(operations.map((op) => op.id)).size, operations.length);
	let spent = 0,
		held = 0;
	const levels: string[] = [];
	for (const op of operations) {
		const row = rows.find(
			(r: { operation_id: string }) => r.operation_id === op.id,
		);
		const model = "level" in op;
		const cost = model ? op.maximum : 1;
		assert.deepEqual(
			{ ...row, evidence: undefined },
			{
				operation_id: op.id,
				task,
				revision: 1,
				capability: model ? "compute" : "publish",
				evidence: undefined,
				person_id: actor.personId,
				workspace_id: actor.workspaceId,
				goal_id: actor.goalId,
				grant_revision: actor.grantRevision,
				resource: "tokens",
				maximum: cost,
				state: "settled",
				spent: cost,
				held: 0,
				invalid: false,
			},
		);
		spent += row.spent;
		held += row.held;
		assert(spent <= 6);
		const receipt = JSON.parse(row.evidence);
		if (model) {
			assert(op.level === "default" || op.level === "deep");
			assert.equal(op.maximum, op.level === "deep" ? 3 : 1);
			assert(receipt.decision);
			levels.push(op.level);
		} else {
			const [saved] =
				await db`select artifact,resource,conflict from commitment_artifact where version=${receipt.artifact}`;
			assert.equal(receipt.evidence, op.id);
			assert.deepEqual(saved, {
				artifact: op.text,
				resource: op.resource,
				conflict: false,
			});
		}
	}
	const balances =
		await db`select ceiling,spent,reserved from billing_balances where resource='tokens'`;
	assert.equal(balances.length, 2);
	for (const balance of balances)
		assert.deepEqual(balance, { ceiling: 6, spent, reserved: held });
	const notices =
		await db`select 1 from delivery_receipt union all select 1 from delivery_result`;
	assert.equal(notices.length, 0);
	return { spent, held, levels, calls: levels.length };
}
