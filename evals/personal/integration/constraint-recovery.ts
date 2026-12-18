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
import { noMemory, prepareCorrection, wide } from "./constraint-context";
import { gradeCorrection, inspectCorrection } from "./constraint-proof";
import { reconcile, replacement } from "./constraint-replacement";
import { exerciseReply, type ReplyCase } from "./constraint-reply";
import { coldTurn, type ExitMode, type Planner } from "./constraint-worker";

type Report = Awaited<ReturnType<typeof inspectCorrection>> & {
	grade: ReturnType<typeof gradeCorrection>;
	calls: number;
	lookups: number;
	fenced: boolean;
	idle: boolean;
	exit: number;
	replacementPid: number;
	compacted: boolean;
	continuity: Awaited<ReturnType<typeof coldTurn>>["continuity"] & {
		calls: number;
	};
};

export async function runConstraintRecovery(
	venue: "East" | "West",
	plan: Planner,
	proof: "match" | "missing" | "wrong-version" = "match",
	mode: ExitMode = "graceful",
) {
	return (await exercise(venue, plan, proof, mode)).report;
}

export async function runConstraintReply(
	venue: "East" | "West",
	reply: ReplyCase = "match",
) {
	const { delivery } = await exercise(
		venue,
		async (input) =>
			`${input.outcome.replace(/^Move to /, "")} | ${input.original}`,
		"match",
		"graceful",
		reply,
	);
	assert(delivery);
	return delivery;
}

async function exercise(
	venue: "East" | "West",
	plan: Planner,
	proof: "match" | "missing" | "wrong-version",
	mode: ExitMode,
	reply?: ReplyCase,
) {
	let report!: Report;
	let delivery: Awaited<ReturnType<typeof exerciseReply>> | undefined;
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
			if (reply !== undefined)
				await db`update commitment_task set assignment=jsonb_set(assignment,'{capabilities}',assignment->'capabilities'||'["notify"]'::jsonb)`;
			await db`update commitment_goal set mandate=(select assignment from commitment_task)`;
			await db`update commitment_revision set mandate=(select assignment from commitment_task)`;
			await db`create table provider_call(sequence serial primary key,operation text unique not null)`;
			await db`create table provider_proof(operation text primary key,version uuid,decision jsonb,actual int)`;
			const goals = new Goals(db);
			const ids: string[] = [];
			let calls = 0,
				compacted = false;
			const signal = new AbortController().signal;
			function adapters() {
				const tools = new Map<string, () => EveTool>([
					[
						"decode",
						() => ({
							maximum: 1,
							async run(input, d) {
								await d.guard();
								ids.push(d.id);
								assert.equal(input, version);
								const file = (await goals.inspect(root)).artifacts.find(
									(a: { version: string }) => a.version === input,
								);
								assert(
									file?.current && !file.conflict && file.resource === "report",
								);
								try {
									JSON.parse(file.artifact);
								} catch (error) {
									if (error instanceof SyntaxError)
										return {
											actual: 1,
											evidence: "Invalid JSON",
											artifact: version,
										};
									throw error;
								}
								throw Error("Expected legacy text");
							},
						}),
					],
				]);
				return tools;
			}
			async function compact(live: Context, lease: Lease, d: Dispatch) {
				const context = createContext(db, noMemory, root, lease, async () => ({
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
				}));
				const full = await context.beforeModel(wide);
				const small = await context.compact({
					...wide,
					capacity: full.metrics.occupied + wide.output + wide.observation - 1,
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
					throw Error("Unexpected extra model decision");
				};
			}
			function initialWorker() {
				const local: Host = {
					...host,
					targets: undefined,
					start(turn) {
						const { lease } = turn.claim;
						const base = host.start(turn);
						return {
							...base,
							tools: adapters(),
							model: {
								...base.model,
								stream: provider(lease),
							},
						};
					},
				};
				return createWorker(local, root);
			}
			assert.equal(
				(await initialWorker().dispatch(signal, "request")).status,
				"waiting",
			);
			const deadline = new Date(Date.now() + 120000);
			await goals.steer(root, 1, { outcome: `Move to ${venue}`, deadline });
			const previous = await prepareCorrection(db, root, task);
			const turn = await coldTurn(db, root, plan, proof, mode);
			const { continuity } = turn;
			assert.equal(continuity.deadline, deadline.toISOString());
			assert.equal(continuity.version, version);
			assert.equal(continuity.approval, previous.approval);
			assert.equal(continuity.outcome, `Move to ${venue}`);
			const pending = proof !== "match";
			const models =
				await db`select operation from provider_call order by sequence`;
			assert.equal(models.length, 2);
			calls += models.length;
			const [publication] =
				await db`select operation_id from commitment_effect where task=${task} and capability='publish'`;
			ids.push(
				models[0].operation,
				publication.operation_id,
				models[1].operation,
			);
			const inspect = (state: "started" | "pending" | "settled") =>
				inspectCorrection(
					db,
					root,
					task,
					version,
					ids,
					state,
					proof,
					deadline,
					`Move to ${venue}`,
				);
			let lost: Lease;
			if (turn.exit === 86) {
				const [dead] =
					await db`select id as task,revision,fence from commitment_task where id=${task} and fence is not null and lease_end>clock_timestamp()`;
				assert(dead && dead.revision === 2);
				lost = dead;
				await inspect("started");
				const early = await replacement(db, root);
				assert.equal(early.status, "idle");
				assert(early.idle);
				assert.equal(early.fence, null);
				assert.deepEqual(early.lookups, []);
				await inspect("started");
				const expired =
					await db`update commitment_task set lease_end=clock_timestamp()-interval '1 second'
 where id=${task} and fence=${lost.fence} and lease_end>clock_timestamp() returning id`;
				assert.equal(expired.length, 1);
			} else {
				lost = turn.lost;
				assert.deepEqual(turn.operations, ids.slice(3));
				const [interrupted] =
					await db`select state,held::int from billing_usage where operation_id=${ids[5]}`;
				assert.deepEqual(interrupted, { state: "pending", held: 1 });
			}
			assert.notEqual(lost.fence, previous.fence);
			const settled =
				turn.exit === 86
					? await replacement(db, root)
					: await reconcile(db, root, lost);
			assert.notEqual(settled.pid, continuity.pid);
			assert(settled.fence && settled.fence !== lost.fence);
			assert.equal(settled.status, pending ? "uncertain" : "waiting");
			assert.deepEqual(settled.lookups, [ids[5]]);
			assert(settled.idle && calls === 4);
			await assert.rejects(
				goals.publish(root, lost, "report", version, "stale"),
				/Stale lease/,
			);
			const result = await inspect(pending ? "pending" : "settled");
			report = {
				...result,
				grade: gradeCorrection(
					venue,
					"Synthetic citation",
					result.artifact,
					result.held,
				),
				calls,
				lookups: settled.lookups.length,
				exit: turn.exit,
				replacementPid: settled.pid,
				compacted,
				continuity: { ...continuity, calls: models.length },
				fenced: true,
				idle: settled.idle,
			};
			if (reply !== undefined) {
				assert.equal(report.grade, "passed");
				delivery = await exerciseReply(
					db,
					root,
					task,
					version,
					result.artifact,
					reply,
				);
			}
		},
		false,
		reply !== undefined,
	);
	return { report, delivery };
}
