// Synthetic multi-process A3/A7/A31/A38 supervisor integration harness.
// Disposable local PostgreSQL and local child processes only.
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { SQL } from "bun";
import {
	createSupervisor,
	type ShortIdleMeasurement,
} from "../../../apps/worker/supervisor";
import { spawnSupervisorChild } from "../../../apps/worker/supervisor-process";
import { Billing } from "../../../packages/billing";
import { type Change, envelope } from "../../../packages/commitments/events";
import { Goals } from "../../../packages/commitments/goals";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { prepareOutreach } from "./agent-outreach";
import { withPickup } from "./discovery-fixture";
import type {
	AssignedChildConfig,
	DiscoveryChildConfig,
	SupervisorChildConfig,
} from "./supervisor-child";

const childEntry = `${import.meta.dir}/supervisor-child.ts`;

function processAlive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

async function installIdleTrigger(db: SQL) {
	await db
		.unsafe(`
		create table if not exists supervisor_idle_change (relation text not null);
		create or replace function supervisor_idle_changed() returns trigger language plpgsql as $$
		begin insert into supervisor_idle_change values(tg_table_name); return null; end $$;
		do $$ declare rel text; begin
		for rel in select tablename from pg_tables where schemaname='public' and tablename<>'supervisor_idle_change' loop
			execute format('create trigger supervisor_idle_write after insert or update or delete on %I for each row execute function supervisor_idle_changed()',rel);
			execute format('create trigger supervisor_idle_clear after truncate on %I for each statement execute function supervisor_idle_changed()',rel);
		end loop; end $$;
	`)
		.simple();
}

function childEnv(config: SupervisorChildConfig) {
	return {
		PATH: process.env.PATH,
		MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
		SUPERVISOR_CHILD_CONFIG: JSON.stringify(config),
	};
}

export type DiscoveryTrial =
	| "post-intake-crash"
	| "during-work-uncertain"
	| "stale-authority"
	| "noise"
	| "short-idle";

