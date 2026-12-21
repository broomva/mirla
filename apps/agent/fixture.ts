// Disposable local PostgreSQL synthetic fixture for standalone agent exercises.
import { createHash } from "node:crypto";
import { SQL } from "bun";
import { Pool } from "pg";
import { Billing } from "../../packages/billing";
import { Goals, type Mandate } from "../../packages/commitments/goals";
import {
	createAuth,
	createIdentity,
	type Execution,
} from "../../packages/identity";
import { createMemory } from "../../packages/memory";
import { privateSkills } from "../../packages/skills";
import { createWorkspace } from "../../packages/workspace";
import { access } from "../../packages/workspace/access";

const packageMigrations = [
	"identity/migrations/001_identity.sql",
	"billing/migrations/002_billing.sql",
	"workspace/migrations/003_workspace.sql",
	"memory/migrations/004_memory.sql",
	"commitments/goals/migrations/005_goals.sql",
	"commitments/events/migrations/007_events.sql",
	"commitments/goals/migrations/008_event_order.sql",
	"skills/migrations/010_skills.sql",
	"agents/migrations/011_agents.sql",
] as const;

const postWorkerMigrations = [
	"workspace/migrations/013_agent_isolation.sql",
	"agents/migrations/014_agent_limits.sql",
] as const;

// privateSkills gates discover/load on owner audience plus "reflect"; the root
// goal uses a tokens budget, so reflection cannot run or spend against it.
const capabilities = [
	"compute",
	"initiative",
	"reflect",
	"workspace.projects",
	"workspace.history",
	"workspace.read",
	"memory.search",
	"skills.discover",
	"skills.load",
	"computer.run",
	"schedule_followup",
] as const;

const syntheticFile = new TextEncoder().encode(
	"Synthetic itinerary: Venue Hall B, 09:00 UTC.\n",
);
const skillSubject = "Verify workspace digest";
const skillPattern = "Check the workspace file digest against memory evidence";
const skillProcedure =
	"Read the published workspace revision, search memory for itinerary notes, and confirm the SHA-256 digest before reporting.";

function topicFor(subject: string) {
	return createHash("sha256")
		.update(subject.trim().normalize("NFKC").toLowerCase())
		.digest("hex");
}

export interface Fixture {
	db: SQL;
	execution: Execution;
	identity: ReturnType<typeof createIdentity>;
	task: string;
	workspace: ReturnType<typeof createWorkspace>;
	memory: ReturnType<typeof createMemory>;
	skills: ReturnType<typeof privateSkills>;
	projectId: string;
	revisionId: string;
	sha256: string;
	memoryRevision: string;
	skillId: string;
	skillSubject: string;
}

