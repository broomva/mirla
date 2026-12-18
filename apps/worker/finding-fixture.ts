// Disposable local finding fixture for SC3. Requires MIRLA_TEST_SOCKET.

import { createIdentity, type Execution } from "@mirla/identity";
import { createMemory } from "@mirla/memory";
import { createWorkspace } from "@mirla/workspace";
import type { SQL } from "bun";
import { Pool } from "pg";
import { createRecords } from "../../packages/memory/records";
import { scripted, syntheticTeam, wait } from "./handoff";

export interface FindingRef {
	recordId: string;
	revision: string;
}

interface Publisher {
	peer: Execution;
	project: string;
	publish: FindingFixture["publish"];
}
export interface FindingFixture {
	split: () => Promise<{ venue: Publisher; entrance: Publisher }>;
	db: SQL;
	root: Execution;
	peer: Execution;
	task: string;
	version: string;
	project: string;
	discover: () => Promise<
		(FindingRef & { subject: string; assertion: string })[]
	>;
	withdraw: (revision: string) => Promise<boolean>;
	publish: (
		subject: string,
		assertion: string,
		base?: FindingRef,
		dependency?: FindingRef,
	) => Promise<FindingRef>;
}

const dummyModel = scripted(() => wait);

export async function withFindings<T>(
	exercise: (fixture: FindingFixture) => Promise<T>,
	options: { questions?: boolean; observation?: boolean } = {},
): Promise<T> {
	let result!: T;
	const until = options.observation
		? new Date(Date.now() + 25 * 3600000)
		: null;
	const setup: Parameters<typeof syntheticTeam>[1] = async ({
		db,
		root,
		peer,
		task,
		version,
	}) => {
		if (!root.agentId || !peer.agentId) throw Error("Missing agent assignment");
		const readerId = root.agentId;

		for (const path of [
			"workspace/migrations/003_workspace.sql",
			"memory/migrations/004_memory.sql",
			"workspace/migrations/013_agent_isolation.sql",
			"memory/migrations/017_records.sql",
			"agents/migrations/018_findings.sql",
			"agents/migrations/020_finding_claims.sql",
		])
			await db.file(`${import.meta.dir}/../../packages/${path}`);

		if (options.questions)
			await db.file(
				`${import.meta.dir}/../../packages/agents/migrations/019_peer_question.sql`,
			);
		const capabilities = JSON.stringify(
			options.questions
				? ["publish", "records.read", "records.ask"]
				: ["publish", "records.read"],
		);
		await db`update commitment_task set assignment=jsonb_set(assignment,'{capabilities}',(assignment->'capabilities')||(${capabilities}::text)::jsonb) where id=${task}`;
		await db`update commitment_goal set mandate=jsonb_set(mandate,'{capabilities}',(mandate->'capabilities')||(${capabilities}::text)::jsonb) where person_id=${root.personId} and workspace_id=${root.workspaceId} and goal_id=${root.goalId}`;
		await db`update commitment_revision set mandate=jsonb_set(mandate,'{capabilities}',(mandate->'capabilities')||(${capabilities}::text)::jsonb) where goal=(select goal from commitment_task where id=${task}) and revision=1`;

		const [{ database }] = await db`select current_database() as database`;
		const pool = new Pool({
			database,
			host: process.env.MIRLA_TEST_SOCKET,
			user: "synthetic",
			port: 5432,
		});
		try {
			const headers = new Headers();
			const auth = {
				api: {
					async getSession() {
						return {
							user: { id: root.personId, emailVerified: true },
							session: { id: "session" },
						};
					},
				},
			} as unknown as Parameters<typeof createIdentity>[1];
			const identity = createIdentity(pool, auth, {
				async message() {
					return null;
				},
				async link() {
					return null;
				},
			});
			const workspace = createWorkspace(pool, identity, async ({ content }) =>
				content.length ? ["Nonempty"] : null,
			);
			const project = await workspace.createProject(peer, "Scout findings");
			const records = createRecords(pool, identity);
			const memory = createMemory(pool, identity);
			let sequence = 0;
			function publisher(
				peer: Execution,
				project: string,
				other?: Execution,
			): FindingFixture["publish"] {
				return async (subject, assertion, base, dependency) => {
					const expiresAt = until ?? new Date(Date.now() + 240000);
					const file = await workspace.importFile(
						peer,
						project,
						`findings/${++sequence}.txt`,
						Buffer.from(`${subject}: ${assertion}\n`),
					);
					if (file.status !== "published") throw Error("Missing source");
					const summary = await memory.remember(
						peer,
						{ collection: "project", original: file.revision.revisionId },
						{ subject, assertion, expiresAt },
					);
					const grant = await records.approve(headers, root, {
						revision: summary.revision,
						readerId,
						expiresAt,
						base: base ?? null,
						dependency: dependency ?? null,
					});
					const ref = await records.publish(peer, grant, crypto.randomUUID());
					if (other) {
						const id = file.revision.revisionId;
						const data = await workspace.download(peer, id);
						if (
							!Buffer.from(data).equals(
								Buffer.from(`${subject}: ${assertion}\n`),
							)
						)
							throw Error("Source mismatch");
						for (const reader of [root, other]) {
							const denied = await workspace.download(reader, id).then(
								() => false,
								(error) =>
									error instanceof Error &&
									error.message === "Workspace access denied",
							);
							if (!denied) throw Error("Raw source isolation failed");
						}
					}
					return ref;
				};
			}
			async function split() {
				const [agent] =
					await db`insert into agent_identity(person_id,name,responsibility,initiative) values(${root.personId},'Access','Entry instructions',true) returning agent_id,revision`;
				const [e] =
					await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,grant_revision,session_id from identity_execution where execution_id=${root.executionId} returning execution_id`;
				await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision) values(${e.execution_id},${root.personId},${agent.agent_id},${agent.revision})`;
				const access: Execution = {
					...root,
					executionId: e.execution_id,
					agentId: agent.agent_id,
					agentRevision: agent.revision,
				};
				const second = await workspace.createProject(
					access,
					"Entrance findings",
				);
				return {
					venue: { peer, project, publish: publisher(peer, project, access) },
					entrance: {
						peer: access,
						project: second,
						publish: publisher(access, second, peer),
					},
				};
			}
			result = await exercise({
				db,
				root,
				peer,
				task,
				version,
				project,
				publish: publisher(peer, project),
				split,
				discover: () => records.discover(root, project),
				withdraw: (revision) => records.withdraw(headers, root, revision),
			});
		} finally {
			await pool.end();
		}
	};
	await syntheticTeam(dummyModel, setup, options.observation);
	return result;
}