export async function runDiscoverySupervisor(trial: DiscoveryTrial) {
	return withPickup(true, true, 5, async (db, source, reopen) => {
		const [{ database }] = await db`select current_database() as database`;
		const { key, direct } = await prepareOutreach(db, source, 5, "useful");
		await db`create table supervisor_inference_log(mandate_id text not null,kind text not null,operation_id text not null,pid int not null)`;

		const choices = ["East", "West"];
		const body = JSON.stringify({
			current: "Closed",
			choices,
		});
		const id = digest(body);
		await db`insert into snapshot values(${id},${body})`;
		await db`insert into catalog values(${id},${JSON.stringify(choices)}::text::jsonb)`;

		const change: Change = {
			id,
			resource: trial === "noise" ? "other" : "holds",
			version: 2,
			occurredAt: new Date(),
			parent: null,
		};
		const signature = createHmac("sha256", key)
			.update(envelope(source, change))
			.digest();

		const pids: number[] = [];
		const supervisor = createSupervisor({
			enabled: true,
			maxConcurrent: 2,
			maxRestarts: 3,
			baseBackoffMs: 25,
			maxBackoffMs: 120,
			maxDurationMs: 25_000,
			shutdownTimeoutMs: 1_500,
		});

		const crash: DiscoveryChildConfig["crash"] =
			trial === "post-intake-crash"
				? "after-intake"
				: trial === "during-work-uncertain"
					? "during-decide"
					: undefined;

		supervisor.register({
			id: "discovery",
			async open(attempt, signal) {
				const child = await spawnSupervisorChild(
					{
						entry: childEntry,
						env: childEnv({
							mode: "discovery",
							mandateId: "discovery",
							database,
							direct,
							source,
							hex: key.toString("hex"),
							outreach: true,
							attempt,
							crash,
						}),
					},
					signal,
				);
				pids.push(child.pid);
				return child;
			},
		});

		let shortIdle:
			| (ShortIdleMeasurement & {
					dbWritesDelta: number;
					inferenceDelta: number;
					spentDelta: number;
					heldDelta: number;
					noticesDelta: number;
			  })
			| undefined;

		try {
			await supervisor.start();
			await supervisor.waitFor(
				(s) => s.mandates.discovery.dispatches === 1 && s.active === 0,
				10_000,
			);

			if (trial === "short-idle") {
				await installIdleTrigger(db);
				const [before] = await db`
					select
						(select count(*)::int from supervisor_idle_change) as writes,
						(select count(*)::int from supervisor_inference_log) as calls,
						coalesce((select sum(spent)::int from billing_usage),0) as spent,
						coalesce((select sum(held)::int from billing_usage),0) as held,
						(select count(*)::int from delivery_discovery_receipt) as notices`;
				const idle = await supervisor.measureIdle(350);
				const [after] = await db`
					select
						(select count(*)::int from supervisor_idle_change) as writes,
						(select count(*)::int from supervisor_inference_log) as calls,
						coalesce((select sum(spent)::int from billing_usage),0) as spent,
						coalesce((select sum(held)::int from billing_usage),0) as held,
						(select count(*)::int from delivery_discovery_receipt) as notices`;
				shortIdle = {
					...idle,
					dbWritesDelta: after.writes - before.writes,
					inferenceDelta: after.calls - before.calls,
					spentDelta: after.spent - before.spent,
					heldDelta: after.held - before.held,
					noticesDelta: after.notices - before.notices,
				};
				// Live control after the idle window proves the supervisor stayed eligible.
				const control = await supervisor.receive(
					"discovery",
					change,
					signature,
				);
				assert.equal(control.status, "accepted");
				await supervisor.waitFor(
					(s) =>
						s.mandates.discovery.lastStatus === "notified" && s.active === 0,
					10_000,
				);
			} else {
				if (trial === "stale-authority") {
					await db`update identity_source set active=false where source_id=${source.sourceId}`;
				}
				const intake = await supervisor.receive("discovery", change, signature);
				if (trial === "post-intake-crash") {
					assert.equal(intake.status, "child_lost");
					await supervisor.waitFor(
						(s) =>
							s.mandates.discovery.lastStatus === "notified" &&
							s.mandates.discovery.state === "idle",
						10_000,
					);
				} else if (trial === "during-work-uncertain") {
					assert.equal(intake.status, "accepted");
					await supervisor.waitFor(
						(s) => s.mandates.discovery.state === "uncertain" && s.active === 0,
						10_000,
					);
					const quiet = await supervisor.measureIdle(150);
					assert.equal(quiet.busyLoop, false);
				} else if (trial === "stale-authority") {
					assert.equal(intake.status, "denied");
					await supervisor.waitFor(
						(s) =>
							s.mandates.discovery.state === "stale_authority" &&
							s.active === 0,
						5_000,
					);
				} else if (trial === "noise") {
					assert.equal(intake.status, "accepted");
					assert.deepEqual(intake.wakes, []);
					const quiet = await supervisor.measureIdle(150);
					assert.equal(quiet.busyLoop, false);
				}
			}

			const stopped = await supervisor.stop();
			assert.equal(stopped.status, "stopped");
			for (const pid of pids) assert.equal(processAlive(pid), false);

			// Reopen a fresh database connection to verify durable state independently.
			const fresh = await reopen();
			const batches = await fresh<
				{ id: string; claimed: boolean }[]
			>`select id,claimed from personal_batch`;
			const work = await fresh<
				{ batch: string; revision: string; operation: string; state: string }[]
			>`select batch,revision,operation,state from worker_discovery`;
			const usage = await fresh<
				{ operation_id: string; spent: number; held: number }[]
			>`select operation_id,spent::int,held::int from billing_usage`;
			const requests = await fresh<
				{ batch: string; revision: string; choices: string[] }[]
			>`select batch,revision,choices from worker_owner_decision`;
			const notices = await fresh<
				{ operation_id: string; notice: string; revision: string }[]
			>`select operation_id,notice,revision from delivery_discovery_receipt`;
			const inferences = await fresh<
				{
					mandate_id: string;
					kind: string;
					operation_id: string;
					pid: number;
				}[]
			>`select mandate_id,kind,operation_id,pid from supervisor_inference_log`;
			return {
				pids,
				snapshot: stopped,
				shortIdle,
				saved: { batches, work, usage, requests, notices, inferences },
			};
		} finally {
			await supervisor.stop();
		}
	});
}

