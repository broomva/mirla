// Disposable worker fixture only. The model cannot select a project or path.
import assert from "node:assert/strict";
import type { SQL, TransactionSQL } from "bun";
import { Pool } from "pg";
import {
	createAuth,
	createIdentity,
	type Execution,
} from "../../packages/identity";
import { createWorkspace } from "../../packages/workspace";
import { type ReadServices, serializeFeedback, workspaceReader } from "./reads";

export async function withItinerary(
	db: SQL,
	owner: Execution,
	exercise: (source: Itinerary) => Promise<void>,
) {
	const host = process.env.MIRLA_TEST_SOCKET;
	const [row] = await db`select current_database() as name`;
	assert(
		host &&
			/^\/tmp\/mirla\.[0-9a-f]{32}$/.test(host) &&
			/^team_[a-f0-9]{32}$/.test(row.name),
	);
	for (const file of ["003_workspace.sql", "013_agent_isolation.sql"])
		await db.file(
			`${import.meta.dir}/../../packages/workspace/migrations/${file}`,
		);
	const pool = new Pool({
		host,
		user: "synthetic",
		database: row.name,
		port: 5432,
		max: 2,
	});
	try {
		const identity = createIdentity(
			pool,
			createAuth(
				pool,
				"http://localhost:3000",
				crypto.randomUUID() + crypto.randomUUID(),
			),
			{ message: async () => null, link: async () => null },
		);
		const workspace = createWorkspace(pool, identity, async ({ content }) =>
			content.length ? ["nonempty"] : null,
		);
		const project = await workspace.createProject(owner, "trip");
		const path = "itinerary.txt";
		const file = await workspace.importFile(
			owner,
			project,
			path,
			Buffer.from("Venue Hall B, 09:00 UTC."),
		);
		assert.equal(file.status, "published");
		const reader = workspaceReader(workspace, owner);
		await exercise({
			async pin(tx) {
				const [head] =
					await tx`select h.revision_id from workspace_project p join workspace_head h using(project_id)
 where p.project_id=${project} and p.deleted_at is null and p.person_id=${owner.personId} and p.agent_id=${owner.agentId ?? null} and p.workspace_id=${owner.workspaceId} and p.goal_id=${owner.goalId} and h.path=${path} for share`;
				assert(head, "Itinerary withdrawn");
				return head.revision_id;
			},
			async read(revisionId, id) {
				return serializeFeedback(
					"workspace.read",
					id,
					await reader(JSON.stringify({ revisionId }), id),
				);
			},
			export: (revisionId) => workspace.export(owner, revisionId),
			async expected(tx, revisionId, id) {
				const [file] =
					await tx`select r.digest,convert_from(r.content,'UTF8') as text,octet_length(r.content) as size from workspace_revision r join workspace_publication using(revision_id)
 where r.revision_id=${revisionId} and r.project_id=${project} and r.path=${path} and encode(sha256(r.content),'hex')=r.digest`;
				assert(file);
				return serializeFeedback("workspace.read", id, {
					revisionId,
					path,
					digest: file.digest,
					size: file.size,
					text: file.text,
					truncated: false,
				});
			},
			async correct() {
				const baseId = file.revision.revisionId;
				const revision = await workspace.stage(owner, {
					projectId: project,
					path,
					baseId,
					content: Buffer.from("Venue Hall D, 11:30 UTC."),
					provenance: {
						inputs: [baseId],
						procedure: "Synthetic correction",
						assumptions: [],
						limitations: [],
					},
				});
				assert.equal(
					await workspace.publish(owner, revision.revisionId),
					"published",
				);
			},
			async withdraw() {
				await db`update workspace_project set deleted_at=clock_timestamp() where project_id=${project}`;
			},
		});
	} finally {
		await pool.end();
	}
}

export interface Itinerary {
	pin(tx: TransactionSQL): Promise<string>;
	read(revisionId: string, id: string): Promise<string>;
	export(revisionId: string): ReturnType<ReadServices["workspace"]["export"]>;
	expected(tx: TransactionSQL, revisionId: string, id: string): Promise<string>;
	correct(): Promise<void>;
	withdraw(): Promise<void>;
}
