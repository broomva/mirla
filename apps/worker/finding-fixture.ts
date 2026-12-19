// Disposable local finding fixture for SC3. Requires MIRLA_TEST_SOCKET.

import { createIdentity, type Execution } from "@mirla/identity";
import { createMemory } from "@mirla/memory";
import { createWorkspace } from "@mirla/workspace";
import type { SQL } from "bun";
import { Pool } from "pg";
import { pin } from "../../packages/commitments/goals/authority";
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
	open: (
		ref: FindingRef,
	) => ReturnType<ReturnType<typeof createRecords>["open"]>;
	verifyIsolation: (ref: FindingRef) => Promise<void>;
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
	options: {
		questions?: boolean;
		recordReads?: boolean;
		localNotice?: boolean;
		observation?: boolean;
		privateNote?: string;
	} = {},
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
		const capabilities = JSON.stringify([
			"publish",
			"records.read",
			...(options.recordReads
				? ["records.discover", "records.open", "workspace.projects"]
				: []),
			...(options.questions ? ["records.ask"] : []),
			...(options.localNotice ? ["notify"] : []),
		]);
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
			const identity = fixtureIdentity(pool, root);
			const workspace = createWorkspace(pool, identity, async ({ content }) =>
				content.length ? ["Nonempty"] : null,
			);
			const project = await workspace.createProject(peer, "Scout findings");
			const records = createRecords(pool, identity);
			const memory = createMemory(pool, identity);
			const authors = new Map<string, Execution>([[peer.agentId, peer]]);
			let sequence = 0;
			async function expectDownloadDenied(reader: Execution, id: string) {
				const denied = await workspace.download(reader, id).then(
					() => false,
					(error) =>
						error instanceof Error &&
						error.message === "Workspace access denied",
				);
				if (!denied) throw Error("Raw source isolation failed");
			}
			function publisher(
				peer: Execution,
				project: string,
				other?: Execution,
			): FindingFixture["publish"] {
				return async (subject, assertion, base, dependency) => {
					const expiresAt = until ?? new Date(Date.now() + 240000);
					const suffix = options.privateNote
						? options.privateNote.endsWith("\n")
							? options.privateNote
							: `${options.privateNote}\n`
						: "";
					const content = Buffer.from(`${subject}: ${assertion}\n${suffix}`);
					const file = await workspace.importFile(
						peer,
						project,
						`findings/${++sequence}.txt`,
						content,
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
						if (!Buffer.from(data).equals(content))
							throw Error("Source mismatch");
						for (const reader of [root, other])
							await expectDownloadDenied(reader, id);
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
				authors.set(agent.agent_id, access);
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
			let readers: Promise<{
				sibling: Execution;
				outsider: Execution;
			}> | null = null;
			function isolationReaders() {
				if (!readers) {
					readers = (async () => {
						const [agent] =
							await db`insert into agent_identity(person_id,name,responsibility,initiative) values(${root.personId},'Auditor','Audit isolation',true) returning agent_id,revision`;
						const [siblingRow] =
							await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select x.person_id,x.workspace_id,x.goal_id,a.revision,x.session_id
 from identity_execution x
 join identity_authority a using(person_id,workspace_id,goal_id)
 where x.execution_id=${root.executionId}
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
						if (!agent || !siblingRow) throw Error("Missing sibling execution");
						await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision) values(${siblingRow.executionId},${root.personId},${agent.agent_id},${agent.revision})`;
						const sibling: Execution = {
							...siblingRow,
							agentId: agent.agent_id,
							agentRevision: agent.revision,
						};

						const hours = options.observation ? 26 : 24;
						const outsiderId = "outsider";
						const outsiderSession = "outsider-session";
						await db`insert into "user"(id,name,email,"emailVerified") values(${outsiderId},'Outsider','outsider@example.test',true)`;
						await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values(${outsiderSession},now()+make_interval(hours => ${hours}::int),'outsider-token',now(),${outsiderId})`;
						await db`insert into identity_person(person_id,work,initiative) values(${outsiderId},true,true)`;
						await db`insert into identity_member(person_id,workspace_id,role) values(${outsiderId},${root.workspaceId},'editor')`;
						await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,expires_at) values(${outsiderId},${root.workspaceId},${root.goalId},true,true,now()+make_interval(hours => ${hours}::int))`;
						const [outsiderRow] =
							await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,${outsiderSession}
 from identity_authority
 where person_id=${outsiderId} and workspace_id=${root.workspaceId} and goal_id=${root.goalId}
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
						if (!outsiderRow) throw Error("Missing outsider execution");
						const [outsiderAgent] =
							await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${outsiderRow.executionId},person_id,agent_id,revision
 from agent_identity
 where person_id=${outsiderId} and name='Mirla'
 returning agent_id as "agentId",agent_revision as "agentRevision"`;
						if (!outsiderAgent) throw Error("Missing outsider assignment");
						const outsider: Execution = { ...outsiderAgent, ...outsiderRow };
						return { sibling, outsider };
					})().catch((error) => {
						readers = null;
						throw error;
					});
				}
				return readers;
			}
			async function verifyIsolation(ref: FindingRef) {
				const [row] =
					await db`select d.project_id as "projectId",m.original,d.author
 from memory_disclosure d
 join memory_record m on m.revision=d.summary and m.agent_id=d.author
 where d.person_id=${root.personId}
 and d.workspace_id=${root.workspaceId}
 and d.goal_id=${root.goalId}
 and d.record_id=${ref.recordId}
 and d.grant_id=${ref.revision}`;
				if (!row?.original) throw Error("Missing finding source");
				const author = authors.get(row.author);
				if (!author) throw Error("Missing finding author");
				const { sibling, outsider } = await isolationReaders();
				for (const actor of [author, root, sibling, outsider])
					await db.begin((tx) => pin(tx, actor, true));
				const data = await workspace.download(author, row.original);
				if (
					!data.length ||
					(options.privateNote &&
						!Buffer.from(data).includes(Buffer.from(options.privateNote)))
				)
					throw Error("Missing raw source");
				for (const other of [sibling, outsider]) {
					if ((await records.discover(other, row.projectId)).length !== 0)
						throw Error("Record discovery isolation failed");
					if ((await records.open(other, ref)) !== null)
						throw Error("Record open isolation failed");
				}
				for (const reader of [root, sibling, outsider])
					await expectDownloadDenied(reader, row.original);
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
				open: (ref) => records.open(root, ref),
				verifyIsolation,
				withdraw: (revision) => records.withdraw(headers, root, revision),
			});
		} finally {
			await pool.end();
		}
	};
	await syntheticTeam(
		dummyModel,
		setup,
		options.observation,
		options.localNotice,
	);
	return result;
}

function fixtureIdentity(pool: Pool, root: Execution) {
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

	return identity;
}

// Reopen only the read adapters of a disposable assignment. No setup or grants.
export async function withFindingReader<T>(
	database: string,
	fixture: Pick<
		FindingFixture,
		"db" | "root" | "peer" | "task" | "version" | "project"
	>,
	run: (team: FindingFixture) => Promise<T>,
) {
	const { root, project } = fixture;
	const host = process.env.MIRLA_TEST_SOCKET;
	if (!host?.startsWith("/tmp/mirla.") || !/^team_[a-f0-9]{32}$/.test(database))
		throw Error("Expected disposable team database");
	const pool = new Pool({ database, host, user: "synthetic", port: 5432 });
	const unavailable = (): never => {
		throw Error("Fixture administration unavailable in worker");
	};
	try {
		const records = createRecords(pool, fixtureIdentity(pool, root));
		return await run({
			...fixture,
			discover: () => records.discover(root, project),
			open: (ref) => records.open(root, ref),
			split: unavailable,
			publish: unavailable,
			withdraw: unavailable,
			verifyIsolation: unavailable,
		});
	} finally {
		await pool.end();
	}
}
