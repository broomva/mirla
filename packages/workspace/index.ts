import { randomUUID } from "node:crypto";
import type { Execution, Origin, Scope } from "@mirla/identity";
import type { Pool, PoolClient } from "pg";
import { access, denied, type Identity } from "./access";

export interface Provenance {
	inputs: string[];
	procedure: string;
	assumptions: string[];
	limitations: string[];
}
export interface Change {
	projectId: string;
	baseId: string | null;
	path: string;
	content: Uint8Array;
	provenance: Provenance;
}
export interface Manifest {
	projectId: string;
	fileId: string;
	revisionId: string;
	baseId: string | null;
	path: string;
	digest: string;
	size: number;
	stagedAt: Date;
	provenance: Provenance;
}
export type Candidate = Manifest & { content: Buffer };
export type Verify = (candidate: Candidate) => Promise<string[] | null>;

function valid(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!!value.trim() &&
		!value.includes("\0") &&
		!/[\uD800-\uDFFF]/u.test(value)
	);
}
function list(values: unknown): values is string[] {
	return Array.isArray(values) && Array.from(values).every(valid);
}
function uuid(value: string) {
	if (
		!valid(value) ||
		!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)
	)
		denied();
	return value;
}
function projectName(value: string) {
	if (
		!valid(value) ||
		value !== value.trim() ||
		value.includes("/") ||
		value.includes("\\") ||
		Buffer.byteLength(value) > 1024
	)
		throw Error("Invalid project name");
	return value;
}
function pathName(path: string) {
	if (
		!valid(path) ||
		path !== path.normalize() ||
		path.includes("\\") ||
		path.includes(":") ||
		Buffer.byteLength(path) > 1024 ||
		path
			.split("/")
			.some(
				(part) =>
					!valid(part) || part === "." || part === ".." || part.trim() !== part,
			)
	)
		throw Error("Invalid workspace path");
	return path;
}
const personal =
	"p.person_id=$1 and p.workspace_id=$2 and p.goal_id=$3 and p.deleted_at is null";
const actor = "current_setting('mirla.agent')::uuid";
const owner = `${personal} and p.agent_id=${actor}`;
function scope(e: Execution) {
	return [e.personId, e.workspaceId, e.goalId];
}
const manifest = `r.project_id as "projectId",r.file_id as "fileId",r.revision_id as "revisionId",
 r.base_id as "baseId",r.path,r.digest,octet_length(r.content) as size,r.staged_at as "stagedAt",r.provenance`;
const revisions =
	"workspace_revision r join workspace_project p using(project_id)";

async function stage(client: PoolClient, e: Execution, change: Change) {
	const { projectId, baseId, content, provenance } = change;
	uuid(projectId);
	if (baseId !== null) uuid(baseId);
	const { inputs, procedure, assumptions, limitations } = provenance;
	if (
		!(content instanceof Uint8Array) ||
		!list(inputs) ||
		!valid(procedure) ||
		!list(assumptions) ||
		!list(limitations)
	)
		throw Error("Invalid change");
	inputs.forEach(uuid);
	const {
		rows: [row],
	} = await client.query<Manifest>(
		`insert into workspace_revision as r(project_id,file_id,base_id,path,content,provenance,execution_id)
 select p.project_id,coalesce(b.file_id,$5::uuid),$6,$7,$8,$9,$10
 from workspace_project p
 left join workspace_revision b on b.project_id=p.project_id and b.revision_id=$6
 where ${owner} and p.project_id=$4
 and ($6::uuid is null or exists(select from workspace_publication where revision_id=b.revision_id))
 and not exists(select from unnest($11::uuid[]) i where not exists(
 select from workspace_revision v join workspace_publication using(revision_id)
 where v.project_id=p.project_id and v.revision_id=i)) for share of p
 returning ${manifest}`,
		[
			...scope(e),
			projectId,
			randomUUID(),
			baseId,
			pathName(change.path),
			Buffer.from(content),
			JSON.stringify({ inputs, procedure, assumptions, limitations }),
			e.executionId,
			inputs,
		],
	);
	return row ?? denied();
}

