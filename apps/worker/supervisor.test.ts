import { describe, expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { Billing } from "../../packages/billing";
import {
	type Change,
	Events,
	envelope,
} from "../../packages/commitments/events";
import { Goals } from "../../packages/commitments/goals";
import { type Execution, ExecutionDenied } from "../../packages/identity";
import type { Decision } from "../../packages/runtime";
import { createWorker } from "./index";
import {
	createSupervisor,
	ProviderUnavailableError,
	SupervisorChildLostError,
	type SupervisorSession,
} from "./supervisor";
import { spawnSupervisorChild } from "./supervisor-process";

function signedChange(version: number, resource = "folder"): Change {
	return {
		id: `event-${version}`,
		resource,
		version,
		occurredAt: new Date("2032-03-01T12:00:00Z"),
		parent: null,
	};
}

describe("Bounded opt-in local supervisor", () => {
	test("stays disabled unless explicitly opted in and rejects invalid bounds", async () => {
		let opened = 0;
		const disabled = createSupervisor({ enabled: false });
		disabled.register({
			id: "m1",
			open() {
				opened++;
				return {
					async dispatch() {
						return { status: "idle" };
					},
					async next() {
						return [];
					},
				};
			},
		});
		const started = await disabled.start();
		expect(started.status).toBe("disabled");
		expect(started.cycles).toBe(0);
		expect(opened).toBe(0);
		await expect(
			disabled.receive("m1", signedChange(1), new Uint8Array([1])),
		).rejects.toThrow("Supervisor is disabled");
		await expect(disabled.request("m1")).rejects.toThrow(
			"Supervisor is disabled",
		);
		await expect(disabled.cancel("m1")).rejects.toThrow(
			"Supervisor is disabled",
		);
		expect(disabled.snapshot().mandates.m1.state).toBe("stopped");
		expect((await disabled.stop()).status).toBe("disabled");

		for (const bad of [
			{ enabled: true, maxConcurrent: 0 },
			{ enabled: true, maxConcurrent: Number.POSITIVE_INFINITY },
			{ enabled: true, maxRestarts: -1 },
			{ enabled: true, baseBackoffMs: 100, maxBackoffMs: 50 },
			{ enabled: true, maxDurationMs: 10 },
			{ enabled: true, maxCycles: 0 },
		]) {
			expect(() => createSupervisor(bad)).toThrow("Invalid supervisor bound");
		}
	});

	test("wakes on due timers without busy looping and measures zero short idle activity", async () => {
		const dueAt = new Date(Date.now() + 140);
		let dispatches = 0;
		const supervisor = createSupervisor({
			enabled: true,
			maxRestarts: 2,
			baseBackoffMs: 20,
			maxBackoffMs: 100,
			timerMarginMs: 10,
		});
		supervisor.register({
			id: "timer-lane",
			open() {
				return {
					async dispatch() {
						dispatches++;
						return { status: dispatches === 1 ? "idle" : "complete" };
					},
					async next() {
						return dispatches === 1
							? [
									{
										id: "sub-1",
										at: dueAt,
										expiresAt: new Date(dueAt.getTime() + 60_000),
										reason: "Due followup",
									},
								]
							: [];
					},
				};
			},
		});

		await supervisor.start();
		const settled = await supervisor.waitFor(
			(s) => s.mandates["timer-lane"].dispatches === 2 && s.active === 0,
			5_000,
		);
		expect(settled.mandates["timer-lane"].timerWakes).toBe(1);
		expect(settled.mandates["timer-lane"].lastStatus).toBe("complete");
		expect(settled.cycles).toBeLessThanOrEqual(6);

		const idle = await supervisor.measureIdle(160);
		expect(idle.window).toBe("short");
		expect(idle.elapsedMonoMs).toBeGreaterThanOrEqual(140);
		expect(idle.cyclesDelta).toBe(0);
		expect(idle.spawnsDelta).toBe(0);
		expect(idle.dispatchesDelta).toBe(0);
		expect(idle.busyLoop).toBe(false);

		const stopped = await supervisor.stop();
		expect(stopped.status).toBe("stopped");
	});

	test("answers a concurrent mandate request while another mandate is busy", async () => {
		const enteredA = Promise.withResolvers<void>();
		const releaseA = Promise.withResolvers<void>();
		let aDone = false;

		const supervisor = createSupervisor({
			enabled: true,
			maxConcurrent: 2,
		});
		supervisor.register({
			id: "busy-a",
			open() {
				let runs = 0;
				return {
					async dispatch(_signal, mode) {
						runs++;
						if (mode === "wake" && runs === 1) return { status: "idle" };
						enteredA.resolve();
						await releaseA.promise;
						aDone = true;
						return { status: "complete" };
					},
					async next() {
						return [];
					},
				};
			},
		});
		supervisor.register({
			id: "fast-b",
			open() {
				return {
					async dispatch(_signal, mode) {
						return { status: mode === "request" ? "complete" : "idle" };
					},
					async next() {
						return [];
					},
				};
			},
		});

		await supervisor.start();
		await supervisor.waitFor(
			(s) =>
				s.mandates["busy-a"].dispatches === 1 &&
				s.mandates["fast-b"].dispatches === 1 &&
				s.active === 0,
		);

		const pendingA = supervisor.request("busy-a");
		await enteredA.promise;
		const replyB = await supervisor.request("fast-b");
		expect(replyB.status).toBe("complete");
		expect(aDone).toBe(false);

		releaseA.resolve();
		expect((await pendingA).status).toBe("complete");
		expect(aDone).toBe(true);
		await supervisor.stop();
	});

	test("recovers autonomously after post-intake child loss and during-work lease loss", async () => {
		let committedIntake = false;
		let effects = 0;
		let leaseEnd: Date | null = null;
		let closes = 0;

		const supervisor = createSupervisor({
			enabled: true,
			maxRestarts: 3,
			baseBackoffMs: 20,
			maxBackoffMs: 120,
			timerMarginMs: 10,
		});
		supervisor.register({
			id: "recoverable",
			async nextRecoveryAt() {
				return this.id === "recoverable" ? leaseEnd : null;
			},
			open(attempt) {
				const session: SupervisorSession = {
					async receive() {
						if (attempt === 1) {
							committedIntake = true;
							throw new SupervisorChildLostError(
								"Died right after committing intake",
								"receive",
								81,
							);
						}
						return { wakes: ["w1"], gaps: [] };
					},
					async dispatch() {
						if (!committedIntake) return { status: "idle" };
						if (attempt === 2) {
							leaseEnd = new Date(Date.now() + 90);
							throw new SupervisorChildLostError(
								"Died mid-work while holding lease",
								"dispatch",
								82,
							);
						}
						if (leaseEnd && Date.now() < leaseEnd.getTime())
							return { status: "idle" };
						leaseEnd = null;
						effects++;
						return { status: "complete" };
					},
					async next() {
						return [];
					},
					async close() {
						closes++;
					},
				};
				return session;
			},
		});

		await supervisor.start();
		await supervisor.waitFor(
			(s) => s.mandates.recoverable.dispatches === 1 && s.active === 0,
		);

		const intake = await supervisor.receive(
			"recoverable",
			signedChange(1),
			new Uint8Array([1, 2, 3]),
		);
		expect(intake.status).toBe("child_lost");
		expect(committedIntake).toBe(true);

		const done = await supervisor.waitFor(
			(s) =>
				s.mandates.recoverable.lastStatus === "complete" &&
				s.mandates.recoverable.state === "idle",
			5_000,
		);
		expect(effects).toBe(1);
		expect(done.mandates.recoverable.restarts).toBe(2);
		expect(done.mandates.recoverable.spawns).toBe(3);
		expect(done.mandates.recoverable.backoffWaits.length).toBe(2);
		expect(done.mandates.recoverable.backoffWaits[1]).toBeGreaterThanOrEqual(
			80,
		);
		expect(closes).toBeGreaterThanOrEqual(2);
		await supervisor.stop();
	});

	test("handles bounded backoff for unavailable provider, exhaustion, stale authority and uncertain work", async () => {
		const supervisor = createSupervisor({
			enabled: true,
			maxConcurrent: 4,
			maxRestarts: 2,
			baseBackoffMs: 20,
			maxBackoffMs: 60,
		});

		let flakyCalls = 0;
		supervisor.register({
			id: "flaky-provider",
			open() {
				return {
					async dispatch() {
						flakyCalls++;
						if (flakyCalls <= 2) throw new ProviderUnavailableError("503");
						return { status: "complete" };
					},
					async next() {
						return [];
					},
				};
			},
		});

		let alwaysDownCalls = 0;
		supervisor.register({
			id: "down-provider",
			open() {
				return {
					async dispatch() {
						alwaysDownCalls++;
						throw new ProviderUnavailableError("503 persistent");
					},
					async next() {
						return [];
					},
				};
			},
		});

		let staleCalls = 0;
		supervisor.register({
			id: "stale-lane",
			open() {
				return {
					async dispatch() {
						staleCalls++;
						throw new ExecutionDenied("Authority expired");
					},
					async next() {
						return [];
					},
				};
			},
		});

		let uncertainCalls = 0;
		supervisor.register({
			id: "uncertain-lane",
			open() {
				return {
					async dispatch() {
						uncertainCalls++;
						return { status: "uncertain", reason: "Unknown effect" };
					},
					async next() {
						return [];
					},
				};
			},
		});

		await supervisor.start();
		const settled = await supervisor.waitFor(
			(s) =>
				s.mandates["flaky-provider"].state === "idle" &&
				s.mandates["down-provider"].state === "exhausted" &&
				s.mandates["stale-lane"].state === "stale_authority" &&
				s.mandates["uncertain-lane"].state === "uncertain",
			5_000,
		);

		expect(flakyCalls).toBe(3);
		expect(settled.mandates["flaky-provider"].providerRetries).toBe(2);
		expect(settled.mandates["flaky-provider"].backoffWaits).toEqual([20, 40]);

		expect(alwaysDownCalls).toBe(3);
		expect(settled.mandates["down-provider"].providerRetries).toBe(2);
		expect(settled.mandates["down-provider"].lastStatus).toBe("unavailable");
		expect(settled.mandates["down-provider"].backoffWaits).toEqual([20, 40]);

		expect(staleCalls).toBe(1);
		expect(uncertainCalls).toBe(1);

		// Confirm parked mandates stay silent and do not busy-loop.
		const idle = await supervisor.measureIdle(120);
		expect(idle.busyLoop).toBe(false);
		expect(staleCalls).toBe(1);
		expect(uncertainCalls).toBe(1);
		expect(alwaysDownCalls).toBe(3);

		await supervisor.stop();
	});

	test("cancels one mandate cleanly without disturbing a sibling mandate", async () => {
		const startedA = Promise.withResolvers<void>();
		let abortedA = false;
		let closedA = false;

		const supervisor = createSupervisor({
			enabled: true,
			maxConcurrent: 2,
		});
		supervisor.register({
			id: "cancel-me",
			open() {
				let runs = 0;
				return {
					async dispatch(signal) {
						runs++;
						if (runs === 1) return { status: "idle" };
						startedA.resolve();
						return new Promise((_, reject) => {
							signal.addEventListener("abort", () => {
								abortedA = true;
								reject(signal.reason);
							});
						});
					},
					async next() {
						return [];
					},
					async close() {
						closedA = true;
					},
				};
			},
		});
		supervisor.register({
			id: "keep-running",
			open() {
				return {
					async dispatch(_signal, mode) {
						return { status: mode === "request" ? "complete" : "idle" };
					},
					async next() {
						return [];
					},
				};
			},
		});

		await supervisor.start();
		await supervisor.waitFor(
			(s) =>
				s.mandates["cancel-me"].dispatches === 1 &&
				s.mandates["keep-running"].dispatches === 1 &&
				s.active === 0,
		);

		const reqA = supervisor.request("cancel-me");
		await startedA.promise;
		const cancelled = await supervisor.cancel("cancel-me");
		expect(cancelled.state).toBe("cancelled");
		expect(abortedA).toBe(true);
		expect(closedA).toBe(true);
		expect((await reqA).status).toBe("cancelled");

		expect((await supervisor.request("keep-running")).status).toBe("complete");
		expect(
			(
				await supervisor.receive(
					"cancel-me",
					signedChange(1),
					new Uint8Array([1]),
				)
			).status,
		).toBe("ignored");
		await supervisor.stop();
	});
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"Supervisor over real worker contract",
	() => {
		test("drives signed watch events, due timers, and stale authority through createWorker", async () => {
			const socket = process.env.MIRLA_TEST_SOCKET;
			if (!socket || !/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(socket))
				throw Error("Disposable local socket required");
			const database = `supw_${crypto.randomUUID().replaceAll("-", "")}`;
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
				])
					await db.file(`${import.meta.dir}/../../packages/${path}`);
				await db.file(`${import.meta.dir}/migrations/012_worker.sql`);

				await db.unsafe(`
					insert into "user"(id,name,email,"emailVerified") values('owner','Owner','owner@example.test',true);
					insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('session',now()+interval '1 day','synthetic',now(),'owner');
					insert into identity_workspace(workspace_id,work,notify,initiative) values('space',true,true,true);
					insert into identity_person(person_id,work,notify,initiative) values('owner',true,true,true);
					insert into identity_member(person_id,workspace_id,role) values('owner','space','owner');
					insert into identity_goal(person_id,workspace_id,goal_id,work,notify,initiative,expires_at) values('owner','space','g1',true,true,true,now()+interval '1 day');
					insert into identity_source(person_id,workspace_id,goal_id,source_id) values('owner','space','g1','files');
				`);
				const [direct, source]: Execution[] = await db`
					insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
					select a.person_id,a.workspace_id,a.goal_id,case when n=2 then s.source_id end,concat_ws('/',a.revision,case when n=2 then s.revision end),'session'
					from identity_authority a join identity_source s using(person_id,workspace_id,goal_id)
					cross join generate_series(1,2) n where a.goal_id='g1' order by n
					returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;

				const billing = new Billing(db);
				await billing.setLimit("person", "owner", "tokens", 50);
				await billing.setLimit("workspace", "space", "tokens", 50);
				await new Goals(db).create(
					direct,
					{
						outcome: "Monitor folder",
						success: "Updated once",
						stop: "Settled",
						audience: "owner",
						capabilities: [
							"compute",
							"notify",
							"initiative",
							"watch_resource",
							"schedule_followup",
						],
						inputs: {},
					},
					new Date(Date.now() + 600_000),
					"tokens",
					20,
				);

				const key = randomBytes(32);
				const seenEvents: string[][] = [];
				let wakeCount = 0;
				const worker = createWorker(
					{
						db,
						clock: () => new Date(),
						key: () => key,
						leaseMs: 5_000,
						start() {
							return {
								identity: {
									async recheck() {
										const [row] = await db`
											select work,notify,initiative,expires_at as "expiresAt"
											from identity_authority where goal_id='g1'`;
										return row
											? {
													role: "owner" as const,
													state: "active" as const,
													paused: false,
													work: row.work,
													notify: row.notify,
													initiative: row.initiative,
													expiresAt: row.expiresAt,
												}
											: null;
									},
								},
								profile: "synthetic",
								model: {
									profile: "synthetic",
									levels: new Map([["default", 1]]),
									async *stream(context) {
										seenEvents.push([...context.events]);
										yield "";
										wakeCount++;
										if (wakeCount === 1) {
											const due = new Date(Date.now() + 180).toISOString();
											const decision: Decision = {
												kind: "call",
												name: "watch_resource",
												input: JSON.stringify({
													action: "create",
													key: "watch-1",
													resource: "folder",
													cursor: 0,
													reason: "Watch folder",
													at: due,
													expiresAt: new Date(
														Date.now() + 300_000,
													).toISOString(),
												}),
											};
											return { decision, actual: 1 };
										}
										if (wakeCount === 2) {
											return {
												decision: { kind: "yield", question: "Waiting" },
												actual: 1,
											};
										}
										if (wakeCount === 3) {
											return {
												decision: { kind: "yield", question: "After change" },
												actual: 1,
											};
										}
										return {
											decision: { kind: "answer", text: "Done" },
											actual: 1,
										};
									},
								},
								policy: async () => "allow",
								lookup: async () => null,
								tools: new Map(),
								delivery: {
									maximum: 1,
									async run(text, d) {
										await d.guard();
										return { actual: 0, evidence: `delivered:${text}` };
									},
								},
							};
						},
					},
					direct,
					source,
				);

				const supervisor = createSupervisor({
					enabled: true,
					maxConcurrent: 2,
					timerMarginMs: 15,
				});
				supervisor.register({
					id: "g1",
					open: () => worker,
				});

				await supervisor.start();
				// Wait for initial request + watch registration + due timer wake.
				const initial = await supervisor.request("g1");
				expect(initial.status).toBe("waiting");

				// Timer fires autonomously when due, then stays idle.
				await supervisor.waitFor(
					(s) => s.mandates.g1.timerWakes === 1 && s.active === 0,
					5_000,
				);
				expect(wakeCount).toBe(3);

				// Feed a real signed change through the supervisor.
				const change: Change = {
					id: crypto.randomUUID(),
					resource: "folder",
					version: 1,
					occurredAt: new Date(),
					parent: null,
				};
				const sig = createHmac("sha256", key)
					.update(envelope(source, change))
					.digest();
				const intake = await supervisor.receive("g1", change, sig);
				expect(intake.status).toBe("accepted");
				expect(intake.wakes).toHaveLength(1);

				await supervisor.waitFor(
					(s) => s.mandates.g1.lastStatus === "complete" && s.active === 0,
					5_000,
				);
				expect(wakeCount).toBe(4);

				// Verify durable events processed and zero short idle activity.
				const [pending] =
					await db`select count(*)::int as n from commitment_event where not processed`;
				expect(pending.n).toBe(0);
				const idle = await supervisor.measureIdle(150);
				expect(idle.busyLoop).toBe(false);

				// Revoke authority and confirm supervisor parks on stale authority.
				await db`update identity_goal set expires_at=now()-interval '1 minute' where goal_id='g1'`;
				const denied = await supervisor.request("g1");
				expect(denied.status).toBe("denied");
				expect(supervisor.snapshot().mandates.g1.state).toBe("stale_authority");
				expect(new Events(db, () => key)).toBeDefined();

				await supervisor.stop();
			} finally {
				await db.close();
				await admin`drop database if exists ${admin(database)} with (force)`.simple();
				await admin.close();
			}
		}, 20_000);
	},
);

test("intake during startup shares a single child and closes it once", async () => {
	const opening = Promise.withResolvers<void>();
	const host = createSupervisor({ enabled: true });
	let opens = 0,
		closes = 0;
	host.register({
		id: "one",
		async open() {
			opens++;
			await opening.promise;
			return {
				async next() {
					return [];
				},
				async dispatch() {
					return { status: "idle" };
				},
				async receive() {
					return { wakes: [], gaps: [] };
				},
				async close() {
					closes++;
				},
			};
		},
	});
	await host.start();
	const intake = [1, 2].map((v) =>
		host.receive("one", signedChange(v), new Uint8Array()),
	);
	opening.resolve();
	try {
		await Promise.all(intake);
	} finally {
		await host.stop();
	}
	expect([opens, closes]).toEqual([1, 1]);
});

test("a due mandate waits for capacity without polling", async () => {
	const entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	let now = Date.now();
	const host = createSupervisor({
		enabled: true,
		maxConcurrent: 1,
		clock: () => new Date(now),
	});
	let runs = 0;
	host.register({
		id: "due",
		open: () => ({
			async next() {
				return runs === 1
					? [
							{
								id: "due",
								at: new Date(now + 100),
								expiresAt: new Date(now + 10000),
								reason: "check",
							},
						]
					: [];
			},
			async dispatch() {
				runs++;
				return { status: "idle" };
			},
		}),
	});
	host.register({
		id: "busy",
		open: () => ({
			async next() {
				return [];
			},
			async dispatch() {
				entered.resolve();
				await release.promise;
				return { status: "idle" };
			},
		}),
	});
	await host.start();
	try {
		await entered.promise;
		now += 200;
		host.notifyClock();
		await Bun.sleep(15);
		const cycles = host.snapshot().cycles;
		await Bun.sleep(50);
		expect(host.snapshot().cycles).toBe(cycles);
		release.resolve();
		await host.waitFor(
			(s) => s.mandates.due.timerWakes === 1 && s.active === 0,
			2000,
		);
		expect(runs).toBe(2);
	} finally {
		release.resolve();
		await host.stop();
	}
});

for (const action of ["cancel", "stop"] as const) {
	test(`${action} bounds stalled startup without claiming cleanup`, async () => {
		const host = createSupervisor({ enabled: true, shutdownTimeoutMs: 20 });
		const release = Promise.withResolvers<void>();
		let closes = 0,
			dispatches = 0;
		host.register({
			id: "held",
			async open() {
				await release.promise;
				return {
					async close() {
						closes++;
					},
					async dispatch() {
						dispatches++;
						return { status: "idle" };
					},
					async next() {
						return [];
					},
				};
			},
		});
		await host.start();
		const requests = Array.from({ length: 12 }, () => host.request("held"));
		const status = action === "cancel" ? "cancelled" : "stopped";
		try {
			const terminal = action === "cancel" ? host.cancel("held") : host.stop();
			const results = await Promise.race([
				Promise.all([terminal, Promise.all(requests)]),
				Bun.sleep(500).then(() => null),
			]);
			expect(results?.[1].map((r) => r.status)).toEqual(Array(12).fill(status));
			expect(host.snapshot().mandates.held).toMatchObject({
				state: status,
				cleanupPending: true,
			});
			expect(closes).toBe(0);
		} finally {
			release.resolve();
			await host.stop();
		}
		const final = await host.waitFor(
			(s) => !s.mandates.held.cleanupPending,
			1000,
		);
		expect([closes, dispatches, final.active]).toEqual([1, 0, 0]);
	});
}

test("a stalled child handshake consumes one restart before recovery", async () => {
	const dir = mkdtempSync(join(tmpdir(), "mirla-supervisor-"));
	const entry = join(dir, "stall.ts");
	writeFileSync(entry, "await Bun.sleep(5000)");
	const host = createSupervisor({
		enabled: true,
		maxRestarts: 1,
		baseBackoffMs: 10,
	});
	try {
		host.register({
			id: "startup",
			async open(attempt, signal) {
				if (attempt === 1)
					return spawnSupervisorChild(
						{ entry, env: {}, startupTimeoutMs: 100 },
						signal,
					);
				return {
					async dispatch() {
						return { status: "complete" };
					},
					async next() {
						return [];
					},
				};
			},
		});
		await host.start();
		const result = await host.waitFor(
			(s) => s.active === 0 && s.spawns === 2,
			2000,
		);
		expect(result.restarts).toBe(1);
		expect(result.mandates.startup.lastStatus).toBe("complete");
	} finally {
		await host.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("cancelling a real child before handshake reaps the process", async () => {
	const dir = mkdtempSync(join(tmpdir(), "mirla-supervisor-"));
	const entry = join(dir, "stall.ts");
	const marker = join(dir, "pid");
	writeFileSync(
		entry,
		'import {writeFileSync} from "node:fs";writeFileSync(import.meta.dir+"/pid",String(process.pid));await Bun.sleep(5000)',
	);
	let startupAborted = false;
	const host = createSupervisor({ enabled: true, shutdownTimeoutMs: 500 });
	host.register({
		id: "child",
		open: async (_, signal) => {
			try {
				return await spawnSupervisorChild({ entry, env: {} }, signal);
			} catch (error) {
				startupAborted = signal.aborted && error === signal.reason;
				throw error;
			}
		},
	});
	try {
		await host.start();
		const end = performance.now() + 2000;
		while (!existsSync(marker) && performance.now() < end) await Bun.sleep(10);
		const pid = Number(readFileSync(marker, "utf8"));
		expect(pid).toBeGreaterThan(1);
		const result = await host.cancel("child");
		expect(result).toMatchObject({
			state: "cancelled",
			cleanupPending: false,
			dispatches: 0,
		});
		expect(() => process.kill(pid, 0)).toThrow();
		expect(startupAborted).toBe(true);
	} finally {
		await host.stop();
		rmSync(dir, { recursive: true, force: true });
	}
}, 8000);

test("failed session close remains unverified", async () => {
	const host = createSupervisor({ enabled: true });
	host.register({
		id: "session",
		open: () => ({
			async dispatch() {
				return { status: "idle" };
			},
			async next() {
				return [];
			},
			async close() {
				throw Error("No acknowledgement");
			},
		}),
	});
	await host.start();
	await host.waitFor((s) => s.active === 0 && s.dispatches === 1, 1000);
	expect((await host.stop()).mandates.session.cleanupPending).toBe(true);
});

test("fatal startup settles every queued request", async () => {
	const host = createSupervisor({ enabled: true });
	const start = Promise.withResolvers<void>();
	host.register({
		id: "fatal",
		async open() {
			await start.promise;
			throw Error("broken startup");
		},
	});
	await host.start();
	try {
		const requests = Promise.all([
			host.request("fatal"),
			host.request("fatal"),
		]);
		start.resolve();
		await host.waitFor((s) => s.mandates.fatal.state === "exhausted", 1000);
		expect(await Promise.race([requests, Bun.sleep(50)])).toEqual([
			{ status: "error", reason: "broken startup" },
			{ status: "error", reason: "broken startup" },
		]);
	} finally {
		await host.stop();
	}
});

for (const failure of ["lost", "unavailable"] as const)
	test(`retries timer inspection after ${failure} without repeating a settled request`, async () => {
		const host = createSupervisor({ enabled: true, maxRestarts: 1 });
		const modes: string[] = [];
		let reads = 0;
		host.register({
			id: "timers",
			open: () => ({
				async dispatch(_, mode) {
					modes.push(String(mode));
					return { status: "complete" };
				},
				async next() {
					reads++;
					if (reads === 2)
						throw failure === "lost"
							? new SupervisorChildLostError("lost", "next")
							: new ProviderUnavailableError();
					if (reads === 3)
						return [
							{
								id: "due",
								at: new Date(),
								expiresAt: new Date(Date.now() + 60000),
								reason: "due",
							},
						];
					return [];
				},
			}),
		});
		await host.start();
		try {
			await host.waitFor((s) => s.dispatches === 1 && s.active === 0, 1000);
			expect((await host.request("timers")).status).toBe("complete");
			await host.waitFor((s) => s.timerWakes === 1 && s.active === 0, 1000);
			expect(modes).toEqual(["wake", "request", "wake"]);
			expect(reads).toBe(4);
		} finally {
			await host.stop();
		}
	});

test("one shared startup failure consumes one restart and intake respects backoff", async () => {
	const host = createSupervisor({
		enabled: true,
		maxRestarts: 1,
		baseBackoffMs: 100,
	});
	const opening = Promise.withResolvers<void>();
	host.register({
		id: "shared",
		async open(attempt) {
			if (attempt === 1) {
				await opening.promise;
				throw new SupervisorChildLostError("lost", "startup");
			}
			return {
				async receive() {
					return { wakes: [], gaps: [] };
				},
				async dispatch() {
					return { status: "idle" };
				},
				async next() {
					return [];
				},
			};
		},
	});
	await host.start();
	try {
		const intake = () =>
			host.receive("shared", signedChange(1), new Uint8Array());
		const first = intake();
		opening.resolve();
		await first;
		await host.waitFor((s) => s.active === 0, 1000);
		expect(host.snapshot().restarts).toBe(1);
		expect(await intake()).toMatchObject({
			status: "ignored",
			reason: "backoff",
		});
		expect(host.snapshot().spawns).toBe(1);
		await host.waitFor((s) => s.spawns === 2 && s.active === 0, 1000);
	} finally {
		await host.stop();
	}
});

for (const first of ["dispatch", "intake"])
	test(`concurrent loss with ${first} failing first preserves request recovery and a durable wake`, async () => {
		const closed = Promise.withResolvers<void>();
		const host = createSupervisor({
			enabled: true,
			baseBackoffMs: 10,
			maxRestarts: 1,
		});
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const modes: string[] = [];
		host.register({
			id: "both",
			open: (attempt) => ({
				async dispatch(_, mode) {
					modes.push(String(mode));
					if (attempt === 1 && mode === "request") {
						entered.resolve();
						await release.promise;
						throw new SupervisorChildLostError("lost", "dispatch");
					}
					return { status: mode === "request" ? "complete" : "idle" };
				},
				async next() {
					return [];
				},
				async receive() {
					if (first === "dispatch") {
						release.resolve();
						await closed.promise;
					}
					throw new SupervisorChildLostError("lost", "receive");
				},
				async close() {
					closed.resolve();
					release.resolve();
				},
			}),
		});
		await host.start();
		try {
			await host.waitFor((s) => s.active === 0 && s.dispatches === 1, 1000);
			const request = host.request("both");
			await entered.promise;
			await host.receive("both", signedChange(1), new Uint8Array());
			expect(await Promise.race([request, Bun.sleep(1000)])).toMatchObject({
				status: "complete",
			});
			await host.waitFor((s) => s.active === 0 && s.dispatches === 4, 1000);
			expect(modes).toEqual(["wake", "request", "request", "wake"]);
			expect(host.snapshot().restarts).toBe(1);
		} finally {
			release.resolve();
			await host.stop();
		}
	});

test("lease clock margin does not consume a second restart", async () => {
	const host = createSupervisor({
		enabled: true,
		baseBackoffMs: 5,
		maxRestarts: 1,
	});
	let attempts = 0;
	host.register({
		id: "lease",
		open: () => ({
			async dispatch() {
				attempts++;
				if (attempts === 1)
					throw new SupervisorChildLostError("lost", "dispatch");
				return { status: attempts === 2 ? "idle" : "complete" };
			},
			async next() {
				return [];
			},
			async nextRecoveryAt() {
				return new Date(Date.now() + 30);
			},
		}),
	});
	await host.start();
	try {
		const done = await host.waitFor(
			(s) => s.active === 0 && s.dispatches === 3,
			1000,
		);
		expect(done.restarts).toBe(1);
		expect(done.spawns).toBe(2);
	} finally {
		await host.stop();
	}
});

for (const fault of ["timeout", "malformed"])
	test(`discard child stream after ${fault}`, async () => {
		const dir = mkdtempSync(join(tmpdir(), "supervisor-wire-"));
		try {
			const entry = join(dir, "child.ts");
			writeFileSync(
				entry,
				`console.log(JSON.stringify({ready:true,pid:process.pid}));for await(const line of console){if(JSON.parse(line).op==="shutdown")break;${fault === "timeout" ? "await Bun.sleep(150);console.log(JSON.stringify({ok:true,result:[]}));" : 'console.log("bad frame");'}}`,
			);
			const session = await spawnSupervisorChild({
				entry,
				env: {},
				requestTimeoutMs: 50,
			});
			try {
				const failure = await session.next().catch((error: unknown) => error);
				expect(failure).toBeInstanceOf(SupervisorChildLostError);
				if (failure instanceof SupervisorChildLostError) {
					expect(failure.message).toContain(
						fault === "timeout" ? "timed out" : "malformed response",
					);
					expect(failure.message).not.toContain("bad frame");
				}
				expect(() => process.kill(session.pid, 0)).toThrow();
				await expect(session.next()).rejects.toThrow(SupervisorChildLostError);
			} finally {
				await session.close?.();
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

test("a timer beyond the platform delay limit stays idle", async () => {
	const host = createSupervisor({ enabled: true, maxCycles: 8 });
	const at = new Date(Date.now() + 30 * 86400000);
	host.register({
		id: "future",
		open: () => ({
			async dispatch() {
				return { status: "idle" };
			},
			async next() {
				return [
					{
						id: "later",
						at,
						expiresAt: new Date(at.getTime() + 60000),
						reason: "future",
					},
				];
			},
		}),
	});
	await host.start();
	try {
		await host.waitFor((s) => s.dispatches === 1 && s.active === 0, 1000);
		await Bun.sleep(60);
		expect(host.snapshot()).toMatchObject({
			status: "running",
			dispatches: 1,
			timerWakes: 0,
		});
		expect(host.snapshot().cycles).toBeLessThan(4);
	} finally {
		await host.stop();
	}
});

test("request backoff drains queued callers without a third request turn", async () => {
	const host = createSupervisor({ enabled: true, baseBackoffMs: 50 });
	let requests = 0;
	host.register({
		id: "batch",
		open: () => ({
			async dispatch(_, mode) {
				if (mode !== "request") return { status: "idle" };
				requests++;
				return { status: requests === 1 ? "unavailable" : "complete" };
			},
			async next() {
				return [];
			},
		}),
	});
	await host.start();
	try {
		await host.waitFor((s) => s.active === 0 && s.dispatches === 1, 1000);
		const first = host.request("batch");
		await host.waitFor(
			(s) => s.mandates.batch.state === "backoff" && s.active === 0,
			1000,
		);
		const results = await Promise.all([first, host.request("batch")]);
		expect(results.map((r) => r.status)).toEqual(["complete", "complete"]);
		await host.waitFor((s) => s.active === 0, 1000);
		await Bun.sleep(20);
		expect(requests).toBe(2);
	} finally {
		await host.stop();
	}
});

test("child loss with no restart allowance records no backoff or restart", async () => {
	const host = createSupervisor({ enabled: true, maxRestarts: 0 });
	host.register({
		id: "lost",
		open: () => ({
			async dispatch() {
				throw new SupervisorChildLostError("lost", "dispatch");
			},
			async next() {
				return [];
			},
		}),
	});
	await host.start();
	try {
		const done = await host.waitFor(
			(s) => s.mandates.lost.state === "exhausted" && s.active === 0,
			1000,
		);
		expect(done.mandates.lost).toMatchObject({ restarts: 0, backoffWaits: [] });
		expect(done.spawns).toBe(1);
		expect(done.restarts).toBe(0);
	} finally {
		await host.stop();
	}
});

test("abort a blocked RPC before timeout during child shutdown grace", async () => {
	const dir = mkdtempSync(join(tmpdir(), "supervisor-abort-"));
	try {
		const entry = join(dir, "child.ts");
		writeFileSync(
			entry,
			`console.log(JSON.stringify({ready:true,pid:process.pid}));for await(const line of console){if(JSON.parse(line).op==="shutdown")break;await Bun.sleep(200);}`,
		);
		const session = await spawnSupervisorChild({
			entry,
			env: {},
			requestTimeoutMs: 80,
		});
		const controller = new AbortController();
		try {
			const pending = session.dispatch(controller.signal, "wake");
			await Bun.sleep(15);
			controller.abort(Error("cancel RPC"));
			await expect(pending).rejects.toThrow("cancel RPC");
		} finally {
			await session.close?.(1000);
		}
		expect(() => process.kill(session.pid, 0)).toThrow();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const phase of ["dispatch", "close", "fatal close"])
	test(`cancel wins over late ${phase} result`, async () => {
		const events: string[] = [];
		const host = createSupervisor({
			enabled: true,
			onEvent: (e) => events.push(e.type),
		});
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		host.register({
			id: "late",
			open: () => ({
				async dispatch() {
					if (phase === "fatal close") throw Error("fatal");
					if (phase === "dispatch") {
						reached.resolve();
						await release.promise;
					}
					return { status: "denied" };
				},
				async next() {
					return [];
				},
				async close() {
					if (phase !== "dispatch") {
						reached.resolve();
						await release.promise;
					}
				},
			}),
		});
		await host.start();
		try {
			await reached.promise;
			const cancelled = host.cancel("late");
			release.resolve();
			expect(await cancelled).toMatchObject({
				state: "cancelled",
				lastStatus: "cancelled",
			});
			expect(events.slice(events.indexOf("cancelled"))).not.toContain(
				"exhausted",
			);
		} finally {
			release.resolve();
			await host.stop();
		}
	});

test("child timeouts must fit platform timers before spawn", async () => {
	for (const ms of [0, -1, 1.5, NaN, Infinity, 2 ** 31]) {
		for (const key of ["startupTimeoutMs", "requestTimeoutMs"]) {
			await expect(
				spawnSupervisorChild({ entry: "unused.ts", env: {}, [key]: ms }),
			).rejects.toThrow("Invalid child timeout");
		}
	}
});

test("intake loss during provider backoff replaces the child on the scheduled retry", async () => {
	const entered = Promise.withResolvers<void>(),
		intake = Promise.withResolvers<void>(),
		backoff = Promise.withResolvers<void>();
	let dead = false;
	const calls: string[] = [];
	const host = createSupervisor({
		enabled: true,
		maxRestarts: 1,
		baseBackoffMs: 50,
		onEvent: (e) => {
			if (e.type === "backoff") backoff.resolve();
		},
	});
	host.register({
		id: "mixed",
		open: (attempt) => ({
			async dispatch(_, mode) {
				calls.push(`${attempt}:${mode}`);
				if (attempt === 1 && dead)
					throw new SupervisorChildLostError("dead", "dispatch");
				if (attempt === 1 && mode === "request") {
					entered.resolve();
					await intake.promise;
					throw new ProviderUnavailableError("busy");
				}
				return { status: mode === "request" ? "complete" : "idle" };
			},
			async next() {
				return [];
			},
			async close() {
				if (attempt === 1) {
					await Bun.sleep(110);
					calls.push("closed");
				}
			},
			async receive() {
				intake.resolve();
				await backoff.promise;
				dead = true;
				throw new SupervisorChildLostError("lost", "receive");
			},
		}),
	});
	await host.start();
	try {
		await host.waitFor((s) => s.dispatches === 1 && s.active === 0, 1000);
		const request = host.request("mixed");
		await entered.promise;
		expect(
			(await host.receive("mixed", signedChange(1), new Uint8Array())).status,
		).toBe("child_lost");
		expect((await request).status).toBe("complete");
		await host.waitFor((s) => s.dispatches === 4 && s.active === 0, 1000);
		expect(calls).toEqual([
			"1:wake",
			"1:request",
			"closed",
			"2:request",
			"2:wake",
		]);
		expect(host.snapshot().mandates.mixed).toMatchObject({
			spawns: 2,
			providerRetries: 1,
			backoffWaits: [50],
		});
	} finally {
		await host.stop();
	}
});

for (const status of ["unavailable", "uncertain"] as const)
	test(`terminal ${status} closes the session and declines late intake`, async () => {
		const entered = Promise.withResolvers<void>(),
			intake = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		let closes = 0;
		const host = createSupervisor({ enabled: true, maxRestarts: 0 });
		host.register({
			id: "terminal",
			open: () => ({
				async dispatch() {
					entered.resolve();
					await intake.promise;
					return { status };
				},
				async receive() {
					intake.resolve();
					await release.promise;
					return { wakes: ["late"], gaps: [] };
				},
				async next() {
					return [];
				},
				async close() {
					closes++;
				},
			}),
		});
		await host.start();
		try {
			await entered.promise;
			const pending = host.receive(
				"terminal",
				signedChange(1),
				new Uint8Array(),
			);
			await host.waitFor((s) => s.active === 0, 1000);
			release.resolve();
			expect((await pending).status).toBe("ignored");
			expect(closes).toBe(1);
			expect(host.snapshot().mandates.terminal.wakes).toBe(0);
		} finally {
			release.resolve();
			await host.stop();
		}
	});

for (const denial of ["result", "dispatch", "intake"])
	test(`authority denial from ${denial} parks before asynchronous close`, async () => {
		const entered = Promise.withResolvers<void>(),
			closing = Promise.withResolvers<void>(),
			finish = Promise.withResolvers<void>(),
			late = Promise.withResolvers<void>();
		let closes = 0;
		const host = createSupervisor({ enabled: true });
		host.register({
			id: "grant",
			open: () => ({
				async dispatch() {
					if (denial === "intake") return { status: "idle" };
					await entered.promise;
					if (denial === "dispatch") throw new ExecutionDenied("expired");
					return { status: "denied" };
				},
				async receive(change) {
					if (change.version === 2) throw new ExecutionDenied("expired");
					entered.resolve();
					await late.promise;
					return { wakes: ["late"], gaps: [] };
				},
				async next() {
					return [];
				},
				async close() {
					closes++;
					closing.resolve();
					await finish.promise;
				},
			}),
		});
		await host.start();
		try {
			if (denial === "intake")
				await host.waitFor((s) => s.active === 0 && s.dispatches === 1, 1000);
			const receive = (version: number) =>
				host.receive("grant", signedChange(version), new Uint8Array());
			const pending = receive(1);
			await entered.promise;
			const denied = denial === "intake" ? receive(2) : null;
			await closing.promise;
			late.resolve();
			const next = receive(3);
			const request = host.request("grant");
			const results = await Promise.all([pending, next]);
			expect(results.map((r) => r.status)).toEqual(["ignored", "ignored"]);
			expect((await request).status).toBe("stale_authority");
			expect(host.snapshot().mandates.grant).toMatchObject({
				state: "stale_authority",
				wakes: 0,
				spawns: 1,
				dispatches: 1,
			});
			expect(host.snapshot().mandates.grant.cleanupPending).toBe(true);
			const cleaned = host.waitFor(
				(s) => !s.mandates.grant.cleanupPending,
				1000,
			);
			finish.resolve();
			await cleaned;
			if (denied) expect((await denied).status).toBe("denied");
			await host.waitFor((s) => s.active === 0, 1000);
			expect(closes).toBe(1);
		} finally {
			finish.resolve();
			late.resolve();
			await host.stop();
		}
	});

test("shutdown leaves time to reap a child ignoring shutdown and SIGTERM", async () => {
	const dir = mkdtempSync(join(tmpdir(), "supervisor-reap-"));
	const entry = join(dir, "stall.ts");
	writeFileSync(
		entry,
		`process.on("SIGTERM",()=>{});console.log(JSON.stringify({ready:true,pid:process.pid}));await Bun.sleep(8000)`,
	);
	const host = createSupervisor({ enabled: true, shutdownTimeoutMs: 600 });
	let pid = 0;
	const opened = Promise.withResolvers<void>();
	host.register({
		id: "unresponsive",
		async open(_, signal) {
			const child = await spawnSupervisorChild({ entry, env: {} }, signal);
			pid = child.pid;
			opened.resolve();
			return child;
		},
	});
	try {
		await host.start();
		await opened.promise;
		await Bun.sleep(10);
		const result = await host.cancel("unresponsive");
		expect(result.cleanupPending).toBe(false);
		expect(pid).toBeGreaterThan(1);
		expect(() => process.kill(pid, 0)).toThrow();
	} finally {
		await host.stop();
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const failure of ["denied", "child_lost"] as const)
	test(`intake ${failure} aborts cooperative dispatch and frees capacity without a close hook`, async () => {
		const host = createSupervisor({
			enabled: true,
			maxConcurrent: 1,
			maxRestarts: 0,
		});
		const started = Promise.withResolvers<AbortSignal>();
		host.register({
			id: "busy",
			open: () => ({
				async dispatch(signal) {
					started.resolve(signal);
					await new Promise<void>((resolve) =>
						signal.addEventListener("abort", () => resolve(), { once: true }),
					);
					return { status: "complete" };
				},
				async receive() {
					if (failure === "child_lost")
						throw new SupervisorChildLostError("lost", "receive");
					throw new ExecutionDenied("expired");
				},
				async next() {
					return [];
				},
			}),
		});
		host.register({
			id: "other",
			open: () => ({
				async dispatch() {
					return { status: "idle" };
				},
				async next() {
					return [];
				},
			}),
		});
		await host.start();
		try {
			const signal = await started.promise;
			expect(
				(await host.receive("busy", signedChange(1), new Uint8Array())).status,
			).toBe(failure);
			expect(signal.aborted).toBe(true);
			const done = await host.waitFor(
				(s) => s.active === 0 && s.mandates.other.dispatches === 1,
				1000,
			);
			expect(done.mandates.busy).toMatchObject({
				state: failure === "denied" ? "stale_authority" : "exhausted",
				lastStatus: failure === "denied" ? "denied" : "exhausted",
				dispatches: 1,
			});
		} finally {
			await host.stop();
		}
	});

test("child diagnostics stay out of adapter errors, events and snapshots", async () => {
	const dir = mkdtempSync(join(tmpdir(), "supervisor-diagnostics-"));
	const entry = join(dir, "child.ts");
	writeFileSync(
		entry,
		`
 const {MODE,MARKER}=process.env;
 if(MODE==="startup"){console.log(MARKER);process.exit(0)}
 console.log(JSON.stringify({ready:true,pid:process.pid}));
 for await(const line of console){
 if(JSON.parse(line).op==="shutdown")break;
 console.log(JSON.stringify(MODE==="result"||MODE==="status"?{ok:true,result:{status:MODE==="result"?"denied":MARKER,reason:MARKER}}:{ok:false,error:MODE,message:MARKER}));
 if(MODE==="error")break;
 }`,
	);
	try {
		for (const MODE of [
			"startup",
			"denied",
			"unavailable",
			"error",
			"result",
			"status",
		]) {
			const MARKER = `PRIVATE_DIAGNOSTIC_${randomBytes(16).toString("hex")}`;
			const open = () => spawnSupervisorChild({ entry, env: { MODE, MARKER } });
			if (MODE === "startup") {
				await expect(open()).rejects.toThrow(
					/^Invalid child startup handshake$/,
				);
			} else {
				const child = await open();
				try {
					const dispatch = child.dispatch(new AbortController().signal);
					if (MODE === "result")
						await expect(dispatch).resolves.toEqual({ status: "denied" });
					else {
						const error = await dispatch.catch((failure: unknown) => failure);
						expect(error).toBeInstanceOf(
							MODE === "denied"
								? ExecutionDenied
								: MODE === "unavailable"
									? ProviderUnavailableError
									: Error,
						);
						if (MODE === "error")
							expect(String(error)).toBe("Error: Child operation failed");
						expect(String(error)).not.toContain("PRIVATE_DIAGNOSTIC");
					}
				} finally {
					await child.close?.();
				}
			}
			const events: unknown[] = [];
			const host = createSupervisor({
				enabled: true,
				maxRestarts: 0,
				onEvent: (e) => events.push(e),
			});
			host.register({ id: "test", open });
			try {
				await host.start();
				const done = await host.waitFor(
					(s) => s.active === 0 && s.spawns === 1,
					2000,
				);
				expect(done.mandates.test.state).toBe(
					["result", "denied"].includes(MODE) ? "stale_authority" : "exhausted",
				);
				expect(JSON.stringify({ events, done })).not.toContain(
					"PRIVATE_DIAGNOSTIC",
				);
			} finally {
				await host.stop();
			}
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}, 15000);

test("child intake and dispatch expose only valid wake and gap fields", async () => {
	const dir = mkdtempSync(join(tmpdir(), "supervisor-projection-"));
	const entry = join(dir, "child.ts");
	const invalidWakes = [null, {}, [""], [1], [{}]];
	const gaps = [{ subscription: "watch", missing: 2, reason: "private" }];
	const invalid = [
		null,
		{},
		[null],
		[{ subscription: " ", missing: 1 }],
		...[0, -1, 1.5, "2", 2 ** 53].map((missing) => [
			{ subscription: "watch", missing },
		]),
	];
	const receipts = [
		{ wakes: ["batch"], gaps, status: "unsupported", reason: "private" },
		...invalid.map((gaps) => ({ wakes: [], gaps })),
		...invalidWakes.map((wakes) => ({ wakes, gaps: [] })),
	];
	const results = [
		{ status: "complete", gaps, reason: "private" },
		...invalid.map((gaps) => ({ status: "complete", gaps })),
	];
	writeFileSync(
		entry,
		`
 console.log(JSON.stringify({ready:true,pid:process.pid}));
 const receipts=${JSON.stringify(receipts)};
 const results=${JSON.stringify(results)};
 for await(const line of console){
 const {op}=JSON.parse(line);
 if(op==="shutdown")break;
 console.log(JSON.stringify({ok:true,result:op==="receive"?receipts.shift():results.shift()}));
 }`,
	);
	try {
		const child = await spawnSupervisorChild({ entry, env: {} });
		try {
			const receive = () => {
				if (!child.receive) throw Error("Missing intake");
				return child.receive(signedChange(1), new Uint8Array());
			};
			const dispatch = () => child.dispatch(new AbortController().signal);
			const gaps = [{ subscription: "watch", missing: 2 }];
			expect(await receive()).toEqual({ wakes: ["batch"], gaps });
			expect(await dispatch()).toEqual({ status: "complete", gaps });
			for (let i = 0; i < invalid.length; i++) {
				await expect(receive()).rejects.toThrow("Invalid child gaps");
				await expect(dispatch()).rejects.toThrow("Invalid child gaps");
			}
			for (let i = 0; i < invalidWakes.length; i++)
				await expect(receive()).rejects.toThrow("Invalid child wakes");
		} finally {
			await child.close?.();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("the supervisor owns intake status even for an in-process session", async () => {
	const host = createSupervisor({ enabled: true });
	host.register({
		id: "local",
		open: () => ({
			async dispatch() {
				return { status: "idle" };
			},
			async next() {
				return [];
			},
			async receive() {
				return {
					wakes: [],
					gaps: [],
					status: "unsupported",
					reason: "private",
				};
			},
		}),
	});
	await host.start();
	try {
		expect(
			await host.receive("local", signedChange(1), new Uint8Array()),
		).toEqual({ status: "accepted", wakes: [], gaps: [] });
	} finally {
		await host.stop();
	}
});

for (const concurrent of [false, true])
	test(`lost lease probe uses host deadline with concurrent intake loss: ${concurrent}`, async () => {
		const host = createSupervisor({
			enabled: true,
			maxRestarts: 1,
			baseBackoffMs: 10,
		});
		const calls: string[] = [];
		const entered = Promise.withResolvers<void>(),
			intake = Promise.withResolvers<void>(),
			probing = Promise.withResolvers<void>(),
			detached = Promise.withResolvers<void>();
		let dead = false;
		host.register({
			id: "probe",
			async nextRecoveryAt() {
				calls.push("fallback");
				return new Date(Date.now() + 80);
			},
			open: (attempt) => ({
				async dispatch() {
					calls.push(`dispatch-${attempt}`);
					if (attempt === 1) {
						if (dead) throw new SupervisorChildLostError("closed", "dispatch");
						entered.resolve();
						if (concurrent) await intake.promise;
						throw new ProviderUnavailableError();
					}
					return { status: "complete" };
				},
				async nextRecoveryAt() {
					probing.resolve();
					if (concurrent) await detached.promise;
					dead = true;
					throw new SupervisorChildLostError("closed", "next");
				},
				async receive() {
					intake.resolve();
					await probing.promise;
					throw new SupervisorChildLostError("lost", "receive");
				},
				async next() {
					return [];
				},
				async close() {
					calls.push("close");
					detached.resolve();
				},
			}),
		});
		await host.start();
		try {
			if (concurrent) {
				await entered.promise;
				await host.receive("probe", signedChange(1), new Uint8Array());
			}
			const done = await host.waitFor(
				(s) => s.active === 0 && s.dispatches === 2,
				1500,
			);
			expect(done.mandates.probe.lastStatus).toBe("complete");
			expect(calls).toEqual(["dispatch-1", "close", "fallback", "dispatch-2"]);
			expect(done.mandates.probe.backoffWaits[0]).toBeGreaterThanOrEqual(80);
		} finally {
			await host.stop();
		}
	});

for (const result of ["uncertain", "unavailable", "fatal", "denied"] as const)
	test(`terminal ${result} observers see cleanup pending through close`, async () => {
		const finish = Promise.withResolvers<void>();
		const pending: boolean[] = [];
		const host = createSupervisor({
			enabled: true,
			maxRestarts: 0,
			onEvent(event) {
				if (["uncertain", "exhausted", "stale_authority"].includes(event.type))
					pending.push(host.snapshot().mandates.lane.cleanupPending);
			},
		});
		host.register({
			id: "lane",
			open: () => ({
				async dispatch() {
					if (result === "fatal") throw Error("failed");
					return { status: result };
				},
				async next() {
					return [];
				},
				async close() {
					await finish.promise;
				},
			}),
		});
		const terminal = (s: ReturnType<typeof host.snapshot>) =>
			["uncertain", "exhausted", "stale_authority"].includes(
				s.mandates.lane.state,
			);
		try {
			await host.start();
			await host.waitFor(terminal, 1000);
			expect(pending).toEqual([true]);
			expect(host.snapshot().mandates.lane.cleanupPending).toBe(true);
			const cleaned = host.waitFor(
				(s) => terminal(s) && !s.mandates.lane.cleanupPending,
				1000,
			);
			finish.resolve();
			expect((await cleaned).mandates.lane.cleanupPending).toBe(false);
		} finally {
			finish.resolve();
			await host.stop();
		}
	});

test("child loss exhausts queued requests before slow close", async () => {
	const entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>(),
		closing = Promise.withResolvers<void>(),
		finish = Promise.withResolvers<void>();
	const host = createSupervisor({ enabled: true, maxRestarts: 0 });
	host.register({
		id: "lost",
		open: () => ({
			async dispatch(_, mode) {
				if (mode !== "request") return { status: "idle" };
				entered.resolve();
				await release.promise;
				throw new SupervisorChildLostError("lost", "dispatch");
			},
			async next() {
				return [];
			},
			async close() {
				closing.resolve();
				await finish.promise;
			},
		}),
	});
	await host.start();
	try {
		await host.waitFor((s) => s.active === 0 && s.dispatches === 1, 1000);
		const first = host.request("lost");
		await entered.promise;
		const queued = host.request("lost");
		release.resolve();
		await closing.promise;
		expect(host.snapshot().mandates.lost).toMatchObject({
			state: "exhausted",
			cleanupPending: true,
			restarts: 0,
		});
		const requests = await Promise.all([first, queued, host.request("lost")]);
		expect(requests.map((r) => r.status)).toEqual([
			"exhausted",
			"exhausted",
			"exhausted",
		]);
		expect(
			(await host.receive("lost", signedChange(1), new Uint8Array())).status,
		).toBe("ignored");
	} finally {
		release.resolve();
		finish.resolve();
		await host.stop();
	}
});

test("intake cannot replace a lost child during idle lease recovery", async () => {
	const closing = Promise.withResolvers<void>(),
		finish = Promise.withResolvers<void>(),
		fallback = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const host = createSupervisor({
		enabled: true,
		maxRestarts: 1,
		baseBackoffMs: 10,
	});
	let dispatches = 0,
		probes = 0;
	host.register({
		id: "probe",
		async nextRecoveryAt() {
			fallback.resolve();
			await release.promise;
			return null;
		},
		open: () => ({
			async dispatch() {
				return { status: ++dispatches === 1 ? "unavailable" : "idle" };
			},
			async nextRecoveryAt() {
				if (++probes === 1) return null;
				throw new SupervisorChildLostError("lost", "next");
			},
			async receive() {
				return { wakes: ["unexpected"], gaps: [] };
			},
			async next() {
				return [];
			},
			async close() {
				closing.resolve();
				await finish.promise;
			},
		}),
	});
	await host.start();
	try {
		const receive = () =>
			host.receive("probe", signedChange(1), new Uint8Array());
		await closing.promise;
		const duringClose = await receive();
		finish.resolve();
		await fallback.promise;
		const duringFallback = await receive();
		expect([duringClose.status, duringFallback.status]).toEqual([
			"ignored",
			"ignored",
		]);
		expect(host.snapshot().spawns).toBe(1);
		release.resolve();
		const done = await host.waitFor(
			(s) =>
				s.active === 0 && s.spawns === 2 && s.mandates.probe.state === "idle",
			1000,
		);
		expect(done.dispatches).toBe(2);
	} finally {
		release.resolve();
		finish.resolve();
		await host.stop();
	}
});

for (const maxRestarts of [1, 2])
	test(`replacement lost during lease probe respects ${maxRestarts} restart limit`, async () => {
		const host = createSupervisor({
			enabled: true,
			maxRestarts,
			baseBackoffMs: 10,
		});
		let probes = 0;
		host.register({
			id: "lease",
			async nextRecoveryAt() {
				return ++probes === 1 ? null : new Date(Date.now() + 80);
			},
			open: (attempt) => ({
				async dispatch() {
					if (attempt === 1)
						throw new SupervisorChildLostError("lost", "dispatch");
					return { status: attempt === 2 ? "idle" : "complete" };
				},
				async nextRecoveryAt() {
					throw new SupervisorChildLostError("lost", "next");
				},
				async next() {
					return [];
				},
			}),
		});
		await host.start();
		try {
			const done = await host.waitFor(
				(s) =>
					s.active === 0 &&
					["exhausted", "complete"].includes(s.mandates.lease.lastStatus ?? ""),
				1500,
			);
			const lane = done.mandates.lease;
			expect(lane.lastStatus).toBe(
				maxRestarts === 1 ? "exhausted" : "complete",
			);
			expect(lane.spawns).toBe(1 + maxRestarts);
			expect(lane.restarts).toBe(maxRestarts);
			expect(lane.backoffWaits).toHaveLength(maxRestarts);
			expect(probes).toBe(2);
			if (maxRestarts === 2)
				expect(lane.backoffWaits[1]).toBeGreaterThanOrEqual(75);
		} finally {
			await host.stop();
		}
	});

test("child schedule and recovery timestamps must use the local ISO wire format", async () => {
	const dir = mkdtempSync(join(tmpdir(), "supervisor-dates-"));
	const entry = join(dir, "child.ts");
	const stamp = "2030-01-02T00:00:00.000Z";
	const item = { id: "watch", at: null, expiresAt: stamp, reason: "private" };
	const invalid = [
		{},
		[null],
		[{ ...item, id: "" }],
		[{ ...item, at: 0 }],
		[{ ...item, expiresAt: 123 }],
		[{ ...item, at: "bad" }],
	];
	const badDates = [1, "", {}, "2030-02-30T00:00:00.000Z"];
	writeFileSync(
		entry,
		`
 console.log(JSON.stringify({ready:true,pid:process.pid}));
 const schedule=${JSON.stringify([...invalid, [item]])};
 const recovery=${JSON.stringify([...badDates, null, stamp])};
 for await(const line of console){
 const {op}=JSON.parse(line);
 if(op==="shutdown")break;
 console.log(JSON.stringify({ok:true,result:op==="next"?schedule.shift():recovery.shift()}));
 }`,
	);
	try {
		const child = await spawnSupervisorChild({ entry, env: {} });
		try {
			for (let i = 0; i < invalid.length; i++)
				await expect(child.next()).rejects.toThrow("Invalid child schedule");
			expect(await child.next()).toEqual([
				{
					id: "watch",
					at: null,
					expiresAt: new Date(stamp),
					reason: "scheduled",
				},
			]);
			if (!child.nextRecoveryAt) throw Error("No recovery probe");
			for (let i = 0; i < badDates.length; i++)
				await expect(child.nextRecoveryAt()).rejects.toThrow(
					"Invalid child recovery",
				);
			expect(await child.nextRecoveryAt()).toBeNull();
			expect(await child.nextRecoveryAt()).toEqual(new Date(stamp));
		} finally {
			await child.close?.();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a lost intake releases cooperative dispatch before its bounded retry", async () => {
	const started = Promise.withResolvers<AbortSignal>();
	const host = createSupervisor({
		enabled: true,
		maxRestarts: 1,
		baseBackoffMs: 10,
	});
	host.register({
		id: "retry",
		open: (attempt) => ({
			async dispatch(signal) {
				if (attempt === 1) {
					started.resolve(signal);
					await new Promise<void>((resolve) =>
						signal.addEventListener("abort", () => resolve(), { once: true }),
					);
					return { status: "pending" };
				}
				return { status: "complete" };
			},
			async receive() {
				throw new SupervisorChildLostError("lost", "receive");
			},
			async next() {
				return [];
			},
		}),
	});
	await host.start();
	try {
		const signal = await started.promise;
		expect(
			(await host.receive("retry", signedChange(1), new Uint8Array())).status,
		).toBe("child_lost");
		expect(signal.aborted).toBe(true);
		const done = await host.waitFor(
			(s) => s.active === 0 && s.dispatches === 2,
			1000,
		);
		expect(done.restarts).toBe(1);
		expect(done.mandates.retry.lastStatus).toBe("complete");
	} finally {
		await host.stop();
	}
});

test("a throwing wait predicate rejects only its own observer", async () => {
	const host = createSupervisor({ enabled: true });
	const broken = host
		.waitFor((s) => {
			if (s.status === "running") throw Error("observer failed");
			return false;
		}, 500)
		.catch((error) => error);
	const healthy = host
		.waitFor((s) => s.status === "running", 500)
		.catch(() => null);
	try {
		await host.start();
		expect(await broken).toEqual(Error("observer failed"));
		expect(await healthy).toMatchObject({ status: "running" });
	} finally {
		await host.stop();
	}
});

test("event observer failures cannot strand a dispatch or prevent shutdown", async () => {
	const host = createSupervisor({
		enabled: true,
		onEvent(event) {
			if (event.type === "dispatch_start") throw Error("observer failed");
			return Promise.reject(Error("observer unavailable"));
		},
	});
	host.register({
		id: "observed",
		open: () => ({
			async dispatch() {
				return { status: "complete" };
			},
			async next() {
				return [];
			},
		}),
	});
	try {
		await host.start();
		const done = await host.waitFor(
			(s) => s.active === 0 && s.dispatches === 1,
			1000,
		);
		expect(done.mandates.observed.lastStatus).toBe("complete");
	} finally {
		await host.stop();
	}
});

test("concurrent intake cannot use a session detached by an earlier loss", async () => {
	const host = createSupervisor({ enabled: true, baseBackoffMs: 500 });
	let reads = 0;
	host.register({
		id: "shared",
		open: () => ({
			async dispatch() {
				return { status: "idle" };
			},
			async next() {
				return [];
			},
			receive() {
				reads++;
				throw new SupervisorChildLostError("lost", "receive");
			},
		}),
	});
	await host.start();
	try {
		await host.waitFor((s) => s.active === 0 && s.dispatches === 1, 1000);
		const replies = await Promise.all(
			[1, 2].map((i) =>
				host.receive("shared", signedChange(i), new Uint8Array()),
			),
		);
		expect(reads).toBe(1);
		expect(replies[1]).toMatchObject({ status: "ignored", reason: "backoff" });
	} finally {
		await host.stop();
	}
});

test("concurrent stops observe one stopped event and reject later registration", async () => {
	let stopped = 0;
	const host = createSupervisor({
		enabled: true,
		onEvent(e) {
			if (e.type === "stopped") stopped++;
		},
	});
	await host.start();
	const seen = await Promise.all(
		[host.stop(), host.stop()].map(async (done) => {
			await done;
			return stopped;
		}),
	);
	expect(seen).toEqual([1, 1]);
	expect(() =>
		host.register({
			id: "late",
			open() {
				throw Error("unused");
			},
		}),
	).toThrow("stopped");
});

test("a recovery wake also drains startup when intake lost the first child before capacity was available", async () => {
	const host = createSupervisor({
		enabled: true,
		maxConcurrent: 1,
		baseBackoffMs: 10,
	});
	const held = Promise.withResolvers<void>();
	host.register({
		id: "busy",
		open: () => ({
			async dispatch() {
				await held.promise;
				return { status: "idle" };
			},
			async next() {
				return [];
			},
		}),
	});
	host.register({
		id: "later",
		open: (attempt) => {
			if (attempt === 1) throw new SupervisorChildLostError("lost", "startup");
			return {
				async dispatch() {
					return { status: "idle" };
				},
				async next() {
					return [];
				},
			};
		},
	});
	await host.start();
	try {
		expect(
			(await host.receive("later", signedChange(1), new Uint8Array())).status,
		).toBe("child_lost");
		held.resolve();
		await host.waitFor(
			(s) => s.active === 0 && s.mandates.later.dispatches >= 1,
			1000,
		);
		await Bun.sleep(0);
		expect(host.snapshot().mandates.later.dispatches).toBe(1);
	} finally {
		held.resolve();
		await host.stop();
	}
});

test("intake from the dispatch observer shares the opening session", async () => {
	let intake: Promise<{ status: string }> | undefined;
	const host = createSupervisor({
		enabled: true,
		onEvent(event) {
			if (event.type === "dispatch_start")
				intake ??= host.receive("opened", signedChange(1), new Uint8Array());
		},
	});
	host.register({
		id: "opened",
		open: () => ({
			async dispatch() {
				return { status: "idle" };
			},
			async next() {
				return [];
			},
			async receive() {
				return { wakes: [], gaps: [] };
			},
		}),
	});
	await host.start();
	try {
		expect((await intake)?.status).toBe("accepted");
		expect(host.snapshot().spawns).toBe(1);
	} finally {
		await host.stop();
	}
});

for (const action of ["stop", "cancel"] as const) {
	for (const origin of ["dispatch start", "intake open"])
		test(`synchronous ${action} at ${origin} tracks a late factory through close`, async () => {
			const release = Promise.withResolvers<void>();
			const closing = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<void>();
			let terminal: Promise<unknown> | undefined;
			let dispatches = 0,
				closes = 0;
			const host = createSupervisor({
				enabled: true,
				shutdownTimeoutMs: 20,
				onEvent(event) {
					if (origin === "dispatch start" && event.type === "dispatch_start")
						terminal = action === "stop" ? host.stop() : host.cancel("held");
				},
			});
			if (origin === "intake open") await host.start();
			host.register({
				id: "held",
				async open() {
					if (origin === "intake open")
						terminal = action === "stop" ? host.stop() : host.cancel("held");
					await release.promise;
					return {
						async dispatch() {
							dispatches++;
							return { status: "idle" };
						},
						async next() {
							return [];
						},
						async close() {
							closes++;
							closing.resolve();
							await finish.promise;
						},
					};
				},
			});
			try {
				if (origin === "dispatch start") await host.start();
				const intake =
					origin === "intake open"
						? host.receive("held", signedChange(1), new Uint8Array())
						: null;
				expect(terminal).toBeDefined();
				await terminal;
				expect(host.snapshot().mandates.held.cleanupPending).toBe(true);
				release.resolve();
				await closing.promise;
				expect(host.snapshot().mandates.held.cleanupPending).toBe(true);
				finish.resolve();
				await host.waitFor(
					(s) => s.active === 0 && !s.mandates.held.cleanupPending,
					1000,
				);
				if (intake) expect((await intake).status).toBe("ignored");
				expect([closes, dispatches]).toEqual([1, 0]);
			} finally {
				release.resolve();
				finish.resolve();
				await host.stop();
			}
		});
}

for (const maxRestarts of [1, 2]) {
	test(`intake loss during lease wait respects ${maxRestarts} restart limit`, async () => {
		const host = createSupervisor({
			enabled: true,
			maxRestarts,
			baseBackoffMs: 10,
		});
		const opened = Promise.withResolvers<void>(),
			receiving = Promise.withResolvers<void>(),
			lose = Promise.withResolvers<void>();
		let leaseEnd = 0;
		host.register({
			id: "lease",
			open: (attempt) => ({
				async dispatch() {
					if (attempt === 1)
						throw new SupervisorChildLostError("lost", "dispatch");
					if (attempt === 2) {
						opened.resolve();
						await receiving.promise;
						return { status: "idle" };
					}
					expect(Date.now()).toBeGreaterThanOrEqual(leaseEnd);
					return { status: "complete" };
				},
				async nextRecoveryAt() {
					leaseEnd = Date.now() + 150;
					return new Date(leaseEnd);
				},
				async receive() {
					receiving.resolve();
					await lose.promise;
					throw new SupervisorChildLostError("lost", "receive");
				},
				async next() {
					return [];
				},
			}),
		});
		await host.start();
		try {
			await opened.promise;
			const intake = host.receive("lease", signedChange(1), new Uint8Array());
			await host.waitFor(
				(s) => s.active === 0 && s.mandates.lease.state === "backoff",
				1000,
			);
			lose.resolve();
			expect((await intake).status).toBe("child_lost");
			const done = await host.waitFor(
				(s) =>
					s.active === 0 &&
					["complete", "exhausted"].includes(s.mandates.lease.lastStatus ?? ""),
				1500,
			);
			expect(done.mandates.lease).toMatchObject({
				lastStatus: maxRestarts === 1 ? "exhausted" : "complete",
				spawns: maxRestarts + 1,
				restarts: maxRestarts,
			});
		} finally {
			lose.resolve();
			receiving.resolve();
			await host.stop();
		}
	});
}
