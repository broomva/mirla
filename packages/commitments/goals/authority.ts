import type { TransactionSQL } from "bun";
import { Billing } from "../../billing";
import type { Execution } from "../../identity";

export const billingIsolation = "ISOLATION LEVEL READ COMMITTED";

// Billing only opens transactions. Join the enclosing fence transaction so
// reservation, start and operation journal either all commit or all roll back.
export function ledger(tx: TransactionSQL) {
	const db = {
		begin: (
			options: string,
			run: (client: TransactionSQL) => Promise<unknown>,
		) => {
			if (options !== billingIsolation)
				throw Error("Unsupported billing transaction options");
			return tx.savepoint(run);
		},
	};
	return new Billing(db as unknown as import("bun").SQL);
}

// Pin the same grant contributors as identity.recheck through commit.
async function pinIdentity(tx: TransactionSQL, e: Execution, direct = false) {
	const [row] =
		await tx`select x.session_id,x.link_id,a.expires_at,a.notify,a.initiative
 from identity_execution x join identity_authority a using(person_id,workspace_id,goal_id)
 where x.execution_id=${e.executionId} and x.person_id=${e.personId} and x.workspace_id=${e.workspaceId}
 and x.goal_id=${e.goalId} and x.source_id is not distinct from ${e.sourceId}
 and x.grant_revision=${e.grantRevision} and a.work and a.state='active' and not a.paused
 and a.expires_at>clock_timestamp() and x.grant_revision=concat_ws('/',a.revision,
 (select s.revision from identity_source s where s.person_id=x.person_id and s.workspace_id=x.workspace_id
 and s.goal_id=x.goal_id and s.source_id=x.source_id and s.active for share))
 for share`;
	if (!row || (direct && e.sourceId !== null))
		throw Error("Goal access denied");
	const [credential] =
		row.session_id !== null
			? await tx`select 'web' as channel from "session" where id=${row.session_id} and "userId"=${e.personId} and "expiresAt">clock_timestamp() for share`
			: await tx`select channel from identity_link where link_id=${row.link_id} and person_id=${e.personId} and revoked_at is null for share`;
	if (!credential) throw Error("Credential expired");
	return {
		channel: credential.channel as string,
		mandateExpiresAt: row.expires_at as Date,
		notify: row.notify as boolean,
		initiative: row.initiative as boolean,
	};
}

// Structural until all consumers use roster-aware identity admissions.
export type AssignedExecution = Execution & {
	agentId?: string;
	agentRevision?: string;
};

export async function pin(
	tx: TransactionSQL,
	e: AssignedExecution,
	direct = false,
) {
	const authority = await pinIdentity(tx, e, direct);
	const [schema] =
		await tx`select to_regclass('agent_assignment') is not null as installed`;
	if (!schema.installed) {
		if (e.agentId !== undefined || e.agentRevision !== undefined)
			throw Error("Agent access denied");
		return authority;
	}
	if (!e.agentId || !e.agentRevision) throw Error("Agent access denied");
	const [actor] =
		await tx`select a.initiative from agent_assignment b join agent_identity a using(person_id,agent_id)
 where b.execution_id=${e.executionId} and b.person_id=${e.personId} and a.agent_id::text=${e.agentId}
 and a.state='active' and a.revision=b.agent_revision and a.revision::text=${e.agentRevision} for share`;
	if (!actor) throw Error("Agent access denied");
	return {
		...authority,
		initiative: authority.initiative && actor.initiative === true,
	};
}
