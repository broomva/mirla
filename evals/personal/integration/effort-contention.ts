import assert from "node:assert/strict";
import { createWorker, type Host } from "../../../apps/worker";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { Billing } from "../../../packages/billing";
import { Goals } from "../../../packages/commitments/goals";
import type { Execution } from "../../../packages/identity";

// Separate goals avoid serializing on one goal's outstanding operation.
// The two synthetic workers compete at the workspace reservation boundary.
export async function contendForUnit() {
	const workers: {
		agent: string;
		task: string;
		status: string;
		spent: number;
		held: number;
		calls: number;
	}[] = [];
	await syntheticTeam(
		scripted(() => wait),
		async ({ db, root, peer, host, task }) => {
			await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,expires_at)
 select person_id,workspace_id,'other',work,initiative,expires_at from identity_goal where goal_id=${root.goalId}`;
			const [scope] =
				await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'session' from identity_authority where goal_id='other'
 returning execution_id as "executionId",goal_id as "goalId",grant_revision as "grantRevision"`;
			const other: Execution = { ...peer, ...scope };
			assert(root.agentId && other.agentId && root.agentId !== other.agentId);
			await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 values(${other.executionId},${other.personId},${other.agentId},${other.agentRevision})`;
			const goals = new Goals(db);
			const original = await goals.inspect(root);
			const second = await goals.create(
				other,
				original.mandate,
				original.deadline,
				"tokens",
				original.ceiling,
			);
			await new Billing(db).setLimit(
				"workspace",
				root.workspaceId,
				"tokens",
				1,
			);
			const signal = new AbortController().signal;
			const ready = Promise.withResolvers<void>();
			let arrivals = 0;
			async function race(actor: Execution, id: string) {
				assert(actor.agentId);
				const calls: string[] = [];
				const contender: Host = {
					...host,
					targets: undefined,
					start(turn) {
						const base = host.start(turn);
						return {
							...base,
							async policy() {
								// Release both requests only after both have reached admission.
								if (++arrivals === 2) ready.resolve();
								await ready.promise;
								return "allow";
							},
							model: {
								...base.model,
								async *stream(_, d) {
									await d.guard();
									calls.push(d.id);
									yield "";
									return { actual: 1, decision: wait };
								},
							},
						};
					},
				};
				const { status } = await createWorker(contender, actor).dispatch(
					signal,
					"request",
				);
				assert.equal(
					(await createWorker(contender, actor).dispatch(signal)).status,
					"idle",
				);
				const rows =
					await db`select b.operation_id,f.capability,b.state,b.spent::int,b.held::int from billing_usage b
 join commitment_effect f using(operation_id) join agent_task a on a.task=f.task
 where a.agent_id=${actor.agentId} and f.task=${id} and b.goal_id=${actor.goalId}
 and b.grant_revision=${actor.grantRevision} and f.evidence::jsonb->'decision'->>'kind'='yield' and b.resource='tokens' and b.maximum=1`;
				assert.equal(calls.length, status === "waiting" ? 1 : 0);
				assert.equal(rows.length, calls.length);
				if (rows.length)
					assert.deepEqual(rows[0], {
						operation_id: calls[0],
						capability: "compute",
						state: "settled",
						spent: 1,
						held: 0,
					});
				return {
					agent: actor.agentId,
					task: id,
					status,
					spent: rows[0]?.spent ?? 0,
					held: rows[0]?.held ?? 0,
					calls: calls.length,
				};
			}
			workers.push(
				...(await Promise.all([race(root, task), race(other, second)])),
			);
			assert.deepEqual(workers.map((w) => w.status).sort(), [
				"budget",
				"waiting",
			]);
			const all =
				await db`select 1 from billing_usage full join commitment_effect using(operation_id)`;
			assert.equal(all.length, 1);
			const [balance] =
				await db`select spent,reserved,available from billing_balances where kind='workspace' and resource='tokens'`;
			assert.deepEqual(balance, { spent: 1, reserved: 0, available: 0 });
		},
	);
	return workers;
}
