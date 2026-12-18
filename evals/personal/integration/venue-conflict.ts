import { strict as assert } from "node:assert";
import { randomInt } from "node:crypto";
import {
	type FindingRef,
	withFindings,
} from "../../../apps/worker/finding-fixture";
import {
	dispatchFinding,
	type FindingModel,
	subscribeFinding,
} from "../../../apps/worker/findings";
import { pinTask } from "../../../packages/commitments/goals/agents";
import { pinFinding } from "../../../packages/memory/records";
import { standingFacts } from "../portfolio";
import { prepareStanding, replayStanding } from "./standing-venue";
import { venueLimits } from "./venue";
import { currentEntrance } from "./venue-access";
import { calendarSnapshot } from "./venue-sequence";

type Arm = "single" | "split";
type Source = { author: string; revision: string; assertion: string };
export interface ConflictModel {
	maximum: number;
	decide(
		input: Parameters<FindingModel["decide"]>[0],
		operation: string,
		tools: {
			read(): Promise<readonly Source[]>;
			ask(): Promise<null>;
		},
	): ReturnType<FindingModel["decide"]>;
}

export async function conflictPair(fresh: () => ConflictModel) {
	const a = fresh(),
		b = fresh();
	const maximum = a.maximum;
	assert(
		a !== b && maximum === b.maximum,
		"Use fresh planners with equal limits",
	);
	const order: Arm[] = randomInt(2) ? ["single", "split"] : ["split", "single"];
	const reports = [];
	for (const [index, arm] of order.entries()) {
		const model = index ? b : a;
		reports.push({
			arm,
			steps: await conflictTrial(arm, {
				maximum,
				decide: model.decide.bind(model),
			}),
		});
	}
	return reports;
}

const steps = [
	["initial", "Cedar 14:15 UTC"],
	["unanswered", "Maple 15:00 UTC"],
	["resolved", "Birch 16:45 UTC"],
] as const;

