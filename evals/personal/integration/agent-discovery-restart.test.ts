import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import type { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import { Billing } from "../../../packages/billing";
import { Events, envelope } from "../../../packages/commitments/events";
import { Goals } from "../../../packages/commitments/goals";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { withPickup } from "./discovery-fixture";

for (const trial of [
	"assigned",
	"assigned-during",
	"superseded-ready",
	"expired-ready",
	"gap-ready",
	"rollback",
	"committed",
	"withdraw-before",
	"withdraw-after",
	"lost-proof",
	"quiet-lost-proof",
	"sync-lost-proof",
	"expired",
	"newer",
	"cancelled",
	"unknown-usage",
]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38 no assignment restart / ${trial}`,
		async () =>
			withPickup(true, false, 1, async (db, e, reopen) => {
				await db.file(
					`${import.meta.dir}/../../../apps/worker/migrations/022_discovery.sql`,
				);
				const key = randomBytes(32);
				const [direct] = await db<
					Execution[]
				>`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'local' from identity_authority
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
				const events = new Events(db, () => key);
				await events.book(e, {
					kind: "discovery",
					key: "pickup",
					resource: "holds",
					revision: null,
					cursor: 1,
					expiresAt: new Date(Date.now() + 180000),
					reason: "Keep pickup private.",
				});
				const body = JSON.stringify({ current: "East" });
				const change = {
					id: digest(body),
					resource: "holds",
					version: 2,
					occurredAt: new Date(),
					parent: null,
				};
				const sign = (c: typeof change) =>
					createHmac("sha256", key).update(envelope(e, c)).digest();
				await db`insert into snapshot values(${change.id},${body})`;
				const signal = new AbortController().signal;
				let calls = 0;
				let interrupt = true;
				let time = Date.now();
				function agent(client: SQL) {
					async function snapshotBody(revision: string) {
						if (interrupt) throw Error("After commit");
						const [snapshot] =
							await client`select body from snapshot where revision=${revision}`;
						if (trial === "withdraw-before")
							await client`update identity_source set active=false`;
						return snapshot?.body ?? null;
					}

					return createAgent(
						{
							db: client,
							clock: () => new Date(time),
							key: () => key,
							leaseMs: 5000,
							start() {
								throw Error("Unexpected task");
							},
							discovery: {
								maximum: 1,
								read(revision) {
									if (trial === "sync-lost-proof" && calls > 0)
										throw Error("Unavailable reader");
									return snapshotBody(revision);
								},
								async decide(input) {
									calls++;
									if (
										trial === "superseded-ready" &&
										JSON.parse(input.body).current === "West" &&
										input.revision === digest(input.body)
									)
										return { actual: 1, note: "West" };
									if (input.body !== body || input.revision !== change.id)
										throw Error("Wrong source");
									if (trial === "withdraw-after")
										await client`update identity_source set active=false`;
									if (trial === "expired") time += 200000;
									if (trial.endsWith("lost-proof"))
										await client`delete from snapshot`;
									if (trial === "cancelled")
										await new Billing(client).cancel(e);
									if (trial === "newer") {
										const next = { ...change, id: digest("West"), version: 3 };
										await new Events(client, () => key).ingest(
											e,
											next,
											sign(next),
										);
									}
									return {
										actual: trial === "unknown-usage" ? Number.NaN : 1,
										note: trial === "quiet-lost-proof" ? null : "East",
									};
								},
							},
						},
						direct,
						{
							file: {
								async export() {
									throw Error("Unexpected file");
								},
							},
						},
						e,
					);
				}
				const a = agent(db);
				const {
					wakes: [batch],
				} = await a.receive(change, sign(change));
				expect((await a.dispatch(signal, "request")).status).toBe("idle");
				if (trial === "assigned-during") {
					await db`create function assign() returns trigger language plpgsql as $$ begin
 insert into commitment_goal(person_id,workspace_id,goal_id,mandate,deadline,resource,ceiling)
 select person_id,workspace_id,goal_id,'{}',now()+interval '1 minute','tokens',1 from identity_authority;
 return new; end $$`;
					await db`create trigger assign after insert on worker_discovery for each row execute function assign()`;
					expect((await a.dispatch(signal)).status).toBe("denied");
					expect(await db`select * from worker_discovery`).toHaveLength(0);
					expect((await events.discover(e))?.batch).toBe(batch);
					expect(calls).toBe(0);
					return;
				}
				if (trial === "assigned") {
					await new Goals(db).create(
						direct,
						{
							outcome: "Maintain draft",
							success: "Verified",
							stop: "Withdrawn",
							inputs: {},
							audience: "owner",
							capabilities: ["compute"],
						},
						new Date(Date.now() + 120000),
						"tokens",
						1,
					);
					expect((await a.dispatch(signal)).status).toBe("idle");
					expect((await events.discover(e))?.batch).toBe(batch);
					expect(await db`select * from worker_discovery`).toHaveLength(0);
					expect(calls).toBe(0);
					return;
				}
				if (trial === "rollback") {
					await db`create function interrupt() returns trigger language plpgsql as $$ begin raise exception 'Before commit'; end $$`;
					await db`create trigger interrupt after insert on worker_discovery for each row execute function interrupt()`;
				}
				await expect(a.dispatch(signal)).rejects.toThrow(
					trial === "rollback" ? "Before commit" : "After commit",
				);
				const fresh = await reopen();
				const [row] =
					await fresh`select claimed,state from personal_batch left join worker_discovery on batch=id where id=${batch}`;
				expect(row.claimed).toBe(trial !== "rollback");
				expect(row.state).toBe(trial === "rollback" ? null : "ready");
				expect(await fresh`select * from billing_receipts`).toHaveLength(0);
				if (trial === "rollback")
					await fresh`drop trigger interrupt on worker_discovery`;
				interrupt = false;
				const replacement = agent(fresh);
				expect((await replacement.receive(change, sign(change))).wakes).toEqual(
					[],
				);
				if (trial === "committed")
					await fresh.begin(async (tx) => {
						await tx`select batch from worker_discovery where batch=${batch} for update`;
						expect((await replacement.dispatch(signal)).status).toBe("pending");
						expect(calls).toBe(0);
					});
				if (trial.endsWith("-ready")) {
					if (trial === "expired-ready") time += 200000;
					else {
						const nextBody = JSON.stringify({ current: "West" });
						const next = {
							...change,
							id: digest(nextBody),
							version: trial === "gap-ready" ? 4 : 3,
						};
						await fresh`insert into snapshot values(${next.id},${nextBody})`;
						await replacement.receive(next, sign(next));
						if (trial !== "gap-ready")
							expect((await replacement.dispatch(signal)).status).toBe("noted");
					}
					expect((await replacement.dispatch(signal)).status).toBe("idle");
					const final = await reopen();
					const [stale] =
						await final`select state,note,operation from worker_discovery where batch=${batch}`;
					expect(stale).toEqual({
						state: "obsolete",
						note: null,
						operation: null,
					});
					expect(calls).toBe(trial === "superseded-ready" ? 1 : 0);
					return;
				}
				const success = trial === "rollback" || trial === "committed";
				const pending = [
					"lost-proof",
					"quiet-lost-proof",
					"sync-lost-proof",
					"unknown-usage",
					"withdraw-before",
				].includes(trial);
				expect((await replacement.dispatch(signal)).status).toBe(
					success ? "noted" : pending ? "pending" : "withheld",
				);
				if (
					success ||
					trial === "unknown-usage" ||
					trial.endsWith("lost-proof")
				)
					expect((await agent(fresh).dispatch(signal)).status).toBe(
						success ? "idle" : "pending",
					);
				const final = await reopen();
				const [proof] =
					await final`select w.revision,w.note,w.state,r.state as billing,r.spent from worker_discovery w left join billing_receipts r on r.operation_id=w.operation where w.batch=${batch}`;
				if (trial.endsWith("lost-proof")) expect(proof.state).toBe("pending");
				expect(proof.revision).toBe(change.id);
				expect(proof.note).toBe(success ? "East" : null);
				const before = trial === "withdraw-before";
				expect(calls).toBe(before ? 0 : 1);
				expect(proof.billing).toBe(
					before ? null : trial === "unknown-usage" ? "pending" : "settled",
				);
				expect(Number(proof.spent)).toBe(
					before || trial === "unknown-usage" ? 0 : 1,
				);
				expect(await final`select * from commitment_task`).toHaveLength(0);
				expect(await final`select * from local_effect`).toHaveLength(0);
			}),
		15000,
	);
}
