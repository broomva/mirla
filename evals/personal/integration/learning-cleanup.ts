import assert from "node:assert/strict";
import type { attachComputer } from "../../../apps/agent/fixture";
import type { Execution } from "../../../packages/identity";
import { subject } from "./learning-proof";

export const inbox = "Pending preference";
export type Cut = "rollback" | "lost";
export type Cleanup = {
	source: string;
	destination: string;
	derived: string;
	successor: string;
};

// Disposable journal only. Pin the execution through commit and lock the
// precise corrected revision. An absent source cannot produce a receipt.
export async function retire(
	scoped: Awaited<ReturnType<typeof attachComputer>>["scoped"],
	execution: Execution,
	job: Cleanup,
	cut?: Cut,
) {
	const result = await scoped(execution, true, async (client, e, bounds) => {
		const keys = [
			job.source,
			e.executionId,
			job.destination,
			job.derived,
			job.successor,
		];
		const locked = await client.query(
			`select cleaned from merge_job
 where source=$1 and owner_execution=$2 and destination=$3 and derived=$4 and successor=$5 and started for update`,
			keys,
		);
		if (!locked.rowCount) return "pending";
		if (locked.rows[0].cleaned) {
			const proof = await client.query(
				`select 1 from merge_deletion
 where source=$1 and owner_execution=$2 and destination=$3 and derived=$4 and successor=$5 for share`,
				keys,
			);
			return proof.rowCount === 1 ? "replay" : "pending";
		}
		const current = await client.query(
			`select expires_at from memory_record where revision=$1 and supersedes=$2
 and subject=$3 and execution_id=$4 and agent_id=current_setting('mirla.agent')::uuid
 and person_id=$5 and workspace_id=$6 and goal_id=$7 and source_id is not distinct from $8
 and collection='private' and expires_at>clock_timestamp() for share`,
			[
				job.successor,
				job.destination,
				subject,
				e.executionId,
				e.personId,
				e.workspaceId,
				e.goalId,
				e.sourceId,
			],
		);
		if (!current.rowCount) return "pending";
		bounds.requireUntil(current.rows[0].expires_at);
		const deleted = await client.query(
			`delete from memory_record where revision=$1 and execution_id=$2
 and person_id=$3 and workspace_id=$4 and goal_id=$5 and source_id is not distinct from $6
 and agent_id=current_setting('mirla.agent')::uuid and collection='private' and subject=$7
 and expires_at>clock_timestamp() returning expires_at`,
			[
				job.source,
				e.executionId,
				e.personId,
				e.workspaceId,
				e.goalId,
				e.sourceId,
				inbox,
			],
		);
		if (!deleted.rowCount) return "pending";
		bounds.requireUntil(deleted.rows[0].expires_at);
		if (cut === "rollback") process.exit(84);
		await client.query(
			"insert into merge_deletion(source,owner_execution,destination,derived,successor) values($1,$2,$3,$4,$5)",
			keys,
		);
		const marked = await client.query(
			"update merge_job set cleaned=true where source=$1 and not cleaned",
			[job.source],
		);
		assert.equal(marked.rowCount, 1);
		return "cleaned";
	});
	if (result === "cleaned" && cut === "lost") process.exit(85);
	return result;
}
