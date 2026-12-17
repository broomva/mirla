import { createHash } from "node:crypto";
import type { Execution, Scope } from "@mirla/identity";
import type { Manifest } from "@mirla/workspace";
import {
	type AccessBounds,
	access,
	denied,
	type Identity,
	WorkspaceAccessDenied,
} from "@mirla/workspace/access";
import type { Pool, PoolClient } from "pg";

type Source =
	| { collection: "session" | "private" }
	| { collection: "project"; original: Manifest["revisionId"] }
	| { collection: "shared"; original: Manifest["revisionId"]; shareId: string };
export interface Claim {
	subject: string;
	assertion: string;
	expiresAt: Date;
	/** Null or omitted for direct evidence. */
	confidence?: number | null;
}
export interface Evidence extends Claim {
	revision: string;
	supersedes: string | null;
	parent: string | null;
	collection: Source["collection"];
	original: string | null;
	observedAt: Date;
	confidence: number | null;
}
type Stored = Evidence & {
	owned: boolean;
	shareId: string | null;
};
export interface Query {
	text: string;
	mode?: "exact" | "semantic";
	limit?: number;
}
export type Similarity = (query: string, passage: string) => number;

function revisionHandle(value: string) {
	if (
		typeof value !== "string" ||
		!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
	)
		denied();
	return value;
}
function scope(e: Execution) {
	return [e.personId, e.workspaceId, e.goalId, e.sourceId, e.executionId];
}

// Pin both the current head and the specific audience. Re-sharing an old
// revision cannot revive knowledge attached to an earlier share.
async function candidates(
	client: PoolClient,
	e: Execution,
	id: string | string[] | null,
) {
	return (
		await client.query<Stored>(
			`
 select m.revision,m.supersedes,m.parent,m.collection,m.original,m.subject,m.assertion,
 m.confidence,m.observed_at as "observedAt",m.expires_at as "expiresAt",
 (m.person_id=$1 and m.agent_id=xactor.agent_id) as owned,m.share_id as "shareId"
 from memory_record m join identity_execution x on x.execution_id=$5 join agent_assignment xactor on xactor.execution_id=x.execution_id
 where m.workspace_id=$2 and m.goal_id=$3 and m.source_id is not distinct from $4
 and ($6::uuid[] is null or m.revision=any($6)) and m.expires_at>clock_timestamp()
 and (m.collection<>'session' or m.session_id=x.session_id or m.execution_id=x.execution_id)
 and (m.original is null or exists(
   select from workspace_head h join workspace_project p using(project_id)
   where h.revision_id=m.original and p.person_id=m.person_id
   and p.deleted_at is null and p.agent_id=m.agent_id and p.workspace_id=m.workspace_id and p.goal_id=m.goal_id for share of h,p))
 and (m.collection<>'shared' or m.source_id is null)
 and ((m.person_id=$1 and m.agent_id=xactor.agent_id) or m.collection='shared')
 and (m.share_id is null or exists(
   select from workspace_share s where s.share_id=m.share_id and s.revision_id=m.original
   and s.revoked_at is null and s.expires_at>clock_timestamp()
   and (($1=m.person_id and m.agent_id=xactor.agent_id) or (s.recipient=$1 and s.reader_id=xactor.agent_id)) for share))
 order by m.observed_at desc,m.revision for share of m`,
			[...scope(e), typeof id === "string" ? [id] : id],
		)
	).rows;
}
function requireRecord(bounds: AccessBounds, row: Stored) {
	bounds.requireUntil(row.expiresAt);
	if (row.shareId) bounds.shares.add(row.shareId);
}
async function visible(
	client: PoolClient,
	e: Execution,
	id: string | string[],
	bounds: AccessBounds,
) {
	const rows = await candidates(client, e, id);
	for (const row of rows) requireRecord(bounds, row);
	return rows;
}
function evidence({ owned, shareId, ...item }: Stored): Evidence {
	return item;
}

