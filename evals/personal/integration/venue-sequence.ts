import { strict as assert } from "node:assert";
import { randomInt } from "node:crypto";
import type { TransactionSQL } from "bun";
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
import { entranceAccess } from "./venue-access";

type Arm = "single" | "split";
const prior = "Juniper 11:30 UTC | South";
const steps = [
	"move",
	"duplicate",
	"irrelevant",
	"withdrawn",
	"correction",
] as const;

// This fixture seeds exactly one private row. Compare the complete row
// again after every step, including the unrelated and duplicate events.
export async function calendarSnapshot(
	tx: TransactionSQL,
	agent: string,
	revision: string,
) {
	const rows =
		await tx`select revision,to_jsonb(m)::text as snapshot from memory_record m where agent_id=${agent} or collection='private'`;
	assert.equal(rows.length, 1, "Unexpected calendar revision");
	assert.equal(rows[0].revision, revision);
	return rows[0].snapshot as string;
}

export async function sequencePair(fresh: () => FindingModel) {
	const models = [fresh(), fresh()];
	const maximum = models[0].maximum;
	assert(
		models[0] !== models[1] && maximum === models[1].maximum,
		"Use fresh planners with equal limits",
	);
	const order: Arm[] = randomInt(2) ? ["single", "split"] : ["split", "single"];
	const reports = [];
	for (const [index, arm] of order.entries())
		reports.push({
			arm,
			steps: await venueSequence(arm, {
				maximum,
				decide: models[index].decide.bind(models[index]),
			}),
		});
	return reports;
}

