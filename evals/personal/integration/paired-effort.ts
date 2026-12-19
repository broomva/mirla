import assert from "node:assert/strict";
import { createWorker, type Host } from "../../../apps/worker";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { Billing } from "../../../packages/billing";
import { Goals } from "../../../packages/commitments/goals";
import type { Decision, EveModel, EveTool } from "../../../packages/runtime";
import { gradeTotal, type Operation, verifySpend } from "./effort-proof";

export type Planner = (input: {
	request: string;
	values: number[];
	level: string;
	levels: string[];
	remaining: number;
	feedback: string[];
	draft: string | null;
}) => Promise<
	| { kind: "save" | "draft"; text: string }
	| { kind: "effort"; level: string }
	| { kind: "yield" }
>;

type Report = Awaited<ReturnType<typeof verifySpend>> & {
	grade: ReturnType<typeof gradeTotal>;
	artifact: string | null;
	early: boolean;
	recovered: boolean;
	idle: boolean;
	statuses: string[];
	draft: string | null;
};

export type EffortTeam = Pick<
	Parameters<Parameters<typeof syntheticTeam>[1]>[0],
	"db" | "root" | "task" | "host"
>;
export async function setupEffort(
	{ db, root, task }: EffortTeam,
	values: number[],
) {
	const billing = new Billing(db);
	await billing.setLimit("workspace", root.workspaceId, "tokens", 6);
	await billing.setLimit("person", root.personId, "tokens", 6);
	const mandate = {
		outcome:
			"Save the sum of all signed entries as one decimal integer. Default, draft and save each cost 1. Deep costs 3.",
		inputs: { entries: JSON.stringify(values) },
		success: "Stored total",
		audience: "owner",
		stop: "One final total",
		capabilities: ["compute", "initiative", "publish"],
	};
	await db`update commitment_task set assignment=${mandate},share=6 where id=${task}`;
	await db`update commitment_goal set mandate=${mandate},ceiling=6`;
	await db`update commitment_revision set mandate=${mandate}`;
}
export function effortSession(
	{ db, root, task, host }: EffortTeam,
	plan: Planner,
) {
	const goals = new Goals(db);
	const ops: Operation[] = [];
	const signal = new AbortController().signal;
	let resume: string | undefined;
	let recovered = false;
	async function reopen(resource: string) {
		const [row] =
			await db`select version,artifact from commitment_artifact where current and resource=${resource}`;
		return row as { version: string; artifact: string } | undefined;
	}
	const model: EveModel = {
		profile: "synthetic",
		levels: new Map([
			["default", 1],
			["deep", 3],
		]),
		async *stream(c, d) {
			await d.guard();
			yield "";
			ops.push({ id: d.id, level: c.level, maximum: d.maximum });
			const draft = await reopen("draft");
			if (draft) assert(c.artifacts.includes(draft.version));
			// The worker appends a private wake envelope after runtime feedback.
			const feedback = c.recent.slice(0, -1);
			if (resume) {
				assert.equal(draft?.version, resume);
				assert.equal(c.level, "default");
				assert(feedback.includes("Denied effort: deep"));
				recovered = true;
				resume = undefined;
			}
			const choice = await plan({
				request: c.assignment.outcome,
				values: JSON.parse(c.assignment.inputs.entries),
				level: c.level,
				levels: [...c.effort],
				remaining: c.remaining,
				feedback,
				draft: draft?.artifact ?? null,
			});
			let decision: Decision;
			if (choice.kind === "yield") decision = wait;
			else if (choice.kind === "effort")
				decision = { kind: "effort", level: choice.level };
			else {
				assert(choice.kind === "save" || choice.kind === "draft");
				decision = {
					kind: "call",
					name: "publish",
					input: JSON.stringify({
						resource: choice.kind === "save" ? "total" : "draft",
						text: choice.text,
					}),
				};
			}
			return { actual: d.maximum, decision };
		},
	};
	function worker() {
		const local: Host = {
			...host,
			targets: undefined,
			start(turn) {
				const { lease } = turn.claim;
				const base = host.start(turn);
				const publish: EveTool = {
					maximum: 1,
					async run(input, d) {
						const { resource, text } = JSON.parse(input);
						assert(resource === "draft" || resource === "total");
						await d.guard();
						ops.push({ id: d.id, resource, text });
						const prior = await reopen(resource);
						assert(resource === "draft" || !prior);
						const saved = await goals.publish(
							root,
							lease,
							resource,
							prior?.version ?? null,
							text,
						);
						assert(!saved.conflict);
						return { actual: 1, artifact: saved.version, evidence: d.id };
					},
				};
				return {
					...base,
					tools: new Map([["publish", () => publish]]),
					model,
					async finishCall(_, observation) {
						const [saved] =
							await db`select a.resource from commitment_artifact a join commitment_task t on t.goal=a.goal
 join commitment_effect f on f.task=t.id join billing_usage b using(operation_id)
 where t.id=${task} and f.operation_id=${observation.evidence} and f.capability='publish'
 and b.state='settled' and a.current and a.version=${observation.artifact}
 and f.evidence::jsonb->>'artifact'=a.version::text`;
						assert(saved && observation.artifact);
						if (saved.resource === "draft") return null;
						assert.equal(saved.resource, "total");
						await goals.checkpoint(
							root,
							lease,
							{
								progress: "Saved",
								artifacts: [observation.artifact],
								evidence: [observation.evidence],
								questions: [],
							},
							"complete",
						);
						return "complete";
					},
				};
			},
		};
		return createWorker(local, root);
	}

	return {
		worker,
		ops,
		reopen,
		signal,
		resume(version: string) {
			resume = version;
		},
		get recovered() {
			return recovered;
		},
	};
}
async function trial(values: number[], plan: Planner) {
	let report!: Report;
	await syntheticTeam(
		scripted(() => wait),
		async (team) => {
			const { db, root, task } = team;
			const goals = new Goals(db);

			await setupEffort(team, values);
			const session = effortSession(team, plan);
			const { worker, ops, reopen, signal } = session;
			const statuses = [(await worker().dispatch(signal, "request")).status];
			const partial = await reopen("draft");
			if (statuses[0] === "budget" && partial) {
				const [row] =
					await db`select checkpoint from commitment_task where id=${task}`;
				assert(row.checkpoint.artifacts.includes(partial.version));
				const prior = JSON.parse(row.checkpoint.progress);
				const prefix = await verifySpend(db, root, task, ops);
				if (prior.recent.includes("Denied effort: deep") && prefix.spent < 6) {
					assert(6 - prefix.spent < 3);
					session.resume(partial.version);
					assert(await goals.wake(root, task, 1, "resume"));
					statuses.push((await worker().dispatch(signal)).status);
					assert(session.recovered);
					assert(!(await goals.wake(root, task, 1, "resume")));
				}
			}
			const before = ops.length;
			const idle = (await worker().dispatch(signal)).status === "idle";
			assert(idle && ops.length === before);
			const ledger = await verifySpend(db, root, task, ops);
			const result = await reopen("total");
			assert.deepEqual(
				(await reopen("draft"))?.artifact ?? null,
				ops
					.flatMap((op) =>
						"resource" in op && op.resource === "draft" ? [op.text] : [],
					)
					.at(-1) ?? null,
			);
			const state = await goals.inspect(root);
			assert.equal(state.remaining, 6 - ledger.spent);
			assert.equal(state.status === "complete", !!result);
			assert.equal(result !== undefined, statuses.at(-1) === "complete");
			assert.equal(
				state.artifacts.length,
				1 + ops.filter((op) => "resource" in op).length,
			);
			const artifact = result?.artifact ?? null;
			report = {
				...ledger,
				artifact,
				statuses,
				idle,
				recovered: session.recovered,
				draft: (await reopen("draft"))?.artifact ?? null,
				early: !!result && ledger.calls === 1 && ledger.spent === 2,
				grade: gradeTotal(values, artifact),
			};
		},
	);
	return report;
}

export async function runEffortPair(make: () => Planner) {
	const easy = make(),
		difficult = make();
	assert.notEqual(easy, difficult, "Use fresh planners");
	return {
		easy: await trial([11, -3], easy),
		difficult: await trial(
			[11, -3, 17, -8, 25, -19, 6, -12, 14, -9, 3, -7],
			difficult,
		),
	};
}
