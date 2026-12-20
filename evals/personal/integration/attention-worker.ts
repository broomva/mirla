import assert from "node:assert/strict";
import { SQL } from "bun";
import { createWorker, type Host } from "../../../apps/worker";
import { scripted, syntheticHost } from "../../../apps/worker/handoff";
import { Delivery } from "../../../packages/delivery";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import type { EveModel } from "../../../packages/runtime";
import { lookupSignal } from "./busy-proof";
import { bounded } from "./constraint-process";

import { timePolicy } from "./time-policy";
export const senderLeaseMs = 5000;
export type Route = { execution: Execution; reply: boolean };
type Input = {
	database: string;
	routes: Route[];
	phase: "send" | "lose" | "recover" | "idle" | "correct";
	planner?: string;
	guardTime?: boolean;
	ownerRecovery?: "exact" | "missing" | "signal";
	supersedeAfterSave?: boolean;
};

export async function runAttentionRoutes(
	db: SQL,
	{
		routes,
		phase,
		planner,
		guardTime,
		ownerRecovery,
		supersedeAfterSave,
	}: Input,
) {
	const sending = phase === "correct" || phase === "send" || phase === "lose";
	const fresh: () => EveModel =
		planner && sending
			? (await import(planner)).fresh
			: () =>
					scripted((c) => ({
						kind: "answer",
						text: c.events.includes("allowance-review")
							? `Updated: ${c.assignment.outcome}`
							: c.assignment.outcome,
					}));
	const delivery = new Delivery(db);
	let committed = 0;
	const ready = Promise.withResolvers<void>();
	let savedCount = 0;
	const statuses = await Promise.all(
		routes.map(async ({ execution: e, reply }) => {
			const record = (kind: string, id: string) =>
				db`insert into attention_attempt values(${e.goalId},${kind},${id},${process.pid})`;
			const model = fresh();
			const host = syntheticHost(db, {
				profile: model.profile,
				levels: model.levels,
				async *stream(c, d) {
					await record("model", d.id);
					if (phase === "correct")
						await db`insert into corrected_input(operation,context) values(${d.id},${JSON.stringify(c)}::text::jsonb)`;
					assert(sending, "Inference during replay");
					return yield* model.stream(c, d);
				},
			});
			const local: Host = {
				...host,
				leaseMs: phase === "lose" ? senderLeaseMs : 30000,
				start(turn) {
					const { lease } = turn.claim;
					const services = host.start(turn);
					return {
						...services,
						policy:
							guardTime && phase === "correct"
								? timePolicy(
										services.policy,
										async () => {
											// Each disposable database has one corrected owner turn.
											const [row] =
												await db`select count(*)>=2 as exhausted from time_denial`;
											return row.exhausted;
										},
										async (text) => {
											await db`insert into time_denial(proposal) values(${text})`;
										},
									)
								: services.policy,
						async lookup(id) {
							await record("lookup", id);
							assert(phase === "recover" || phase === "correct");
							if (ownerRecovery === "signal")
								return lookupSignal(db, e, lease, turn.claim.events, id);
							return ownerRecovery === "missing" ? null : delivery.lookup(id);
						},
						delivery: {
							maximum: 1,
							async run(text, d) {
								await record("notify", d.id);
								assert(sending, "Delivery during replay");
								await d.guard();
								if (reply)
									await db`update delivery_policy set reply_execution=${e.executionId},reply_fence=${lease.fence}
 where goal=(select goal from commitment_task where id=${lease.task})`;
								const review = await delivery.review(e);
								const saved = await delivery.save(
									e,
									lease,
									review.revision,
									text,
									{
										work: false,
										notify: true,
										reason: "Local travel review",
										changed: review.evidence,
										whyNow: "Schedule changed",
										nextDecision: "Review updated time",
									},
								);
								// Both private saves must commit before either destination attempt.
								if (++savedCount === routes.length) ready.resolve();
								await ready.promise;
								if (supersedeAfterSave)
									await db`update delivery_policy set evidence='replacement' where goal=(select goal from commitment_task where id=${lease.task})`;
								const tool = delivery.tool(
									e,
									lease,
									saved,
									phase === "lose" ? "lose-response" : "accept",
								);
								if (phase !== "lose") return tool.run(text, d);
								await assert.rejects(
									tool.run(text, d),
									/^Error: Unknown delivery outcome$/,
								);
								// Neither runtime sees an acknowledgement or settles its notify reservation.
								if (++committed === routes.length) process.exit(86);
								return new Promise<never>(() => {});
							},
						},
					};
				},
			};
			const status = await createWorker(local, e)
				.dispatch(
					new AbortController().signal,
					reply && (sending || (phase === "recover" && ownerRecovery))
						? "request"
						: "wake",
				)
				.then(
					(result) => result.status,
					(error) => {
						if (phase === "correct" && error instanceof ExecutionDenied)
							return "execution-denied";
						throw error;
					},
				);
			// A normal return before both saves (or either lost acknowledgement)
			// means the other worker cannot finish the paired exercise.
			if (sending && phase !== "correct")
				assert(
					phase !== "lose" && savedCount === routes.length,
					"Worker returned before paired delivery",
				);
			return status;
		}),
	);
	return statuses;
}

export async function attentionProcess(input: Input) {
	const child = Bun.spawn(
		[process.execPath, "--no-env-file", import.meta.path],
		{
			stdin: new Blob([JSON.stringify(input)]),
			stdout: "pipe",
			stderr: "inherit",
			env: {
				PATH: process.env.PATH,
				MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
			},
		},
	);
	return bounded(child, async () => {
		const [code, output] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
		]);
		if (input.phase === "lose") {
			assert.equal(code, 86);
			assert.equal(output, "");
			return null;
		}
		assert.equal(code, 0);
		return JSON.parse(output) as string[];
	});
}

if (import.meta.main) {
	const input: Input = await Bun.stdin.json();
	const path = process.env.MIRLA_TEST_SOCKET;
	assert(
		path &&
			/^\/tmp\/mirla\.[a-z0-9]+$/i.test(path) &&
			/^team_[a-f0-9]{32}$/.test(input.database),
	);
	const db = new SQL({
		path,
		username: "synthetic",
		port: 5432,
		database: input.database,
	});
	try {
		console.log(JSON.stringify(await runAttentionRoutes(db, input)));
	} finally {
		await db.close();
	}
}
