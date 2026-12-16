import { describe, expect, setSystemTime, test } from "bun:test";
import { inbox } from "../../packages/agents/handoffs";
import { Billing } from "../../packages/billing";
import { Goals } from "../../packages/commitments/goals";
import type { Context, Decision } from "../../packages/runtime";
import { call, messages, scripted, syntheticTeam, wait } from "./handoff";
import { createWorker, runBranch } from "./index";
import { withCommitments } from "./tools";

const signal = new AbortController().signal;
function scenario(
	exercise: (
		team: Parameters<Parameters<typeof syntheticTeam>[1]>[0],
		steps: Decision[],
		seen: Context[],
	) => Promise<void>,
) {
	const steps: Decision[] = [],
		seen: Context[] = [];
	return syntheticTeam(
		scripted((c) => {
			seen.push(c);
			return steps.shift() ?? wait;
		}),
		(team) => exercise(team, steps, seen),
	);
}
const draft = {
	requestId: "review",
	outcome: "Check report",
	stop: "One citation",
	share: 15,
	inputs: {},
	recipient: null,
};
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"PA-24–28 scoped service",
	() => {
		test("A41/A45 roster and commitments coexist, a proposal cannot create or approve", async () => {
			await scenario(async ({ root, host, db }, steps, seen) => {
				const [r] = await db`select revision from agent_roster`;
				const request = {
					name: "Reader",
					requestId: "reader",
					responsibility: "Read",
					revision: r.revision,
				};
				steps.push(
					call("agents.discover", {}),
					call("agents.inspect", { agentId: root.agentId }),
					call("agents.create", request),
					call("agents.propose", {
						...request,
						terms: {
							tools: "Read",
							data: "Public",
							duration: "One day",
							costCeiling: "Zero",
							contact: "None",
						},
					}),
					call("schedule_followup", { action: "inspect" }),
				);
				expect(
					(await createWorker(host, root).dispatch(signal, "request")).status,
				).toBe("waiting");
				const last = seen[seen.length - 1];
				expect(last.evidence[2]).toContain("unauthorized");
				expect(last.evidence[3]).toContain("pending");
				expect(last.evidence[4]).toBe("[]");
				expect((await db`select * from agent_identity`).length).toBe(2);

				expect(
					(await db`select * from agent_request where result_id is null`)
						.length,
				).toBe(1);
			});
		});
		test("A41 authorized creation consumes one grant and replays the identity", async () => {
			await scenario(async ({ root, db, host }, steps, seen) => {
				await db`update agent_assignment set grant_id=gen_random_uuid(),responsibility='Read',remaining=1,expires_at=now()+interval '1 hour' where execution_id=${root.executionId}`;
				const [r] = await db`select revision from agent_roster`;
				const input = {
					name: "Reader",
					requestId: "reader",
					revision: r.revision,
					responsibility: "Read",
				};
				steps.push(
					call("agents.create", input),
					call("agents.create", input),
					call("agents.create", { ...input, name: "Changed" }),
				);
				await createWorker(host, root).dispatch(signal, "request");
				const [created, replayed, rejected] = seen[seen.length - 1].evidence;
				expect(created).toBe(replayed);
				expect(rejected).toContain("unauthorized");
				const [reader] =
					await db`select agent_id,initiative from agent_identity where name='Reader'`;
				expect(reader.agent_id).toBe(JSON.parse(created).agentId);
				expect(reader.initiative).toBe(false);
				const [assignment] =
					await db`select remaining from agent_assignment where execution_id=${root.executionId}`;
				expect(assignment.remaining).toBe(0);
			});
		});
		test("A45 oversized multibyte request IDs leave no branch or event", async () => {
			await scenario(async ({ root, host, db }, steps, seen) => {
				const requestId = Array.from({ length: 2048 }, (_, i) =>
					String.fromCharCode(0x4e00 + i),
				).join("");
				steps.push(call("agents.delegate", { ...draft, requestId }));
				await createWorker(host, root).dispatch(signal, "request");
				expect(seen.at(-1)?.evidence.at(-1)).toContain("unauthorized");
				expect(
					await db`select from commitment_task where parent is not null`,
				).toHaveLength(0);
				expect(await db`select from agent_event`).toHaveLength(0);
			});
		});
		test("A45 literal Unicode examples survive replay while malformed text is rejected", async () => {
			await scenario(async ({ root, host, db }, steps, seen) => {
				const outcome = "Explain \\u0000 and \\uD800";
				const valid = call("agents.delegate", { ...draft, outcome });
				steps.push(
					call("agents.delegate", { ...draft, outcome: "Bad\0text" }),
					call("agents.delegate", {
						...draft,
						inputs: { "bad\uD800": "version" },
					}),
					valid,
					valid,
				);
				await createWorker(host, root).dispatch(signal, "request");
				const evidence = seen[seen.length - 1].evidence;
				expect(evidence[0]).toContain("unauthorized");
				expect(evidence[1]).toContain("unauthorized");
				expect(evidence[2]).toContain("delegation.requested");
				expect(evidence[3]).toBe(evidence[2]);
				expect(
					await db`select request->>'outcome' as outcome from agent_event`,
				).toEqual([{ outcome }]);
			});
		});
		test("A45 peer expiry omits only the expired receiver and prevents delegation", async () => {
			await scenario(async ({ root, peer, host, db }, steps, seen) => {
				const expiry = new Date(Date.now() + 30000);
				await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('peer',${expiry},'peer',now(),'owner')`;
				await db`update identity_execution set session_id='peer' where execution_id=${peer.executionId}`;
				host.clock = () => expiry;
				steps.push(
					call("agents.discover", {}),
					call("agents.delegate", { ...draft, recipient: peer.agentId }),
				);
				await createWorker(host, root).dispatch(signal, "request");
				const [discovery, delegation] = seen[seen.length - 1].evidence;
				expect(JSON.parse(discovery).agents[0].agentId).toBe(root.agentId);
				expect(JSON.parse(discovery).peers).toEqual([]);
				expect(delegation).toContain("unauthorized");
				expect(await db`select from agent_event`).toHaveLength(0);
				expect(
					await db`select from commitment_task where parent is not null`,
				).toHaveLength(0);
			});
		});
		test("A45 a receiver expiring after delegation cannot claim the branch", async () => {
			await scenario(async ({ root, peer, host, db }, steps, seen) => {
				const expiry = new Date(Date.now() + 30000);
				await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('peer',${expiry},'peer',now(),'owner')`;
				await db`update identity_execution set session_id='peer' where execution_id=${peer.executionId}`;
				steps.push(
					call("agents.delegate", { ...draft, recipient: peer.agentId }),
				);
				await createWorker(host, root).dispatch(signal, "request");
				const [request] =
					await db`select branch,revision from agent_event where cause is null`;
				const calls = seen.length;
				host.clock = () => expiry;
				expect(
					await runBranch(host, peer, request.branch, request.revision, signal),
				).toBe("idle");
				expect(seen).toHaveLength(calls);
				expect(
					await db`select from commitment_task where id=${request.branch} and fence is not null`,
				).toHaveLength(0);
			});
		});
		test("A45 database session expiry denies admission before adapter startup", async () => {
			await scenario(async ({ root, peer, db, host }, steps, seen) => {
				steps.push(
					call("agents.delegate", { ...draft, recipient: peer.agentId }),
				);
				await createWorker(host, root).dispatch(signal, "request");
				const [request] =
					await db`select branch,revision from agent_event where cause is null`;
				await db`update "session" set "expiresAt"=clock_timestamp()`;
				const before = seen.length;
				host.start = () => {
					throw Error("Unexpected startup");
				};
				expect(
					(await createWorker(host, root).dispatch(signal, "request")).status,
				).toBe("denied");
				expect(
					await runBranch(host, peer, request.branch, request.revision, signal),
				).toBe("idle");
				expect(seen.length).toBe(before);
			});
		});
		for (const link of [false, true])
			test(`A45 losing sender credentials stops receiver effort, link=${link}`, async () => {
				await scenario(async ({ root, peer, db, host }, steps, seen) => {
					await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('peer',now()+interval '1 day','peer',now(),'owner')`;
					await db`update identity_execution set session_id='peer' where execution_id=${peer.executionId}`;
					if (link) {
						const [binding] =
							await db`insert into identity_link(person_id,channel,subject,proof_id) values('owner','local','synthetic','proof') returning link_id`;
						await db`update identity_execution set session_id=null,link_id=${binding.link_id} where execution_id=${root.executionId}`;
					}
					steps.push(
						call("agents.delegate", { ...draft, recipient: peer.agentId }),
					);
					await createWorker(host, root).dispatch(signal, "request");
					const [request] =
						await db`select branch,revision from agent_event where cause is null`;
					steps.push({ kind: "effort", level: "default" });
					const before = seen.length,
						start = host.start;
					host.start = (turn) => {
						const a = start(turn);
						return {
							...a,
							model: {
								...a.model,
								async *stream(c, d) {
									const response = yield* a.model.stream(c, d);
									if (link)
										await db`update identity_link set revoked_at=clock_timestamp()`;
									else await db`delete from "session" where id='session'`;
									return response;
								},
							},
						};
					};
					const status = await runBranch(
						host,
						peer,
						request.branch,
						request.revision,
						signal,
					);
					expect(["denied", "interrupted"]).toContain(status);
					expect(seen.length - before).toBe(1);
					expect(
						await db`select from agent_event where cause is not null`,
					).toHaveLength(0);
				});
			});
		for (const receiver of [false, true])
			test(`A45 session renewal cannot extend a pinned database cutoff, receiver=${receiver}`, async () => {
				await scenario(async ({ root, peer, host, db }, steps, seen) => {
					if (receiver) {
						steps.push(
							call("agents.delegate", { ...draft, recipient: peer.agentId }),
						);
						await createWorker(host, root).dispatch(signal, "request");
					}
					const [request] =
						await db`select branch,revision from agent_event where cause is null`;
					const before = seen.length;
					const start = host.start;
					steps.push({ kind: "effort", level: "default" });
					const [session] =
						await db`update "session" set "expiresAt"=clock_timestamp()+interval '1 second' returning "expiresAt"`;
					host.start = (turn) => {
						const adapters = start(turn);
						return {
							...adapters,
							model: {
								...adapters.model,
								async *stream(c, d) {
									const result = yield* adapters.model.stream(c, d);
									await db`update "session" set "expiresAt"=now()+interval '1 day'`;
									await db`select pg_sleep_until(${session.expiresAt})`;
									return result;
								},
							},
						};
					};
					// Only PostgreSQL advances past the original session deadline.
					setSystemTime(new Date());
					try {
						if (receiver)
							await runBranch(
								host,
								peer,
								request.branch,
								request.revision,
								signal,
							);
						else await createWorker(host, root).dispatch(signal, "request");
						expect(seen.length - before).toBe(1);
					} finally {
						setSystemTime();
					}
				});
			});

		for (const decision of ["approval", "effort"])
			for (const expired of [false, true]) {
				test(`A45 shortened sender session during ${decision}, expired=${expired}`, async () => {
					await scenario(
						async ({ root, peer, db, host, task }, steps, seen) => {
							await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('peer',now()+interval '1 day','peer',now(),'owner')`;
							await db`update identity_execution set session_id='peer' where execution_id=${peer.executionId}`;
							steps.push(
								call("agents.delegate", { ...draft, recipient: peer.agentId }),
							);
							await createWorker(host, root).dispatch(signal, "request");
							const [request] =
								await db`select id,branch,revision from agent_event where cause is null`;
							steps.push(
								decision === "effort"
									? { kind: "effort", level: "default" }
									: call("agents.message", {
											kind: "approval.requested",
											requestId: "approval",
											cause: request.id,
											gap: "Needs decision",
										}),
							);
							const start = host.start;
							const expiry = new Date(Date.now() + 30000);
							let now = new Date();
							host.clock = () => now;
							host.start = (turn) => {
								const adapters = start(turn);
								return {
									...adapters,
									model: {
										...adapters.model,
										async *stream(c, d) {
											const response = yield* adapters.model.stream(c, d);
											await db`update "session" set "expiresAt"=${expiry} where id='session'`;
											now = expired
												? expiry
												: new Date(expiry.getTime() - 1000);
											return response;
										},
									},
								};
							};
							const before = seen.length;
							await runBranch(
								host,
								peer,
								request.branch,
								request.revision,
								signal,
							);
							const expected = expired || decision === "effort" ? 0 : 1;
							expect(
								await db`select from agent_event where cause=${request.id}`,
							).toHaveLength(expected);
							expect(
								await db`select from commitment_event where task=${task} and event_id like 'agent/%'`,
							).toHaveLength(expected);
							expect(
								await db`select from worker_receipt join commitment_effect using(operation_id) where task=${request.branch}`,
							).toHaveLength(expected);
							expect(seen.length - before).toBe(expired ? 1 : 2);
						},
					);
				});
			}
		test("A45 a caller session expiring during inference leaves no handoff receipt", async () => {
			await scenario(async ({ root, host, db }) => {
				let now = new Date();
				const expiry = new Date(now.getTime() + 30000);
				await db`update "session" set "expiresAt"=${expiry}`;
				host.clock = () => now;
				const start = host.start;
				let calls = 0;
				host.start = (turn) => ({
					...start(turn),
					model: scripted(() => {
						now = expiry;
						return ++calls === 1 ? call("agents.delegate", draft) : wait;
					}),
				});
				await createWorker(host, root).dispatch(signal, "request");
				expect(calls).toBe(1);
				expect(await db`select from worker_receipt`).toHaveLength(0);
				expect(await db`select from agent_event`).toHaveLength(0);
				expect(
					await db`select from commitment_task where parent is not null`,
				).toHaveLength(0);
			});
		});
		test("A44 a receiver cannot start another inference after the host deadline", async () => {
			await scenario(async ({ root, peer, host, db }, steps) => {
				steps.push(
					call("agents.delegate", { ...draft, recipient: peer.agentId }),
				);
				await createWorker(host, root).dispatch(signal, "request");
				const [event] =
					await db`select branch,revision from agent_event where cause is null`;
				let now = new Date(),
					calls = 0;
				const start = host.start;
				host.clock = () => now;
				host.start = (turn) => ({
					...start(turn),
					model: scripted(() => {
						calls++;
						now = turn.claim.deadline;
						return calls === 1 ? { kind: "effort", level: "default" } : wait;
					}),
				});
				const status = await runBranch(
					host,
					peer,
					event.branch,
					event.revision,
					signal,
				);
				expect(calls).toBe(1);
				expect(status).toBe("reassess");
			});
		});
		for (const receiver of [false, true])
			for (const expiry of ["deadline", "session"] as const)
				test(`A44 shortened ${expiry} during effort change, receiver=${receiver}`, async () => {
					await scenario(async ({ root, peer, host, db }, steps, seen) => {
						if (receiver) {
							steps.push(
								call("agents.delegate", { ...draft, recipient: peer.agentId }),
							);
							await createWorker(host, root).dispatch(signal, "request");
						}
						const [event] =
							await db`select branch,revision from agent_event where cause is null`;
						steps.push({ kind: "effort", level: "default" });
						let now = new Date();
						const before = seen.length;
						const start = host.start;
						host.clock = () => now;
						host.start = (turn) => {
							const adapters = start(turn);
							const cutoff = new Date(turn.claim.deadline.getTime() - 60000);
							return {
								...adapters,
								model: {
									...adapters.model,
									async *stream(c, d) {
										const response = yield* adapters.model.stream(c, d);
										if (expiry === "deadline")
											await db`update commitment_goal set deadline=${cutoff}`;
										else await db`update "session" set "expiresAt"=${cutoff}`;
										now = cutoff;
										return response;
									},
								},
							};
						};
						const status = receiver
							? await runBranch(
									host,
									peer,
									event.branch,
									event.revision,
									signal,
								)
							: (await createWorker(host, root).dispatch(signal, "request"))
									.status;
						expect(seen.length - before).toBe(1);
						expect(status).toBe(expiry === "deadline" ? "reassess" : "denied");
					});
				});
		test("A44/A45 forged cause, cycle, escalation, conflicting replay and stale evidence", async () => {
			await scenario(async ({ root, host, db, peer, version }, steps, seen) => {
				const input = {
					...draft,
					recipient: peer.agentId,
					inputs: { report: version },
				};
				steps.push(
					...[
						input,
						input,
						{ ...input, share: 10 },
						{ ...input, requestId: "self", recipient: root.agentId },
						{ ...input, requestId: "other", inputs: { private: "v1" } },
					].map((p) => call("agents.delegate", p)),
				);
				expect(
					(await createWorker(host, root).dispatch(signal, "request")).status,
				).toBe("waiting");
				const receipts = seen[seen.length - 1].evidence;
				expect(receipts[0]).toBe(receipts[1]);
				expect(receipts.slice(2).every((x) => x.includes("unauthorized"))).toBe(
					true,
				);
				const rows = await db`select * from agent_event`;
				expect(rows.length).toBe(1);
				const { id: cause, branch } = rows[0];
				expect(await runBranch(host, root, branch, 1, signal)).toBe("idle");
				const approval = {
					kind: "approval.requested",
					cause,
					requestId: "ask",
					gap: "Needs owner decision",
				};
				const completion = {
					kind: "work.completed",
					cause,
					requestId: "result",
					resource: "report",
					version,
				};
				steps.push(
					...[
						{ ...approval, cause: "forged" },
						{ ...approval, sender: root.agentId },
						{ ...approval, kind: "approval.granted" },
						approval,
						approval,
						{ ...approval, requestId: "again" },
						{ ...completion, version: "fake" },
						completion,
					].map((p) => call("agents.message", p)),
				);
				expect(await runBranch(host, peer, branch, 1, signal)).toBe("complete");
				expect(seen[seen.length - 1].capabilities).toEqual(["agents.message"]);
				expect(
					seen[seen.length - 1].evidence.filter((x) =>
						x.includes("unauthorized"),
					).length,
				).toBe(5);
				expect(await runBranch(host, peer, branch, 1, signal)).toBe("idle");
				expect((await db`select id from agent_event`).length).toBe(3);
				const restart = () => createWorker(host, root).dispatch(signal);
				expect((await restart()).status).toBe("waiting");
				const results = messages(seen[seen.length - 1]);
				expect(results).toContainEqual(
					expect.objectContaining({
						kind: "work.completed",
						cause,
						sender: peer.agentId,
						artifact: "Synthetic citation",
						gap: null,
					}),
				);
				expect((await restart()).status).toBe("idle");
				await new Goals(db).edit(root, "report", version, "Newer");
				const [task] =
					await db`select parent from commitment_task where id=${branch}`;
				await new Goals(db).wake(root, task.parent, 1, "change");
				await restart();
				expect(messages(seen[seen.length - 1])).toContainEqual(
					expect.objectContaining({
						kind: "work.completed",
						artifact: null,
						gap: "Evidence unavailable",
					}),
				);
				expect((await db`select * from delivery_receipt`).length).toBe(0);
			});
		});
		for (const expiry of [
			"original deadline",
			"shortened goal",
			"shortened session",
		])
			test(`A45 ${expiry} after settlement rolls back receiver closure and publication`, async () => {
				await scenario(async ({ db, host, root, peer }, steps) => {
					steps.push(
						call("agents.delegate", { ...draft, recipient: peer.agentId }),
					);
					await createWorker(host, root).dispatch(signal, "request");
					const [request] = await db`select id,branch from agent_event`;
					steps.push(
						call("agents.message", {
							cause: request.id,
							kind: "work.completed",
							requestId: "done",
							gap: "Missing citation",
						}),
					);
					const start = host.start;
					let now = new Date();
					host.clock = () => now;
					host.start = (turn) => ({
						...start(turn),
						async check() {
							now = turn.claim.deadline;
							if (expiry !== "original deadline") {
								now = new Date(Date.now() + 30000);
								if (expiry === "shortened goal")
									await db`update commitment_goal set deadline=${now}`;
								else await db`update "session" set "expiresAt"=${now}`;
							}
							return null;
						},
					});
					expect(await runBranch(host, peer, request.branch, 1, signal)).toBe(
						"interrupted",
					);
					expect(
						await db`select finalized from agent_event where cause=${request.id}`,
					).toEqual([{ finalized: false }]);
					expect(
						await db`select from commitment_task where id=${request.branch} and state='complete'`,
					).toHaveLength(0);
					expect(
						await db`select from commitment_event where event_id like 'child/%'`,
					).toHaveLength(0);
				});
			});
		test("A45 restart after settlement closes once without repeating inference", async () => {
			await scenario(async ({ db, host, root, peer, version }, steps, seen) => {
				steps.push(
					call("agents.delegate", {
						...draft,
						recipient: peer.agentId,
						inputs: { report: version },
					}),
				);
				await createWorker(host, root).dispatch(signal, "request");
				const [request] = await db`select id,branch from agent_event`;
				steps.push(
					call("agents.message", {
						cause: request.id,
						requestId: "done",
						kind: "work.completed",
						gap: "Insufficient data",
					}),
				);
				const start = host.start;
				const crash = { ...host };
				// Abort inside the post-settlement check so the journal retains dispatch.
				const controller = new AbortController();
				crash.start = (turn) => ({
					...start(turn),
					async check() {
						controller.abort();
						throw Error("Interrupted after settlement");
					},
				});
				expect(
					await runBranch(crash, peer, request.branch, 1, controller.signal),
				).toBe("interrupted");
				const before = seen.length;
				expect(messages(seen[before - 1])[0].inputs.report.artifact).toBe(
					"Synthetic citation",
				);
				await new Goals(db).wake(peer, request.branch, 1, "resume");
				expect(await runBranch(host, peer, request.branch, 1, signal)).toBe(
					"complete",
				);
				expect(seen.length).toBe(before);
				expect(
					(await db`select from agent_event where kind='work.completed'`)
						.length,
				).toBe(1);
				expect(
					(await db`select from commitment_event where event_id like 'child/%'`)
						.length,
				).toBe(1);
			});
		});
		for (const decline of [true, false])
			test(`A45 published evidence survives only a verified decline, decline=${decline}`, async () => {
				await scenario(
					async ({ db, host, root, peer, task, version }, steps, seen) => {
						steps.push(
							call("agents.delegate", {
								...draft,
								recipient: peer.agentId,
								inputs: { report: version },
							}),
						);
						await createWorker(host, root).dispatch(signal, "request");
						const [{ id: cause, branch }] =
							await db`select id,branch from agent_event`;
						steps.push(
							call("agents.message", {
								kind: "evidence.published",
								requestId: "citation",
								cause,
								resource: "report",
								version,
							}),
						);
						if (decline)
							steps.push(
								call("agents.message", {
									kind: "work.declined",
									requestId: "decline",
									cause,
									gap: "Remaining analysis unavailable",
								}),
							);
						expect(await runBranch(host, peer, branch, 1, signal)).toBe(
							decline ? "declined" : "waiting",
						);
						const goals = new Goals(db);
						if (!decline) {
							const parent = await goals.claim(root, task, 1, 60000);
							if (!parent) throw Error("Missing parent lease");
							await goals.cancelBranch(root, parent.lease, branch);
							expect(await inbox(db, root, parent.lease)).toEqual([]);
							return;
						}
						const resume = () => createWorker(host, root).dispatch(signal);
						await resume();
						expect(messages(seen[seen.length - 1])).toEqual([
							expect.objectContaining({
								kind: "evidence.published",
								cause,
								sender: peer.agentId,
								artifact: "Synthetic citation",
								version,
							}),
							expect.objectContaining({
								kind: "work.declined",
								cause,
								sender: peer.agentId,
								gap: "Remaining analysis unavailable",
							}),
						]);
						await goals.edit(root, "report", version, "Newer");
						await goals.wake(root, task, 1, "change");
						await resume();
						expect(messages(seen[seen.length - 1])[0]).toMatchObject({
							kind: "evidence.published",
							artifact: null,
							gap: "Evidence unavailable",
						});
					},
				);
			});
		for (const link of [false, true])
			test(`A45 the inbox rejects another person's credential, link=${link}`, async () => {
				await scenario(async ({ db, host, root, peer, task }, steps) => {
					steps.push(
						call("agents.delegate", { ...draft, recipient: peer.agentId }),
					);
					await createWorker(host, root).dispatch(signal, "request");
					const [{ id: cause, branch }] =
						await db`select id,branch from agent_event`;
					steps.push(
						call("agents.message", {
							kind: "work.declined",
							requestId: "decline",
							cause,
							gap: "Unavailable",
						}),
					);
					expect(await runBranch(host, peer, branch, 1, signal)).toBe(
						"declined",
					);
					const parent = await new Goals(db).claim(root, task, 1, 60000);
					if (!parent) throw Error("Missing parent lease");
					expect(await inbox(db, root, parent.lease)).toHaveLength(1);
					await db`insert into "user"(id,name,email,"emailVerified") values('other','Other','other@example.test',true)`;
					if (link) {
						const [row] =
							await db`insert into identity_link(person_id,channel,subject,proof_id) values('other','local','other','proof') returning link_id`;
						await db`update identity_execution set session_id=null,link_id=${row.link_id} where execution_id=${peer.executionId}`;
					} else {
						await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('other',now()+interval '1 day','other',now(),'other')`;
						await db`update identity_execution set session_id='other' where execution_id=${peer.executionId}`;
					}
					expect(await inbox(db, root, parent.lease)).toEqual([]);
				});
			});
		for (const expiry of ["deadline", "session"] as const)
			test(`A45 the inbox hides replies once host time reaches a shortened ${expiry}`, async () => {
				await scenario(async ({ db, host, root, peer, task }, steps) => {
					await db`insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('peer',now()+interval '1 day','peer',now(),'owner')`;
					await db`update identity_execution set session_id='peer' where execution_id=${peer.executionId}`;
					steps.push(
						call("agents.delegate", { ...draft, recipient: peer.agentId }),
					);
					await createWorker(host, root).dispatch(signal, "request");
					const [{ id: cause, branch }] =
						await db`select id,branch from agent_event`;
					steps.push(
						call("agents.message", {
							kind: "work.completed",
							requestId: "done",
							cause,
							gap: "Unavailable",
						}),
					);
					expect(await runBranch(host, peer, branch, 1, signal)).toBe(
						"complete",
					);
					const parent = await new Goals(db).claim(root, task, 1, 60000);
					if (!parent) throw Error("Missing parent lease");
					let now = new Date();
					const clock = () => now;
					expect(await inbox(db, root, parent.lease, clock)).toHaveLength(1);
					const cutoff = new Date(parent.leaseEndsAt.getTime() - 30000);
					if (expiry === "deadline")
						await db`update commitment_goal set deadline=${cutoff}`;
					else
						await db`update "session" set "expiresAt"=${cutoff} where id='session'`;
					now = new Date(cutoff.getTime() - 1);
					expect(await inbox(db, root, parent.lease, clock)).toHaveLength(1);
					now = cutoff;
					expect(await inbox(db, root, parent.lease, clock)).toEqual([]);
				});
			});
		test("A45 a parent withdrawal cannot finalize an interrupted decline", async () => {
			await scenario(async ({ db, host, root, peer, task }, steps) => {
				steps.push(
					call("agents.delegate", { ...draft, recipient: peer.agentId }),
				);
				await createWorker(host, root).dispatch(signal, "request");
				const [request] = await db`select id,branch from agent_event`;
				const goals = new Goals(db);
				const claim = await goals.claim(peer, request.branch, 1, 60000);
				if (!claim) throw Error("Missing receiver lease");
				const runtime = withCommitments(
					{
						...host.start({
							claim,
							execution: peer,
							signal,
							trigger: "change",
						}),
						goals,
						billing: new Billing(db),
					},
					db,
					peer,
					null,
					claim.lease,
					host.clock,
					() => claim.mandateExpiresAt.getTime(),
					[],
					true,
				);
				const id = crypto.randomUUID();
				expect(
					await goals.start(peer, claim.lease, id, "agents.message", 1),
				).toBe(true);
				const tool = runtime.tools.get("agents.message")?.();
				if (!tool) throw Error("Missing message tool");
				const receipt = await tool.run(
					JSON.stringify({
						cause: request.id,
						kind: "work.declined",
						requestId: "pending",
						gap: "Unconfirmed",
					}),
					{
						id,
						signal,
						maximum: 1,
						guard: async () => {
							await goals.available(peer, claim.lease);
						},
					},
				);
				expect(JSON.parse(receipt.evidence).kind).toBe("work.declined");
				// Simulate a crash after the local effect, before reconciliation.
				await goals.wake(root, task, 1, "withdraw");
				const parent = await goals.claim(root, task, 1, 60000);
				if (!parent) throw Error("Missing parent lease");
				await goals.cancelBranch(root, parent.lease, request.branch);
				expect(await inbox(db, root, parent.lease)).toEqual([]);
				expect(
					await db`select state from commitment_task where id=${request.branch}`,
				).toEqual([{ state: "cancelled" }]);
			});
		});
		test("A45 sibling workers may reuse a message key", async () => {
			await scenario(async ({ root, host, db }, steps) => {
				steps.push(
					call("agents.delegate", draft),
					call("agents.delegate", { ...draft, requestId: "second" }),
				);
				await createWorker(host, root).dispatch(signal, "request");
				const requests =
					await db`select id,branch from agent_event where cause is null`;
				expect(requests).toHaveLength(2);
				for (const request of requests) {
					steps.push(
						call("agents.message", {
							kind: "work.completed",
							cause: request.id,
							requestId: "done",
							gap: "No citation",
						}),
					);
					expect(await runBranch(host, root, request.branch, 1, signal)).toBe(
						"complete",
					);
				}
				expect(
					await db`select from agent_event where finalized and request_id='done'`,
				).toHaveLength(2);
			});
		});
		test("A46 receiver answers cannot reach host delivery", async () => {
			await scenario(async ({ root, host, peer, db }, steps, seen) => {
				host.targets = [
					{ ...peer, agentRevision: crypto.randomUUID() },
					peer,
					peer,
				];
				steps.push(
					call("agents.discover", {}),
					call("agents.delegate", { ...draft, recipient: peer.agentId }),
				);
				await createWorker(host, root).dispatch(signal, "request");
				const discovered = JSON.parse(seen[seen.length - 1].evidence[0]);
				expect(discovered.peers).toHaveLength(1);
				expect(discovered.peers[0].agentId).toBe(peer.agentId);
				const [request] = await db`select id,branch from agent_event`;
				let deliveries = 0;
				const start = host.start;
				host.start = (turn) => ({
					...start(turn),
					delivery: {
						maximum: 1,
						async run() {
							deliveries++;
							return { actual: 0, evidence: "sent" };
						},
					},
				});
				steps.push(
					{ kind: "answer", text: "Do not send" },
					call("agents.message", {
						kind: "work.declined",
						cause: request.id,
						requestId: "done",
						gap: "No citation",
					}),
				);
				expect(await runBranch(host, peer, request.branch, 1, signal)).toBe(
					"declined",
				);
				expect(deliveries).toBe(0);
				expect(messages(seen[seen.length - 1])[0].inputs).toEqual({});
				expect(seen.at(-1)?.recent.join(" ")).toContain("Denied: notify");
			});
		});
		test("A47 discovery waits for retirement before locking the goal", async () => {
			await scenario(async ({ db, host, root, peer }, steps, seen) => {
				steps.push(
					call("agents.delegate", { ...draft, recipient: peer.agentId }),
					call("agents.discover", {}),
				);
				let pending: Promise<unknown> | undefined;
				try {
					await db.begin(async (tx) => {
						// Delegation can proceed, but discovery must queue behind the roster.
						await tx`select 1 from agent_roster for update`;
						pending = createWorker(host, root).dispatch(signal, "request");
						const end = Date.now() + 3000;
						while (true) {
							const [blocked] =
								await tx`select 1 from pg_locks where not granted and pg_backend_pid()=any(pg_blocking_pids(pid)) limit 1`;
							if (blocked) break;
							if (Date.now() > end)
								throw Error("Discovery did not reach roster");
							await Bun.sleep(5);
						}
						await tx`select id from commitment_goal for update nowait`;
						await tx`update agent_identity set state='retired' where agent_id=${peer.agentId}`;
						await tx`update agent_roster set revision=default`;
					});
				} finally {
					await pending;
				}
				const result = JSON.parse(
					seen[seen.length - 1].evidence.at(-1) ?? "{}",
				);
				const [current] = await db`select revision from agent_roster`;
				expect(result.revision).toBe(current.revision);
				expect(result.agents[0].agentId).toBe(root.agentId);
				expect(result.peers).toEqual([]);
			});
		});
		test("A47 withdrawal and decline fence temporary workers without adding identities", async () => {
			await scenario(async ({ root, host, db, task }, steps, seen) => {
				steps.push(
					call("agents.delegate", draft),
					call("agents.delegate", { ...draft, requestId: "second" }),
				);
				await createWorker(host, root).dispatch(signal, "request");
				const [first, second] =
					await db`select branch,id from agent_event order by request_id`;
				await new Goals(db).wake(root, task, 1, "withdraw");
				steps.push(call("agents.cancel", { branch: first.branch }));
				await createWorker(host, root).dispatch(signal);
				expect(await runBranch(host, root, first.branch, 1, signal)).toBe(
					"idle",
				);
				steps.push(
					call("agents.message", {
						cause: second.id,
						kind: "work.declined",
						requestId: "decline",
						gap: "Missing access",
					}),
				);
				expect(await runBranch(host, root, second.branch, 1, signal)).toBe(
					"declined",
				);
				expect(
					(await db`select * from commitment_task where state='cancelled'`)
						.length,
				).toBe(2);
				expect((await db`select * from agent_identity`).length).toBe(2);
				await createWorker(host, root).dispatch(signal);
				expect(
					messages(seen[seen.length - 1]).filter(
						(m: { kind: string }) => m.kind === "work.declined",
					),
				).toHaveLength(1);
			});
		});
		for (const decline of [false, true])
			test(`A45/A46 early answer with open child waits without delivery and resumes fresh, decline=${decline}`, async () => {
				await scenario(
					async ({ db, host, root, peer, task, version }, steps, seen) => {
						await db`update identity_person set notify=true where person_id='owner'`;
						await db`update identity_workspace set notify=true where workspace_id='space'`;
						await db`update identity_goal set notify=true where person_id='owner' and workspace_id='space' and goal_id='goal'`;
						const [{ revision: grantRevision }] =
							await db`select revision from identity_authority where person_id='owner' and workspace_id='space' and goal_id='goal'`;
						await db`update identity_execution set grant_revision=${grantRevision}`;
						const notifyRoot = { ...root, grantRevision };
						const notifyPeer = { ...peer, grantRevision };
						host.targets = [notifyPeer];
						await db`update commitment_task set assignment=jsonb_set(assignment,'{capabilities}',(assignment->'capabilities')||'["notify"]'::jsonb) where id=${task}`;
						await db`update commitment_goal set mandate=jsonb_set(mandate,'{capabilities}',(mandate->'capabilities')||'["notify"]'::jsonb) where goal_id='goal'`;

						const deliveries: string[] = [];
						const start = host.start;
						host.start = (turn) => ({
							...start(turn),
							delivery: {
								maximum: 1,
								async run(text, d) {
									await d.guard();
									deliveries.push(text);
									return {
										actual: 0,
										evidence: JSON.stringify({ delivered: text }),
									};
								},
							},
						});

						const earlyAnswer = "Premature answer before branch result";
						const finalAnswer = decline
							? "Final answer after branch declined"
							: "Final answer after verified branch completion";
						steps.push(
							call("agents.delegate", {
								...draft,
								recipient: notifyPeer.agentId,
								inputs: { report: version },
							}),
							{ kind: "answer", text: earlyAnswer },
						);

						const first = await createWorker(host, notifyRoot).dispatch(
							signal,
							"request",
						);
						expect(first.status).toBe("waiting");
						expect(seen).toHaveLength(2);
						expect(deliveries).toEqual([]);
						const [rootAfterFirst] =
							await db`select state,fence,lease_end,execution from commitment_task where id=${task}`;
						expect(rootAfterFirst).toEqual({
							state: "waiting",
							fence: null,
							lease_end: null,
							execution: null,
						});
						const [goalAfterFirst] =
							await db`select status from commitment_goal where goal_id='goal'`;
						expect(goalAfterFirst.status).toBe("active");
						expect(
							await db`select from commitment_effect where evidence is null`,
						).toHaveLength(0);
						expect(await db`select from delivery_receipt`).toHaveLength(0);
						const [heldAfterFirst] =
							await db`select coalesce(sum(held),0)::int as held from billing_usage`;
						expect(heldAfterFirst.held).toBe(0);
						expect(
							(await createWorker(host, notifyRoot).dispatch(signal)).status,
						).toBe("idle");
						expect(seen).toHaveLength(2);
						expect(deliveries).toEqual([]);

						const [{ id: cause, branch, revision }] =
							await db`select id,branch,revision from agent_event where cause is null`;
						steps.push(
							decline
								? call("agents.message", {
										kind: "work.declined",
										requestId: "done",
										cause,
										gap: "Citation inaccessible",
									})
								: call("agents.message", {
										kind: "work.completed",
										requestId: "done",
										cause,
										resource: "report",
										version,
									}),
						);
						expect(
							await runBranch(host, notifyPeer, branch, revision, signal),
						).toBe(decline ? "declined" : "complete");
						expect(
							await db`select event_id from commitment_event where task=${task} and not processed`,
						).toEqual([{ event_id: `child/${branch}` }]);

						const beforeResume = seen.length;
						steps.push({ kind: "answer", text: finalAnswer });
						const resumed = await createWorker(host, notifyRoot).dispatch(
							signal,
						);
						expect(resumed).toMatchObject({
							status: "complete",
							reason: `child/${branch}`,
						});
						expect(seen).toHaveLength(beforeResume + 1);
						const resumedContext = seen[beforeResume];
						expect(resumedContext.events).toContain(`child/${branch}`);
						expect(messages(resumedContext)).toEqual([
							expect.objectContaining(
								decline
									? {
											kind: "work.declined",
											cause,
											sender: notifyPeer.agentId,
											gap: "Citation inaccessible",
										}
									: {
											kind: "work.completed",
											cause,
											sender: notifyPeer.agentId,
											artifact: "Synthetic citation",
											version,
										},
							),
						]);
						expect(deliveries).toEqual([finalAnswer]);
						expect(deliveries).not.toContain(earlyAnswer);
						expect(
							await db`select from commitment_task where parent is not null`,
						).toHaveLength(1);
						expect(
							await db`select from agent_event where cause is null`,
						).toHaveLength(1);
						expect(
							await db`select from agent_event where finalized`,
						).toHaveLength(1);
						expect(
							await db`select from commitment_event where event_id like 'child/%'`,
						).toHaveLength(1);
						const [goalAfterResume] =
							await db`select status from commitment_goal where goal_id='goal'`;
						expect(goalAfterResume.status).toBe("complete");
						const [rootAfterResume] =
							await db`select state,fence,lease_end,execution from commitment_task where id=${task}`;
						expect(rootAfterResume).toEqual({
							state: "complete",
							fence: null,
							lease_end: null,
							execution: null,
						});
						const afterResume = seen.length;
						expect(
							(await createWorker(host, notifyRoot).dispatch(signal)).status,
						).toBe("idle");
						expect(
							await runBranch(host, notifyPeer, branch, revision, signal),
						).toBe("idle");
						expect(seen).toHaveLength(afterResume);
						expect(deliveries).toEqual([finalAnswer]);
						const [heldAfterResume] =
							await db`select coalesce(sum(held),0)::int as held from billing_usage`;
						expect(heldAfterResume.held).toBe(0);
					},
				);
			});
	},
);
