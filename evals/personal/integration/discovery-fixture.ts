import assert from "node:assert/strict";
import { SQL } from "bun";
import { Billing } from "../../../packages/billing";
import { type Change, Events } from "../../../packages/commitments/events";
import type { Execution } from "../../../packages/identity";

// Use the source-scoped identity and event schemas without assigning work.
export async function withPickup<T>(
	enabled: boolean,
	notify: boolean,
	limit: number,
	exercise: (db: SQL, e: Execution, reopen: () => Promise<SQL>) => Promise<T>,
	withMemory = false,
) {
	const path = process.env.MIRLA_TEST_SOCKET;
	if (!path || !/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(path))
		throw Error("Disposable local socket required");
	const database = `pickup_${crypto.randomUUID().replaceAll("-", "")}`;
	const options = { path, username: "synthetic", port: 5432 };
	const admin = new SQL({ ...options, database: "postgres" });
	let db: SQL | undefined;
	let created = false;
	async function reopen() {
		await db?.close();
		db = new SQL({ ...options, database });
		return db;
	}
	try {
		await admin`create database ${admin(database)}`.simple();
		created = true;
		const client = await reopen();
		for (const [pkg, migration] of [
			["identity", "001_identity"],
			["billing", "002_billing"],
			["commitments/goals", "005_goals"],
			["commitments/events", "007_events"],
			["commitments/goals", "008_event_order"],
		])
			await client.file(
				`${import.meta.dir}/../../../packages/${pkg}/migrations/${migration}.sql`,
			);
		if (withMemory) {
			// Bind the source only after agent isolation is installed. Migration
			// 013 rotates existing source grants.
			for (const file of [
				"workspace/migrations/003_workspace",
				"memory/migrations/004_memory",
				"agents/migrations/011_agents",
				"workspace/migrations/013_agent_isolation",
			])
				await client.file(`${import.meta.dir}/../../../packages/${file}.sql`);
		}
		const e = await setup(client, enabled, notify);
		if (withMemory) await assignPrimary(client, e);
		const billing = new Billing(client);
		await billing.setLimit("workspace", "space", "tokens", 1);
		await billing.setLimit("person", "owner", "tokens", limit);
		return await exercise(client, e, reopen);
	} finally {
		try {
			await db?.close();
		} finally {
			try {
				if (created) await admin`drop database ${admin(database)}`.simple();
			} finally {
				await admin.close();
			}
		}
	}
}

async function setup(db: SQL, enabled: boolean, notify: boolean) {
	await db`insert into "user"(id,name,email,"emailVerified") values('owner','Owner','owner@example.test',true)`;
	await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('local',now()+interval '1 hour','local',now(),'owner')`;
	await db`insert into identity_workspace(workspace_id,work,initiative,notify) values('space',true,true,true)`;
	await db`insert into identity_person(person_id,work,initiative,notify) values('owner',true,true,true)`;
	await db`insert into identity_member(person_id,workspace_id,role) values('owner','space','owner')`;
	await db`insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,notify,expires_at)
 values('owner','space','library',true,${enabled},${notify},now()+interval '1 hour')`;
	await db`insert into identity_source(person_id,workspace_id,goal_id,source_id) values('owner','space','library','branch')`;
	const [actor] = await db<
		Execution[]
	>`insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
 select a.person_id,a.workspace_id,a.goal_id,s.source_id,concat_ws('/',a.revision,s.revision),'local'
 from identity_authority a join identity_source s using(person_id,workspace_id,goal_id)
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
	await db`create table snapshot(revision text primary key, body text not null)`;
	await db`create table intake(revision text primary key references snapshot, execution uuid, resource text, version int, batch uuid, gaps int)`;
	await db`create table pickup(owner_id text primary key,location text not null)`;
	await db`insert into pickup values ('owner','North'),('other','Private')`;
	await db`create table proposal(batch uuid primary key references personal_batch, revision text not null references snapshot,
 execution uuid not null, allowed boolean not null, decision jsonb)`;
	await db`create table local_effect(batch uuid primary key references personal_batch, revision text references snapshot, recipient text not null,kind text not null,body text not null)`;
	return actor;
}

// Observe the original intake response, including ignored events for which
// the service deliberately stores no change. Replays use plain Events.
export class ObservedEvents extends Events {
	constructor(
		private readonly audit: SQL,
		key: Uint8Array,
	) {
		super(audit, () => key);
	}
	override async ingest(e: Execution, c: Change, signature: Uint8Array) {
		const result = await super.ingest(e, c, signature);
		await this
			.audit`insert into intake values(${c.id},${e.executionId},${c.resource},${c.version},${result.wakes[0] ?? null},${result.gaps.length})`;
		return result;
	}
}

export async function assignPrimary(db: SQL, execution: Execution) {
	const [actor] =
		await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 select ${execution.executionId},i.person_id,i.agent_id,i.revision from agent_roster r join agent_identity i on i.agent_id=r.primary_id where r.person_id=${execution.personId}
 returning agent_id as "agentId",agent_revision as "agentRevision"`;
	assert(actor?.agentId);
	Object.assign(execution, actor);
}
