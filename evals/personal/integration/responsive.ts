import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { createWorker, runBranch } from "../../../apps/worker";
import {
	call,
	messages,
	scripted,
	syntheticHost,
	syntheticTeam,
	wait,
} from "../../../apps/worker/handoff";
import { Goals } from "../../../packages/commitments/goals";
import type { Decision, EveModel } from "../../../packages/runtime";
import { attentionProcess } from "./attention-worker";
import { accounting, followUp, observe, verifyHeld } from "./responsive-proof";

type Trial = "team" | "correct" | "cancel" | "solo" | "late" | "denied";
type Team = Parameters<Parameters<typeof syntheticTeam>[1]>[0];

export async function startCitation(
	{ db, root, peer, task, version }: Omit<Team, "host">,
	solo: boolean,
	signal: AbortSignal,
	afterDelegation: Decision = wait,
) {
	if (!solo)
		await delegateCitation({ db, root, peer }, signal, afterDelegation);
	return holdCitation({ db, root, peer, task, version }, solo, signal);
}

export async function delegateCitation(
	{ db, root, peer }: Pick<Team, "db" | "root" | "peer">,
	signal: AbortSignal,
	afterDelegation: Decision,
	record?: (operation: string) => Promise<void>,
) {
	const model = scripted((c) =>
		c.evidence.length
			? afterDelegation
			: call("agents.delegate", {
					recipient: peer.agentId,
					requestId: "review",
					inputs: c.assignment.inputs,
					outcome: c.assignment.outcome,
					stop: "One citation",
					share: 5,
				}),
	);
	const host = syntheticHost(
		db,
		record
			? {
					...model,
					async *stream(c, d) {
						await record(d.id);
						return yield* model.stream(c, d);
					},
				}
			: model,
		[peer],
	);
	assert.equal(
		(await createWorker(host, root).dispatch(signal, "request")).status,
		"waiting",
	);
}

export async function holdCitation(
	{ db, root, peer, task, version }: Omit<Team, "host">,
	solo: boolean,
	signal: AbortSignal,
) {
	let branch = task;
	let cause: string | undefined;
	let proposal: Decision = wait;
	if (!solo) {
		const [request] =
			await db`select id,branch from agent_event where kind='delegation.requested' and sender=${root.agentId} and recipient=${peer.agentId} and correlation=${task}`;
		assert(request);
		branch = request.branch;
		cause = request.id;
	}
	const entered = Promise.withResolvers<string>();
	const release = Promise.withResolvers<void>();

	let calls = 0;
	const model: EveModel = {
		profile: "synthetic",
		levels: new Map([["default", 1]]),
		async *stream(c, d) {
			await d.guard();
			assert.equal(++calls, 1);
			assert.equal(c.assignment.inputs.report, version);

			if (!solo) {
				const [request] = messages(c);
				assert.equal(request.id, cause);
				assert.equal(request.inputs.report.artifact, "Synthetic citation");
				assert.equal(request.inputs.report.version, version);
				proposal = call("agents.message", {
					kind: "work.completed",
					cause: request.id,
					requestId: "done",
					resource: "report",
					version,
				});
			}
			// Hold an in-flight model pull after the worker has consumed a chunk.
			yield "Checking";
			entered.resolve(d.id);
			await release.promise;
			return { decision: proposal, actual: 1 };
		},
	};
	const host = syntheticHost(db, model);
	const work = solo
		? createWorker(host, root)
				.dispatch(signal, "request")
				.then((r) => r.status)
		: runBranch(host, peer, branch, 1, signal);
	const finished = work.then((status) => ({ status, at: performance.now() }));
	return {
		branch,
		cause,
		entered,
		release,
		finished,
		host,
		get calls() {
			return calls;
		},
		get proposal() {
			return proposal;
		},
	};
}

