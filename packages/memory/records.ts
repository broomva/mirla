import { randomUUID } from "node:crypto";
import type { Execution, Scope } from "@mirla/identity";
import {
	type AccessBounds,
	access,
	denied,
	type Identity,
} from "@mirla/workspace/access";
import type { TransactionSQL } from "bun";
import type { Pool, PoolClient } from "pg";

export interface RecordRef {
	recordId: string;
	revision: string;
}
interface Approval {
	revision: string;
	readerId: string;
	expiresAt: Date;
	base: RecordRef | null;
	dependency: RecordRef | null;
}
interface Finding extends RecordRef {
	kind: "finding";
	projectId: string;
	author: string;
	reader: string;
	subject: string;
	assertion: string;
	original: string;
	summary: string;
	dependency: RecordRef | null;
	expiresAt: Date;
}
function id(value: string) {
	if (
		typeof value !== "string" ||
		!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value)
	)
		denied();
	return value;
}

// Use the immutable memory revision as the approved text reference. The
// published file head, both assignments and the disclosure must all survive.
const live = `from memory_disclosure d
 join memory_record m on m.revision=d.summary and m.agent_id=d.author
 join workspace_head h on h.revision_id=m.original and h.project_id=d.project_id
 join workspace_project p on p.project_id=h.project_id and p.agent_id=d.author
 join agent_identity a on a.agent_id=d.author and a.revision=d.author_revision
 join agent_identity r on r.agent_id=d.reader and r.revision=d.reader_revision
 where d.person_id=$1 and d.workspace_id=$2 and d.goal_id=$3 and d.authority=$4
 and d.withdrawn_at is null and d.expires_at>clock_timestamp()
 and m.expires_at>clock_timestamp() and p.deleted_at is null
 and a.state='active' and r.state='active'`;

type Row = Omit<Finding, "dependency"> & {
	parent: string | null;
	request: string | null;
	base: string | null;
	current: boolean;
};
async function resolve(
	client: PoolClient | TransactionSQL,
	e: Pick<
		Execution,
		"personId" | "workspaceId" | "goalId" | "grantRevision" | "agentId"
	>,
	bounds: AccessBounds | null,
	revision: string,
	publish = false,
) {
	const chain: Row[] = [];
	let next: string | null = revision;
	while (next) {
		const query = `select d.grant_id as revision,d.record_id as "recordId",d.project_id as "projectId",
 d.author,d.reader,d.summary,d.dependency as parent,d.base,d.request_id as request,d.current,
 least(d.expires_at,m.expires_at) as "expiresAt",m.original,m.subject,m.assertion,'finding' as kind
 ${live} and d.grant_id=$5 and d.${publish && !chain.length ? "author" : "reader"}=$6
 and ($7 or d.current) for share of d,m,h,p,a,r`;
		const values = [
			e.personId,
			e.workspaceId,
			e.goalId,
			e.grantRevision,
			next,
			chain[0]?.reader ?? e.agentId,
			publish && !chain.length,
		];
		const rows =
			typeof client === "function"
				? await client.unsafe(query, values)
				: (await client.query(query, values)).rows;
		const row: Row = rows[0];
		if (
			!row ||
			chain.some((x) => x.recordId === row.recordId) ||
			(chain.length &&
				(chain[0].projectId !== row.projectId ||
					chain[0].author !== row.author))
		)
			return null;
		chain.push(row);
		next = row.parent;
	}
	for (const row of chain) {
		bounds?.requireUntil(row.expiresAt);
		if (row.expiresAt < chain[0].expiresAt) chain[0].expiresAt = row.expiresAt;
	}
	return chain;
}

