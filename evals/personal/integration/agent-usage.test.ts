import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import type { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import type { DiscoveryUsage } from "../../../apps/worker/discovery-usage";
import { Billing } from "../../../packages/billing";
import { Events, envelope } from "../../../packages/commitments/events";
import type { Execution } from "../../../packages/identity";
import { digest } from "../../../packages/sandbox";
import { withPickup } from "./discovery-fixture";

for (const mode of [
	"exact",
	"revoked",
	"cancelled",
	"successor",
	"in-flight",
	"rollback",
	"zero",
]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38/A31 explicit discovery usage / ${mode}`,
		async () =>
			withPickup(true, false, 2, async (db, source, reopen) => {
				await db.file(
					`${import.meta.dir}/../../../apps/worker/migrations/022_discovery.sql`,
				);
				await new Billing(db).setLimit(
					"workspace",
					source.workspaceId,
					"tokens",
					2,
				);
				const [direct] = await db<
					Execution[]
				>`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select person_id,workspace_id,goal_id,revision,'local' from identity_authority
 returning execution_id as "executionId",person_id as "personId",workspace_id as "workspaceId",goal_id as "goalId",grant_revision as "grantRevision",source_id as "sourceId"`;
				const key = randomBytes(32);
				const signal = new AbortController().signal;
				const events = new Events(db, () => key);
				await events.book(source, {
					kind: "discovery",
					key: "pickup",
					resource: "holds",
					revision: null,
					cursor: 1,
					expiresAt: new Date(Date.now() + 180000),
					reason: "Keep pickup private.",
				});
				async function send(version: number, body: string) {
					const change = {
						id: digest(body),
						resource: "holds",
						version,
						occurredAt: new Date(),
						parent: null,
					};
					await db`insert into snapshot values(${change.id},${body})`;
					return events.ingest(
						source,
						change,
						createHmac("sha256", key).update(envelope(source, change)).digest(),
					);
				}
				const {
					wakes: [batch],
				} = await send(2, "East");
				const id = `discovery/${batch}`;
				const actual = mode === "zero" ? 0 : 1;
				const calls: string[] = [];
				let saved: DiscoveryUsage | undefined;
				let proof: DiscoveryUsage | null = null;
				let unavailable = false;
				let lookups = 0,
					reads = 0;
				const host = (
					client: SQL,
					maximum = 1,
					enabled = true,
					bound = source,
				) =>
					createAgent(
						{
							db: client,
							clock: () => new Date(),
							key: () => key,
							leaseMs: 5000,
							start() {
								throw Error("Unexpected assigned task");
							},
							discovery: {
								maximum,
								lookupUsage: enabled
									? async () => {
											lookups++;
											if (unavailable) throw Error("Lookup unavailable");
											return proof;
										}
									: undefined,
								async read(revision) {
									reads++;
									return (
										(
											await client`select body from snapshot where revision=${revision}`
										)[0]?.body ?? null
									);
								},
								async decide(input, _signal, request) {
									calls.push(input.body);
									if (input.body === "West")
										return { actual: 1, note: "Private West" };
									saved = { ...request, actual };
									if (mode === "in-flight") {
										proof = saved;
										await host(client).reconcileDiscovery(id);
										return { actual, note: "Must not publish" };
									}
									throw Error("Response lost");
								},
							},
						},
						direct,
						{
							file: {
								async export() {
									throw Error("Unexpected read");
								},
							},
						},
						bound,
					);
				expect((await host(db, 2).dispatch(signal)).status).toBe("pending");
				expect(calls).toEqual(["East"]);
				if (!saved) throw Error("Missing private request");
				const expected = {
					operationId: id,
					batch,
					revision: digest("East"),
					version: 2,
					resource: "tokens" as const,
					maximum: 2,
					actual,
					scope: {
						personId: source.personId,
						workspaceId: source.workspaceId,
						goalId: source.goalId,
						grantRevision: source.grantRevision,
						sourceId: source.sourceId,
					},
				};
				expect(saved).toEqual(expected);
				if (mode === "successor") await send(3, "West");
				if (mode === "revoked")
					await db`update identity_source set active=false`;
				if (mode === "cancelled") await new Billing(db).cancel(source);
				const fresh = await reopen();
				const agent = host(fresh);
				if (mode === "successor")
					expect((await agent.dispatch(signal)).status).toBe("budget");
				const priorReads = reads;
				expect(await host(fresh, 1, false).reconcileDiscovery(id)).toBe(
					"disabled",
				);
				expect(
					await agent.reconcileDiscovery(`discovery/${crypto.randomUUID()}`),
				).toBe("pending");
				if (mode !== "in-flight") {
					expect(lookups).toBe(0);
					expect(await agent.reconcileDiscovery(id)).toBe("pending");
					if (mode === "exact") {
						const prior = lookups;
						expect(
							await host(fresh, 1, true, {
								...source,
								sourceId: "another",
							}).reconcileDiscovery(id),
						).toBe("pending");
						expect(lookups).toBe(prior);
						unavailable = true;
						expect(await agent.reconcileDiscovery(id)).toBe("pending");
						unavailable = false;
						for (const edit of [
							{ actual: -1 },
							{ actual: 3 },
							{ actual: 0.5 },
							{ actual: Number.NaN },
							{ maximum: 1 },
							{ resource: "other" as "tokens" },
							{ batch: crypto.randomUUID() },
							{ operationId: `${id}-other` },
							{ version: 3 },
							{ revision: digest("West") },
							...[
								"personId",
								"workspaceId",
								"sourceId",
								"goalId",
								"grantRevision",
								"agentId",
								"agentRevision",
							].map((key) => ({
								scope: { ...expected.scope, [key]: "other" },
							})),
						]) {
							proof = { ...expected, ...edit };
							expect(await agent.reconcileDiscovery(id)).toBe("pending");
						}
					}
					const [held] =
						await fresh`select state,held::int,spent,invalid from billing_usage where operation_id=${id}`;
					expect(held).toEqual({
						state: "pending",
						held: 2,
						spent: null,
						invalid: false,
					});
				}
				proof = expected;
				if (mode === "rollback") {
					await fresh`create function interrupt() returns trigger language plpgsql as $$ begin raise exception 'Lost commit'; end $$`;
					await fresh`create trigger interrupt after update on worker_discovery for each row execute function interrupt()`;
					await expect(agent.reconcileDiscovery(id)).rejects.toThrow(
						"Lost commit",
					);
					expect(
						(await fresh`select held::int from billing_usage`)[0].held,
					).toBe(2);
					await fresh`drop trigger interrupt on worker_discovery`;
				}
				expect(
					await Promise.all(
						Array.from({ length: 5 }, () => host(fresh).reconcileDiscovery(id)),
					),
				).toEqual(Array(5).fill("settled"));
				expect(reads).toBe(priorReads);
				const count = lookups;
				expect(await agent.reconcileDiscovery(id)).toBe("settled");
				expect(lookups).toBe(count);
				if (mode === "successor")
					expect((await agent.dispatch(signal)).status).toBe("noted");
				const final = await reopen();
				if (!["revoked", "cancelled"].includes(mode))
					expect((await host(final).dispatch(signal)).status).toBe("pending");
				expect(lookups).toBe(count);
				expect(calls).toEqual(
					mode === "successor" ? ["East", "West"] : ["East"],
				);
				const rows =
					await final`select w.operation,w.revision,w.state,w.note,r.state as charge,r.spent::int,r.held::int,r.invalid
 from worker_discovery w join billing_usage r on w.operation=r.operation_id order by w.version`;
				expect(rows[0]).toEqual({
					operation: id,
					revision: digest("East"),
					state: "pending",
					note: null,
					charge: "settled",
					spent: actual,
					held: 0,
					invalid: false,
				});
				if (mode === "successor")
					expect(rows[1]).toMatchObject({
						state: "done",
						note: "Private West",
						spent: 1,
						held: 0,
					});
				const account = await new Billing(final).inspect(source);
				expect(account.receipts).toHaveLength(calls.length);
				for (const kind of ["workspace", "person"])
					expect(
						account.balances.find(
							(b) => b.resource === "tokens" && b.kind === kind,
						),
					).toMatchObject({ spent: actual + calls.length - 1, reserved: 0 });
				expect(await final`select * from local_effect`).toHaveLength(0);
			}),
		20000,
	);
}