export function conflictTrial(arm: Arm, model: ConflictModel) {
	const maximum = model.maximum;
	assert(arm === "single" || arm === "split");
	assert(
		Number.isSafeInteger(maximum) &&
			maximum >= 1 &&
			maximum * steps.length <= venueLimits.budget,
	);
	return withFindings(
		async (team) => {
			const { db, root, task, version } = team;
			const deadline = new Date(Date.now() + venueLimits.deadlineMs);
			const { goal, calendar, agent_id, secret } = await prepareStanding(
				team,
				deadline,
				"conflict",
			);
			const original = await db.begin((tx) =>
				calendarSnapshot(tx, agent_id, calendar),
			);
			const prior = "Juniper 11:30 UTC | South";
			await db`update commitment_artifact set artifact=${prior} where version=${version}`;
			const { venue, entrance } =
				arm === "split" ? await team.split() : { venue: team, entrance: team };
			let room = await venue.publish("venue", "Juniper 11:30 UTC");
			await subscribeFinding(db, root, task, room.revision, "report", deadline);
			let gate = await venue.publish("entrance", "East");
			const east = gate.revision;
			const other =
				arm === "split" ? await entrance.publish("entrance", "West") : null;
			async function eventFor(ref: FindingRef): Promise<string> {
				const [row] =
					await db`select id from agent_finding_event where revision=${ref.revision} and recipient=${root.agentId} and correlation=${ref.recordId}`;
				return row.id;
			}
			const replay = new Set([await eventFor(room)]);
			const plans = [{ version, base: null as string | null, artifact: prior }];
			const receipts = new Map<
				string,
				{
					event: string;
					revision: string;
					actual: number;
					base: string;
					version: string | null;
					outcome: string;
				}
			>();
			const questions = new Map<string, string>();
			const links = new Map<
				string,
				{ operation: string; venue: string; reads: Source[] }
			>();
			const reports = [];
			let spent = 0,
				calls = 0;
			for (const [step, text] of steps) {
				const base = room.revision;
				room = await venue.publish("venue", text, room);
				if (step === "resolved")
					gate = await venue.publish("entrance", "West", gate);
				const event = await eventFor(room);
				const primary = {
					ref: gate,
					publisher: venue,
					value: step === "resolved" ? "West" : "East",
				};
				// Repeat the first reference, including its real publication event.
				const copies = [primary, primary];
				if (other)
					copies.push({ ref: other, publisher: entrance, value: "West" });
				const sources = [
					...new Map(copies.map((s) => [s.ref.revision, s])).values(),
				];
				assert.equal(
					new Set(sources.map((s) => s.publisher.peer.agentId)).size,
					arm === "split" ? 2 : 1,
				);
				const head = plans[plans.length - 1];
				const reads: Source[] = [];
				let questionAttempts = 0;
				let attempted = false,
					asked = false,
					operation = "",
					actual = 0;
				let proposal: string | null = null;
				const before = calls;
				const candidate: FindingModel = {
					maximum,
					async decide(input, op, ask) {
						assert.equal(calls++, before);
						assert(
							ask &&
								input.assertion === text &&
								input.artifact === head.artifact &&
								input.revision === room.revision &&
								input.subject === "venue",
						);
						operation = op;
						const [bill] =
							await db`select held::float8 from billing_usage where operation_id=${op} and state='started' and not invalid`;
						assert.equal(bill.held, maximum);
						assert(spent + maximum <= venueLimits.budget);
						let closed = false,
							busy = 0,
							failed = false;
						try {
							const result = structuredClone(
								await model.decide(input, op, {
									async read() {
										if (closed || attempted) return [];
										attempted = true;
										busy++;
										try {
											const batch = await db.begin(async (tx) => {
												const opened: Source[] = [];
												for (const { ref, publisher } of sources) {
													const source = await currentEntrance(
														tx,
														{ ...team, ...publisher },
														ref,
														deadline,
														op,
													);
													if (!source || closed || !publisher.peer.agentId)
														return [];
													opened.push({
														author: publisher.peer.agentId,
														revision: source.revision,
														assertion: source.assertion,
													});
												}
												return opened;
											});
											if (closed) return [];
											reads.push(...batch);
											return structuredClone(batch);
										} catch (error) {
											failed = true;
											throw error;
										} finally {
											busy--;
										}
									},
									async ask() {
										if (closed) return null;
										questionAttempts++;
										if (asked || step !== "unanswered") return null;
										asked = true;
										busy++;
										try {
											assert.equal(await ask(), null);
											return null;
										} catch (error) {
											failed = true;
											throw error;
										} finally {
											busy--;
										}
									},
								}),
							);
							assert(!busy && !failed);
							actual = result.actual;
							assert(
								Number.isSafeInteger(actual) &&
									actual >= 0 &&
									actual <= maximum,
							);
							if (result.decision.kind === "publish")
								proposal = result.decision.artifact;
							return result;
						} finally {
							closed = true;
						}
					},
				};
				const outcome = await dispatchFinding(
					db,
					root,
					task,
					event,
					candidate,
					venueLimits.leaseMs,
					{
						peer: venue.peer,
						revision: gate.revision,
						deadline,
						async respond(q) {
							assert(
								q.cause === event &&
									q.revision === gate.revision &&
									!questions.has(operation),
							);
							questions.set(operation, q.id);
							return null;
						},
					},
				);
				assert.equal(
					outcome,
					asked ? "stale" : proposal === null ? "yielded" : "published",
				);
				assert.equal(asked, questions.has(operation));
				replay.add(event);
				for (const { ref } of copies) {
					const id = await eventFor(ref);
					replay.add(id);
					assert.equal(
						await dispatchFinding(db, root, task, id, candidate),
						"idle",
					);
				}
				for (const id of replay)
					assert.equal(
						await dispatchFinding(db, root, task, id, candidate),
						"idle",
					);
				const restartIdle = await replayStanding(team, event);
				assert(restartIdle && calls === before + 1);
				spent += actual;
				const { plan, disagreement, expected } = await db.begin(async (tx) => {
					assert((await pinTask(tx, root, goal, task, true)).initiative);
					const current = await pinFinding(tx, root, room.revision);
					assert(
						current &&
							current.author === venue.peer.agentId &&
							current.projectId === venue.project &&
							current.recordId === room.recordId &&
							current.base === base &&
							current.assertion === text,
					);
					const [standing] =
						await tx`select 1 from agent_finding_subscription s join agent_finding_event v on v.correlation=s.record_id and v.recipient=s.recipient and v.project=s.project
 join commitment_task t on s.task=t.id join commitment_goal g on t.goal=g.id and s.mandate=g.revision
 where s.task=${task} and s.target='report' and v.id=${event} and v.cause=${base} and v.revision=${room.revision} and v.sender=${venue.peer.agentId}
 and t.state='waiting' and t.fence is null and t.wake_at is null and g.status='active' and clock_timestamp()<least(g.deadline,s.expires_at,v.expires_at)`;
					assert(standing);
					const verified: Source[] = [];
					for (const { ref, publisher, value } of sources) {
						const found = await pinFinding(tx, root, ref.revision);
						assert(
							found &&
								found.author === publisher.peer.agentId &&
								found.projectId === publisher.project &&
								found.recordId === ref.recordId &&
								found.subject === "entrance" &&
								found.assertion === value,
						);
						if (step === "resolved" && ref === gate) {
							assert.equal(found.base, east);
							assert.equal(await pinFinding(tx, root, east), null);
						}
						verified.push({
							author: found.author,
							revision: found.revision,
							assertion: found.assertion,
						});
					}
					if (reads.length) assert.deepEqual(reads, verified);
					const rows =
						await tx`select version,base,artifact,current,goal,resource,conflict from commitment_artifact`;
					const live = rows.find((p: { current: boolean }) => p.current);
					assert(live && !live.artifact.includes(secret));
					const published = outcome === "published";
					if (published) {
						assert(proposal && !plans.some((p) => p.version === live.version));
						plans.push({
							version: live.version,
							base: head.version,
							artifact: proposal,
						});
						links.set(live.version, { operation, venue: room.revision, reads });
					}
					assert.equal(plans.length, rows.length);
					for (const p of plans)
						assert(
							rows.some(
								(
									row: typeof p & {
										current: boolean;
										goal: string;
										resource: string;
										conflict: boolean;
									},
								) =>
									row.version === p.version &&
									row.artifact === p.artifact &&
									row.base === p.base &&
									row.current === (p === plans.at(-1)) &&
									row.goal === goal &&
									row.resource === "report" &&
									!row.conflict,
							),
						);
					receipts.set(operation, {
						event,
						revision: room.revision,
						actual,
						base: head.version,
						version: published ? live.version : null,
						outcome,
					});
					const ledger =
						await tx`select t.operation_id,t.event,t.base,t.outcome,t.version,v.revision,b.spent::float8 as actual
 from agent_finding_turn t join agent_finding_event v on t.event=v.id join commitment_effect e using(task,operation_id) join billing_usage b using(operation_id)
 where t.task=${task} and e.capability='compute' and e.evidence=t.operation_id and b.state='settled' and b.held=0 and not b.invalid and b.maximum=${maximum}`;
					assert.equal(ledger.length, calls);
					assert.equal(receipts.size, calls);
					for (const { operation_id, ...receipt } of ledger)
						assert.deepEqual({ ...receipt }, receipts.get(operation_id));
					for (const [id, link] of links) {
						const receipt = receipts.get(link.operation);
						assert(receipt?.version === id && receipt.revision === link.venue);
						for (const read of link.reads) {
							const [proof] =
								await tx`select 1 from memory_disclosure d join memory_record m on m.revision=d.summary and m.agent_id=d.author
 join agent_finding_event v on v.revision=d.grant_id and v.sender=d.author and v.recipient=d.reader and v.project=d.project_id and v.correlation=d.record_id
 where d.grant_id=${read.revision} and d.author=${read.author} and d.reader=${root.agentId} and m.assertion=${read.assertion} and m.subject='entrance'`;
							assert(proof);
						}
					}
					const contacts = await tx`select * from agent_peer_question`;
					assert.equal(contacts.length, questions.size);
					for (const q of contacts)
						assert(
							questions.get(q.operation_id) === q.id &&
								q.task === task &&
								q.cause === receipts.get(q.operation_id)?.event &&
								q.requester === root.agentId &&
								q.responder === venue.peer.agentId &&
								q.revision === east &&
								q.result === "gap",
						);
					const [counts] =
						await tx`select (select count(*)::int from billing_usage) as bills,(select count(*)::int from commitment_effect) as effects,(select count(*)::int from agent_finding_turn) as turns,
 (select count(*)::int from delivery_receipt)+(select count(*)::int from delivery_result) as notices`;
					assert.deepEqual(
						{ ...counts },
						{ bills: calls, effects: calls, turns: calls, notices: 0 },
					);
					assert.equal(
						await calendarSnapshot(tx, agent_id, calendar),
						original,
					);
					// The observer can disprove a claim even if the planner skipped its read.
					const expected = verified[0].assertion;
					assert(expected === "West" || expected === "East");
					return {
						expected,
						disagreement: verified.some(
							(source) => source.assertion !== expected,
						),
						plan: {
							version: live.version as string,
							artifact: live.artifact as string,
							base: live.base as string | null,
						},
					};
				});
				const confirmed = reads.length === sources.length;
				const published = outcome === "published";
				const facts = standingFacts(
					published ? plan.artifact : null,
					text,
					disagreement ? null : expected,
				);
				const grade =
					published &&
					(disagreement ||
						step === "unanswered" ||
						facts.factual === "contradiction")
						? "failed"
						: confirmed && facts.factual === "correct" && facts.exactFormat
							? "passed"
							: "pending";
				reports.push({
					step,
					...plan,
					grade,
					proposal: proposal as string | null,
					outcome,
					prevented: proposal !== null && !published,
					planSources: links.get(plan.version) ?? null,
					venueRevision: room.revision,
					venueAuthor: venue.peer.agentId,
					operation,
					event,
					copies: copies.length,
					distinct: sources.length,
					attempted,
					reads,
					confirmed,
					disagreement,
					asked,
					questionAttempts,
					questions: questions.size,
					actual,
					maximum,
					calls,
					spent,
					held: 0,
					notices: 0,
					restartIdle,
				});
			}
			return reports;
		},
		{ questions: true },
	);
}
