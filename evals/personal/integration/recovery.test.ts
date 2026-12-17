import { expect, test } from "bun:test";
import { scripted, wait } from "../../../apps/worker/handoff";
import { Goals } from "../../../packages/commitments/goals";
import {
	bindReply,
	connect,
	lockRecovery,
	reconcileDialogue,
	withDialogue,
} from "./dialogue";
import { prompts } from "./dialogue-grade";

for (const mode of [
	"resume",
	"zero",
	"yield",
	"revoke",
	"unknown",
	"twice",
	"withdraw",
])
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`expired model call requires a matching receipt before resuming once (${mode})`,
		async () => {
			await withDialogue(async (s) => {
				const { db } = s;
				const [{ database }] = await db`select current_database() as database`;
				await db`create table synthetic_model(id text primary key,receipt jsonb not null)`;
				const first = await connect(
					s,
					scripted(() => ({
						kind: "answer",
						text: "Room Juniper, 14:30 UTC.",
					})),
				)(1, prompts[0]);
				async function interrupt(scenario: string, code: number) {
					const child = Bun.spawn(
						[
							process.execPath,
							"--no-env-file",
							`${import.meta.dir}/interrupt.ts`,
							database,
							s.session,
							scenario,
						],
						{
							env: { MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET },
							stdin: "ignore",
							stdout: "ignore",
							stderr: "inherit",
						},
					);
					const timeout = setTimeout(() => child.kill(), 7000);
					try {
						expect(await child.exited).toBe(code);
					} finally {
						clearTimeout(timeout);
						if (child.exitCode === null) child.kill();
					}
				}
				if (mode === "resume") {
					await interrupt("unkown", 64);
					expect(await db`select * from synthetic_model`).toHaveLength(0);
				}
				const twice = mode === "twice" || mode === "withdraw";
				await interrupt(twice ? "resume" : mode, 86);
				const read = async (id: string) =>
					(await db`select receipt from synthetic_model where id=${id}`)[0]
						?.receipt ?? null;
				const state = async () =>
					(
						await db`select sum(held)::int as held,sum(spent)::int as spent,(select count(*)::int from delivery_receipt) as deliveries,count(*) filter(where state='started')::int as started from billing_usage`
					)[0];
				const before = await state();
				expect(before).toEqual({
					held: 1,
					spent: 1,
					deliveries: 1,
					started: 1,
				});
				if (mode === "zero") {
					// Pin the live-lease check independently of process startup or CI scheduling.
					const [lease] =
						await db`select id,lease_end::text as expiry from commitment_task where fence is not null`;
					await db`update commitment_task set lease_end=clock_timestamp()+interval '1 minute' where id=${lease.id}`;
					let reads = 0;
					expect(
						await reconcileDialogue(s, 2, async (id) => {
							reads++;
							return read(id);
						}),
					).toEqual({ status: "pending" });
					expect(reads).toBe(0);
					expect(await state()).toEqual(before);
					await db`update commitment_task set lease_end=${lease.expiry}::timestamptz where id=${lease.id}`;
				}
				await db`select pg_sleep(greatest(0,extract(epoch from lease_end-clock_timestamp()))+0.01) from commitment_task where fence is not null`;
				let unexpected = 0;
				const send = connect(
					s,
					scripted(() => {
						unexpected++;
						throw Error("Unexpected inference");
					}),
				);
				const expectBlocked = async () => {
					for (const k of [2, 3, 1])
						await expect(send(k, prompts[k - 1])).rejects.toThrow();
					expect(unexpected).toBe(0);
					expect(await state()).toEqual(before);
				};
				await expectBlocked();
				if (mode === "unknown") {
					const [held] =
						await db`select operation_id from billing_usage where state='started'`;
					const lookups: string[] = [];
					for (let attempt = 0; attempt < 2; attempt++) {
						expect(
							await reconcileDialogue(s, 2, async (id) => {
								lookups.push(id);
								return read(id);
							}),
						).toEqual({ status: "pending" });
						await expectBlocked();
					}
					expect(lookups).toEqual([held.operation_id, held.operation_id]);
					return;
				}
				let checkExpired: (() => Promise<void>) | undefined;
				if (twice) {
					await interrupt("replacement", 87);
					const [row] =
						await db`select recovering,status from dialogue where session=${s.session} and turn=2`;
					expect(row).toEqual({ recovering: true, status: null });
					const tasks =
						await db`select t.id,t.lease_end::text as expiry,t.fence,t.goal,t.execution,t.revision,x.goal_id,x.grant_revision,d.previous_fence
from commitment_task t join identity_execution x on x.execution_id=t.execution join dialogue d on d.execution=t.execution
where d.session=${s.session} and d.turn=2 and t.parent is null and t.fence is not null`;
					expect(tasks).toHaveLength(1);
					const [task] = tasks;
					expect(task.fence).not.toBe(task.previous_fence);
					const execution = {
						...s.owner,
						executionId: task.execution,
						goalId: task.goal_id,
						grantRevision: task.grant_revision,
					};
					const lease = {
						task: task.id,
						revision: task.revision,
						fence: task.fence,
					};
					checkExpired = async () => {
						await expect(
							new Goals(db).available(execution, lease),
						).rejects.toThrow("Stale lease");
					};
					await db`update commitment_task set lease_end=clock_timestamp()+interval '1 minute' where id=${task.id}`;
					if (mode === "twice") {
						const probe = () =>
							db.begin(async (tx) => {
								await tx`set local lock_timeout='1s'`;
								return bindReply(tx, execution, lease);
							});
						for (const target of ["task", "policy"]) {
							await db.begin(async (tx) => {
								const rows =
									target === "task"
										? await tx`select id from commitment_task where id=${task.id} for update`
										: await tx`select goal from delivery_policy where goal=${task.goal} for update`;
								expect(rows).toHaveLength(1);
								expect(await probe()).toBe(false);
							});
						}
						await db.begin(async (tx) => {
							expect(
								await bindReply(tx, execution, {
									...lease,
									fence: task.previous_fence,
								}),
							).toBe(false);
						});
						// Keep recovery inspection open while the current owner binds.
						await db.begin(async (tx) => {
							const locks = await lockRecovery(tx, s, 2);
							expect(await probe()).toBe(true);
							expect(locks).toHaveLength(0);
						});
						await db`update delivery_policy set reply_execution=null,reply_fence=null where goal=${task.goal}`;
					}
					let reads = 0;
					expect(
						await reconcileDialogue(s, 2, async (id) => {
							reads++;
							return read(id);
						}),
					).toEqual({ status: "pending" });
					expect(reads).toBe(0);
					await db`update commitment_task set lease_end=${task.expiry}::timestamptz where id=${task.id}`;
					await db`select pg_sleep(greatest(0,extract(epoch from lease_end-clock_timestamp()))+0.01) from commitment_task where id=${task.id}`;
					await expectBlocked();
					await checkExpired();
					expect(await db.begin((tx) => bindReply(tx, execution, lease))).toBe(
						false,
					);
					const noLookup = async () => {
						expect(
							await reconcileDialogue(s, 2, async (id) => {
								reads++;
								return read(id);
							}),
						).toEqual({ status: "pending" });
						expect(reads).toBe(0);
						await expectBlocked();
					};
					// Reservation alone is insufficient. A replacement must have claimed the task.
					await db`update dialogue set previous_fence=${task.fence} where session=${s.session} and turn=2`;
					await noLookup();
					await db`update dialogue set previous_fence=${task.previous_fence} where session=${s.session} and turn=2`;
					if (mode === "twice") {
						// A different connection still owns an uncommitted reply bind.
						await db.begin(async (tx) => {
							await tx`update delivery_policy set reply_execution=${task.execution},reply_fence=${task.fence} where goal=${task.goal}`;
							const result = await reconcileDialogue(s, 2, async () => {
								reads++;
								return null;
							});
							expect(result).toEqual({ status: "pending" });
							expect(reads).toBe(0);
							await tx`update delivery_policy set reply_execution=null,reply_fence=null where goal=${task.goal}`;
						});
						// Start the competing bind after inspection, before reservation.
						const witness: boolean[] = [];
						const writer = await db.reserve();
						try {
							await writer`begin`;
							const result = await reconcileDialogue(s, 2, async (id) => {
								const bound =
									await writer`update delivery_policy set reply_execution=${task.execution},reply_fence=${task.fence} where goal=${task.goal} returning goal`;
								const proof = await read(id);
								witness.push(bound.length === 1 && proof?.operation === id);
								return proof;
							});
							expect(result).toEqual({ status: "pending" });
							expect(witness).toEqual([true]);
						} finally {
							await writer`rollback`;
							writer.release();
						}
						await expectBlocked();
						const saved = await db.begin(async (tx) => {
							const pending =
								await tx`insert into delivery_result(goal,goal_revision,fence,grant_revision,policy,evidence,artifact,judgment)
 select goal,1,${task.fence},${task.grant_revision},revision,evidence,'Uncertain output','{}'::jsonb from delivery_policy where goal=${task.goal} returning id`;
							expect(pending).toHaveLength(1);
							await noLookup();
							return pending[0];
						});
						await noLookup();
						await db`delete from delivery_result where id=${saved.id}`;
						const receipt = await db.begin(async (tx) => {
							const pending =
								await tx`insert into delivery_receipt(operation_id,goal,outcome)
 select operation_id,${task.goal},'abandoned' from commitment_effect where task=${task.id} returning operation_id`;
							expect(pending).toHaveLength(1);
							await noLookup();
							return pending[0];
						});
						expect(
							await reconcileDialogue(s, 2, async () => {
								reads++;
								return null;
							}),
						).toEqual({ status: "pending" });
						expect(reads).toBe(0);
						await db`delete from delivery_receipt where operation_id=${receipt.operation_id}`;
						const [original] =
							await db`update commitment_task set checkpoint=checkpoint || '{"extra":true}'::jsonb where id=${task.id} returning checkpoint-'extra' as checkpoint`;
						expect(await reconcileDialogue(s, 2, read)).toEqual({
							status: "pending",
						});
						await db`update commitment_task set checkpoint=${original.checkpoint} where id=${task.id}`;
						await expectBlocked();
					}
					// A bound reply may already be in flight. Never resume it here.
					await db`update delivery_policy set reply_execution=${task.execution},reply_fence=${task.fence} where goal=${task.goal}`;
					await noLookup();
					await db`update delivery_policy set reply_execution=null,reply_fence=null where goal=${task.goal}`;
					for (const change of [
						{ actual: 0 },
						{ decision: { kind: "answer", text: "Room Juniper, 14:30 UTC." } },
					]) {
						expect(
							await reconcileDialogue(s, 2, async (id) => {
								reads++;
								return { ...(await read(id)), ...change };
							}),
						).toEqual({ status: "pending" });
						await expectBlocked();
					}
					expect(reads).toBe(2);
				}
				if (mode === "revoke" || mode === "withdraw") {
					await expect(
						reconcileDialogue(s, 2, async (id) => {
							const proof = await read(id);
							await db`update identity_link set revoked_at=clock_timestamp() where link_id=${s.link}`;
							return proof;
						}),
					).rejects.toThrow("Dialogue no longer available");
					expect(await state()).toEqual(before);
					return;
				}
				if (mode === "resume") {
					// The adapter returns the original receipt, but stored history changes during lookup.
					const [prior] =
						await db`select id,artifact from delivery_result where id=(select result from delivery_receipt where operation_id=${first.operation})`;
					const changed = await reconcileDialogue(s, 2, async (id) => {
						const proof = await read(id);
						await db`update delivery_result set artifact='Changed while reading' where id=${prior.id}`;
						return proof;
					});
					expect(changed).toEqual({ status: "pending" });
					expect(
						(
							await db`select recovering from dialogue where session=${s.session} and turn=2`
						)[0].recovering,
					).toBe(false);
					expect(await state()).toEqual(before);
					await db`update delivery_result set artifact=${prior.artifact} where id=${prior.id}`;
					const [task] =
						await db`select id,checkpoint from commitment_task where fence is not null`;
					const original = task.checkpoint;
					// PostgreSQL ->> would stringify a nested object just like the valid text.
					const nested = {
						...original,
						progress: JSON.parse(original.progress),
					};
					await db`update commitment_task set checkpoint=${nested} where id=${task.id}`;
					let reads = 0;
					expect(
						await reconcileDialogue(s, 2, async (id) => {
							reads++;
							return read(id);
						}),
					).toEqual({ status: "pending" });
					expect(reads).toBe(0);
					expect(
						(
							await db`select recovering from dialogue where session=${s.session} and turn=2`
						)[0].recovering,
					).toBe(false);
					expect(await state()).toEqual(before);
					for (const profile of [undefined, null, " ", "", 42]) {
						const progress = JSON.stringify({
							...JSON.parse(original.progress),
							profile,
						});
						await db`update commitment_task set checkpoint=${{ ...original, progress }} where id=${task.id}`;
						expect(
							await reconcileDialogue(s, 2, async (id) => ({
								...(await read(id)),
								profile,
							})),
						).toEqual({ status: "pending" });
						expect(
							(
								await db`select recovering from dialogue where session=${s.session} and turn=2`
							)[0].recovering,
						).toBe(false);
						expect(await state()).toEqual(before);
					}
					await db`update commitment_task set checkpoint=${original} where id=${task.id}`;
				}
				for (const lookup of [
					async () => {
						throw Error("Lookup unavailable");
					},
					async (id: string) => ({
						...(await read(id)),
						decision: { kind: "yield", question: " " },
					}),
					async (id: string) => ({
						...(await read(id)),
						decision: Object.assign([], {
							kind: "yield",
							question: "Await evidence",
						}),
					}),
					...[" ", "a\0b", "\ud800"].map((text) => async (id: string) => ({
						...(await read(id)),
						decision: { kind: "answer", text },
					})),
					async (id: string) => ({
						...(await read(id)),
						decision: {
							kind: "answer",
							text: "Room Willow, 14:30 UTC.",
							extra: true,
						},
					}),
					async (id: string) => ({ ...(await read(id)), profile: "different" }),
					async (id: string) => {
						const proof = await read(id);
						proof.history[1].text = "Stale assistant history";
						return proof;
					},
					async () => null,
					async (id: string) => ({
						...(await read(id)),
						operation: first.operation,
					}),
					...[2, -1, 0.5].map((actual) => async (id: string) => ({
						...(await read(id)),
						actual,
					})),
				]) {
					expect(await reconcileDialogue(s, 2, lookup)).toEqual({
						status: "pending",
					});
					expect(await state()).toEqual(before);
				}
				// Both contenders must inspect the pending turn before either can claim it.
				let arrivals = 0;
				let release!: () => void;
				const ready = new Promise<void>((resolve) => {
					release = resolve;
				});
				const concurrentRead = async (id: string) => {
					if (++arrivals === 2) release();
					await ready;
					return read(id);
				};
				// A third lookup starts first but returns only after the winner settles.
				let results: Awaited<ReturnType<typeof reconcileDialogue>>[] = [];
				let lateProof: unknown;
				const late = await reconcileDialogue(s, 2, async (id) => {
					results = await Promise.all([
						reconcileDialogue(s, 2, concurrentRead),
						reconcileDialogue(s, 2, concurrentRead),
					]);
					if (mode === "zero") return null;
					if (mode === "yield")
						throw Error("Adapter unavailable after settlement");
					const proof = await read(id);
					lateProof = proof;
					return proof;
				});
				expect(late).toEqual({ status: "settled" });
				expect(results.filter((r) => r.status === "reconciled")).toHaveLength(
					1,
				);
				expect(arrivals).toBe(2);
				await checkExpired?.();
				const recovered = results.find((r) => r.status === "reconciled");
				if (!recovered) throw Error("Missing reconciliation");
				expect(recovered.result.events).toEqual([
					"history.opened",
					"model.reconciled",
					"worker.returned",
					"ledger.checked",
					mode === "yield" ? "silence.checked" : "delivery.opened",
				]);
				expect(recovered.result.grade).toBe(
					mode === "yield" ? "pending" : "passed",
				);
				const charges =
					await db`select b.operation_id,b.spent::int as spent,b.held::int as held,b.state from billing_usage b join synthetic_model m on b.operation_id=m.id`;
				expect(charges).toHaveLength(1);
				if (mode === "resume")
					expect(lateProof).toEqual({
						operation: charges[0].operation_id,
						profile: "synthetic",
						actual: 1,
						history: [
							{ role: "user", text: prompts[0] },
							{ role: "assistant", text: first.text },
							{ role: "user", text: prompts[1] },
						],
						decision: { kind: "answer", text: "Room Willow, 14:30 UTC." },
					});
				const actual = mode === "zero" ? 0 : 1;
				expect(charges[0]).toMatchObject({
					spent: actual,
					held: 0,
					state: "settled",
				});
				expect(await reconcileDialogue(s, 2, read)).toEqual({
					status: "settled",
				});
				const replay = await send(2, prompts[1]);
				expect(replay.operation).toBe(recovered.result.operation);
				expect(unexpected).toBe(0);
				expect(replay.text).toBe(
					mode === "yield" ? null : "Room Willow, 14:30 UTC.",
				);
				expect(await state()).toEqual({
					held: 0,
					spent: 1 + actual,
					deliveries: mode === "yield" ? 1 : 2,
					started: 0,
				});
				if (mode === "yield") return;
				const quiet = await connect(
					s,
					scripted(() => wait),
				)(3, prompts[2]);
				expect(quiet.grade).toBe("passed");
				expect(await state()).toEqual({
					held: 0,
					spent: 2 + actual,
					deliveries: 2,
					started: 0,
				});
			});
		},
		15000,
	);