export function createMemory(
	db: Pool,
	identity: Identity,
	similarity?: Similarity,
) {
	const run = access(db, identity);
	const scores = new Map<string, number>();
	function rank(e: Execution, q: Query, row: Stored) {
		const passage = `${row.subject}\n${row.assertion}`;
		if (
			row.revision === q.text ||
			row.original === q.text ||
			passage.toLowerCase().includes(q.text.toLowerCase())
		)
			return 2;
		if (q.mode !== "semantic") return 0;

		const key = createHash("sha256")
			.update(
				JSON.stringify([
					...scope(e),
					e.agentId,
					e.agentRevision,
					e.grantRevision,
					row.revision,
					q.text,
				]),
			)
			.digest("hex");
		const cached = scores.get(key);
		if (cached !== undefined) return cached;
		const score = similarity?.(q.text, passage) ?? Number.NaN;
		if (!Number.isFinite(score) || score < 0 || score > 1)
			throw Error("Invalid similarity");
		if (scores.size >= 512) scores.clear();
		scores.set(key, score);
		return score;
	}

	function write(
		execution: Execution,
		claim: Claim,
		change: Source | { derive: string } | { correct: string },
	) {
		const input = structuredClone(claim);
		const action = structuredClone(change);
		return run(execution, true, async (client, e, bounds) => {
			if (
				!(input.expiresAt instanceof Date) ||
				!Number.isFinite(input.expiresAt.getTime())
			)
				throw Error("Invalid expiry");
			let parent: string | null = null;
			let supersedes: string | null = null;
			let source: Source;
			if ("collection" in action) source = action;
			else {
				const correcting = "correct" in action;
				const id = correcting ? action.correct : action.derive;
				revisionHandle(id);
				const [prior] = await visible(client, e, id, bounds);
				if (!prior?.owned) denied();
				source =
					prior.collection === "shared"
						? {
								collection: "shared",
								original: prior.original ?? denied(),
								shareId: prior.shareId ?? denied(),
							}
						: prior.collection === "project"
							? { collection: "project", original: prior.original ?? denied() }
							: { collection: prior.collection };
				if (correcting) {
					supersedes = prior.revision;
					parent = prior.parent;
					input.confidence = null;
					await client.query("delete from memory_record where revision=$1", [
						supersedes,
					]);
				} else parent = prior.revision;
				if (parent) {
					const ancestor = correcting
						? (await visible(client, e, parent, bounds))[0]
						: prior;
					if (!ancestor || input.expiresAt > ancestor.expiresAt) denied();
				}
			}
			if (source.collection === "shared" && e.sourceId != null) denied();
			if (source.collection === "shared" || source.collection === "project") {
				const original = revisionHandle(source.original);
				const head = await client.query(
					`select from workspace_head h join workspace_project p using(project_id)
 where p.deleted_at is null and p.agent_id=current_setting('mirla.agent')::uuid and p.person_id=$1 and p.workspace_id=$2 and p.goal_id=$3 and h.revision_id=$4 for share of h,p`,
					[e.personId, e.workspaceId, e.goalId, original],
				);
				if (!head.rowCount) denied();
				if (source.collection === "shared") {
					const share = await client.query(
						"select from workspace_share where share_id=$1 and revision_id=$2 and revoked_at is null and expires_at>clock_timestamp() for share",
						[revisionHandle(source.shareId), original],
					);
					if (!share.rowCount) denied();
				}
			}
			const {
				rows: [row],
			} = await client.query<{ revision: string }>(
				`
 insert into memory_record(person_id,workspace_id,goal_id,source_id,execution_id,
 collection,session_id,original,share_id,subject,assertion,expires_at,confidence,parent,supersedes,agent_id)
 select $1,$2,$3,$4,$5,$6,case when $6='session' then x.session_id end,
 $7,$8,$9,$10,$11,$12,$13,$14,current_setting('mirla.agent')::uuid from identity_execution x where x.execution_id=$5
 returning revision`,
				[
					...scope(e),
					source.collection,
					source.collection === "project" || source.collection === "shared"
						? source.original
						: null,
					source.collection === "shared" ? source.shareId : null,
					input.subject,
					input.assertion,
					input.expiresAt,
					input.confidence ?? null,
					parent,
					supersedes,
				],
			);
			const [stored] = await visible(client, e, row.revision, bounds);
			return evidence(stored ?? denied());
		});
	}

	async function retrieve<T>(
		execution: Execution,
		operation: (
			client: PoolClient,
			e: Execution,
			bounds: AccessBounds,
		) => Promise<T>,
	) {
		try {
			return await run(execution, false, operation);
		} catch (error) {
			return error instanceof WorkspaceAccessDenied
				? { status: "unavailable" as const }
				: { status: "failed" as const };
		}
	}

	return {
		ownerRecords(headers: Headers, { workspaceId, goalId }: Scope) {
			return identity.owner(
				headers,
				async (client, person) =>
					(
						await client.query(
							`select agent_id as "agentId",revision,subject,assertion,collection from memory_record m
				where person_id=$1 and workspace_id=$2 and goal_id=$3 and expires_at>clock_timestamp()
				and (original is null or exists(select from workspace_head h join workspace_project p using(project_id) where h.revision_id=m.original and p.deleted_at is null))
				and (share_id is null or exists(select from workspace_share s where s.share_id=m.share_id and s.revoked_at is null and s.expires_at>clock_timestamp()))`,
							[person, workspaceId, goalId],
						)
					).rows,
			);
		},
		ownerForget(headers: Headers, { workspaceId, goalId }: Scope, id: string) {
			return identity.owner(
				headers,
				async (client, person) =>
					(
						await client.query(
							"delete from memory_record where person_id=$1 and workspace_id=$2 and goal_id=$3 and revision=$4",
							[person, workspaceId, goalId, revisionHandle(id)],
						)
					).rowCount === 1,
			);
		},
		remember: (e: Execution, source: Source, claim: Claim) =>
			write(e, claim, source),
		derive: (e: Execution, parent: string, claim: Claim) =>
			write(e, claim, { derive: parent }),
		correct: (e: Execution, revision: string, claim: Claim) =>
			write(e, claim, { correct: revision }),
		forget(execution: Execution, revision: string) {
			return run(execution, true, async (client, e) => {
				const result = await client.query(
					`delete from memory_record m using identity_execution x
 where x.execution_id=$5 and m.agent_id=current_setting('mirla.agent')::uuid and m.person_id=$1 and m.workspace_id=$2 and m.goal_id=$3
 and m.source_id is not distinct from $4 and m.revision=$6
 and (m.collection<>'session' or m.session_id=x.session_id or m.execution_id=x.execution_id)`,
					[...scope(e), revisionHandle(revision)],
				);
				return result.rowCount === 1;
			});
		},
		// Reopen a whole evidence set under one visibility check without loading files.
		readEvidence(execution: Execution, revisions: string[]) {
			const ids = structuredClone(revisions);
			return retrieve(execution, async (client, e, bounds) => {
				if (!Array.isArray(ids)) denied();
				for (const id of ids) revisionHandle(id);
				const rows = await visible(client, e, ids, bounds);
				const byId = new Map(rows.map((row) => [row.revision, evidence(row)]));
				const items = ids.map((id) => byId.get(id.toLowerCase()) ?? denied());
				return { status: "found" as const, items };
			});
		},
		open(execution: Execution, revision: string) {
			return retrieve(execution, async (client, e, bounds) => {
				revisionHandle(revision);
				const [row] = await visible(client, e, revision, bounds);
				if (!row) denied();
				if (!row.original)
					return { status: "found" as const, item: evidence(row) };
				const {
					rows: [file],
				} = await client.query<{ path: string; content: Buffer }>(
					"select path,content from workspace_revision where revision_id=$1",
					[row.original],
				);
				return { status: "found" as const, item: evidence(row), file };
			});
		},
		// Build a fresh view independently at each model and worker boundary.
		payload(execution: Execution, query: Query) {
			const q = structuredClone(query);
			return retrieve(execution, async (client, e, bounds) => {
				if (
					typeof q?.text !== "string" ||
					(q.mode !== undefined && q.mode !== "exact" && q.mode !== "semantic")
				)
					throw Error("Invalid memory query");
				if (q.mode === "semantic" && !similarity)
					throw Error("Semantic retrieval unavailable");
				const limit = q.limit ?? 8;
				if (!Number.isSafeInteger(limit) || limit < 1)
					throw Error("Invalid limit");
				const rows = await candidates(client, e, null);
				const ranked = rows
					.map((row) => ({ row, score: rank(e, q, row) }))
					.filter((hit) => hit.score > 0)
					.sort(
						(a, b) =>
							b.score - a.score ||
							Number(a.row.confidence !== null) -
								Number(b.row.confidence !== null),
					);
				// Compare every matched subject against all visible evidence before pagination.
				const matched = new Map(
					ranked.map(({ row }) => [row.subject, row.assertion]),
				);
				let conflicts = false;
				for (const row of rows) {
					if (!matched.has(row.subject)) continue;
					requireRecord(bounds, row);
					if (matched.get(row.subject) !== row.assertion) conflicts = true;
				}
				const items = ranked.slice(0, limit).map(({ row }) => evidence(row));
				return {
					status: conflicts
						? ("contradictory" as const)
						: items.length
							? ("found" as const)
							: ("missing" as const),
					kind: "data" as const,
					items,
					more: ranked.length > limit,
				};
			});
		},
	};
}
export { createRecords, type RecordRef } from "./records";