async function withAssignedCluster<T>(
	exercise: (ctx: {
		db: SQL;
		database: string;
		reopen: () => Promise<SQL>;
		createMandate: (opts: {
			goalId: string;
			withSource?: boolean;
			initiative?: boolean;
		}) => Promise<{
			direct: Execution;
			source: Execution | null;
			taskId: string;
			goalUuid: string;
		}>;
		leaseExpiry: (e: Execution) => Promise<Date | null>;
	}) => Promise<T>,
) {
	const path = process.env.MIRLA_TEST_SOCKET;
	if (!path || !/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(path))
		throw Error("Disposable local socket required");
	const database = `sup_${crypto.randomUUID().replaceAll("-", "")}`;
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
		for (const file of [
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
			await client.file(`${import.meta.dir}/../../../packages/${file}`);
		await client.file(
			`${import.meta.dir}/../../../apps/worker/migrations/012_worker.sql`,
		);
		await client
			.unsafe(`
			create table supervisor_inference_log(mandate_id text not null,kind text not null,operation_id text not null,pid int not null);
			create table supervisor_marker(mandate_id text not null,marker text not null,pid int not null,primary key(mandate_id,marker));
			insert into "user"(id,name,email,"emailVerified") values('owner','Owner','owner@example.test',true);
			insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('session',now()+interval '1 day','synthetic',now(),'owner');
			insert into identity_person(person_id,work,notify,initiative) values('owner',true,true,true);
			insert into identity_workspace(workspace_id,work,notify,initiative) values('space',true,true,true);
			insert into identity_member(person_id,workspace_id,role) values('owner','space','owner');
		`)
			.simple();

		const [link] = await client`
			insert into identity_link(person_id,channel,subject,proof_id)
			values('owner','local','private','verified-supervisor') returning link_id`;
		const billing = new Billing(client);
		await billing.setLimit("person", "owner", "tokens", 200);
		await billing.setLimit("workspace", "space", "tokens", 200);

		const goals = new Goals(client);

		async function createMandate({
			goalId,
			withSource = false,
			initiative = true,
		}: {
			goalId: string;
			withSource?: boolean;
			initiative?: boolean;
		}) {
			await client`
				insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at)
				values('owner','space',${goalId},true,true,${initiative},now()+interval '1 day')`;
			if (withSource) {
				await client`
					insert into identity_source(person_id,workspace_id,goal_id,source_id)
					values('owner','space',${goalId},'files')`;
			}
			const [directRow] = await client<Execution[]>`
				insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
				select person_id,workspace_id,goal_id,revision,'session'
				from identity_authority where goal_id=${goalId}
				returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
			const [agentRow] = await client`
				insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
				select ${directRow.executionId},person_id,agent_id,revision
				from agent_identity where person_id='owner' and name='Mirla'
				returning agent_id as "agentId",agent_revision as "agentRevision"`;
			const direct: Execution = { ...directRow, ...agentRow };

			let source: Execution | null = null;
			if (withSource) {
				const [srcRow] = await client<Execution[]>`
					insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
					select a.person_id,a.workspace_id,a.goal_id,s.source_id,concat_ws('/',a.revision,s.revision),'session'
					from identity_authority a join identity_source s using(person_id,workspace_id,goal_id)
					where a.goal_id=${goalId}
					returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
				const [srcAgent] = await client`
					insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
					select ${srcRow.executionId},person_id,agent_id,revision
					from agent_identity where person_id='owner' and name='Mirla'
					returning agent_id as "agentId",agent_revision as "agentRevision"`;
				source = { ...srcRow, ...srcAgent };
			}

			const taskId = await goals.create(
				direct,
				{
					outcome: `Handle mandate ${goalId}`,
					success: "Verified single local receipt",
					stop: "Completed or paused",
					audience: "owner",
					inputs: {},
					capabilities: [
						"compute",
						"notify",
						...(initiative ? ["initiative"] : []),
						"watch_resource",
						"schedule_followup",
					],
				},
				new Date(Date.now() + 600_000),
				"tokens",
				40,
			);
			const [goalRow] =
				await client`select goal as id from commitment_task where id=${taskId}`;
			await client`
				insert into delivery_policy(goal,evidence,previous,preferences,interruption_cost,acknowledged,allowed,link,channel,opens_at,closes_at,fresh_until,zone)
				values(${goalRow.id},${`ev-${goalId}`},null,'Deliver concise updates','low',false,true,${link.link_id},'local',now()-interval '1 minute',now()+interval '1 hour',now()+interval '1 hour','UTC')`;
			return { direct, source, taskId, goalUuid: goalRow.id as string };
		}

		async function leaseExpiry(e: Execution): Promise<Date | null> {
			const [row] = await client`
				select t.lease_end as "leaseEnd"
				from commitment_task t join commitment_goal g on g.id=t.goal
				where g.person_id=${e.personId} and g.workspace_id=${e.workspaceId}
				and g.goal_id=${e.goalId} and g.status='active' and t.parent is null
				and t.lease_end is not null`;
			return row?.leaseEnd ? new Date(row.leaseEnd) : null;
		}

		return await exercise({
			db: client,
			database,
			reopen,
			createMandate,
			leaseExpiry,
		});
	} finally {
		await db?.close();
		if (created)
			await admin`drop database if exists ${admin(database)} with (force)`.simple();
		await admin.close();
	}
}

