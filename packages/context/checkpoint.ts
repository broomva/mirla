import { isDeepStrictEqual } from "node:util";
import type { SQL } from "bun";
import type { Lease } from "../commitments/goals";
import { pin } from "../commitments/goals/authority";
import { type Execution, pinExecutionAgent } from "../identity";

// Only direct steering and durable handles. No retrieved passages, generated
// prose, provider continuation, grant decisions or cached resource balances.
export interface Continuity {
	cursor: number;
	steering: string[];
	approvals: string[];
	pendingCalls: string[];
	uncertainEffects: string[];
	sources: string[];
	wake: string;
	pairs: { call: string; result: string }[];
}

function validRef(s: unknown) {
	return typeof s === "string" && s.trim().length > 0;
}
function dense<T>(values: T[], valid: (value: T) => boolean) {
	if (!Array.isArray(values)) return false;
	for (const value of values) if (!valid(value)) return false;
	return true;
}
export function validate(c: Continuity) {
	if (
		!c ||
		typeof c !== "object" ||
		Array.isArray(c) ||
		Object.keys(c).length !== 8 ||
		!Number.isSafeInteger(c.cursor) ||
		c.cursor < 0 ||
		!validRef(c.wake) ||
		![
			c.steering,
			c.approvals,
			c.pendingCalls,
			c.uncertainEffects,
			c.sources,
		].every((a) => dense(a, validRef)) ||
		!dense(
			c.pairs,
			(p) =>
				p != null &&
				typeof p === "object" &&
				Object.keys(p).length === 2 &&
				validRef(p.call) &&
				validRef(p.result),
		) ||
		new Set(c.pairs.map((p) => p.call)).size !== c.pairs.length
	)
		throw Error("Invalid continuity");
}

export function journal(db: SQL, execution: Execution, lease: Lease) {
	const [e, l] = structuredClone([execution, lease] as const);
	async function transact(write?: { generation: number; state: Continuity }) {
		return db.begin(async (tx) => {
			// Lock in Goals order and read the fence in a fresh statement after waiting.
			const [goal] = await tx`select id,deadline from commitment_goal
 where person_id=${e.personId} and workspace_id=${e.workspaceId} and goal_id=${e.goalId}
 and status='active' and revision=${l.revision} for update`;
			if (!goal) throw Error("Stale context lease");
			await pin(tx, e);
			const { agentId } = await pinExecutionAgent(tx, e);
			const [task] =
				await tx`select 1 from commitment_task where goal=${goal.id}
 and id=${l.task} and execution=${e.executionId} and fence=${l.fence}
 and lease_end>clock_timestamp() and ${goal.deadline}>clock_timestamp() and state='ready'`;
			if (!task) throw Error("Stale context lease");
			const [row] =
				await tx`select generation,revision,case when agent_id=${agentId} and agent_revision=${e.agentRevision} and grant_revision=${e.grantRevision}
 and source_id is not distinct from ${e.sourceId} then body::text end as body
 from context_checkpoint where task=${l.task}`;
			if (
				row &&
				(!Number.isSafeInteger(row.revision) ||
					row.revision < 1 ||
					row.revision > l.revision)
			)
				throw Error("Invalid checkpoint revision");
			const generation: number = row?.generation ?? 0;
			const body: { version: number; state: Continuity } | null =
				row?.body == null ? null : JSON.parse(row.body);
			if (row?.body != null) {
				if (
					body?.version !== 1 ||
					Object.keys(body).some((key) => key !== "state" && key !== "version")
				)
					throw Error("Unsupported checkpoint");
				validate(body.state);
			}
			const superseded =
				body && row.revision !== l.revision
					? { revision: row.revision as number, state: body.state }
					: null;
			// A new assignment must reconcile outstanding effects, but starts with
			// fresh instructions, permissions, sources and a revision-local cursor.
			const state: Continuity | null = superseded
				? {
						cursor: 0,
						steering: [],
						approvals: [],
						pendingCalls: [],
						sources: [],
						pairs: [],
						wake: "steered",
						uncertainEffects: [...superseded.state.uncertainEffects],
					}
				: (body?.state ?? null);
			if (!write) return { generation, state, superseded };
			if (
				write.generation !== generation ||
				write.state.cursor < (state?.cursor ?? 0)
			)
				throw Error("Stale context checkpoint");
			validate(write.state);
			const next = { version: 1, state: write.state };
			const [saved] =
				await tx`insert into context_checkpoint(task,generation,revision,grant_revision,source_id,body,agent_id,agent_revision)
 values(${l.task},${generation + 1},${l.revision},${e.grantRevision},${e.sourceId},${next},${agentId},${e.agentRevision})
 on conflict(task) do update set generation=excluded.generation, revision=excluded.revision,
 agent_id=excluded.agent_id,agent_revision=excluded.agent_revision,grant_revision=excluded.grant_revision,
 source_id=excluded.source_id,body=excluded.body where context_checkpoint.generation=${generation} returning body`;
			if (!isDeepStrictEqual(saved?.body, next))
				throw Error("Incomplete checkpoint");
			return {
				generation: generation + 1,
				state: write.state,
				superseded: null,
			};
		});
	}
	return {
		read: () => transact(),
		save: (generation: number, state: Continuity) =>
			transact({ generation, state: structuredClone(state) }),
	};
}
