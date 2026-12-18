// Standalone synthetic service exercise. Requires a disposable local cluster.
import { SQL } from "bun";
import { operations } from "../../packages/agents/handoffs";
import { Billing } from "../../packages/billing";
import { Goals } from "../../packages/commitments/goals";
import { pin } from "../../packages/commitments/goals/authority";
import type { Execution } from "../../packages/identity";
import type { Context, Decision, EveModel } from "../../packages/runtime";
import { createWorker, type Host, runBranch } from "./index";

export async function syntheticTeam(
	model: EveModel,
	exercise: (team: {
		db: SQL;
		root: Execution;
		peer: Execution;
		host: Host;
		task: string;
		version: string;
	}) => Promise<unknown>,
	observation = false,
	localNotice = false,
) {
	const socket = process.env.MIRLA_TEST_SOCKET;
	if (!socket?.startsWith("/tmp/mirla."))
		throw Error("Disposable local socket required");
	const database = `team_${crypto.randomUUID().replaceAll("-", "")}`;
	const options = { path: socket, username: "synthetic", port: 5432 };
	const admin = new SQL({ ...options, database: "postgres" });
	await admin`create database ${admin(database)}`.simple();
	const db = new SQL({ ...options, database });
	try {
		for (const path of [
			"identity/migrations/001_identity.sql",
			"billing/migrations/002_billing.sql",
			"commitments/goals/migrations/005_goals.sql",
			"commitments/events/migrations/007_events.sql",
			"commitments/goals/migrations/008_event_order.sql",
			"agents/migrations/011_agents.sql",
			"agents/migrations/014_agent_limits.sql",
			"delivery/migrations/015_delivery.sql",
			"agents/migrations/016_handoffs.sql",
		])
			await db.file(`${import.meta.dir}/../../packages/${path}`);
		await db.file(`${import.meta.dir}/migrations/012_worker.sql`);
		await db
			.unsafe(`
 insert into "user"(id,name,email,"emailVerified") values('owner','Owner','owner@example.test',true);
 insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('session',now()+interval '1 day','synthetic',now(),'owner');
 insert into identity_person(person_id,work,initiative) values('owner',true,true);
 insert into identity_workspace(workspace_id,work,initiative) values('space',true,true);
 insert into identity_member(person_id,workspace_id,role) values('owner','space','owner');
 insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,expires_at) values('owner','space','goal',true,true,now()+interval '1 day');
 insert into agent_identity(person_id,name,responsibility,initiative) values('owner','Scout','Research',true);
 `)
			.simple();
		// Only the explicit elapsed observation gets time beyond one day.
		if (observation) {
			await db`update "session" set "expiresAt"=now()+interval '26 hours'`;
			await db`update identity_goal set expires_at=now()+interval '26 hours'`;
		}
		if (localNotice) {
			await db`update identity_person set notify=true`;
			await db`update identity_workspace set notify=true`;
			await db`update identity_goal set notify=true`;
		}
		async function actor(name: string): Promise<Execution> {
			const [e] =
				await db`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'session' from identity_authority returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
			const [a] =
				await db`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision) select ${e.executionId},person_id,agent_id,revision from agent_identity where name=${name} returning agent_id as "agentId",agent_revision as "agentRevision"`;
			return { ...a, ...e };
		}
		const root = await actor("Mirla"),
			peer = await actor("Scout");
		const billing = new Billing(db);
		await billing.setLimit("workspace", "space", "tokens", 50);
		await billing.setLimit("person", "owner", "tokens", 50);
		const goals = new Goals(db);
		const version = crypto.randomUUID();
		const task = await goals.create(
			root,
			{
				outcome: "Check the citation",
				success: "Reopened report",
				stop: "One review",
				audience: "owner",
				inputs: { report: version },
				capabilities: [
					"compute",
					"initiative",
					"schedule_followup",
					...operations,
				],
			},
			new Date(Date.now() + (observation ? 25 * 3600000 : 300000)),
			"tokens",
			50,
		);
		await db`insert into commitment_artifact(version,goal,resource,artifact,current,conflict) select ${version},goal,'report','Synthetic citation',true,false from commitment_task where id=${task}`;
		const host = syntheticHost(db, model, [peer]);
		return await exercise({ db, root, peer, host, task, version });
	} finally {
		await db.close();
		await admin`drop database ${admin(database)}`.simple();
		await admin.close();
	}
}

// Reattach a fresh process to an existing disposable team without reseeding.
export function syntheticHost(
	db: SQL,
	model: EveModel,
	targets?: readonly Execution[],
): Host {
	return {
		db,
		clock: () => new Date(),
		key: () => new Uint8Array(32),
		targets,
		leaseMs: 60000,
		start() {
			return {
				model,
				profile: model.profile,
				tools: new Map(),
				policy: async () => "allow",
				lookup: async () => null,
				identity: {
					async recheck(scope) {
						const a = await db.begin((tx) => pin(tx, scope, true));
						return {
							...a,
							work: true,
							paused: false,
							state: "active",
							role: "owner",
							expiresAt: a.mandateExpiresAt,
						};
					},
				},
				delivery: {
					maximum: 1,
					async run() {
						throw Error("No outbound route");
					},
				},
			};
		},
	};
}

export function scripted(decide: (c: Context) => Decision): EveModel {
	return {
		profile: "synthetic",
		levels: new Map([["default", 1]]),
		async *stream(c, d) {
			await d.guard();
			yield "";
			return { actual: 1, decision: decide(c) };
		},
	};
}
export function call(name: string, input: object): Decision {
	return { kind: "call", name, input: JSON.stringify(input) };
}
export const wait: Decision = { kind: "yield", question: "Await evidence" };
export function messages(c: Context) {
	return JSON.parse(c.recent.at(-1) ?? "{}").messages;
}
if (import.meta.main) {
	const model = scripted((c) => {
		if (c.capabilities.includes("agents.message")) {
			const cause = messages(c)[0].id;
			return call("agents.message", {
				kind: "work.completed",
				cause,
				requestId: "done",
				resource: "report",
				version: c.assignment.inputs.report,
			});
		}
		if (!c.evidence.length) return call("agents.discover", {});
		if (c.evidence.length === 1)
			return call("agents.delegate", {
				recipient: JSON.parse(c.evidence[0]).peers[0].agentId,
				requestId: "review",
				inputs: c.assignment.inputs,
				outcome: "Verify",
				stop: "One citation",
				share: 8,
			});
		if (messages(c).length) console.log("Reopened", messages(c));
		return wait;
	});
	await syntheticTeam(model, async ({ db, root, peer, host }) => {
		const signal = new AbortController().signal;
		const dispatch = () => createWorker(host, root).dispatch(signal);
		console.log(
			"Request",
			await createWorker(host, root).dispatch(signal, "request"),
		);
		const [request] =
			await db`select branch from agent_event where cause is null`;
		console.log(
			"Wrong receiver",
			await runBranch(host, root, request.branch, 1, signal),
		);
		console.log(
			"Receiver",
			await runBranch(host, peer, request.branch, 1, signal),
		);
		console.log(
			"Replay",
			await runBranch(host, peer, request.branch, 1, signal),
		);
		console.log("Restart", await dispatch(), "Idle", await dispatch());
		console.log(
			await db`select sum(spent)::int as spent,sum(held)::int as held,(select count(*)::int from delivery_receipt) as deliveries from billing_usage`,
		);
	});
}
