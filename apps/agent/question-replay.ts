// Disposable service replay. No adapter here handles a real channel or provider.
import assert from "node:assert/strict";
import { Goals } from "../../packages/commitments/goals";
import { pinFinding } from "../../packages/memory/records";
import type { EveModel } from "../../packages/runtime";
import { withFindings } from "../worker/finding-fixture";
import { subscribeFinding } from "../worker/findings";
import { syntheticHost } from "../worker/handoff";
import { createAgent } from "./index";
import { syntheticPeer } from "./peer-fixture";
import type { AgentQuestion } from "./question";

interface Charge {
	operation_id: string;
	task: string;
	capability: string;
	spent: number;
	held: number;
	state: string;
	invalid: boolean;
	evidence: string;
}
export type Trial =
	| "default"
	| "success"
	| "recover"
	| "missing"
	| "withdraw"
	| "expired"
	| "policy"
	| "independentRecords"
	| "removedQuestion"
	| "fallback"
	| "fallbackApproval"
	| "resumeRead"
	| "revokeRead"
	| "approveRead"
	| "withdrawnApproval"
	| "expiredApproval"
	| "missingApproval"
	| "deniedRead"
	| "repeat"
	| "answer"
	| "budget"
	| "during"
	| "guard"
	| "invalid"
	| "malformed";