export type AssignedScenario =
	| "timer-and-signed-event"
	| "during-delivery-reconcile"
	| "during-uncertain"
	| "unavailable-recover"
	| "unavailable-exhausted"
	| "stale-authority";

export async function runAssignedSupervisor(scenario: AssignedScenario) {
	return withAssignedCluster(
		async ({ db, database, reopen, createMandate, leaseExpiry }) => {
			const key = randomBytes(32);
			const mandate = await createMandate({
				goalId: scenario,
				withSource: scenario === "timer-and-signed-event",
				initiative: true,
			});
			const pids: number[] = [];
			const supervisor = createSupervisor({
				enabled: true,
				maxConcurrent: 2,
				maxRestarts: 2,
				baseBackoffMs: 30,
				maxBackoffMs: 120,
				maxDurationMs: 25_000,
				shutdownTimeoutMs: 1_500,
				timerMarginMs: 25,
			});

			const behaviorMap: Record<
				AssignedScenario,
				AssignedChildConfig["behavior"]
			> = {
				"timer-and-signed-event": "watch-timer-and-deliver",
				"during-delivery-reconcile": "crash-during-delivery",
				"during-uncertain": "crash-during-uncertain",
				"unavailable-recover": "unavailable-then-recover",
				"unavailable-exhausted": "always-unavailable",
				"stale-authority": "deliver-once",
			};

			const leaseMs =
				scenario === "during-delivery-reconcile" ||
				scenario === "during-uncertain"
					? 350
					: 5_000;

			supervisor.register({
				id: scenario,
				nextRecoveryAt: () => leaseExpiry(mandate.direct),
				async open(attempt, signal) {
					const child = await spawnSupervisorChild(
						{
							entry: childEntry,
							env: childEnv({
								mode: "assigned",
								mandateId: scenario,
								database,
								direct: mandate.direct,
								source: mandate.source,
								hex: key.toString("hex"),
								attempt,
								leaseMs,
								behavior: behaviorMap[scenario],
								timerDelayMs: 180,
								unavailableUntilAttempt: 2,
								replyBinding:
									scenario !== "timer-and-signed-event" &&
									scenario !== "stale-authority",
							}),
						},
						signal,
					);
					pids.push(child.pid);
					return child;
				},
			});

			try {
				await supervisor.start();
				await supervisor.waitFor(
					(s) => s.mandates[scenario].dispatches === 1 && s.active === 0,
					10_000,
				);

				if (scenario === "timer-and-signed-event") {
					const initial = await supervisor.request(scenario);
					assert.equal(initial.status, "waiting");

					// Wait for the real due timer from worker.next() to fire autonomously.
					await supervisor.waitFor(
						(s) => s.mandates[scenario].timerWakes === 1 && s.active === 0,
						10_000,
					);

					// Deliver a signed change; the first child commits intake and exits (81).
					assert(mandate.source);
					const change: Change = {
						id: crypto.randomUUID(),
						resource: "itinerary",
						version: 1,
						occurredAt: new Date(),
						parent: null,
					};
					const sig = createHmac("sha256", key)
						.update(envelope(mandate.source, change))
						.digest();
					const intake = await supervisor.receive(scenario, change, sig);
					assert.equal(intake.status, "child_lost");

					// Supervisor autonomously restarts a replacement child and delivers once.
					await supervisor.waitFor(
						(s) =>
							s.mandates[scenario].lastStatus === "complete" &&
							s.mandates[scenario].state === "idle",
						10_000,
					);
				} else if (scenario === "during-delivery-reconcile") {
					const res = await supervisor.request(scenario);
					assert.equal(res.status, "complete");
				} else if (scenario === "during-uncertain") {
					const res = await supervisor.request(scenario);
					assert.equal(res.status, "uncertain");
					const idle = await supervisor.measureIdle(160);
					assert.equal(idle.busyLoop, false);
				} else if (scenario === "unavailable-recover") {
					const res = await supervisor.request(scenario);
					assert.equal(res.status, "complete");
				} else if (scenario === "unavailable-exhausted") {
					const res = await supervisor.request(scenario);
					assert.equal(res.status, "unavailable");
					const idle = await supervisor.measureIdle(160);
					assert.equal(idle.busyLoop, false);
				} else if (scenario === "stale-authority") {
					await db`update identity_goal set expires_at=now()-interval '1 minute' where goal_id=${scenario}`;
					const res = await supervisor.request(scenario);
					assert.equal(res.status, "denied");
					const idle = await supervisor.measureIdle(140);
					assert.equal(idle.busyLoop, false);
				}

				const stopped = await supervisor.stop();
				assert.equal(stopped.status, "stopped");
				for (const pid of pids) assert.equal(processAlive(pid), false);

				// Reopen fresh connection and audit durable queue, receipts, and billing.
				const fresh = await reopen();
				const [goal] = await fresh<
					{ status: string }[]
				>`select status from commitment_goal where id=${mandate.goalUuid}`;
				const processed = await fresh<
					{ event_id: string }[]
				>`select event_id from commitment_event where task=${mandate.taskId} and processed`;
				const unprocessed = await fresh<
					{ event_id: string }[]
				>`select event_id from commitment_event where task=${mandate.taskId} and not processed`;
				const batches = await fresh<
					{ id: string; claimed: boolean }[]
				>`select id,claimed from personal_batch`;
				const results = await fresh<
					{ id: string; artifact: string }[]
				>`select id,artifact from delivery_result where goal=${mandate.goalUuid}`;
				const receipts = await fresh<
					{ operation_id: string; outcome: string; result: string | null }[]
				>`select operation_id,outcome,result from delivery_receipt where goal=${mandate.goalUuid}`;
				const inferences = await fresh<
					{
						mandate_id: string;
						kind: string;
						operation_id: string;
						pid: number;
					}[]
				>`select mandate_id,kind,operation_id,pid from supervisor_inference_log where mandate_id=${scenario}`;
				const billing = await fresh<
					{
						operation_id: string;
						state: string;
						spent: number | null;
						held: number;
					}[]
				>`select operation_id,state,spent::int,held::int from billing_usage where goal_id=${scenario}`;
				return {
					pids,
					snapshot: stopped,
					saved: {
						goalStatus: goal.status as string,
						processed,
						unprocessed,
						batches,
						results,
						receipts,
						inferences,
						billing,
					},
				};
			} finally {
				await supervisor.stop();
			}
		},
	);
}

