import { describe, expect, test } from "bun:test";
import { Billing } from "../../packages/billing";
import { Goals } from "../../packages/commitments/goals";
import { withFindings } from "./finding-fixture";
import {
	dispatchFinding,
	type FindingModel,
	subscribeFinding,
} from "./findings";

type Team = Parameters<Parameters<typeof withFindings>[0]>[0];
async function setup({ db, root, task, publish }: Team) {
	const original = await publish("venue", "Juniper at 11:30");
	await subscribeFinding(
		db,
		root,
		task,
		original.revision,
		"report",
		new Date(Date.now() + 120000),
	);
	const change = await publish("venue", "Cedar at 14:15", original);
	async function id(revision: string) {
		const [v] =
			await db`select * from agent_finding_event where revision=${revision}`;
		return v.id as string;
	}
	const event = await id(change.revision);
	const seen: string[] = [];
	const model: FindingModel = {
		maximum: 2,
		async decide({ assertion }) {
			seen.push(assertion);
			return {
				actual: 1,
				decision: { kind: "publish", artifact: `Venue: ${assertion}` },
			};
		},
	};
	const run = (v = event, m = model) => dispatchFinding(db, root, task, v, m);
	async function ledger() {
		const [row] =
			await db`select count(*)::int calls,coalesce(sum(held),0)::int held,coalesce(sum(spent),0)::int spent from billing_usage`;
		return row;
	}
	return { change, event, original, id, seen, model, run, ledger };
}
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"SC3 and SC4 standing findings",
	() => {
		test("invalid guard configuration leaves the event unclaimed and uncharged", async () => {
			await withFindings(async (team) => {
				const { db, root, task } = team;
				const { model, event, seen, run, ledger } = await setup(team);
				await expect(
					dispatchFinding(
						db,
						root,
						task,
						event,
						model,
						60000,
						undefined,
						JSON.parse("null"),
					),
				).rejects.toThrow("Invalid publication guard");
				expect(seen).toHaveLength(0);
				expect({ ...(await ledger()) }).toEqual({
					calls: 0,
					spent: 0,
					held: 0,
				});
				expect(await run()).toBe("published");
				expect(seen).toHaveLength(1);
			});
		});
		test("a late host veto rolls back the report and never repeats settled inference", async () => {
			await withFindings(async (team) => {
				const { db, root, task, version } = team;
				const { model, event, seen, run, ledger } = await setup(team);
				const checks: boolean[] = [];
				await expect(
					dispatchFinding(
						db,
						root,
						task,
						event,
						model,
						60000,
						undefined,
						async (tx, artifact) => {
							const [row] =
								await tx`select version,artifact from commitment_artifact where resource='report' and current`;
							checks.push(row.artifact === artifact);
							return row.version === version;
						},
					),
				).rejects.toThrow("Stale publication");
				expect(checks).toEqual([false, true]);
				expect(await run()).toBe("idle");
				expect(seen).toHaveLength(1);
				const rows =
					await db`select version from commitment_artifact where resource='report'`;
				expect(rows.map((r: { version: string }) => r.version)).toEqual([
					version,
				]);
				expect({ ...(await ledger()) }).toEqual({
					calls: 1,
					spent: 1,
					held: 0,
				});
			});
		});
		test("one correction, two contenders, restart after lost publication acknowledgement", async () => {
			await withFindings(async (team) => {
				const { db, task, publish, version } = team;
				const { event, change, original, id, seen, run, ledger } =
					await setup(team);
				const other = await publish("weather", "Rain");
				expect(await run(await id(other.revision))).toBe("idle");
				expect(await run(await id(original.revision))).toBe("idle");
				expect(await ledger()).toEqual({ calls: 0, held: 0, spent: 0 });
				const [envelope] =
					await db`select * from agent_finding_event where id=${event}`;
				expect(envelope).toMatchObject({
					sender: team.peer.agentId,
					recipient: team.root.agentId,
					kind: "evidence.published",
					schema_version: 1,
					cause: original.revision,
					correlation: original.recordId,
					revision: change.revision,
				});
				expect(JSON.stringify(envelope)).not.toContain("Cedar");
				expect((await Promise.all([run(), run()])).sort()).toEqual([
					"idle",
					"published",
				]);
				// Simulate a lost response by giving a fresh process only the original request.
				const [{ database }] = await db`select current_database() as database`;
				const child = Bun.spawn(
					[
						process.execPath,
						"--no-env-file",
						"-e",
						`
 import {SQL} from "bun";
 import {dispatchFinding} from "./findings.ts";
 const {database,root,task,event}=JSON.parse(await Bun.stdin.text());
 const db=new SQL({database,path:process.env.MIRLA_TEST_SOCKET,username:"synthetic",port:5432});
 try {
 const result=await dispatchFinding(db,root,task,event,{maximum:2,async decide(){throw Error("Duplicate");}});
 if(result!=="idle")throw Error("Unexpected retry");
 } finally {await db.close();}
 `,
					],
					{
						cwd: import.meta.dir,
						env: { MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET },
						stdin: new Blob([
							JSON.stringify({ database, root: team.root, task, event }),
						]),
						stderr: "inherit",
					},
				);
				expect(await child.exited).toBe(0);
				expect(seen).toEqual(["Cedar at 14:15"]);
				expect(await ledger()).toEqual({ calls: 1, held: 0, spent: 1 });
				const rows =
					await db`select a.artifact,a.base,t.outcome,f.capability from agent_finding_turn t join commitment_artifact a using(version) join commitment_effect f using(operation_id) where t.task=${task} and a.current`;
				expect([...rows]).toEqual([
					{
						artifact: "Venue: Cedar at 14:15",
						base: version,
						outcome: "published",
						capability: "compute",
					},
				]);
				expect(await db`select from commitment_artifact`).toHaveLength(2);
			});
		});
		test("coalesce superseded corrections, yield silently and stop at the budget prefix", async () => {
			await withFindings(async (team) => {
				const { db, publish, task } = team;
				const { change, run, id, ledger } = await setup(team);
				const next = await publish("venue", "Maple at 15:30", change);
				await db`update commitment_task set share=1 where id=${task}`;
				expect(await run()).toBe("idle");
				const event = await id(next.revision);
				await expect(run(event)).rejects.toThrow("Share unavailable");
				expect(await ledger()).toEqual({ calls: 0, held: 0, spent: 0 });
				expect(
					await run(event, {
						maximum: 1,
						async decide(input) {
							expect(input.assertion).toBe("Maple at 15:30");
							expect(await ledger()).toEqual({ calls: 1, held: 1, spent: 0 });
							return { actual: 1, decision: { kind: "yield" } };
						},
					}),
				).toBe("yielded");
				expect(await run(event)).toBe("idle");
				const later = await publish("venue", "Pine at 10:00", next);
				await expect(run(await id(later.revision))).rejects.toThrow(
					"Share unavailable",
				);
				expect(await ledger()).toEqual({ calls: 1, held: 0, spent: 1 });
				expect(await db`select from commitment_artifact`).toHaveLength(1);
			});
		});
		for (const cause of [
			"withdrawal",
			"expiry",
			"pause",
			"wrong reader",
			"agent limit",
			"workspace limit",
			"superseded source",
		]) {
			test(`no inference after ${cause}`, async () => {
				await withFindings(async (team) => {
					const { db, task, root, peer } = team;
					const { event, change, model, run, ledger, seen } = await setup(team);
					switch (cause) {
						case "withdrawal":
							expect(await team.withdraw(change.revision)).toBeTrue();
							expect(await run()).toBe("idle");
							break;
						case "expiry":
							await db`update agent_finding_subscription set expires_at=clock_timestamp()`;
							expect(await run()).toBe("idle");
							break;
						case "pause":
							await new Goals(db).steer(root, 1, "pause");
							await expect(run()).rejects.toThrow();
							break;
						case "wrong reader":
							await expect(
								dispatchFinding(db, peer, task, event, model),
							).rejects.toThrow();
							break;
						case "agent limit":
							await new Billing(db).setAgentLimit(
								root.personId,
								root.agentId as string,
								"tokens",
								1,
							);
							await expect(run()).rejects.toThrow();
							break;
						case "workspace limit":
							await new Billing(db).setLimit(
								"workspace",
								root.workspaceId,
								"tokens",
								1,
							);
							await expect(run()).rejects.toThrow();
							break;
						case "superseded source":
							await db`delete from workspace_head where revision_id=(select m.original from memory_record m join memory_disclosure d on d.summary=m.revision where d.grant_id=${change.revision})`;
							expect(await run()).toBe("idle");
							break;
					}
					expect(seen).toEqual([]);
					expect(await ledger()).toEqual({ calls: 0, held: 0, spent: 0 });
					expect(await db`select from agent_finding_turn`).toHaveLength(0);
				});
			});
		}
		test("a later correction reopens the most recent local report", async () => {
			await withFindings(async (team) => {
				const { change, run, id, ledger } = await setup(team);
				expect(await run()).toBe("published");
				const next = await team.publish("venue", "Linden at 14:30", change);
				expect(
					await run(await id(next.revision), {
						maximum: 1,
						async decide(input) {
							expect(input.artifact).toBe("Venue: Cedar at 14:15");
							expect(input.assertion).toBe("Linden at 14:30");
							return { actual: 1, decision: { kind: "yield" } };
						},
					}),
				).toBe("yielded");
				expect(await ledger()).toEqual({ calls: 2, held: 0, spent: 2 });
				expect(await team.db`select from delivery_receipt`).toHaveLength(0);
			});
		});
		test("a correction received during inference runs once after the stale checkpoint", async () => {
			await withFindings(async (team) => {
				const { run, id, change, ledger, seen } = await setup(team);
				let next = "";
				expect(
					await run(undefined, {
						maximum: 1,
						async decide() {
							next = await id(
								(await team.publish("venue", "Maple", change)).revision,
							);
							expect(await run(next)).toBe("idle");
							return {
								actual: 1,
								decision: { kind: "publish", artifact: "obsolete" },
							};
						},
					}),
				).toBe("stale");
				expect(await run(next)).toBe("published");
				expect(await run(next)).toBe("idle");
				expect(seen).toEqual(["Maple"]);
				expect(await ledger()).toEqual({ calls: 2, held: 0, spent: 2 });
				expect(
					await team.db`select from commitment_artifact where artifact='obsolete'`,
				).toHaveLength(0);
			});
		});
		for (const known of [true, false]) {
			test(`a later correction requires settlement of an expired turn (known=${known})`, async () => {
				await withFindings(async (team) => {
					const { db, task } = team;
					const { run, id, event, change, ledger, seen } = await setup(team);
					await db
						.unsafe(`create function fail_turn() returns trigger language plpgsql as $$
begin raise exception 'rollback publication'; end $$;
create trigger abort_turn before update on agent_finding_turn for each row execute function fail_turn();`)
						.simple();
					await expect(
						run(event, {
							maximum: 1,
							async decide() {
								if (!known) throw Error("disconnect");
								return {
									actual: 1,
									decision: { kind: "publish", artifact: "obsolete" },
								};
							},
						}),
					).rejects.toThrow(known ? "rollback publication" : "disconnect");
					await db`drop trigger abort_turn on agent_finding_turn`;
					expect(await db`select from commitment_artifact`).toHaveLength(1);
					const next = await id(
						(await team.publish("venue", "Maple", change)).revision,
					);
					expect(await run(next)).toBe("idle");
					await db`update commitment_task set lease_end=clock_timestamp() where id=${task}`;
					expect(await run(event)).toBe("idle");
					expect(await run(next)).toBe(known ? "published" : "idle");
					expect(await run(next)).toBe("idle");
					expect(seen).toEqual(known ? ["Maple"] : []);
					expect(await ledger()).toEqual(
						known
							? { calls: 2, held: 0, spent: 2 }
							: { calls: 1, held: 1, spent: 0 },
					);
					const [prior] =
						await db`select outcome from agent_finding_turn where event=${event}`;
					expect(prior.outcome).toBe(known ? "stale" : null);
				});
			});
		}
		test("usage without a decision cannot settle or unlock a replacement", async () => {
			await withFindings(async (team) => {
				const { run, change, id, ledger } = await setup(team);
				const incomplete = JSON.parse('{"actual":1}');
				await expect(
					run(undefined, {
						maximum: 2,
						async decide() {
							return incomplete;
						},
					}),
				).rejects.toThrow("Unverified usage");
				const next = await team.publish("venue", "Pine", change);
				await team.db`update commitment_task set lease_end=clock_timestamp() where id=${team.task}`;
				expect(await run(await id(next.revision))).toBe("idle");
				expect(await ledger()).toEqual({ calls: 1, held: 2, spent: 0 });
				expect(await team.db`select from commitment_artifact`).toHaveLength(1);
			});
		});
		test("a later revision is causal even if the publication clock moved backwards", async () => {
			await withFindings(async (team) => {
				const { change, run } = await setup(team);
				await team.db`update memory_disclosure set published_at=published_at-interval '1 hour' where grant_id=${change.revision}`;
				expect(await run()).toBe("published");
			});
		});
		test("fresh subscription after pause retires a settled decision under the fenced mandate", async () => {
			await withFindings(async (team) => {
				const { db, root, task } = team;
				const { change, run, id, ledger } = await setup(team);
				const goals = new Goals(db);
				await expect(
					run(undefined, {
						maximum: 1,
						async decide() {
							await goals.steer(root, 1, "pause");
							return { actual: 1, decision: { kind: "yield" } };
						},
					}),
				).rejects.toThrow();
				await goals.steer(root, 2, {
					outcome: "Check the citation",
					deadline: new Date(Date.now() + 120000),
				});
				await subscribeFinding(
					db,
					root,
					task,
					change.revision,
					"report",
					new Date(Date.now() + 60000),
				);
				expect(await run()).toBe("idle");
				const next = await team.publish("venue", "Maple", change);
				expect(await run(await id(next.revision))).toBe("published");
				expect(await ledger()).toEqual({ calls: 2, spent: 2, held: 0 });
			});
		});
		for (const when of ["before", "during", "control"])
			test(`upstream withdrawal: ${when}`, async () =>
				withFindings(async ({ db, root, task, publish, withdraw }) => {
					const parent = await publish("source", "new schedule");
					const first = await publish("venue", "Juniper");
					await subscribeFinding(
						db,
						root,
						task,
						first.revision,
						"report",
						new Date(Date.now() + 60000),
					);
					const next = await publish("venue", "Cedar", first, parent);
					const [v] =
						await db`select id from agent_finding_event where revision=${next.revision}`;
					if (when === "before")
						expect(await withdraw(parent.revision)).toBeTrue();
					let calls = 0;
					const status = await dispatchFinding(db, root, task, v.id, {
						maximum: 1,
						async decide(input) {
							calls++;
							expect(input.assertion).toBe("Cedar");
							if (when === "during")
								expect(await withdraw(parent.revision)).toBeTrue();
							return {
								actual: 1,
								decision: { kind: "publish", artifact: "Cedar" },
							};
						},
					});
					expect(status).toBe(
						when === "before"
							? "idle"
							: when === "during"
								? "stale"
								: "published",
					);
					expect(calls).toBe(when === "before" ? 0 : 1);
					expect(
						await db`select from commitment_artifact where artifact='Cedar'`,
					).toHaveLength(when === "control" ? 1 : 0);
					expect(
						await db`select from memory_disclosure where grant_id=${next.revision} and current and withdrawn_at is null and dependency=${parent.revision}`,
					).toHaveLength(1);
				}));
		for (const fault of [
			"withdraw",
			"pause",
			"supersede",
			"target",
			"expiry",
			"cancel",
			"disconnect",
			"late",
			"fence",
		]) {
			test(`withhold stale work after ${fault}`, async () => {
				await withFindings(async (team) => {
					const { db, task, publish } = team;
					const { run, change, ledger, event } = await setup(team);
					const result = run(event, {
						maximum: 2,
						async decide() {
							switch (fault) {
								case "withdraw":
									expect(await team.withdraw(change.revision)).toBeTrue();
									break;
								case "pause":
									await new Goals(db).steer(team.root, 1, "pause");
									break;
								case "supersede":
									await publish("venue", "Maple at 15:30", change);
									break;
								case "target":
									await new Goals(db).edit(
										team.root,
										"report",
										team.version,
										"Owner edit",
									);
									break;
								case "expiry":
									await db`update agent_finding_subscription set expires_at=clock_timestamp()`;
									break;
								case "cancel":
									await new Billing(db).cancel(team.root);
									break;
								case "late":
									await db`update commitment_task set lease_end=clock_timestamp() where id=${task}`;
									break;
								case "disconnect":
									await db`update commitment_task set lease_end=clock_timestamp() where id=${task}`;
									throw Error("Unknown");
								case "fence":
									await db`update commitment_task set fence=gen_random_uuid() where id=${task}`;
									break;
							}
							return {
								actual: 1,
								decision: { kind: "publish", artifact: "Stale" },
							};
						},
					});
					if (
						["pause", "cancel", "disconnect", "late", "fence"].includes(fault)
					)
						await expect(result).rejects.toThrow();
					else expect(await result).toBe("stale");
					if (fault === "disconnect")
						expect(
							await new Goals(db).claim(team.root, task, 1, 60000),
						).toBeNull();
					if (fault === "pause") await expect(run()).rejects.toThrow();
					else expect(await run()).toBe("idle");
					expect(await ledger()).toEqual(
						fault === "disconnect"
							? { calls: 1, held: 2, spent: 0 }
							: { calls: 1, held: 0, spent: 1 },
					);
					expect(
						await db`select from commitment_artifact where artifact='Stale'`,
					).toHaveLength(0);
				});
			});
		}
	},
);