export async function withFixture<T>(
	exercise: (f: Fixture, observer: Pick<Pool, "query">) => Promise<T>,
	{
		notify = false,
		prepare,
	}: {
		notify?: boolean;
		prepare?: (
			scope: Pick<Fixture, "workspace" | "execution" | "projectId">,
		) => Promise<Mandate>;
	} = {},
): Promise<T> {
	const socket = process.env.MIRLA_TEST_SOCKET;
	if (!socket || !/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(socket))
		throw Error("Disposable local socket required");
	const database = `agent_${crypto.randomUUID().replaceAll("-", "")}`;
	const options = { path: socket, username: "synthetic", port: 5432 };
	const admin = new SQL({ ...options, database: "postgres", max: 1 });
	let created = false;
	let db: SQL | undefined;
	let pool: Pool | undefined;
	try {
		await admin`create database ${admin(database)}`.simple();
		created = true;
		db = new SQL({ ...options, database, max: 3 });
		pool = new Pool({
			host: socket,
			max: 2,
			user: "synthetic",
			database,
			port: 5432,
		});
		for (const path of packageMigrations)
			await db.file(`${import.meta.dir}/../../packages/${path}`);
		await db.file(`${import.meta.dir}/../worker/migrations/012_worker.sql`);
		for (const path of postWorkerMigrations)
			await db.file(`${import.meta.dir}/../../packages/${path}`);

		await db
			.unsafe(`
 insert into "user"(id,name,email,"emailVerified") values('owner','Owner','owner@example.test',true);
 insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('session',now()+interval '1 day','synthetic',now(),'owner');
 insert into identity_person(person_id,work,notify,initiative) values('owner',true,false,true);
 insert into identity_workspace(workspace_id,work,notify,initiative) values('space',true,false,true);
 insert into identity_member(person_id,workspace_id,role) values('owner','space','owner');
 insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at) values('owner','space','goal',true,false,true,now()+interval '1 day');
 `)
			.simple();

		if (notify) {
			await db`update identity_person set notify=true where person_id='owner'`;
			await db`update identity_workspace set notify=true where workspace_id='space'`;
			await db`update identity_goal set notify=true where goal_id='goal'`;
		}
		const [admitted] =
			await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'session' from identity_authority
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
		const [assigned] =
			await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${admitted.executionId},i.person_id,i.agent_id,i.revision
 from agent_roster r join agent_identity i on i.person_id=r.person_id and i.agent_id=r.primary_id
 where r.person_id='owner'
 returning agent_id as "agentId",agent_revision as "agentRevision"`;
		const execution: Execution = { ...admitted, ...assigned };

		const { identity, workspace, memory } = localServices(pool);
		const projectId = await workspace.createProject(execution, "trip");
		const imported = await workspace.importFile(
			execution,
			projectId,
			"itinerary.txt",
			syntheticFile,
		);
		if (imported.status !== "published")
			throw Error("Failed to publish synthetic file");
		const revisionId = imported.revision.revisionId;
		const sha256 = createHash("sha256").update(syntheticFile).digest("hex");
		if (imported.revision.digest !== sha256)
			throw Error("Synthetic digest mismatch");

		const expiresAt = new Date(Date.now() + 3_600_000);
		const itineraryEvidence = await memory.remember(
			execution,
			{ collection: "project", original: revisionId },
			{
				subject: "Itinerary venue",
				assertion: "Saved itinerary lists Venue Hall B at 09:00 UTC.",
				expiresAt,
			},
		);
		const skillEvidence = await memory.remember(
			execution,
			{ collection: "private" },
			{
				subject: skillSubject,
				assertion: skillPattern,
				expiresAt,
			},
		);

		const billing = new Billing(db);
		await billing.setLimit("workspace", "space", "tokens", 50);
		await billing.setLimit("person", "owner", "tokens", 50);
		if (!execution.agentId) throw Error("Missing primary agent assignment");
		await billing.setAgentLimit("owner", execution.agentId, "tokens", 50);

		const goals = new Goals(db);
		const task = await goals.create(
			execution,
			prepare
				? await prepare({ workspace, execution, projectId })
				: {
						outcome: "Inspect the saved itinerary and verify its digest",
						success: "Verified itinerary facts and file digest",
						stop: "One grounded response",
						audience: "owner",
						inputs: { project: projectId, revision: revisionId },
						capabilities: notify
							? [...capabilities, "notify"]
							: [...capabilities],
					},
			new Date(Date.now() + 300_000),
			"tokens",
			50,
		);

		const origins = new Map<string, "experience">([
			[itineraryEvidence.revision, "experience"],
			[skillEvidence.revision, "experience"],
		]);
		const skills = privateSkills(db, (revision) => origins.get(revision), {
			grader: "synthetic-v1",
			families: ["digest-check"],
			compare(candidate, previous) {
				const score = (value: string | null) =>
					Number(Boolean(value?.includes("SHA-256")));
				return [
					{
						family: "digest-check",
						count: 1,
						previous: score(previous),
						passed: score(candidate),
						safe: true,
						unseen: true,
						verified: true,
					},
				];
			},
		});

		const skillTrials = {
			grader: "synthetic-v1",
			scores: [{ family: "digest-check", count: 1, previous: 0, passed: 1 }],
		};
		const skillId = await db.begin(async (tx) => {
			const [goalRow] =
				await tx`select goal from commitment_task where id=${task}`;
			const operationId = `seed-skill:${crypto.randomUUID()}`;
			await tx`insert into billing_receipts(operation_id,person_id,workspace_id,goal_id,grant_revision,resource,maximum,state,spent)
 values(${operationId},${execution.personId},${execution.workspaceId},${execution.goalId},${execution.grantRevision},'toolCalls',1,'settled',0)`;
			await tx`insert into commitment_effect(operation_id,task,revision,capability,evidence)
 values(${operationId},${task},1,'reflect','Synthetic skill seed')`;
			const [version] =
				await tx`insert into skill_version(goal,topic,kind,subject,pattern,body,required,confidence,expires_at,operation_id,trials,promoted,agent_id)
 values(${goalRow.goal},${topicFor(skillSubject)},'skill',${skillSubject},${skillPattern},${skillProcedure},(${JSON.stringify(["workspace.read", "memory.search"])}::text)::jsonb,1,${expiresAt},${operationId},(${JSON.stringify(skillTrials)}::text)::jsonb,nextval('skill_promotion'),${execution.agentId})
 returning id`;
			await tx`insert into skill_support(version,revision,supports)
 values(${version.id},${skillEvidence.revision},true)`;
			return version.id as string;
		});

		return await exercise(
			{
				identity,
				db,
				execution,
				task,
				workspace,
				memory,
				skills,
				projectId,
				revisionId,
				sha256,
				memoryRevision: itineraryEvidence.revision,
				skillId,
				skillSubject,
			},
			pool,
		);
	} finally {
		await Promise.allSettled([pool?.end(), db?.close()]);
		try {
			if (created)
				await admin`drop database if exists ${admin(database)}`.simple();
		} finally {
			await admin.close();
		}
	}
}

function localServices(pool: Pool) {
	const auth = createAuth(
		pool,
		"http://localhost:3000",
		crypto.randomUUID() + crypto.randomUUID(),
	);
	const identity = createIdentity(pool, auth, {
		message: async () => null,
		link: async () => null,
	});
	const workspace = createWorkspace(pool, identity, async ({ content }) =>
		content.length ? ["nonempty"] : null,
	);
	const memory = createMemory(pool, identity);

	return { identity, workspace, memory };
}

// Only the supervising fixture owns creation and teardown.
export async function attachComputer(database: string) {
	const path = process.env.MIRLA_TEST_SOCKET;
	if (
		!path ||
		!/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(path) ||
		!/^agent_[a-f0-9]{32}$/.test(database)
	)
		throw Error("Disposable agent database required");
	const db = new SQL({ path, username: "synthetic", port: 5432, database });
	const pool = new Pool({
		host: path,
		user: "synthetic",
		port: 5432,
		database,
	});
	const skills = privateSkills(db, () => undefined, {
		grader: "unavailable",
		families: [],
		compare() {
			throw Error("No skill evaluation");
		},
	});
	const services = localServices(pool);
	return {
		db,
		...services,
		scoped: access(pool, services.identity),
		skills,
		async close() {
			await Promise.all([pool.end(), db.close()]);
		},
	};
}

// A pickup database has no assigned task or computer. Give its synthetic
// discovery host only the local memory adapter for the duration of one read/write.
export async function withPickupMemory<T>(
	db: SQL,
	run: (memory: ReturnType<typeof createMemory>) => Promise<T>,
) {
	const host = process.env.MIRLA_TEST_SOCKET;
	const [row] = await db`select current_database() as name`;
	if (
		!host ||
		!/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(host) ||
		!/^pickup_[a-f0-9]{32}$/.test(row.name)
	)
		throw Error("Disposable pickup database required");
	const pool = new Pool({
		host,
		user: "synthetic",
		port: 5432,
		database: row.name,
	});
	try {
		return await run(localServices(pool).memory);
	} finally {
		await pool.end();
	}
}
