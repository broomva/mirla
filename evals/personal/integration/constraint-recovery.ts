import assert from "node:assert/strict";
import { createWorker, type Host } from "../../../apps/worker";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { Goals, type Lease } from "../../../packages/commitments/goals";
import { createContext } from "../../../packages/context";
import type {
	Context,
	Decision,
	Dispatch,
	EveTool,
} from "../../../packages/runtime";
import { gradeCorrection, inspectCorrection } from "./constraint-proof";

type Planner = (input: {
	outcome: string;
	failure: string;
	original: string;
}) => Promise<string>;
type Report = Awaited<ReturnType<typeof inspectCorrection>> & {
	grade: ReturnType<typeof gradeCorrection>;
	calls: number;
	lookups: number;
	fenced: boolean;
	idle: boolean;
	compacted: boolean;
};

export async function runConstraintRecovery(
	venue: "East" | "West",
	plan: Planner,
	proof: "match" | "missing" | "wrong-version" = "match",
) {
	let report!: Report;
	await syntheticTeam(
		scripted(() => wait),
		async ({ db, root, task, version, host }) => {
			for (const path of [
				"workspace/migrations/003_workspace.sql",
				"memory/migrations/004_memory.sql",
				"context/migrations/009_context.sql",
				"workspace/migrations/013_agent_isolation.sql",
			])
				await db.file(`${import.meta.dir}/../../../packages/${path}`);
			await db`update commitment_task set assignment=jsonb_set(assignment,'{capabilities}','["compute","decode","publish","initiative"]')`;
			await db`update commitment_goal set mandate=(select assignment from commitment_task)`;
			await db`update commitment_revision set mandate=(select assignment from commitment_task)`;
			await db`create table provider_proof(operation text primary key,version uuid,decision jsonb,actual int)`;
			const goals = new Goals(db);
			const ids: string[] = [];
			let lost!: Lease,
				calls = 0,
				lookups = 0,
				compacted = false,
				fenced = false,
				lookupCompleted = false;
			const signal = new AbortController().signal;
			const unavailable = async (): Promise<never> => {
				throw Error("No memory query");
			};
			function adapters(lease: Lease) {
				const tools = new Map<string, () => EveTool>([
					[
						"decode",
						() => ({
							maximum: 1,
							async run(input, d) {
								await d.guard();
								ids.push(d.id);
								const [file] =
									await db`select artifact from commitment_artifact where current and version=${input}`;
								try {
									JSON.parse(file.artifact);
								} catch (error) {
									if (error instanceof SyntaxError)
										return { actual: 1, evidence: "Invalid JSON" };
									throw error;
								}
								throw Error("Expected legacy text");
							},
						}),
					],
					[
						"publish",
						() => ({
							maximum: 1,
							async run(input, d) {
								await d.guard();
								ids.push(d.id);
								const saved = await goals.publish(
									root,
									lease,
									"report",
									version,
									input,
								);
								assert(!saved.conflict);
								return {
									actual: 1,
									evidence: saved.version,
									artifact: saved.version,
								};
							},
						}),
					],
				]);
				return tools;
			}
			async function compact(live: Context, lease: Lease, d: Dispatch) {
				const context = createContext(
					db,
					{
						open: unavailable,
						payload: unavailable,
						readEvidence: unavailable,
					},
					root,
					lease,
					async () => ({
						live,
						reason: "Legacy method failed",
						tools: new Map(),
						state: {
							cursor: 2,
							steering: [live.assignment.outcome],
							approvals: [],
							pendingCalls: [d.id],
							uncertainEffects: [],
							sources: [version],
							wake: "request",
							pairs: ids.slice(0, 2).map((id) => ({ call: id, result: id })),
						},
					}),
				);
				const window = {
					model: "synthetic",
					capacity: 16000,
					output: 100,
					observation: 100,
					count: (s: string) => Buffer.byteLength(s),
				};
				const full = await context.beforeModel(window);
				const small = await context.compact({
					...window,
					capacity:
						full.metrics.occupied + window.output + window.observation - 1,
				});
				compacted =
					small.metrics.checkpointed &&
					small.metrics.occupied < full.metrics.occupied;
				assert(compacted);

				assert.equal(
					JSON.parse(small.request).history.pairs.at(-1).result,
					ids[1],
				);
			}
			function provider(lease: Lease) {
				return async function* stream(live: Context, d: Dispatch) {
					await d.guard();
					yield "";
					const stage = ++calls;
					ids.push(d.id);
					if (stage === 1)
						return {
							actual: 1,
							decision: {
								kind: "call",
								name: "decode",
								input: version,
							} as Decision,
						};
					if (stage === 2) {
						assert.equal(live.evidence.at(-1), "Invalid JSON");
						await compact(live, lease, d);
						return { actual: 1, decision: wait };
					}
					if (stage === 3) {
						const [row] =
							await db`select f.evidence,a.artifact from context_checkpoint c
 join commitment_effect f on f.task=c.task and f.operation_id=c.body#>>'{state,pairs,1,result}'
 join commitment_artifact a on a.version::text=c.body#>>'{state,sources,0}'
 where c.task=${task} and c.revision=1 and c.grant_revision=${root.grantRevision}
 and c.agent_id=${root.agentId} and c.agent_revision=${root.agentRevision}
 and f.capability='decode' and a.current`;
						const input = await plan({
							outcome: live.assignment.outcome,
							failure: JSON.parse(row.evidence).evidence,
							original: row.artifact,
						});
						return {
							actual: 1,
							decision: {
								kind: "call",
								name: "publish",
								input,
							} as Decision,
						};
					}
					assert.equal(stage, 4);
					// Simulate a provider that committed its decision but lost the reply.
					lost = lease;
					const artifact = live.artifacts.at(-1);
					assert(artifact);
					if (proof !== "missing")
						await db`insert into provider_proof values(${d.id},${proof === "wrong-version" ? version : artifact},${JSON.stringify(wait)}::text::jsonb,1)`;
					// A second worker must stay idle until the first lease expires.
					assert.equal((await restart().dispatch(signal)).status, "idle");
					await db`update commitment_task set lease_end=clock_timestamp()-interval '1 second' where id=${task} and fence=${lease.fence}`;
					throw Error("Synthetic provider disconnected");
				};
			}
			function restart() {
				const local: Host = {
					...host,
					targets: undefined,
					start(turn) {
						const { lease } = turn.claim;
						const base = host.start(turn);
						return {
							...base,
							tools: adapters(lease),
							model: {
								...base.model,
								stream: provider(lease),
							},
							async lookup(id) {
								lookups++;
								assert.notEqual(lease.fence, lost.fence);
								assert.equal(id, ids[5]);
								await assert.rejects(
									goals.publish(root, lost, "report", version, "stale"),
									/Stale lease/,
								);
								fenced = true;
								const [p] =
									await db`select p.actual,p.decision from provider_proof p
 join commitment_effect f on f.operation_id=p.operation
 join commitment_artifact a on a.version=p.version and a.current
 join commitment_task t on t.id=f.task and t.goal=a.goal
 where p.operation=${id} and f.task=${task} and f.revision=${lease.revision}
 and f.capability='compute' and p.actual=1 and p.decision=${JSON.stringify(wait)}::text::jsonb
 and exists(select from commitment_effect pub where pub.task=t.id
 and pub.revision=f.revision and pub.capability='publish'
 and pub.evidence::jsonb->>'artifact'=p.version::text)
 and a.base=${version} and a.resource='report'`;
								lookupCompleted = true;
								return p
									? { actual: p.actual, result: { decision: p.decision } }
									: null;
							},
						};
					},
				};
				return createWorker(local, root);
			}
			assert.equal(
				(await restart().dispatch(signal, "request")).status,
				"waiting",
			);
			await goals.steer(root, 1, {
				outcome: `Move to ${venue}`,
				deadline: new Date(Date.now() + 120000),
			});
			assert.equal(
				(await restart().dispatch(signal, "request")).status,
				"interrupted",
			);
			const [interrupted] =
				await db`select state,held::int from billing_usage where operation_id=${ids[5]}`;
			assert.deepEqual(interrupted, { state: "pending", held: 1 });
			const pending = proof !== "match";
			assert.equal(
				(await restart().dispatch(signal)).status,
				pending ? "uncertain" : "waiting",
			);
			const idle = (await restart().dispatch(signal)).status === "idle";
			assert(idle && lookupCompleted && fenced && lookups === 1 && calls === 4);
			const result = await inspectCorrection(
				db,
				root,
				task,
				version,
				ids,
				pending,
			);
			report = {
				...result,
				grade: gradeCorrection(
					venue,
					"Synthetic citation",
					result.artifact,
					result.held,
				),
				calls,
				lookups,
				compacted,
				fenced,
				idle,
			};
		},
	);
	return report;
}