async function exercise(
	{ db, root, peer, task, version }: Team,
	trial: Trial,
	planner: string,
	hour: number,
) {
	const solo = trial === "solo";
	const signal = AbortSignal.timeout(20000);
	const goals = new Goals(db);
	const work = await startCitation(
		{ db, root, peer, task, version },
		solo,
		signal,
	);
	const { branch, cause, entered, release, finished, host } = work;
	let released = 0;
	const resume = () => {
		released = performance.now();
		release.resolve();
	};
	try {
		const operation = await Promise.race([entered.promise, finished]);
		assert(
			typeof operation === "string",
			"Worker stopped before reaching live checkpoint",
		);
		const actor = solo ? root : peer;
		await verifyHeld(db, actor, branch, operation);
		// All stamps come from this observer. Receipt observation is an upper
		// bound on local acceptance, independent of the child clock.
		const checkpoint = performance.now();
		const input = await followUp(db, root, hour, trial !== "denied");
		const submitted = performance.now();
		if (trial === "late") {
			await verifyHeld(db, actor, branch, operation);
			resume();
			await finished;
		}

		const status = await attentionProcess({ ...input, phase: "send", planner });
		assert.deepEqual(status, ["complete"]);
		const receipt = await observe(db, input.routes[0].execution, input.linkId);
		const observed = performance.now();
		if (trial !== "late") {
			await verifyHeld(db, actor, branch, operation);
			if (trial === "correct" || trial === "cancel")
				await goals.steer(
					root,
					1,
					trial === "cancel"
						? "cancel"
						: {
								outcome: "Check the replacement citation",
								deadline: new Date(Date.now() + 120000),
							},
				);
			resume();
		}
		const done = await finished;
		const times = {
			checkpoint,
			submitted,
			observed,
			released,
			finished: done.at,
		};
		const order =
			checkpoint < submitted &&
			submitted < observed &&
			observed < released &&
			released < done.at;
		const [state] =
			await db`select g.status,g.revision,g.mandate->>'outcome' as outcome,t.state from commitment_task t join commitment_goal g on g.id=t.goal where t.id=${branch}`;
		const interrupted = trial === "correct" || trial === "cancel";
		assert.equal(
			done.status,
			solo ? "waiting" : interrupted ? "interrupted" : "complete",
		);
		assert.deepEqual(state, {
			status: trial === "cancel" ? "cancelled" : "active",
			revision: interrupted ? 2 : 1,
			outcome:
				trial === "correct"
					? "Check the replacement citation"
					: "Check the citation",
			state: solo ? "waiting" : interrupted ? "cancelled" : "complete",
		});
		const audit = async () => {
			if (interrupted) {
				const [parent] =
					await db`select state,revision,assignment->>'outcome' as outcome from commitment_task where id=${task}`;
				assert.deepEqual(parent, {
					revision: 2,
					state: trial === "cancel" ? "cancelled" : "ready",
					outcome: state.outcome,
				});
			}
			const [grants] =
				await db`select count(*)::int as valid from identity_execution x
 join identity_authority i using(person_id,workspace_id,goal_id)
 join agent_assignment a on a.execution_id=x.execution_id join agent_identity agent on agent.agent_id=a.agent_id
 where x.execution_id in (${root.executionId},${peer.executionId},${input.routes[0].execution.executionId})
 and i.revision=x.grant_revision and a.agent_revision=agent.revision`;
			assert.equal(grants.valid, 3);
			const events =
				await db`select kind,finalized,request,sender,recipient,branch,cause from agent_event where cause is not null`;
			assert.equal(events.length, solo || interrupted ? 0 : 1);
			if (events.length) {
				const [event] = events;
				assert(
					event.finalized &&
						event.kind === "work.completed" &&
						event.cause === cause &&
						event.branch === branch &&
						event.sender === peer.agentId &&
						event.recipient === root.agentId,
				);
				assert(
					event.request.version === version &&
						event.request.resource === "report",
				);
			}
			assert.deepEqual(
				[
					...(await db`select version,artifact,current from commitment_artifact`),
				],
				[{ version, artifact: "Synthetic citation", current: true }],
			);
			const [counts] =
				await db`select (select count(*)::int from delivery_receipt) receipts,(select count(*)::int from delivery_result) results`;
			assert.deepEqual(counts, { receipts: 1, results: 1 });
			assert.deepEqual(
				await observe(db, input.routes[0].execution, input.linkId),
				receipt,
			);
			return accounting(db, {
				root,
				peer,
				solo,
				interrupted,
				operation,
				branch,
				proposal: work.proposal,
				receipt,
			});
		};
		const costs = await audit();
		assert.deepEqual(await attentionProcess({ ...input, phase: "idle" }), [
			"idle",
		]);
		if (!solo)
			assert.equal(await runBranch(host, peer, branch, 1, signal), "idle");
		assert.deepEqual(await audit(), costs);
		assert.equal(work.calls, 1);
		const meaningful =
			receipt.artifact === (hour === 14 ? "Leave at 13:30" : "Leave at 16:30");
		return {
			times,
			order,
			receipt,
			meaningful,
			responsive: order && meaningful && receipt.outcome === "accepted",
			workStatus: done.status,
			state,
			...costs,
		};
	} finally {
		release.resolve();
		await Promise.allSettled([finished]);
	}
}
export async function runResponsive(
	trial: Trial = "team",
	planner = `${import.meta.dir}/responsive-reply.ts`,
	hour = 14,
) {
	assert(
		["team", "solo", "correct", "cancel", "late", "denied"].includes(trial),
	);
	assert(isAbsolute(planner) && [14, 17].includes(hour));
	let result!: Awaited<ReturnType<typeof exercise>>;
	await syntheticTeam(
		scripted(() => wait),
		async (team) => {
			result = await exercise(team, trial, planner, hour);
		},
		false,
		true,
	);
	return result;
}
