import { betterAuth } from "better-auth";
import type { TransactionSQL } from "bun";
import type { Pool, PoolClient } from "pg";

export interface Scope {
	workspaceId: string;
	goalId: string;
}

export interface Principal extends Scope {
	personId: string;
	grantRevision: string;
}

export interface Execution extends Principal {
	executionId: string;
	// Fieldless executions are valid only before roster installation.
	agentId?: string;
	agentRevision?: string;
	sourceId: string | null;
}

// Scope equality does not replace checking both live executions at commit.
export function matchesFileSource(direct: Execution, source: Execution) {
	return (
		direct.sourceId === null &&
		!!source?.sourceId &&
		source.personId === direct.personId &&
		source.workspaceId === direct.workspaceId &&
		source.goalId === direct.goalId &&
		source.agentId === direct.agentId &&
		source.agentRevision === direct.agentRevision &&
		source.grantRevision.startsWith(`${direct.grantRevision}/`) &&
		source.grantRevision.length > direct.grantRevision.length + 1
	);
}

export interface Consent {
	work: boolean;
	notify: boolean;
	initiative: boolean;
}

export interface Authority extends Consent {
	role: "viewer" | "editor" | "owner";
	state: "active" | "paused" | "revoked";
	paused: boolean;
	expiresAt: Date;
}

type Channel = { channel: string; subject: string };
export interface ChannelVerifier {
	// Verify origin, audience and freshness. Link proofs must also bind the
	// authenticated person to the specific channel subject and a one-time ID.
	link(
		proof: unknown,
		personId: string,
	): Promise<(Channel & { proofId: string }) | null>;
	message(envelope: unknown): Promise<Channel | null>;
}
export type Origin = { headers: Headers } | { envelope: unknown };

export function createAuth(database: Pool, baseURL: string, secret: string) {
	return betterAuth({
		database,
		baseURL,
		secret,
		emailAndPassword: { enabled: true },
		account: { accountLinking: { enabled: false } },
		telemetry: { enabled: false },
	});
}

function valid(...values: unknown[]) {
	return values.every(
		(value) =>
			typeof value === "string" &&
			value.trim() !== "" &&
			!/[\uD800-\uDFFF]/u.test(value) &&
			!value.includes("\0"),
	);
}

function validConsent(settings: Consent) {
	return (
		typeof settings?.work === "boolean" &&
		typeof settings.notify === "boolean" &&
		typeof settings.initiative === "boolean"
	);
}

const permissionFields = `a.role,a.state,a.paused,a.expires_at as "expiresAt",a.work,a.notify`;
const fields = `${permissionFields},a.initiative`;
const active = `a.state='active' and not a.paused and a.expires_at > clock_timestamp()`;
const revision = "concat_ws('/',a.revision,s.revision)";

