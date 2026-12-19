// Disposable synthetic service. Only the observer below inspects saved results.
import assert from "node:assert/strict";
import { Goals } from "../../packages/commitments/goals";
import type { EveModel } from "../../packages/runtime";
import { withFindings } from "../worker/finding-fixture";
import { syntheticHost } from "../worker/handoff";
import { createAgent } from "./index";
import type { AgentQuestion } from "./question";

type Trial =
	| "default"
	| "metadata"
	| "success"
	| "resume"
	| "withdraw"
	| "supersede"
	| "missing"
	| "wrong"
	| "repeat"
	| "combined"
	| "lost"
	| "lostMissing"
	| "lostCorrupt"
	| "lostMismatch"
	| "removedApproval"
	| "guard"
	| "reply"
	| "execute"
	| "revokeUse"
	| "approval"
	| "withdrawApproval"
	| "supersedeApproval"
	| "during"
	| "retained"
	| "unsafeProof"
	| "modelProof"
	| "denyOpen"
	| "afterOpen";
type Fresh = (role: "planner" | "replacement") => EveModel;
interface Receipt {
	operation_id: string;
	evidence: string;
}
interface Charge extends Receipt {
	capability: string;
	spent: number | null;
	held: number;
	state: string;
	invalid: boolean;
}
const secret = "Author private source only";
const assertion = "East gate only";
const unavailable = async () => {
	throw Error("Unexpected service access");
};
export async function runAgentRecords(fresh: Fresh, trial: Trial = "success") {
	return withFindings(
		async (team) => {
			const { root, db, task, project, peer, publish } = team;
			assert(peer.agentId);
			const ref = await publish("entrance", assertion);
			const records = { ...ref, author: peer.agentId, projectId: project };
			const question: AgentQuestion = {
				peer,
				cause: crypto.randomUUID(),
				base: team.version,
				revision: ref.revision,
				deadline: new Date(Date.now() + 120000),
				current: async () => null,
				accepts: () => false,
				prepare: () => {
					throw Error("Unexpected peer work");
				},
			};
			const goals = new Goals(db);
			assert(await goals.wake(root, task, 1, "finding/start"));
			const review = [
				"approval",
				"removedApproval",
				"execute",
				"revokeUse",
				"withdrawApproval",
				"supersedeApproval",
			].includes(trial);
			const recoveredModel = trial === "unsafeProof" || trial === "modelProof";
			let reads = 0,
				replies = 0;
			function dispatch(replacement = false) {
				const model = fresh(replacement ? "replacement" : "planner");
				const host = syntheticHost(db, {
					profile: model.profile,
					levels: model.levels,
					async *stream(c, d) {
						assert(!JSON.stringify(c).includes(secret));
						if (
							trial === "guard" &&
							c.evidence.some((e) => e.includes(assertion))
						)
							assert(await team.withdraw(ref.revision));
						const result = yield* model.stream(c, d);
						if (
							trial === "during" &&
							c.evidence.some((item) => item.includes(assertion))
						)
							assert(await team.withdraw(ref.revision));
						return result;
					},
				});
				const agent = createAgent(
					{
						...host,
						start(turn) {
							return {
								...host.start(turn),
								...(recoveredModel
									? {
											lookup: async () => ({
												actual: 1,
												result: {
													decision: {
														kind: "yield" as const,
														question:
															trial === "unsafeProof"
																? assertion
																: "Await evidence",
													},
												},
											}),
										}
									: {}),
								reply: {
									maximum: 1,
									run: async () => {
										replies++;
										throw Error("Unexpected delivery");
									},
								},
								policy: async (p) => {
									if (p.kind === "call") {
										if (
											review &&
											p.name === "workspace.projects" &&
											!(
												replacement &&
												(trial === "execute" || trial === "revokeUse")
											)
										)
											return "approval";
										if (
											trial === "denyOpen" &&
											replacement &&
											p.name === "records.open"
										)
											return "deny";
									}
									return "allow";
								},
							};
						},
					},
					root,
					{
						workspace: {
							projects: async () => {
								reads++;
								if (trial === "retained" && reads === 1)
									assert(await team.withdraw(ref.revision));
								return [];
							},
							history: unavailable,
							export: unavailable,
						},
						memory: { payload: unavailable },
						skills: { discover: unavailable, load: unavailable },
						records:
							trial === "default" ||
							(replacement && trial === "removedApproval")
								? undefined
								: records,
						question: trial === "combined" ? question : undefined,
					},
				);
				return agent.dispatch(AbortSignal.timeout(15000));
			}
			async function inspect() {
				const ledger = await db<
					Charge[]
				>`select f.operation_id,f.capability,b.spent::int,b.held::int,b.state,b.invalid,f.evidence
 from commitment_effect f join billing_usage b using(operation_id) order by f.operation_id`;
				const receipts = await db<
					Receipt[]
				>`select * from worker_receipt order by operation_id`;
				const [{ checkpoint }] =
					await db`select checkpoint from commitment_task where id=${task}`;
				const [{ total }] =
					await db`select count(*)::int as total from billing_usage`;
				assert.equal(ledger.length, total);
				assert.equal(
					(await db`select from commitment_task where parent=${task}`).length,
					0,
				);
				assert.equal((await db`select from delivery_receipt`).length, 0);
				assert.equal((await db`select from agent_peer_question`).length, 0);
				assert.equal(replies, 0);
				const saved = JSON.stringify({ ledger, receipts, checkpoint });
				for (const text of [secret, assertion, "West gate only"])
					assert(!saved.includes(text));
				return { ledger, receipts, checkpoint };
			}
			let before: Awaited<ReturnType<typeof inspect>> | undefined;
			if (
				recoveredModel ||
				trial === "lost" ||
				trial === "lostMissing" ||
				trial === "lostCorrupt" ||
				trial === "lostMismatch"
			) {
				// Abort settlement after the read receipt commits. The replacement must
				// reconcile that exact operation even when its result is no longer usable.
				await db
					.unsafe(`create function interrupt_read() returns trigger language plpgsql as $$
 begin
 if new.capability='compute' and not exists(select from commitment_effect where capability='records.open' and evidence is not null) then return new; end if;
 raise exception 'Interrupted read settlement'; end $$;
 create trigger interrupt_read before update of evidence on commitment_effect
 for each row when (new.capability='${recoveredModel ? "compute" : "records.open"}') execute function interrupt_read();`)
					.simple();
				await assert.rejects(dispatch(), /Interrupted read settlement/);
				before = await inspect();
				assert.equal((await dispatch(true)).status, "idle");
				await db`drop trigger interrupt_read on commitment_effect`;
				if (trial === "lostMismatch")
					await db`update worker_receipt set evidence=replace(evidence, (evidence::jsonb->>'discovery'), gen_random_uuid()::text) where operation_id in (select operation_id from commitment_effect where capability='records.open')`;
				if (trial === "lostCorrupt")
					await db`update worker_receipt set evidence='{}' where operation_id in (select operation_id from commitment_effect where capability='records.open')`;
				if (trial === "lostMissing")
					await db`delete from worker_receipt where operation_id in (select operation_id from commitment_effect where capability='records.open')`;
				await db`update commitment_task set lease_end=clock_timestamp() where id=${task}`;
			} else if (
				review ||
				[
					"resume",
					"withdraw",
					"supersede",
					"missing",
					"denyOpen",
					"afterOpen",
				].includes(trial)
			) {
				assert.equal(
					(await dispatch()).status,
					review ? "approval" : "waiting",
				);
				before = await inspect();
				if (
					trial === "withdraw" ||
					trial === "withdrawApproval" ||
					trial === "revokeUse"
				)
					assert(await team.withdraw(ref.revision));
				if (trial === "supersede" || trial === "supersedeApproval")
					await publish("entrance", "West gate only", ref);
				if (trial === "missing") await db`delete from worker_receipt`;
				assert(await goals.wake(root, task, 1, "finding/resume"));
			}
			const { status } = await dispatch(!!before);
			const after = await inspect();
			assert.equal((await dispatch(true)).status, "idle");
			assert.deepEqual(await inspect(), after);
			return { ...after, before, status, reads };
		},
		{
			recordReads: true,
			questions: true,
			localNotice: true,
			privateNote: secret,
		},
	);
}