export function createWorkspace(db: Pool, identity: Identity, verify: Verify) {
	const run = access(db, identity);
	async function candidateFor(e: Execution, id: string, publishing: boolean) {
		uuid(id);
		return run(e, publishing, async (client, e) => {
			const {
				rows: [row],
			} = await client.query<Candidate & { published: boolean }>(
				`select ${manifest},r.content,exists(select from workspace_publication v where v.revision_id=r.revision_id) as published from ${revisions} where ${owner} and r.revision_id=$4 and ($5::uuid is null or r.execution_id=$5) for share of p`,
				[...scope(e), id, publishing ? e.executionId : null],
			);
			return row ?? denied();
		});
	}

	function inspect(e: Execution, id: string) {
		return candidateFor(e, id, false);
	}

	async function publish(execution: Execution, id: string) {
		const e = structuredClone(execution);
		const candidate = await candidateFor(e, id, true);
		if (candidate.published) return "published" as const;
		const checks = await verify(candidate);
		if (!list(checks) || !checks.length) return "failed" as const;
		return run(e, true, async (client, e) => {
			// Serialize head changes per project, then compare against a fresh snapshot.
			const {
				rows: [row],
			} = await client.query<Manifest>(
				`select ${manifest} from ${revisions}
 where ${owner} and r.revision_id=$4 and r.execution_id=$5 for update of p`,
				[...scope(e), id, e.executionId],
			);
			if (!row) denied();
			if (
				(
					await client.query(
						"select from workspace_publication where revision_id=$1",
						[id],
					)
				).rowCount
			)
				return "published" as const;
			const {
				rows: [head],
			} = await client.query(
				"select revision_id from workspace_head where file_id=$1",
				[row.fileId],
			);
			if (
				(head?.revision_id ?? null) !== row.baseId ||
				(
					await client.query(
						`select from workspace_head where project_id=$1 and file_id<>$3
 and (path=$2 or starts_with(path,$2||'/') or starts_with($2,path||'/'))`,
						[row.projectId, row.path, row.fileId],
					)
				).rowCount
			)
				return "conflict" as const;
			await client.query(
				"insert into workspace_publication(revision_id,checks) values($1,$2)",
				[id, checks],
			);
			await client.query(
				`insert into workspace_head(project_id,file_id,revision_id,path) values($1,$2,$3,$4)
 on conflict(file_id) do update set revision_id=excluded.revision_id,path=excluded.path`,
				[row.projectId, row.fileId, id, row.path],
			);
			return "published" as const;
		});
	}

	async function read(execution: Execution, id: string, preview: boolean) {
		return run(execution, false, async (client, e, { shares }) => {
			const {
				rows: [row],
			} = await client.query<{
				shareId: string | null;
				revisionId: string;
				path: string;
				digest: string;
				size: number;
				content: Buffer;
			}>(
				`select reader.share_id as "shareId",r.revision_id as "revisionId",r.path,r.digest,octet_length(r.content) as size,
 substring(r.content from 1 for coalesce($5,octet_length(r.content))) as content
 from ${revisions} join workspace_publication using(revision_id)
 left join lateral (select s.share_id from workspace_share s
 where s.revision_id=r.revision_id and s.recipient=$1 and s.reader_id=${actor}
 and s.expires_at>clock_timestamp() and s.revoked_at is null for share) reader on true
 where p.deleted_at is null and p.workspace_id=$2 and p.goal_id=$3 and r.revision_id=$4
 and ((p.person_id=$1 and p.agent_id=${actor}) or reader.share_id is not null) for share of p`,
				[...scope(e), uuid(id), preview ? 4096 : null],
			);
			const { shareId, ...file } = row ?? denied();
			if (shareId) shares.add(shareId);
			return file;
		});
	}

	async function user(origin: Origin, target: Scope) {
		return (await identity.admit(origin, target)) ?? denied();
	}
	return {
		ownerProjects(headers: Headers, { workspaceId, goalId }: Scope) {
			return identity.owner(
				headers,
				async (client, person) =>
					(
						await client.query(
							`select project_id as "projectId",agent_id as "agentId",name from workspace_project p where ${personal} order by agent_id,name`,
							[person, workspaceId, goalId],
						)
					).rows,
			);
		},
		ownerHistory(
			headers: Headers,
			{ workspaceId, goalId }: Scope,
			projectId: string,
		) {
			return identity.owner(
				headers,
				async (client, person) =>
					(
						await client.query(
							`select ${manifest},v.published_at as "publishedAt",coalesce((
				   select jsonb_agg(jsonb_build_object('shareId',s.share_id,'personId',s.recipient,'agentId',s.reader_id,'expiresAt',s.expires_at))
				   from workspace_share s where s.revision_id=r.revision_id and s.revoked_at is null and s.expires_at>clock_timestamp()
				 ),'[]'::jsonb) as shares from ${revisions} left join workspace_publication v using(revision_id)
				 where ${personal} and p.project_id=$4 order by r.staged_at desc,r.revision_id for share of p`,
							[person, workspaceId, goalId, uuid(projectId)],
						)
					).rows,
			);
		},
		ownerInspect(headers: Headers, { workspaceId, goalId }: Scope, id: string) {
			return identity.owner(
				headers,
				async (client, person) =>
					(
						await client.query<Candidate>(
							`select ${manifest},r.content from ${revisions} where ${personal} and r.revision_id=$4 for share of p`,
							[person, workspaceId, goalId, uuid(id)],
						)
					).rows[0] ?? denied(),
			);
		},
		deleteProject(
			headers: Headers,
			{ workspaceId, goalId }: Scope,
			projectId: string,
		) {
			return identity.owner(headers, async (client, person) => {
				const result = await client.query(
					`update workspace_project p set deleted_at=clock_timestamp() where ${personal} and project_id=$4`,
					[person, workspaceId, goalId, uuid(projectId)],
				);
				if (!result.rowCount) return false;
				await client.query(
					"update workspace_share s set revoked_at=clock_timestamp() from workspace_revision r where s.revision_id=r.revision_id and r.project_id=$1 and s.revoked_at is null",
					[projectId],
				);
				return true;
			});
		},
		shareWithAgent(
			headers: Headers,
			{ workspaceId, goalId }: Scope,
			id: string,
			reader: { personId: string; agentId: string; expiresAt: Date },
		) {
			const { personId, agentId, expiresAt } = structuredClone(reader);
			return identity.owner(headers, async (client, person) => {
				if (
					!(expiresAt instanceof Date) ||
					!Number.isFinite(expiresAt.getTime())
				)
					denied();
				const {
					rows: [row],
				} = await client.query<{ shareId: string }>(
					`
					insert into workspace_share(revision_id,recipient,reader_id,expires_at)
					select r.revision_id,i.person_id,i.agent_id,least($7::timestamptz,a.expires_at,g.expires_at)
					from ${revisions} join workspace_publication using(revision_id)
					join identity_authority g on g.person_id=p.person_id and g.workspace_id=p.workspace_id and g.goal_id=p.goal_id
					join identity_authority a on a.workspace_id=p.workspace_id and a.goal_id=p.goal_id
					join agent_identity i on i.person_id=a.person_id
					where ${personal} and r.revision_id=$4 and a.person_id=$5 and i.agent_id=$6 and i.agent_id<>p.agent_id
					and i.state='active' and a.state='active' and not a.paused and a.expires_at>clock_timestamp()
					and g.work and g.state='active' and not g.paused and g.expires_at>clock_timestamp() and $7>clock_timestamp()
					for share of p,i,a,g returning share_id as "shareId"`,
					[
						person,
						workspaceId,
						goalId,
						uuid(id),
						personId,
						uuid(agentId),
						expiresAt,
					],
				);
				return row?.shareId ?? denied();
			});
		},
		ownerRevoke(
			headers: Headers,
			{ workspaceId, goalId }: Scope,
			shareId: string,
		) {
			return identity.owner(
				headers,
				async (client, person) =>
					(
						await client.query(
							`update workspace_share s set revoked_at=clock_timestamp() from ${revisions} where ${personal} and r.revision_id=s.revision_id and s.share_id=$4 and s.revoked_at is null`,
							[person, workspaceId, goalId, uuid(shareId)],
						)
					).rowCount === 1,
			);
		},
		createProject(execution: Execution, name: string) {
			return run(execution, true, async (client, e) => {
				const {
					rows: [row],
				} = await client.query<{ projectId: string }>(
					`insert into workspace_project(person_id,workspace_id,goal_id,name,agent_id) values($1,$2,$3,$4,${actor})
 returning project_id as "projectId"`,
					[...scope(e), projectName(name)],
				);
				return row.projectId;
			});
		},
		projects(execution: Execution) {
			return run(
				execution,
				false,
				async (client, e) =>
					(
						await client.query<{ projectId: string; name: string }>(
							`select project_id as "projectId",name from workspace_project p where ${owner} order by name`,
							scope(e),
						)
					).rows,
			);
		},
		history(execution: Execution, projectId: string, search = "") {
			return run(
				execution,
				false,
				async (client, e) =>
					(
						await client.query<
							Manifest & {
								current: boolean;
								publishedAt: Date | null;
								checks: string[] | null;
							}
						>(
							`select ${manifest},h.revision_id is not null as current,v.published_at as "publishedAt",v.checks
 from ${revisions} left join workspace_publication v using(revision_id)
 left join workspace_head h using(revision_id)
 where ${owner} and p.project_id=$4 and strpos(lower(r.path),lower($5))>0
 order by r.staged_at desc,r.revision_id`,
							[...scope(e), uuid(projectId), search],
						)
					).rows,
			);
		},
		inspect,
		async diff(execution: Execution, id: string) {
			const e = structuredClone(execution);
			const after = await inspect(e, id);
			const before = after.baseId ? await inspect(e, after.baseId) : null;
			return { before, after };
		},
		stage(execution: Execution, change: Change) {
			const snapshot = structuredClone(change);
			return run(execution, true, (client, e) => stage(client, e, snapshot));
		},
		async importFile(
			execution: Execution,
			projectId: string,
			path: string,
			bytes: Uint8Array,
		) {
			const e = structuredClone(execution);
			if (!(bytes instanceof Uint8Array)) throw Error("Invalid file bytes");
			const content = Buffer.from(bytes);
			const revision = await run(e, true, (client, e) =>
				stage(client, e, {
					projectId,
					path,
					content,
					baseId: null,
					provenance: {
						inputs: [],
						procedure: "File import",
						assumptions: [],
						limitations: [],
					},
				}),
			);
			return { revision, status: await publish(e, revision.revisionId) };
		},
		publish,
		async restore(execution: Execution, id: string, baseId: string) {
			const e = structuredClone(execution);
			const original = await inspect(e, id);
			uuid(baseId);
			const revision = await run(e, true, async (client, e) => {
				const result = await stage(client, e, {
					...original,
					baseId,
					provenance: {
						inputs: [id],
						procedure: "Restore revision",
						assumptions: [],
						limitations: [],
					},
				});
				if (result.fileId !== original.fileId) denied();
				return result;
			});
			return { revision, status: await publish(e, revision.revisionId) };
		},
		preview: (e: Execution, id: string) => read(e, id, true),
		download: async (e: Execution, id: string) =>
			(await read(e, id, false)).content,
		export: (e: Execution, id: string) => read(e, id, false),
		async share(origin: Origin, target: Scope, id: string, recipient: string) {
			return run(await user(origin, target), true, async (client, e) => {
				const {
					rows: [row],
				} = await client.query<{ shareId: string }>(
					`insert into workspace_share(revision_id,recipient,reader_id,expires_at)
 select r.revision_id,a.person_id,t.original_id,least(a.expires_at,g.expires_at) from ${revisions} join workspace_publication using(revision_id)
 join identity_authority g on g.person_id=p.person_id and g.workspace_id=p.workspace_id and g.goal_id=p.goal_id
 join identity_authority a on a.workspace_id=p.workspace_id and a.goal_id=p.goal_id
 join agent_roster t on t.person_id=a.person_id join agent_identity i on i.agent_id=t.original_id and i.state='active'
 where ${owner} and r.revision_id=$4 and a.person_id=$5 and a.person_id<>p.person_id
 and a.state='active' and not a.paused and a.expires_at>clock_timestamp() for share of a,i,p,g
 returning share_id as "shareId"`,
					[...scope(e), uuid(id), recipient],
				);
				return row?.shareId ?? denied();
			});
		},
		shares(execution: Execution, id: string) {
			return run(
				execution,
				false,
				async (client, e) =>
					(
						await client.query<{
							shareId: string;
							recipient: string;
							revokedAt: Date | null;
						}>(
							`select s.share_id as "shareId",recipient,revoked_at as "revokedAt" from ${revisions}
 join workspace_share s using(revision_id) where ${owner} and r.revision_id=$4`,
							[...scope(e), uuid(id)],
						)
					).rows,
			);
		},
		async revoke(origin: Origin, target: Scope, shareId: string) {
			return run(await user(origin, target), false, async (client, e) => {
				const result = await client.query(
					`update workspace_share s set revoked_at=clock_timestamp()
 from ${revisions} where ${owner} and r.revision_id=s.revision_id and s.share_id=$4 and s.revoked_at is null`,
					[...scope(e), uuid(shareId)],
				);
				return result.rowCount === 1;
			});
		},
	};
}