export function createIdentity(
	db: Pool,
	auth: ReturnType<typeof createAuth>,
	verify: ChannelVerifier,
) {
	async function web(headers: Headers) {
		const session = await auth.api.getSession({
			headers,
			query: { disableCookieCache: true },
		});
		if (
			!session?.user.emailVerified ||
			!valid(session.user.id, session.session.id)
		)
			return null;
		return {
			personId: session.user.id,
			sessionId: session.session.id,
			linkId: null,
		};
	}

	async function resolve(origin: Origin) {
		if ("headers" in origin) return web(origin.headers);
		const channel = await verify.message(origin.envelope);
		if (!channel || !valid(channel.channel, channel.subject)) return null;
		const { rows } = await db.query<{
			personId: string;
			linkId: string;
			sessionId: null;
		}>(
			`select person_id as "personId",link_id as "linkId",null as "sessionId" from identity_link
				 where channel=$1 and subject=$2 and revoked_at is null`,
			[channel.channel, channel.subject],
		);
		return rows[0] ?? null;
	}

	// Each operation checks the credential again in its own SQL statement.
	const verifiedSession = `select s."userId" from "session" s join "user" u on u.id=s."userId"
			where s.id=$2 and s."userId"=$1 and s."expiresAt">clock_timestamp() and u."emailVerified"`;
	const current = `(exists(${verifiedSession})
				 or exists(select from identity_link where link_id=$3 and person_id=$1 and revoked_at is null))`;
	async function context(origin: Origin, scope: Scope) {
		const { workspaceId, goalId } = scope;
		if (!valid(workspaceId, goalId)) return null;
		const actor = await resolve(origin);
		return actor
			? [actor.personId, actor.sessionId, actor.linkId, workspaceId, goalId]
			: null;
	}
	async function rosterInstalled() {
		const {
			rows: [row],
		} = await db.query(
			"select to_regclass('agent_roster') is not null as installed",
		);
		return row.installed as boolean;
	}
	const scoped = `a.person_id=$1 and a.workspace_id=$4 and a.goal_id=$5 and ${current}`;

	return {
		async link(headers: Headers, proof: unknown) {
			const actor = await web(headers);
			if (!actor) return false;
			const {
				rows: [person],
			} = await db.query<{ revision: string }>(
				`select revision from identity_person where person_id=$1 and exists(${verifiedSession})`,
				[actor.personId, actor.sessionId],
			);
			if (!person) return false;
			const result = await verify.link(proof, actor.personId);
			if (!result || !valid(result.channel, result.subject, result.proofId))
				return false;
			const { rowCount } = await db.query(
				`insert into identity_link(person_id,channel,subject,proof_id)
				 select person_id,$3,$4,$5 from identity_person
				 where person_id=$1 and revision=$6 and exists(${verifiedSession} for share)
				 for share
				 on conflict do nothing`,
				[
					actor.personId,
					actor.sessionId,
					result.channel,
					result.subject,
					result.proofId,
					person.revision,
				],
			);
			return rowCount === 1;
		},
		async unlink(headers: Headers, channel: string, subject: string) {
			if (!valid(channel, subject)) return false;
			const actor = await web(headers);
			if (!actor) return false;
			const { rowCount } = await db.query(
				`update identity_link set revoked_at=clock_timestamp()
				 where person_id=$1 and channel=$3 and subject=$4 and revoked_at is null
				 and exists(${verifiedSession})`,
				[actor.personId, actor.sessionId, channel, subject],
			);
			return rowCount === 1;
		},
		async inspect(origin: Origin, scope: Scope) {
			const args = await context(origin, scope);
			if (!args) return null;
			const { rows } = await db.query<
				Authority & { revision: string; configured: Consent }
			>(
				`select ${fields},a.revision,a.configured from identity_authority a where ${scoped}`,
				args,
			);
			const row = rows[0];
			if (!row) return null;
			const { revision, configured, ...effective } = row;
			return {
				revision,
				effective,
				settings: {
					...configured,
					state: effective.state,
					expiresAt: new Date(effective.expiresAt),
				},
			};
		},
		async changeGoal(
			origin: Origin,
			scope: Scope,
			revision: string,
			input: Consent & { state: Authority["state"]; expiresAt: Date },
		) {
			const settings = { ...input };
			if (
				!valid(revision) ||
				!validConsent(settings) ||
				!["active", "paused", "revoked"].includes(settings.state) ||
				!(settings.expiresAt instanceof Date) ||
				!Number.isFinite(settings.expiresAt.getTime()) ||
				settings.expiresAt.getUTCFullYear() < 1 ||
				settings.expiresAt.getUTCFullYear() > 9999
			)
				return false;
			const expiresAt = settings.expiresAt.toISOString();
			const args = await context(origin, scope);
			if (!args) return false;
			const { rowCount } = await db.query(
				`update identity_goal g set work=$7,notify=$8,initiative=$9,state=$10,
				 expires_at=case when date_trunc('milliseconds',g.expires_at)=$11::timestamptz
				 then g.expires_at else $11 end
				 from identity_authority a where ${scoped} and a.revision=$6 and a.state <> 'revoked' and a.role <> 'viewer'
				 and (g.person_id,g.workspace_id,g.goal_id)=(a.person_id,a.workspace_id,a.goal_id)
				 and g.revision=a.goal_revision`,
				[
					...args,
					revision,
					settings.work,
					settings.notify,
					settings.initiative,
					settings.state,
					expiresAt,
				],
			);
			return rowCount === 1;
		},
		async personal(headers: Headers) {
			const actor = await web(headers);
			if (!actor) return null;
			const { rows } = await db.query<
				Consent & { paused: boolean; revision: string }
			>(
				`select work,notify,initiative,paused,revision from identity_person
				 where person_id=$1 and exists(${verifiedSession})`,
				[actor.personId, actor.sessionId],
			);
			return rows[0] ?? null;
		},
		async setPersonal(
			headers: Headers,
			expectedRevision: string,
			input: Consent & { paused: boolean },
		) {
			const settings = { ...input };
			if (
				!valid(expectedRevision) ||
				!validConsent(settings) ||
				typeof settings.paused !== "boolean"
			)
				return false;
			const actor = await web(headers);
			if (!actor) return false;
			const { rowCount } = await db.query(
				`update identity_person set work=$3,notify=$4,initiative=$5,paused=$6
				 where person_id=$1 and revision::text=$7 and exists(${verifiedSession})`,
				[
					actor.personId,
					actor.sessionId,
					settings.work,
					settings.notify,
					settings.initiative,
					settings.paused,
					expectedRevision,
				],
			);
			return rowCount === 1;
		},
		// Server-only owner controls remain available during suspension or retirement.
		async owner<T>(
			headers: Headers,
			operation: (client: PoolClient, personId: string) => Promise<T>,
		) {
			const actor = await web(headers);
			if (!actor) throw Error("Owner access denied");
			const client = await db.connect();
			let discard = false;
			try {
				await client.query("begin");
				const requireSession = async () => {
					const result = await client.query(`${verifiedSession} for share`, [
						actor.personId,
						actor.sessionId,
					]);
					if (!result.rowCount) throw Error("Owner access denied");
				};
				await requireSession();
				const value = await operation(client, actor.personId);
				await requireSession();
				await client.query("commit");
				return value;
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
		},
		async admit(
			origin: Origin,
			scope: Scope,
			sourceId: string | null = null,
			agent?: { agentId: string; agentRevision: string },
		) {
			const target = agent === undefined ? undefined : { ...agent };
			const args = await context(origin, scope);
			if (!args || (sourceId !== null && !valid(sourceId))) return null;
			const roster = await rosterInstalled();
			if (target && (!roster || !valid(target.agentId, target.agentRevision)))
				return null;
			const insert = `insert into identity_execution(person_id,workspace_id,goal_id,session_id,link_id,source_id,grant_revision)
				 select a.person_id,a.workspace_id,a.goal_id,$2,$3,$6,${revision}
				 from identity_authority a left join identity_source s on (s.person_id,s.workspace_id,s.goal_id,s.source_id)=(a.person_id,a.workspace_id,a.goal_id,$6)
				 ${roster ? "join actor on actor.person_id=a.person_id" : ""}
				 where ${scoped} and ${active} and ($6::text is null or (s.active and a.work
				 ${roster ? "and coalesce(to_jsonb(s)->>'agent_id',actor.original_id::text)=actor.agent_id::text" : ""}))
				 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",source_id as "sourceId",grant_revision as "grantRevision"`;
			const { rows } = await db.query<Execution>(
				roster
					? `
				with actor as (
					select r.person_id,r.original_id,i.agent_id,i.revision from agent_roster r join agent_identity i using(person_id)
					where r.person_id=$1 and i.state='active' and
					(($7::text is null and i.agent_id=r.primary_id) or (i.agent_id::text=$7 and i.revision::text=$8)) for share
				), admitted as (${insert}), assigned as (
					insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
					select "executionId",person_id,agent_id,revision from admitted cross join actor
					returning execution_id,agent_id as "agentId",agent_revision as "agentRevision"
				) select admitted.*,"agentId","agentRevision" from admitted join assigned on execution_id="executionId"`
					: insert,
				roster
					? [
							...args,
							sourceId,
							target?.agentId ?? null,
							target?.agentRevision ?? null,
						]
					: [...args, sourceId],
			);
			return rows[0] ?? null;
		},
		async recheck(input: Execution) {
			const e = { ...input };
			const roster = await rosterInstalled();
			if (
				roster
					? !valid(e.agentId, e.agentRevision)
					: e.agentId !== undefined || e.agentRevision !== undefined
			)
				return null;
			if (
				!/^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/.test(
					e.executionId,
				) ||
				!valid(
					e.personId,
					e.workspaceId,
					e.goalId,
					e.grantRevision,
					e.executionId,
				) ||
				(e.sourceId !== null && !valid(e.sourceId))
			)
				return null;
			const { rows } = await db.query<Authority>(
				`select ${permissionFields},a.initiative ${roster ? "and i.initiative" : ""} as initiative from identity_execution x
				 join identity_authority a using(person_id,workspace_id,goal_id)
				 left join identity_source s using(person_id,workspace_id,goal_id,source_id)
				 ${
						roster
							? `join agent_assignment b on b.execution_id=x.execution_id and b.person_id=x.person_id
				 join agent_identity i on i.person_id=b.person_id and i.agent_id=b.agent_id
				 join agent_roster r on r.person_id=x.person_id`
							: ""
					}
				 where x.execution_id=$1 and x.person_id=$2 and x.workspace_id=$3 and x.goal_id=$4
				 and x.source_id is not distinct from $5 and x.grant_revision=$6 and x.grant_revision=${revision}
				 and (x.source_id is null or s.active) and ${active}
				 ${
						roster
							? `and (x.source_id is null or coalesce(to_jsonb(s)->>'agent_id',r.original_id::text)=b.agent_id::text)
				 and b.agent_id::text=$7
				 and b.agent_revision::text=$8 and i.state='active' and i.revision=b.agent_revision`
							: ""
					}
				 and (exists(select from "session" where id=x.session_id and "userId"=x.person_id and "expiresAt">clock_timestamp())
				 or exists(select from identity_link where link_id=x.link_id and person_id=x.person_id and revoked_at is null))`,
				[
					e.executionId,
					e.personId,
					e.workspaceId,
					e.goalId,
					e.sourceId,
					e.grantRevision,
					...(roster ? [e.agentId, e.agentRevision] : []),
				],
			);
			return rows[0] ?? null;
		},
	};
}

export class ExecutionDenied extends Error {}

// Pair with the goal grant fence inside Bun SQL transactions.
export async function pinExecutionAgent(tx: TransactionSQL, e: Execution) {
	if (!e.agentId || !e.agentRevision)
		throw new ExecutionDenied("Missing agent assignment");
	const [actor] =
		await tx`select i.initiative from agent_assignment b join agent_identity i using(person_id,agent_id)
 where b.execution_id=${e.executionId} and b.person_id=${e.personId} and b.agent_id::text=${e.agentId}
 and b.agent_revision::text=${e.agentRevision} and i.revision=b.agent_revision and i.state='active' for share`;
	if (!actor) throw new ExecutionDenied("Stale agent assignment");
	return { agentId: e.agentId, initiative: actor.initiative as boolean };
}
