import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import { runBranch } from "../../../apps/worker";
import { withFindings } from "../../../apps/worker/finding-fixture";
import { Goals } from "../../../packages/commitments/goals";
import { pin } from "../../../packages/commitments/goals/authority";
import { attentionProcess } from "./attention-worker";
import { replacePrimary, stopPrimary } from "./primary-process";
import { holdCitation } from "./responsive";
import { accounting, followUp, observe, verifyHeld } from "./responsive-proof";

type Trial = "restart" | "withdraw" | "correct" | "cancel" | "denied" | "late";
export async function runPrimaryRestart(
	trial: Trial = "restart",
	planner = `${import.meta.dir}/responsive-reply.ts`,
	hour = 14,
) {
	assert(
		["restart", "withdraw", "correct", "cancel", "denied", "late"].includes(
			trial,
		),
	);
	assert(isAbsolute(planner) && [14, 17].includes(hour));
	return withFindings(
		async (team) => {
			const { db, root, peer, task, version, project } = team;
			const [{ database }] = await db`select current_database() as database`;
			await db`create table primary_attempt(operation text primary key,pid int not null)`;
			const ref = await team.publish("Review", "Approved review scope");
			const scope = { database, root, peer, task, version, project, ref };
			const signal = AbortSignal.timeout(25000);
			let work: Awaited<ReturnType<typeof holdCitation>> | undefined;
			let operation = "";
			let checkpoint = 0;
			let released = 0;
			try {
				const original = await stopPrimary(scope, async () => {
					work = await holdCitation(team, false, signal);
					const id = await Promise.race([work.entered.promise, work.finished]);
					assert(typeof id === "string");
					operation = id;
					await verifyHeld(db, peer, work.branch, operation);
					checkpoint = performance.now();
				});
				const exited = performance.now();
				assert(work && checkpoint > 0);
				const { branch, cause, host, release, finished, proposal } = work;
				await verifyHeld(db, peer, branch, operation);
				const [early] =
					await db`select from commitment_effect where task=${task} and capability='compute' and evidence::jsonb->'decision'->>'kind'='answer'`;
				assert(early);
				const originalCalls =
					await db`select f.operation_id from primary_attempt a join commitment_effect f on f.operation_id=a.operation where a.pid=${original} and f.task=${task} and f.capability='compute' and f.revision=1`;
				assert.equal(originalCalls.length, 2);

				if (trial === "withdraw") assert(await team.withdraw(ref.revision));
				const input = await followUp(db, root, hour, trial !== "denied");
				const submitted = performance.now();
				const resume = () => {
					released = performance.now();
					release.resolve();
				};
				if (trial === "late") {
					resume();
					await finished;
				}
				const replacement = await replacePrimary(scope, input.routes, planner);
				assert.equal(new Set([original, replacement.pid, process.pid]).size, 3);
				assert.equal(replacement.shared, trial !== "withdraw");
				assert.deepEqual(
					replacement.progress,
					trial === "late"
						? null
						: {
								revision: 1,
								primary: "waiting",
								activity: "compute-started",
								resource: "tokens",
								held: 1,
							},
				);
				const direct = input.routes[0].execution;
				const receipt = await observe(db, direct, input.linkId);
				const observed = performance.now();
				assert.equal(
					receipt.outcome,
					trial === "denied" ? "denied" : "accepted",
				);
				const interrupted = trial === "cancel" || trial === "correct";
				if (trial !== "late") {
					assert.deepEqual(
						await attentionProcess({ ...input, phase: "idle" }),
						["idle"],
					);
					await verifyHeld(db, peer, branch, operation);
					if (interrupted)
						await new Goals(db).steer(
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
				assert.equal(done.status, interrupted ? "interrupted" : "complete");
				const audit = async () => {
					await db.begin(async (tx) => {
						for (const actor of [root, peer, direct])
							await pin(tx, actor, true);
					});
					assert.equal(!!(await team.open(ref)), replacement.shared);
					const attempts = await db`select pid from attention_attempt`;
					assert.equal(attempts.length, 2);
					assert(
						attempts.every(
							(row: { pid: number }) => row.pid === replacement.pid,
						),
					);
					assert.deepEqual(await observe(db, direct, input.linkId), receipt);
					const [counts] =
						await db`select (select count(*)::int from delivery_receipt) receipts,(select count(*)::int from delivery_result) results,(select count(*)::int from agent_event where kind='delegation.requested') requests`;
					assert.deepEqual(counts, { receipts: 1, results: 1, requests: 1 });
					const events =
						await db`select kind,cause,branch,finalized,request->>'version' as version,sender,recipient from agent_event where cause is not null`;
					assert.deepEqual(
						[...events],
						interrupted
							? []
							: [
									{
										kind: "work.completed",
										cause,
										branch,
										finalized: true,
										version,
										sender: peer.agentId,
										recipient: root.agentId,
									},
								],
					);
					const [state] =
						await db`select g.revision,g.status,g.mandate->>'outcome' as outcome,c.state from commitment_goal g join commitment_task c on c.goal=g.id where c.id=${branch} and c.parent=${task}`;
					assert.deepEqual(state, {
						revision: interrupted ? 2 : 1,
						status: trial === "cancel" ? "cancelled" : "active",
						outcome:
							trial === "correct"
								? "Check the replacement citation"
								: "Check the citation",
						state: interrupted ? "cancelled" : "complete",
					});
					assert.deepEqual(
						[
							...(await db`select version,current,artifact from commitment_artifact`),
						],
						[{ version, current: true, artifact: "Synthetic citation" }],
					);
					return {
						state,
						completions: events.length,
						...(await accounting(db, {
							root,
							peer,
							solo: false,
							interrupted,
							operation,
							branch,
							proposal,
							receipt,
						})),
					};
				};
				const proof = await audit();
				assert.deepEqual(await attentionProcess({ ...input, phase: "idle" }), [
					"idle",
				]);
				assert.equal(await runBranch(host, peer, branch, 1, signal), "idle");
				assert.deepEqual(await audit(), proof);
				assert.equal(work.calls, 1);
				const meaningful =
					receipt.artifact ===
					(hour === 14 ? "Leave at 13:30" : "Leave at 16:30");
				const order =
					checkpoint < exited &&
					exited < submitted &&
					submitted < observed &&
					observed < released &&
					released < done.at;
				return {
					...proof,
					original,
					replacement: replacement.pid,
					shared: replacement.shared,
					progress: replacement.progress,
					receipt,
					meaningful,
					order,
					responsive: meaningful && order && receipt.outcome === "accepted",
					workStatus: done.status,
					times: {
						checkpoint,
						exited,
						submitted,
						observed,
						released,
						finished: done.at,
					},
				};
			} finally {
				if (work) {
					work.release.resolve();
					await Promise.allSettled([work.finished]);
				}
			}
		},
		{ localNotice: true, privateNote: "Private reviewer material" },
	);
}
