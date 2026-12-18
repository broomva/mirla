import { strict as assert } from "node:assert";
import { withFindings } from "../../../apps/worker/finding-fixture";
import {
	dispatchFinding,
	type FindingModel,
	subscribeFinding,
} from "../../../apps/worker/findings";
import { pinTask } from "../../../packages/commitments/goals/agents";
import { pinFinding } from "../../../packages/memory/records";
import { brief, checkPlan, initialPlan } from "./replan-grade";
import { prepareStanding, replayStanding } from "./standing-venue";
import { venueLimits } from "./venue";
import { calendarSnapshot } from "./venue-sequence";

const budget = 4;
export function runReplan(model: FindingModel) {
	const maximum = model.maximum;
	assert(Number.isSafeInteger(maximum) && maximum > 0 && maximum * 2 <= budget);
	return withFindings(async (team) => {
		const { db, task, root, version } = team;
		const deadline = new Date(Date.now() + venueLimits.deadlineMs);
		const { goal, agent_id, calendar, secret } = await prepareStanding(
			team,
			deadline,
		);
		const privateRow = () =>
			db.begin((tx) => calendarSnapshot(tx, agent_id, calendar));
		const original = await privateRow();
		await db`update commitment_task set share=${budget},assignment=assignment||jsonb_build_object(
 'outcome',${brief}::text,'success','Reopened feasible itinerary','stop','One decision per update',
 'capabilities',jsonb_build_array('compute','initiative','records.read','publish')) where id=${task}`;
		await db`update commitment_goal set ceiling=${budget},mandate=(select assignment from commitment_task where id=${task}) where id=${goal}`;
		await db`update commitment_revision set mandate=(select assignment from commitment_task where id=${task}) where goal=${goal}`;
		await db`update commitment_artifact set artifact=${initialPlan} where version=${version}`;
		const history = [
			{ version, artifact: initialPlan, base: null as string | null },
		];
		const { venue, meeting } = JSON.parse(initialPlan);
		let source = await team.publish(
			"venue",
			JSON.stringify({ venue, meeting }),
		);
		await subscribeFinding(db, root, task, source.revision, "report", deadline);
		const receipts = new Map<
			string,
			{
				event: string;
				revision: string;
				base: string;
				version: string | null;
				outcome: string;
				actual: number;
			}
		>();
		let spent = 0,
			calls = 0;
		const reports = [];
		for (const time of ["12:00", "11:45"]) {
			const prior = source;
			const assertion = JSON.stringify({
				venue: "Cedar",
				meeting: `2027-01-12T${time}-06:00`,
			});
			source = await team.publish("venue", assertion, prior);
			const [cause] =
				await db`select id from agent_finding_event where revision=${source.revision} and recipient=${root.agentId} and sender=${team.peer.agentId} and cause=${prior.revision} and correlation=${source.recordId}`;
			assert(cause);
			const event: string = cause.id;
			const head = history[history.length - 1];
			const proposal = {
				text: null as string | null,
				operation: "",
				actual: 0,
			};
			const outcome = await dispatchFinding(
				db,
				root,
				task,
				event,
				{
					maximum,
					async decide(input, op) {
						assert.equal(calls, receipts.size);
						assert.deepEqual(input, {
							outcome: brief,
							subject: "venue",
							assertion,
							revision: source.revision,
							artifact: head.artifact,
						});
						assert(!JSON.stringify(input).includes(secret));
						const [reservation] =
							await db`select held::float8 from billing_usage where operation_id=${op} and state='started' and not invalid`;
						assert.equal(reservation.held, maximum);
						assert(spent + maximum <= budget);
						calls++;
						const { actual, decision } = structuredClone(
							await model.decide(input, op),
						);
						assert(
							Number.isSafeInteger(actual) && actual >= 0 && actual <= maximum,
						);
						proposal.operation = op;
						proposal.actual = actual;
						if (decision.kind === "yield")
							return { actual, decision: { kind: "yield" } };
						assert(
							decision.kind === "publish" &&
								typeof decision.artifact === "string" &&
								decision.artifact.trim(),
						);
						proposal.text = decision.artifact;
						return {
							actual,
							decision: { kind: "publish", artifact: proposal.text },
						};
					},
				},
				venueLimits.leaseMs,
			);
			const { operation, actual, text } = proposal;
			assert.equal(outcome, text === null ? "yielded" : "published");
			const [turn] =
				await db`select version from agent_finding_turn where task=${task} and operation_id=${operation} and event=${event}`;
			if (text !== null) {
				assert(
					turn.version && !history.some((h) => h.version === turn.version),
				);
				history.push({
					version: turn.version,
					artifact: text,
					base: head.version,
				});
			} else assert.equal(turn.version, null);
			const current = history[history.length - 1];
			for (const previous of receipts.values())
				assert(await replayStanding(team, previous.event));
			const restartIdle = await replayStanding(team, event, {
				operation,
				version: current.version,
				artifact: current.artifact,
				outcome,
				support: null,
			});
			assert(restartIdle);
			receipts.set(operation, {
				event,
				revision: source.revision,
				base: head.version,
				version: turn.version,
				outcome,
				actual,
			});
			spent += actual;
			const opened = await db.begin(async (tx) => {
				assert((await pinTask(tx, root, goal, task, true)).initiative);
				const [standing] =
					await tx`select 1 from commitment_task t join agent_finding_subscription s on s.task=t.id
 join commitment_goal g on g.id=t.goal and s.mandate=g.revision
 where t.id=${task} and t.state='waiting' and t.fence is null and t.wake_at is null and t.reason='await finding'
 and g.status='active' and clock_timestamp()<least(g.deadline,s.expires_at)`;
				assert(standing);
				const ref = await pinFinding(tx, root, source.revision);
				assert(
					ref &&
						ref.author === team.peer.agentId &&
						ref.projectId === team.project &&
						ref.recordId === prior.recordId &&
						ref.base === prior.revision &&
						ref.subject === "venue" &&
						ref.assertion === assertion,
				);
				const artifacts: (typeof current & { current: boolean })[] =
					await tx`select version,artifact,base,current,goal,resource,conflict from commitment_artifact`;
				assert.equal(artifacts.length, history.length);
				for (const h of history)
					assert.deepEqual(
						{ ...artifacts.find((a) => a.version === h.version) },
						{
							...h,
							current: h === current,
							goal,
							resource: "report",
							conflict: false,
						},
					);
				const plan = artifacts.find((a) => a.current);
				assert(plan && !plan.artifact.includes(secret));
				const rows =
					await tx`select t.operation_id,t.event,t.base,t.version,t.outcome,v.revision,b.spent::float8 as actual
 from agent_finding_turn t join agent_finding_event v on v.id=t.event join commitment_effect e using(task,operation_id) join billing_usage b using(operation_id)
 where t.task=${task} and e.capability='compute' and e.evidence=t.operation_id and b.maximum=${maximum} and b.state='settled' and not b.invalid and b.held=0
 and b.person_id=${root.personId} and b.workspace_id=${root.workspaceId} and b.goal_id=${root.goalId} and b.grant_revision=${root.grantRevision} and b.resource='tokens'`;
				assert.equal(rows.length, calls);
				assert.equal(receipts.size, calls);
				assert.equal(
					new Set(rows.map((row: { operation_id: string }) => row.operation_id))
						.size,
					calls,
				);
				for (const { operation_id, ...receipt } of rows)
					assert.deepEqual({ ...receipt }, receipts.get(operation_id));
				const [counts] =
					await tx`select (select count(*)::int from billing_usage) as bills,(select count(*)::int from commitment_effect) as effects,
 (select count(*)::int from agent_finding_turn) as turns,(select count(*)::int from delivery_receipt)+(select count(*)::int from delivery_result) as notices,
 (select count(*)::int from commitment_effect where capability<>'compute') as other`;
				assert.deepEqual(
					{ ...counts },
					{ bills: calls, effects: calls, turns: calls, notices: 0, other: 0 },
				);
				return {
					artifact: plan.artifact as string,
					version: plan.version as string,
					update: JSON.parse(ref.assertion),
					notices: counts.notices,
					// The only permitted effects are verified compute operations.
					bookings: counts.other,
				};
			});
			assert.equal(await privateRow(), original);
			const checks =
				text === null ? null : checkPlan(opened.artifact, opened.update);
			reports.push({
				...opened,
				checks,
				grade:
					checks === null ? "pending" : checks.feasible ? "passed" : "failed",
				event,
				operation,
				revision: source.revision,
				base: head.version,
				actual,
				outcome,
				restartIdle,
				maximum,
				budget,
				calls,
				spent,
				held: 0,
			});
		}
		return reports;
	});
}