export function createRecords(db: Pool, identity: Identity) {
	const run = access(db, identity);
	function read(
		execution: Execution,
		project: string | null,
		ref: RecordRef | null,
	) {
		return run(execution, false, async (client, e, bounds) => {
			if (e.sourceId != null) return [];
			// Wait for assignment changes before taking any disclosure lock.
			await client.query(
				"select from agent_assignment where execution_id=$1 for share",
				[e.executionId],
			);
			const ids = await client.query(
				`select grant_id from memory_disclosure where
 person_id=$1 and workspace_id=$2 and goal_id=$3 and reader=$4 and current and withdrawn_at is null and expires_at>clock_timestamp()
 and ($5::uuid is null or project_id=$5) and ($6::uuid is null or (record_id=$6 and grant_id=$7))
 order by grant_id`,
				[
					e.personId,
					e.workspaceId,
					e.goalId,
					e.agentId,
					project,
					ref?.recordId ?? null,
					ref?.revision ?? null,
				],
			);
			const findings: Finding[] = [];
			for (const { grant_id } of ids.rows) {
				const chain = await resolve(client, e, bounds, grant_id);
				if (!chain) continue;
				const [{ request, base, current, parent, ...finding }, dependency] =
					chain;
				findings.push({
					...finding,
					dependency: dependency
						? { recordId: dependency.recordId, revision: dependency.revision }
						: null,
				});
			}
			return findings;
		});
	}
	return {
		approve(headers: Headers, { workspaceId, goalId }: Scope, input: Approval) {
			const { revision, readerId, expiresAt, base, dependency } =
				structuredClone(input);
			if (!(expiresAt instanceof Date) || !Number.isFinite(expiresAt.getTime()))
				denied();
			return identity.owner(headers, async (client, person) => {
				const {
					rows: [source],
				} = await client.query(
					`select m.parent,m.agent_id,h.project_id,a.revision as author_revision,r.revision as reader_revision,
 g.revision,least(m.expires_at,g.expires_at,$6::timestamptz) as expiry
 from memory_record m join workspace_head h on h.revision_id=m.original
 join workspace_project p on p.project_id=h.project_id and p.agent_id=m.agent_id
 join identity_authority g on g.person_id=m.person_id and g.workspace_id=m.workspace_id and g.goal_id=m.goal_id
 join agent_identity a on a.agent_id=m.agent_id
 join agent_identity r on r.person_id=m.person_id and r.agent_id=$5
 where m.person_id=$1 and m.workspace_id=$2 and m.goal_id=$3 and m.revision=$4
 and m.collection='project' and m.source_id is null and p.deleted_at is null
 and g.work and g.state='active' and not g.paused and a.state='active' and r.state='active'
 and a.agent_id<>r.agent_id and least(m.expires_at,g.expires_at,$6::timestamptz)>clock_timestamp()
 for share`,
					[person, workspaceId, goalId, id(revision), id(readerId), expiresAt],
				);
				if (!source || (source.parent && !dependency)) denied();
				for (const ref of [base, dependency]) {
					if (ref === null) continue;
					const chain = await resolve(
						client,
						{
							personId: person,
							workspaceId,
							goalId,
							grantRevision: source.revision,
							agentId: readerId,
						},
						null,
						id(ref.revision),
					);
					if (
						!chain ||
						chain[0].recordId !== id(ref.recordId) ||
						chain[0].author !== source.agent_id ||
						chain[0].projectId !== source.project_id
					)
						denied();
					if (ref === dependency) {
						if (chain.some((row) => row.recordId === base?.recordId)) denied();
						if (source.parent && chain[0].summary !== source.parent) denied();
						if (chain[0].expiresAt < source.expiry)
							source.expiry = chain[0].expiresAt;
					}
				}
				const {
					rows: [grant],
				} = await client.query(
					`insert into memory_disclosure(person_id,workspace_id,goal_id,authority,author,author_revision,reader,reader_revision,project_id,summary,record_id,base,dependency,expires_at)
 select $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14 where $14::timestamptz>clock_timestamp() returning grant_id`,
					[
						person,
						workspaceId,
						goalId,
						source.revision,
						source.agent_id,
						source.author_revision,
						readerId,
						source.reader_revision,
						source.project_id,
						revision,
						base?.recordId ?? randomUUID(),
						base?.revision ?? null,
						dependency?.revision ?? null,
						source.expiry,
					],
				);
				if (!grant) denied();
				return grant.grant_id as string;
			});
		},
		publish(execution: Execution, grant: string, key: string) {
			return run(execution, true, async (client, e, bounds) => {
				if (e.sourceId != null) denied();
				// Serialize compare-and-swap and idempotency checks for this author.
				await client.query(
					"select pg_advisory_xact_lock(hashtextextended($1,0))",
					[e.agentId],
				);
				const chain = await resolve(client, e, bounds, id(grant), true);
				if (!chain) denied();
				const [row] = chain;
				const ref: RecordRef = { recordId: row.recordId, revision: grant };
				if (row.request)
					return row.current && row.request === id(key) ? ref : denied();
				if (row.base) {
					const previousChain = await resolve(
						client,
						e,
						bounds,
						row.base,
						true,
					);
					if (!previousChain?.[0].current) denied();
					const previous = await client.query(
						"update memory_disclosure set current=false where grant_id=$1 and record_id=$2 and current and withdrawn_at is null and expires_at>clock_timestamp()",
						[row.base, row.recordId],
					);
					if (previous.rowCount !== 1) denied();
				}
				const prior = await client.query(
					"select from memory_disclosure where person_id=$1 and workspace_id=$2 and goal_id=$3 and author=$4 and request_id=$5",
					[e.personId, e.workspaceId, e.goalId, e.agentId, id(key)],
				);
				if (prior.rowCount) denied();
				await client.query(
					"update memory_disclosure set request_id=$2,published_at=clock_timestamp(),current=true where grant_id=$1",
					[grant, key],
				);
				return ref;
			});
		},
		async open(execution: Execution, ref: RecordRef) {
			const [row] = await read(execution, null, {
				recordId: id(ref.recordId),
				revision: id(ref.revision),
			});
			return row ?? null;
		},
		discover(execution: Execution, projectId: string) {
			return read(execution, id(projectId), null);
		},
		inspect(headers: Headers, { workspaceId, goalId }: Scope) {
			return identity.owner(
				headers,
				async (client, person) =>
					(
						await client.query(
							`select grant_id as revision,record_id as "recordId",author,reader,summary,dependency,base,project_id as "projectId",
 approved_at as "approvedAt",expires_at as "expiresAt",published_at as "publishedAt",withdrawn_at as "withdrawnAt"
 from memory_disclosure where person_id=$1 and workspace_id=$2 and goal_id=$3 order by approved_at,grant_id`,
							[person, workspaceId, goalId],
						)
					).rows,
			);
		},
		withdraw(headers: Headers, { workspaceId, goalId }: Scope, grant: string) {
			return identity.owner(
				headers,
				async (client, person) =>
					(
						await client.query(
							"update memory_disclosure set withdrawn_at=clock_timestamp() where person_id=$1 and workspace_id=$2 and goal_id=$3 and grant_id=$4 and withdrawn_at is null",
							[person, workspaceId, goalId, id(grant)],
						)
					).rowCount === 1,
			);
		},
	};
}

// Caller must already hold the authenticated direct task and assignment locks.
export async function pinFinding(
	tx: TransactionSQL,
	e: Execution,
	revision: string,
) {
	if (e.sourceId !== null || !e.agentId) denied();
	const chain = await resolve(tx, e, null, revision);
	return chain?.[0] ?? null;
}