export type Fresh = (role: "planner" | "peer" | "replacement") => EveModel;
const unavailable = async () => {
	throw Error("Unexpected service access");
};
const services = {
	workspace: {
		export: unavailable,
		history: unavailable,
		projects: unavailable,
	},
	memory: { payload: unavailable },
	skills: { discover: unavailable, load: unavailable },
};
const secret = "Author private source only";
export async function runAgentQuestion(fresh: Fresh, trial: Trial = "recover") {
	return withFindings(
		async (team) => {
			const { db, root, task, peer, publish, version } = team;
			if (trial !== "default")
				await db.file(
					`${import.meta.dir}/../worker/migrations/021_peer_decision.sql`,
				);
			const reviewAgain = [
				"approveRead",
				"withdrawnApproval",
				"expiredApproval",
				"missingApproval",
				"deniedRead",
			].includes(trial);
			const savedRead =
				reviewAgain || trial === "resumeRead" || trial === "revokeRead";
			let reads = 0;
			const sources = {
				...services,
				workspace: {
					...services.workspace,
					projects: async () => {
						reads++;
						return [];
					},
				},
			};
			if (savedRead || trial === "fallback" || trial === "fallbackApproval") {
				await db`update commitment_task set assignment=jsonb_set(assignment,'{capabilities}',(assignment->'capabilities')||'["workspace.projects"]'::jsonb) where id=${task}`;
			}
			assert(peer.agentId);
			const author = peer.agentId;
			const removed = trial === "removedQuestion";
			const both = trial === "independentRecords";
			const initial = await publish("venue", "Juniper");
			const deadline = new Date(Date.now() + 120000);
			await subscribeFinding(
				db,
				root,
				task,
				initial.revision,
				"report",
				deadline,
			);
			const change = await publish("venue", "Cedar", initial);
			const fact = await publish("entrance", "East gate only");
			const [{ cause }] =
				await db`select id as cause from agent_finding_event where revision=${change.revision}`;
			assert(await new Goals(db).wake(root, task, 1, "verify/change"));
			const interrupt = [
				"recover",
				"missing",
				"withdraw",
				"expired",
				"policy",
			].includes(trial);
			const stopped = Error("Interrupted after peer settlement");
			const attempts: string[] = [];
			let replies = 0;
			let prepared = 0;
			function dispatch(replacement = false) {
				const role = replacement ? "replacement" : "planner";
				const planner = fresh(role);
				const host = syntheticHost(db, {
					...planner,
					profile: planner.profile,
					levels: planner.levels,
					async *stream(c, d) {
						assert(!JSON.stringify(c).includes(secret));
						if (
							trial === "guard" &&
							c.evidence.some((e) => e.startsWith('{"answered":'))
						)
							assert(await team.withdraw(fact.revision));
						const result = yield* planner.stream(c, d);
						if (
							trial === "during" &&
							c.evidence.some((e) => e.startsWith('{"answered":'))
						)
							assert(await team.withdraw(fact.revision));
						return result;
					},
				});
				const question: AgentQuestion = {
					peer,
					cause,
					base: version,
					revision: fact.revision,
					deadline,
					current: (tx) => pinFinding(tx, root, change.revision),
					accepts: (f) =>
						f.recordId === fact.recordId &&
						f.subject === "entrance" &&
						f.assertion === "East gate only",
					prepare(turn) {
						prepared++;
						const model = fresh("peer");
						return syntheticPeer(
							team,
							turn.claim.lease,
							{
								profile: model.profile,
								levels: model.levels,
								async *stream(c, d) {
									assert(!JSON.stringify(c).includes(secret));
									attempts.push(d.id);
									return yield* model.stream(c, d);
								},
							},
							turn.signal,
							() => {
								if (interrupt && !replacement) throw stopped;
							},
						);
					},
				};
				const agent = createAgent(
					{
						...host,
						start(turn) {
							const adapters = host.start(turn);
							return {
								...adapters,
								...(removed && replacement
									? {
											lookup: async () => ({
												actual: 1,
												result: {
													decision: {
														kind: "yield" as const,
														question: "East gate only",
													},
												},
											}),
										}
									: {}),
								reply: {
									maximum: 1,
									run: async () => {
										replies++;
										throw Error("Unexpected reply");
									},
								},
								policy: async (p) => {
									if (p.kind !== "call") return "allow";
									if (
										(trial === "policy" || both) &&
										replacement &&
										p.name === "records.ask"
									)
										return "deny";
									if (
										(savedRead || trial === "fallbackApproval") &&
										p.name === "workspace.projects"
									) {
										if (replacement && trial === "deniedRead") return "deny";
										if (!replacement || reviewAgain) return "approval";
									}
									return "allow";
								},
							};
						},
					},
					root,
					trial === "default" || (removed && replacement)
						? services
						: {
								...sources,
								question,
								records: both
									? { ...fact, projectId: team.project, author }
									: undefined,
							},
				);
				return agent.dispatch(AbortSignal.timeout(15000));
			}
			async function inspect() {
				const questions =
					await db`select id,operation_id,requester,responder,revision,result from agent_peer_question`;
				const ledger = await db<
					Charge[]
				>`select f.operation_id,f.task,f.capability,b.spent::int,b.held::int,b.state,b.invalid,f.evidence
 from commitment_effect f join billing_usage b using(operation_id) order by f.operation_id`;
				const receipts =
					await db`select * from worker_receipt order by operation_id`;
				const [{ count }] =
					await db`select count(*)::int from delivery_receipt`;
				const [current] =
					await db`select version from commitment_artifact where current`;
				assert.equal(current.version, version);
				assert.equal(count, 0);
				assert.equal(replies, 0);
				const [total] = await db`select count(*)::int as n from billing_usage`;
				assert.equal(total.n, ledger.length);
				return { questions, ledger, receipts };
			}
			let before: Awaited<ReturnType<typeof inspect>> | undefined;
			if (interrupt) {
				await assert.rejects(dispatch(), (error) => error === stopped);
				before = await inspect();
				assert.equal(before.questions.length, 1);
				assert.equal(before.questions[0].result, null);
				assert.equal(before.receipts.length, 0);
				assert.equal((await dispatch(true)).status, "idle");
				if (trial === "withdraw") assert(await team.withdraw(fact.revision));
				if (trial === "missing")
					await db`update worker_peer_decision set operation=null`;
				if (trial === "expired")
					await db`update agent_peer_question set deadline=clock_timestamp()`;
				// Forced lease expiry only. The next service has no in-memory result.
				await db`update commitment_task set lease_end=clock_timestamp() where id=${task}`;
			}
			if (savedRead) {
				assert.equal((await dispatch()).status, "approval");
				const [stored] =
					await db`select checkpoint from commitment_task where id=${task}`;
				assert.equal(
					JSON.parse(stored.checkpoint.progress).decision.name,
					"workspace.projects",
				);
				if (reviewAgain) before = await inspect();
				if (trial === "revokeRead" || trial === "withdrawnApproval")
					assert(await team.withdraw(fact.revision));
				if (trial === "expiredApproval")
					await db`update agent_peer_question set deadline=clock_timestamp()`;
				if (trial === "missingApproval")
					await db`update worker_peer_decision set operation=null`;
				assert(await new Goals(db).wake(root, task, 1, "review/use"));
			}
			if (removed) {
				await db
					.unsafe(`create function interrupt_response() returns trigger language plpgsql as $$
 begin
 if exists(select from agent_peer_question where result is not null) then raise exception 'Interrupted planner settlement'; end if;
 return new; end $$;
 create trigger interrupt_response before update of evidence on commitment_effect
 for each row when (new.capability='compute') execute function interrupt_response();`)
					.simple();
				await assert.rejects(dispatch(), /Interrupted planner settlement/);
				before = await inspect();
				await db`drop trigger interrupt_response on commitment_effect`;
				await db`update commitment_task set lease_end=clock_timestamp() where id=${task}`;
			}
			if (both) {
				assert.equal((await dispatch()).status, "waiting");
				before = await inspect();
				assert(await new Goals(db).wake(root, task, 1, "records/resume"));
			}
			const { status } = await dispatch(
				interrupt || savedRead || both || removed,
			);
			const after = await inspect();
			if (reviewAgain) {
				const [stored] =
					await db`select checkpoint from commitment_task where id=${task}`;
				const progress = JSON.parse(stored.checkpoint.progress);
				if (trial === "approveRead")
					assert.equal(progress.decision?.name, "workspace.projects");
				else assert.equal(progress.decision, undefined);
			}
			assert.equal((await dispatch(true)).status, "idle");
			assert.deepEqual(await inspect(), after);
			return {
				...after,
				reads,
				before,
				attempts,
				prepared,
				status,
				task,
				revision: fact.revision,
				root: root.agentId,
				peer: peer.agentId,
			};
		},
		{
			recordReads: trial === "independentRecords",
			questions: true,
			privateNote: secret,
			localNotice: trial === "answer",
		},
	);
}
