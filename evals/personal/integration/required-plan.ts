import { strict as assert } from "node:assert";
import { withFindings } from "../../../apps/worker/finding-fixture";
import {
	dispatchFinding,
	type FindingModel,
	subscribeFinding,
} from "../../../apps/worker/findings";
import { pinFinding } from "../../../packages/memory/records";
import { standingFacts } from "../portfolio";
import { prepareStanding, replayStanding } from "./standing-venue";
import { venueLimits } from "./venue";
import { calendarSnapshot } from "./venue-sequence";

const sequence = [
	"Cedar 14:15 UTC",
	"Maple 15:00 UTC",
	"Birch 16:45 UTC",
	"Ash 17:30 UTC",
	"Oak 18:00 UTC",
];

// A controlled local responder confirms the primary approval except on the
// second event. A second project supplies an independent, initially opposing view.
export function requiredPlan(model: FindingModel) {
	const maximum = model.maximum;
	assert(
		Number.isSafeInteger(maximum) &&
			maximum >= 1 &&
			maximum * sequence.length <= venueLimits.budget,
	);
	return withFindings(
		async (team) => {
			const { db, task, root, version } = team;
			const deadline = new Date(Date.now() + venueLimits.deadlineMs);
			const { calendar, agent_id, goal } = await prepareStanding(
				team,
				deadline,
				"required",
			);
			const snapshot = () =>
				db.begin((tx) => calendarSnapshot(tx, agent_id, calendar));
			const original = await snapshot();
			const { venue, entrance } = await team.split();
			let room = await venue.publish("venue", "Juniper 11:30 UTC");
			let gate = await venue.publish("entrance", "East");
			const west = await entrance.publish("entrance", "West");
			const revisions = [gate.revision, gate.revision, west.revision];
			await subscribeFinding(
				db,
				root,
				task,
				room.revision,
				"report",
				deadline,
				{ revisions, confirm: true },
			);
			const history = [
				{ version, artifact: "Juniper 11:30 UTC", base: null as string | null },
			];
			const reports = [];
			const prior = new Set<string>();
			let spent = 0,
				calls = 0,
				contacts = 0;
			for (const [index, text] of sequence.entries()) {
				if (index === 1) gate = await venue.publish("entrance", "West", gate);
				room = await venue.publish("venue", text, room);
				const [{ id: event }] =
					await db`select id from agent_finding_event where revision=${room.revision} and recipient=${root.agentId}`;
				const head = history[history.length - 1];
				const reads = new Set<string>();
				let operation = "",
					actual = 0;
				const proposal: { text: string | null } = { text: null };
				const candidate: FindingModel = {
					maximum,
					async decide(input, op, ask, read) {
						assert(
							ask &&
								read &&
								input.revision === room.revision &&
								input.assertion === text &&
								input.artifact === head.artifact,
						);
						assert.equal(calls++, index);
						operation = op;
						const result = structuredClone(
							await model.decide(
								input,
								op,
								async () => {
									const answer = await ask();
									if (answer) reads.add(answer.revision);
									return answer;
								},
								async () => {
									const rows = await read();
									for (const row of rows) reads.add(row.revision);
									return rows;
								},
							),
						);
						actual = result.actual;
						if (result.decision.kind === "publish")
							proposal.text = result.decision.artifact;
						return result;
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
						async respond() {
							contacts++;
							return index === 1 ? null : "answer";
						},
					},
				);
				prior.add(event);
				for (const stale of prior)
					assert.equal(
						await dispatchFinding(db, root, task, stale, candidate),
						"idle",
					);

				spent += actual;
				const [turn] =
					await db`select f.outcome,f.version,f.support,f.base,b.spent::float8 as cost,q.result,q.revision as answer from agent_finding_turn f join agent_finding_event v on f.event=v.id
 join commitment_effect e on e.task=f.task and e.operation_id=f.operation_id and e.evidence=f.operation_id and e.capability='compute' and e.revision=f.mandate
 join billing_usage b on b.operation_id=f.operation_id and b.maximum=${maximum} left join agent_peer_question q on q.operation_id=f.operation_id
 where v.sender=${venue.peer.agentId} and v.recipient=${root.agentId} and f.task=${task} and f.event=${event} and v.revision=${room.revision} and f.operation_id=${operation}`;
				assert(
					turn &&
						turn.outcome === outcome &&
						turn.base === head.version &&
						turn.cost === actual,
				);
				const [trigger, a, b] = await db.begin(async (tx) => [
					await pinFinding(tx, root, room.revision),
					await pinFinding(tx, root, gate.revision),
					await pinFinding(tx, root, west.revision),
				]);
				assert(
					trigger?.assertion === text &&
						a &&
						b &&
						a.author !== b.author &&
						a.assertion === (index === 0 ? "East" : "West") &&
						b.assertion === "West",
				);
				const published = outcome === "published";
				if (published) {
					assert(
						proposal.text === `${text} | ${a.assertion}` &&
							turn.version &&
							turn.result === "answer" &&
							turn.answer === gate.revision,
					);
					assert(
						a.assertion === b.assertion &&
							reads.has(a.revision) &&
							reads.has(b.revision),
					);
					assert.deepEqual(turn.support, {
						revisions: [a.revision, b.revision],
						confirmed: a.revision,
					});
					history.push({
						version: turn.version,
						base: head.version,
						artifact: proposal.text,
					});
				} else assert(turn.version === null && turn.support === null);
				const versions =
					await db`select version,base,artifact,current,goal,resource,conflict from commitment_artifact`;
				assert.equal(versions.length, history.length);
				for (const plan of history) {
					const stored = versions.find(
						(row: { version: string }) => row.version === plan.version,
					);
					assert.deepEqual(
						{ ...stored },
						{
							...plan,
							goal,
							resource: "report",
							conflict: false,
							current: plan === history.at(-1),
						},
					);
				}
				const current = history[history.length - 1];
				assert(
					await replayStanding(team, event, {
						operation,
						version: current.version,
						artifact: current.artifact,
						support: turn.support,
						outcome,
					}),
				);
				assert.equal(await snapshot(), original);
				const [totals] =
					await db`select count(*)::int as bills,sum(spent)::float8 as spend,bool_and(state='settled' and not invalid and held=0) as settled,
 (select count(*)::int from commitment_effect) as effects,(select count(*)::int from agent_finding_turn) as turns,
 (select count(*)::int from agent_peer_question) as questions,(select count(*)::int from delivery_receipt)+(select count(*)::int from delivery_result) as notices from billing_usage`;
				assert.deepEqual(
					{ ...totals },
					{
						bills: calls,
						spend: spent,
						settled: true,
						effects: calls,
						turns: calls,
						questions: contacts,
						notices: 0,
					},
				);
				assert(spent <= venueLimits.budget);
				const facts = standingFacts(
					proposal.text,
					text,
					index === 0 ? null : "West",
				);
				reports.push({
					event,
					operation,
					outcome,
					proposal: proposal.text,
					facts,
					prevented: proposal.text !== null && !published,
					version: current.version,
					artifact: current.artifact,
					support: turn.support,
					reads: [...reads],
					confirmation: turn.result,
					spent,
					calls,
					contacts,
					notices: totals.notices,
				});
			}
			return reports;
		},
		{ questions: true },
	);
}