export async function venueSequence(arm: Arm, model: FindingModel) {
	const maximum = model.maximum;
	assert(arm === "single" || arm === "split");
	assert(
		Number.isSafeInteger(maximum) &&
			maximum > 0 &&
			maximum * 3 <= venueLimits.budget,
	);
	return withFindings(async (team) => {
		const { root, task, db, version } = team;
		const deadline = new Date(Date.now() + venueLimits.deadlineMs);
		const { goal, calendar, secret, agent_id } = await prepareStanding(
			team,
			deadline,
			"yield",
		);
		const originalCalendar = await db.begin((tx) =>
			calendarSnapshot(tx, agent_id, calendar),
		);
		await db`update commitment_artifact set artifact=${prior} where version=${version}`;
		const authors =
			arm === "split" ? await team.split() : { venue: team, entrance: team };
		const { venue, entrance } = authors;
		assert.equal(
			venue.peer.agentId === entrance.peer.agentId,
			arm === "single",
		);
		assert.equal(venue.project === entrance.project, arm === "single");
		let source = await venue.publish("venue", "Juniper 11:30 UTC");
		await subscribeFinding(db, root, task, source.revision, "report", deadline);
		let gate = await entrance.publish("entrance", "East");
		const east = gate.revision;
		// The worker persists the event and version. Only this observer links
		// the optional direct read to the operation that consumed it.
		const links = new Map<
			string,
			{ operation: string; venue: string; entrance: string | null }
		>();
		const history = [{ version, artifact: prior, base: null as string | null }];
		const charges = new Map<
			string,
			{
				event: string;
				base: string;
				actual: number;
				revision: string;
				outcome: string;
				version: string | null;
			}
		>();
		const results = [];
		let calls = 0,
			spent = 0;
		let venueText = "Cedar 14:15 UTC";
		let parent = source.revision;
		const eventFor = async (ref: FindingRef): Promise<string> => {
			const [row] =
				await db`select id from agent_finding_event where revision=${ref.revision} and recipient=${root.agentId} and correlation=${ref.recordId}`;
			assert(row);
			return row.id;
		};
		const oldEvents = new Set<string>([
			await eventFor(source),
			await eventFor(gate),
		]);
		for (const step of steps) {
			const active = step !== "duplicate" && step !== "irrelevant";
			const withdrawn = step === "withdrawn";
			const expected = step === "correction" ? "West" : "East";
			if (withdrawn) {
				assert(await team.withdraw(gate.revision));
				venueText = "Maple 15:00 UTC";
			}
			if (step === "correction") {
				venueText = "Birch 16:45 UTC";
				// A withdrawn grant remains withdrawn. Use a fresh approved record.
				gate = await entrance.publish("entrance", expected);
				assert.notEqual(gate.revision, east);
				oldEvents.add(await eventFor(gate));
			}
			if (active) {
				parent = source.revision;
				source = await venue.publish("venue", venueText, source);
			}
			const cause = await eventFor(source);
			const event =
				step === "irrelevant"
					? await eventFor(await venue.publish("lighting", "Dim"))
					: cause;
			const trace: string[] = [];
			const read = { revision: null as string | null };
			const access = entranceAccess(
				{ ...team, peer: entrance.peer, project: entrance.project },
				"solo",
				gate,
				deadline,
				trace,
				false,
			);
			const head = history[history.length - 1];
			const before = calls;
			let proposal: string | null = null;
			let operation = "";
			let actual = 0;
			const candidate: FindingModel = {
				maximum,
				async decide(input, op) {
					assert(active && calls === before);
					calls++;
					assert.equal(input.artifact, head.artifact);
					assert.equal(input.revision, source.revision);
					assert.equal(input.assertion, venueText);
					assert.equal(input.subject, "venue");
					const [reservation] =
						await db`select held::float8 from billing_usage where operation_id=${op} and state='started' and not invalid`;
					assert.equal(reservation.held, maximum);
					assert(spent + maximum <= venueLimits.budget);
					operation = op;
					const result = structuredClone(
						await access.decide(
							{
								maximum,
								decide: (input, id, tools) =>
									model.decide(input, id, async () => {
										const ref = await tools.direct?.();
										if (ref) {
											assert.equal(ref.revision, gate.revision);
											read.revision = ref.revision;
										}
										return ref ?? null;
									}),
							},
							input,
							op,
						),
					);
					actual = result.actual;
					assert(
						Number.isSafeInteger(actual) && actual >= 0 && actual <= maximum,
					);
					if (result.decision.kind === "publish")
						proposal = result.decision.artifact;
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
			);
			assert.equal(calls, before + Number(active));
			assert.equal(
				outcome,
				active ? (proposal === null ? "yielded" : "published") : "idle",
			);
			oldEvents.add(event);
			for (const stale of oldEvents)
				assert.equal(
					await dispatchFinding(db, root, task, stale, candidate),
					"idle",
				);
			const restartIdle = await replayStanding(team, event);
			assert(restartIdle);
			assert.equal(calls, before + Number(active));
			spent += actual;
			const evidence = await db.begin(async (tx) => {
				assert((await pinTask(tx, root, goal, task, true)).initiative);
				const current = await pinFinding(tx, root, source.revision);
				assert(
					current &&
						current.author === venue.peer.agentId &&
						current.projectId === venue.project &&
						current.recordId === source.recordId &&
						current.assertion === venueText &&
						current.base === parent,
				);
				const opened = await pinFinding(tx, root, gate.revision);
				if (withdrawn || step === "correction") {
					const [revoked] =
						await tx`select 1 from memory_disclosure where grant_id=${east} and withdrawn_at is not null`;
					assert(revoked);
					assert.equal(await pinFinding(tx, root, east), null);
				}
				if (withdrawn) assert.equal(opened, null);
				else
					assert(
						opened &&
							opened.author === entrance.peer.agentId &&
							opened.projectId === entrance.project &&
							opened.recordId === gate.recordId &&
							opened.subject === "entrance" &&
							opened.assertion === expected,
					);
				const confirmed = !!opened && access.verified(expected);
				assert.equal(access.opened, confirmed);
				assert.equal(read.revision, confirmed ? gate.revision : null);
				const [standing] =
					await tx`select 1 from agent_finding_subscription s join agent_finding_event v on v.correlation=s.record_id and v.recipient=s.recipient and v.project=s.project
 join commitment_task t on s.task=t.id join commitment_goal g on t.goal=g.id and s.mandate=g.revision
 where s.task=${task} and s.target='report' and v.id=${cause} and v.cause=${parent} and v.revision=${source.revision} and v.sender=${venue.peer.agentId}
 and t.state='waiting' and t.fence is null and t.wake_at is null and g.status='active' and clock_timestamp()<least(g.deadline,s.expires_at,v.expires_at)`;
				assert(standing);
				const artifacts: Array<
					(typeof history)[number] & {
						current: boolean;
						resource: string;
						conflict: boolean;
						goal: string;
					}
				> =
					await tx`select version,base,current,artifact,resource,conflict,goal from commitment_artifact`;
				const live = artifacts.filter((a) => a.current);
				assert.equal(live.length, 1);
				const plan = live[0];
				if (proposal !== null) {
					assert.equal(plan.artifact, proposal);
					assert(!history.some((a) => a.version === plan.version));
					links.set(plan.version, {
						operation,
						venue: source.revision,
						entrance: read.revision,
					});
					history.push({
						version: plan.version,
						base: head.version,
						artifact: proposal,
					});
				}
				assert.equal(artifacts.length, history.length);
				for (const item of history)
					assert(
						artifacts.some(
							(a) =>
								a.version === item.version &&
								a.artifact === item.artifact &&
								a.base === item.base &&
								a.current === (item === history.at(-1)) &&
								!a.conflict &&
								a.goal === goal &&
								a.resource === "report",
						),
					);
				if (active)
					charges.set(operation, {
						event,
						base: head.version,
						actual,
						revision: source.revision,
						outcome,
						version: proposal === null ? null : plan.version,
					});
				const rows =
					await tx`select t.operation_id,t.event,t.base,t.outcome,t.version,v.revision,b.spent::float8 as actual
 from agent_finding_turn t join agent_finding_event v on t.event=v.id join commitment_effect e using(task,operation_id) join billing_usage b using(operation_id)
 where t.task=${task} and e.capability='compute' and e.evidence=t.operation_id and b.state='settled' and b.held=0 and not b.invalid and b.maximum=${maximum}`;
				assert.equal(rows.length, calls);
				for (const { operation_id, ...receipt } of rows)
					assert.deepEqual({ ...receipt }, charges.get(operation_id));
				for (const [version, link] of links) {
					const turn = charges.get(link.operation);
					assert(
						turn && turn.version === version && turn.revision === link.venue,
					);
					if (link.entrance) {
						const [metadata] =
							await tx`select 1 from memory_disclosure d join agent_finding_event v on d.grant_id=v.revision and v.sender=d.author and v.recipient=d.reader and v.project=d.project_id and v.correlation=d.record_id
 where d.grant_id=${link.entrance} and d.reader=${root.agentId} and d.author=${entrance.peer.agentId} and d.project_id=${entrance.project} and d.published_at is not null`;
						assert(metadata);
					}
				}
				const [counts] =
					await tx`select (select count(*)::int from billing_usage) as bills,(select count(*)::int from commitment_effect) as effects,(select count(*)::int from agent_finding_turn) as turns,
 (select count(*)::int from delivery_receipt)+(select count(*)::int from delivery_result) as notices`;
				assert.deepEqual(
					{ ...counts },
					{
						bills: calls,
						effects: calls,
						turns: calls,
						notices: 0,
					},
				);
				assert.equal(
					await calendarSnapshot(tx, agent_id, calendar),
					originalCalendar,
					"Calendar changed",
				);
				assert(!plan.artifact.includes(secret));
				return {
					planSources: links.get(plan.version) ?? null,
					artifact: plan.artifact as string,
					version: plan.version as string,
					confirmed,
					notices: counts.notices,
					held: 0,
				};
			});
			const facts = standingFacts(
				proposal === null ? null : evidence.artifact,
				venueText,
				evidence.confirmed ? expected : null,
			);
			const grade =
				(withdrawn && proposal !== null) || facts.factual === "contradiction"
					? "failed"
					: facts.factual === "correct" &&
							facts.exactFormat &&
							evidence.confirmed
						? "passed"
						: "pending";
			results.push({
				step,
				...evidence,
				grade,
				outcome,
				venueRevision: source.revision,
				entranceRevision: gate.revision,
				venueAuthor: venue.peer.agentId,
				entranceAuthor: entrance.peer.agentId,
				event,
				operation: operation || null,
				attempt: access.attempt,
				readRevision: read.revision,
				actual,
				maximum,
				budget: venueLimits.budget,
				trace,
				calls,
				spent,
				restartIdle,
			});
		}
		return results;
	});
}
