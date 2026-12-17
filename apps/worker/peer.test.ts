import { describe, expect, test } from "bun:test";
import { type FindingFixture, withFindings } from "./finding-fixture";
import {
	dispatchFinding,
	type FindingModel,
	type PeerRoute,
	subscribeFinding,
} from "./findings";

async function setup({ db, root, peer, task, publish }: FindingFixture) {
	const initial = await publish("venue", "Juniper");
	await subscribeFinding(
		db,
		root,
		task,
		initial.revision,
		"report",
		new Date(Date.now() + 120000),
	);
	const change = await publish("venue", "Cedar", initial);
	const constraint = await publish("entrance", "East gate only");
	const [{ id }] =
		await db`select id from agent_finding_event where revision=${change.revision}`;
	const questions: Parameters<PeerRoute["respond"]>[0][] = [];
	const route: PeerRoute = {
		peer,
		revision: constraint.revision,
		deadline: new Date(Date.now() + 60000),
		async respond(q) {
			questions.push(q);
			return "answer";
		},
	};
	const run = (model: FindingModel, enabled = true) =>
		dispatchFinding(
			db,
			root,
			task,
			id,
			model,
			60000,
			enabled ? route : undefined,
		);
	return { constraint, id, questions, route, run };
}
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("SC5 scoped questions", () => {
	test("process loss after confirmation keeps one unanswered decision and one hold", async () => {
		await withFindings(
			async (team) => {
				const { db, root, peer, task, version } = team;
				const { constraint, id, run, questions } = await setup(team);
				const [{ database }] = await db`select current_database() as database`;
				const child = Bun.spawn(
					[
						process.execPath,
						"--no-env-file",
						"-e",
						`
 import {SQL} from "bun";
 import {dispatchFinding} from "./findings.ts";
 const {database,root,peer,task,id,revision}=JSON.parse(await Bun.stdin.text());
 const db=new SQL({database,path:process.env.MIRLA_TEST_SOCKET,username:"synthetic",port:5432});
 await dispatchFinding(db,root,task,id,{maximum:2,async decide(_,__,ask){
 if((await ask())?.revision===revision) process.exit(87);
 throw Error("Missing confirmation");
 }},60000,{peer,revision,deadline:new Date(Date.now()+60000),async respond(){return "answer"}});
 `,
					],
					{
						cwd: import.meta.dir,
						env: { MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET },
						stdin: new Blob([
							JSON.stringify({
								database,
								root,
								peer,
								task,
								id,
								revision: constraint.revision,
							}),
						]),
						stderr: "inherit",
					},
				);
				expect(await child.exited).toBe(87);
				await db`update commitment_task set lease_end=clock_timestamp() where id=${task}`;
				expect(
					await run({
						maximum: 2,
						async decide() {
							throw Error("Repeated decision");
						},
					}),
				).toBe("idle");
				expect(questions).toHaveLength(0);
				expect(
					await db`select from agent_peer_question q join agent_finding_turn t using(operation_id,task) join billing_usage u using(operation_id)
 where q.cause=${id} and q.result='answer' and t.outcome is null and u.held=2 and u.state='started'`,
				).toHaveLength(1);
				expect(
					await db`select from commitment_artifact where base=${version}`,
				).toHaveLength(0);
				expect(await db`select from delivery_receipt`).toHaveLength(0);
			},
			{ questions: true },
		);
	});
	for (const mode of ["ask", "disabled", "no route", "skip"]) {
		test(mode, async () => {
			await withFindings(
				async (team) => {
					const { db, task, version, root, peer } = team;
					const { constraint, id, questions, run } = await setup(team);
					const grants =
						await db`select grant_id from memory_disclosure order by grant_id`;
					let decisions = 0;
					let retained: Parameters<FindingModel["decide"]>[2];
					const model: FindingModel = {
						maximum: 2,
						async decide(input, _operation, ask) {
							decisions++;
							expect(!!ask).toBe(mode === "ask" || mode === "skip");
							let artifact = input.assertion;
							if (mode === "ask" && ask) {
								retained = ask;
								const [answer, duplicate] = await Promise.all([ask(), ask()]);
								expect(duplicate).toBeNull();
								expect(answer).toEqual({
									subject: "entrance",
									assertion: "East gate only",
									revision: constraint.revision,
								});
								artifact += ` via ${answer?.assertion}`;
							}
							return { actual: 1, decision: { kind: "publish", artifact } };
						},
					};
					expect(await run(model, mode !== "no route")).toBe("published");
					expect(await run(model, mode !== "no route")).toBe("idle");
					expect(decisions).toBe(1);
					expect(questions.length).toBe(mode === "ask" ? 1 : 0);
					if (mode === "ask") {
						const [{ database }] =
							await db`select current_database() as database`;
						const child = Bun.spawn(
							[
								process.execPath,
								"--no-env-file",
								"-e",
								`
import {SQL} from "bun";
import {dispatchFinding} from "./findings.ts";
const {database,root,task,id}=JSON.parse(await Bun.stdin.text());
const db=new SQL({database,path:process.env.MIRLA_TEST_SOCKET,username:"synthetic",port:5432});
try {
const result=await dispatchFinding(db,root,task,id,{maximum:2,async decide(){throw Error("Duplicate");}});
if(result!=="idle") throw Error("Retry dispatched");
} finally {await db.close();}
`,
							],
							{
								cwd: import.meta.dir,
								env: { MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET },
								stdin: new Blob([JSON.stringify({ database, root, task, id })]),
								stderr: "inherit",
							},
						);
						expect(await child.exited).toBe(0);
						expect(await retained?.()).toBeNull();
						const [row] =
							await db`select q.* from agent_peer_question q join agent_finding_turn t using(task,operation_id) where q.task=${task} and t.event=q.cause`;
						expect(questions).toEqual([
							{ id: row.id, revision: constraint.revision, cause: id },
						]);
						expect(row).toMatchObject({
							requester: root.agentId,
							responder: peer.agentId,
							result: "answer",
							purpose: "confirm_dependency",
						});
					}
					const [head] =
						await db`select artifact from commitment_artifact where base=${version} and current`;
					expect(head.artifact).toBe(
						mode === "ask" ? "Cedar via East gate only" : "Cedar",
					);
					expect(
						await db`select grant_id from memory_disclosure order by grant_id`,
					).toEqual(grants);
					expect(
						await db`select from billing_usage where held=0 and spent=1`,
					).toHaveLength(1);
					expect(await db`select from billing_usage`).toHaveLength(1);
					expect(await db`select from agent_event`).toHaveLength(0);
					expect(await db`select from delivery_receipt`).toHaveLength(0);
				},
				{ questions: mode !== "disabled" },
			);
		});
	}
	for (const mode of [
		"expired",
		"superseded",
		"contradiction",
		"unavailable",
	]) {
		test(mode, async () => {
			await withFindings(
				async (team) => {
					const { db, publish, version } = team;
					const { constraint, route, run } = await setup(team);
					if (mode === "expired")
						route.respond = async (q) => {
							await db`update agent_peer_question set deadline=clock_timestamp() where id=${q.id}`;
							return "answer";
						};
					if (mode === "unavailable")
						route.respond = async () => {
							throw Error("offline");
						};
					expect(
						await run({
							maximum: 2,
							async decide(_, __, ask) {
								const answer = await ask?.();
								if (mode === "expired" || mode === "unavailable")
									expect(answer).toBeNull();
								else {
									expect(answer?.assertion).toBe("East gate only");
									await publish(
										"entrance",
										"West gate only",
										mode === "superseded" ? constraint : undefined,
									);
								}
								return {
									actual: 1,
									decision: { kind: "publish", artifact: "stale" },
								};
							},
						}),
					).toBe("stale");
					expect(
						await db`select from commitment_artifact where base=${version}`,
					).toHaveLength(0);
					expect(await db`select from delivery_receipt`).toHaveLength(0);
				},
				{ questions: true },
			);
		});
	}
});