export async function runConcurrentSupervisor() {
	return withAssignedCluster(
		async ({ db, database, reopen, createMandate, leaseExpiry }) => {
			const key = randomBytes(32);
			const slow = await createMandate({ goalId: "slow", initiative: true });
			const fast = await createMandate({ goalId: "fast", initiative: true });
			const cancelled = await createMandate({
				goalId: "cancel",
				initiative: true,
			});

			const pidsByMandate: Record<string, number[]> = {
				slow: [],
				fast: [],
				cancel: [],
			};
			const supervisor = createSupervisor({
				enabled: true,
				maxConcurrent: 3,
				maxRestarts: 2,
				baseBackoffMs: 25,
				maxBackoffMs: 100,
				maxDurationMs: 25_000,
				shutdownTimeoutMs: 1_500,
			});

			for (const [id, m, behavior] of [
				["slow", slow, "busy-until-released"],
				["fast", fast, "deliver-once"],
				["cancel", cancelled, "cancel-hang"],
			] as const) {
				supervisor.register({
					id,
					nextRecoveryAt: () => leaseExpiry(m.direct),
					async open(attempt, signal) {
						const child = await spawnSupervisorChild(
							{
								entry: childEntry,
								env: childEnv({
									mode: "assigned",
									mandateId: id,
									database,
									direct: m.direct,
									source: m.source,
									hex: key.toString("hex"),
									attempt,
									leaseMs: 10_000,
									behavior,
									replyBinding: true,
								}),
							},
							signal,
						);
						pidsByMandate[id].push(child.pid);
						return child;
					},
				});
			}

			try {
				await supervisor.start();
				await supervisor.waitFor(
					(s) =>
						s.mandates.slow.dispatches === 1 &&
						s.mandates.fast.dispatches === 1 &&
						s.mandates.cancel.dispatches === 1 &&
						s.active === 0,
					10_000,
				);

				// Start busy work on slow and cancel mandates concurrently.
				const slowPromise = supervisor.request("slow");
				const cancelPromise = supervisor.request("cancel");

				// Wait deterministically until both child processes mark themselves busy in DB.
				const deadline = Date.now() + 8_000;
				while (Date.now() < deadline) {
					const markers =
						await db`select mandate_id from supervisor_marker where marker='busy'`;
					if (markers.length === 2) break;
					await Bun.sleep(20);
				}
				const busyRows =
					await db`select mandate_id,pid from supervisor_marker where marker='busy'`;
				assert.equal(busyRows.length, 2);

				// Fast mandate responds immediately while slow mandate is still busy!
				const fastStart = performance.now();
				const fastResult = await supervisor.request("fast");
				const fastElapsedMs = performance.now() - fastStart;
				assert.equal(fastResult.status, "complete");

				// Verify slow is STILL busy when fast finished.
				assert.equal(supervisor.snapshot().mandates.slow.state, "running");

				// Cancel the cancel mandate mid-work; verify its child exits cleanly.
				const cancelSnap = await supervisor.cancel("cancel");
				assert.equal(cancelSnap.state, "cancelled");
				assert.equal((await cancelPromise).status, "cancelled");
				for (const pid of pidsByMandate.cancel)
					assert.equal(processAlive(pid), false);

				// Release slow mandate and let it complete cleanly.
				await db`insert into supervisor_marker(mandate_id,marker,pid) values('slow','release',${process.pid})`;
				const slowResult = await slowPromise;
				assert.equal(slowResult.status, "complete");

				const stopped = await supervisor.stop();
				assert.equal(stopped.status, "stopped");
				for (const pid of Object.values(pidsByMandate).flat())
					assert.equal(processAlive(pid), false);

				// Independently audit reopened durable state across all 3 mandates.
				const fresh = await reopen();
				const receipts = await fresh<
					{ mandate: string; outcome: string; operation_id: string }[]
				>`
					select g.goal_id as mandate,r.outcome,r.operation_id
					from delivery_receipt r join commitment_goal g on g.id=r.goal
					order by g.goal_id`;
				const goals = await fresh<{ mandate: string; status: string }[]>`
					select goal_id as mandate,status from commitment_goal order by goal_id`;
				return {
					fastElapsedMs,
					pidsByMandate,
					snapshot: stopped,
					saved: { receipts, goals },
				};
			} finally {
				await supervisor.stop();
			}
		},
	);
}
