import type { createIdentity, Execution } from "@mirla/identity";
import type { Pool, PoolClient } from "pg";

export type Identity = ReturnType<typeof createIdentity>;

export class WorkspaceAccessDenied extends Error {}

export function denied(): never {
	throw new WorkspaceAccessDenied("Workspace access denied");
}

// Recheck with the same pool before checkout. Inside the transaction pin
// every contributor to the decision, including the original credential.
async function pin(client: PoolClient, e: Execution, write: boolean) {
	const {
		rows: [row],
	} = await client.query<{ session_id: string | null; link_id: string | null }>(
		`select x.session_id,x.link_id from identity_execution x
 join identity_authority a using(person_id,workspace_id,goal_id)
 where x.execution_id=$1 and x.person_id=$2 and x.workspace_id=$3 and x.goal_id=$4
 and x.source_id is not distinct from $5 and x.grant_revision=$6
 and exists(select from agent_assignment b join agent_identity i using(person_id,agent_id)
 where b.execution_id=x.execution_id and b.person_id=x.person_id and b.agent_id::text=$8
 and b.agent_revision::text=$9 and i.state='active' and i.revision=b.agent_revision for share)
 and (not $7 or a.work) and a.state='active' and not a.paused
 and a.expires_at>clock_timestamp()
 and x.grant_revision=concat_ws('/',a.revision,
   (select s.revision from identity_source s where s.person_id=x.person_id
    and s.workspace_id=x.workspace_id and s.goal_id=x.goal_id and s.source_id=x.source_id and s.active for share))
 for share`,
		[
			e.executionId,
			e.personId,
			e.workspaceId,
			e.goalId,
			e.sourceId,
			e.grantRevision,
			write,
			e.agentId,
			e.agentRevision,
		],
	);
	if (!row) denied();
	const credential =
		row.session_id !== null
			? await client.query(
					'select "expiresAt" from "session" where id=$1 and "userId"=$2 and "expiresAt">clock_timestamp() for share',
					[row.session_id, e.personId],
				)
			: await client.query(
					"select from identity_link where link_id=$1 and person_id=$2 and revoked_at is null for share",
					[row.link_id, e.personId],
				);
	if (!credential.rowCount) denied();
	return credential.rows[0].expiresAt as Date | undefined;
}

export interface AccessBounds {
	shares: Set<string>;
	requireUntil(expiry: Date): void;
}

export function access(db: Pool, identity: Identity) {
	return async function run<T>(
		execution: Execution,
		write: boolean,
		operation: (
			client: PoolClient,
			e: Execution,
			bounds: AccessBounds,
		) => Promise<T>,
	): Promise<T> {
		const e = structuredClone(execution);
		if (!e.agentId || !e.agentRevision) denied();
		const authority = await identity.recheck(e);
		if (!authority || (write && !authority.work)) denied();
		const client = await db.connect();
		let discard = false;
		try {
			await client.query("begin");
			await client.query("select set_config('mirla.agent',$1,true)", [
				e.agentId,
			]);
			const shares = new Set<string>();
			let deadline = authority.expiresAt.getTime();
			const result = await operation(client, e, {
				shares,
				requireUntil(expiry) {
					deadline = Math.min(deadline, expiry.getTime());
				},
			});
			const sessionExpiry = await pin(client, e, write);
			if (sessionExpiry) deadline = Math.min(deadline, sessionExpiry.getTime());
			if (!Number.isFinite(deadline)) denied();
			// Locks prevent revocation, but each deadline can pass while pin waits.
			const current = await client.query(
				`select 1 from workspace_share where share_id=any($1::uuid[]) and revoked_at is null
				 having count(*)=cardinality($1::uuid[]) and least(min(expires_at),$2::timestamptz)>clock_timestamp()`,
				[[...shares], new Date(deadline)],
			);
			if (!current.rowCount) denied();
			await client.query("commit");
			return result;
		} catch (error) {
			try {
				await client.query("rollback");
			} catch {
				discard = true;
			}
			throw error;
		} finally {
			client.release(discard);
		}
	};
}
