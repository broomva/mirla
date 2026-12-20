import assert from "node:assert/strict";
import { isAbsolute } from "node:path";
import type { SQL } from "bun";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import {
	recordOfferReply,
	recordTopicDecision,
} from "../../../packages/delivery";
import type { AttentionRace } from "./attention";
import { reviewAttention } from "./attention-reset";

type Trial = "reply-only" | "reopen-only" | "both" | "withdraw";
type Arm = AttentionRace["arm"];

async function observe(db: SQL, arm: Arm, trial: Trial, planner?: string) {
	const topic = crypto.randomUUID();
	const decline = {
		personId: "owner",
		sessionId: "session",
		topicId: topic,
		eventId: crypto.randomUUID(),
		ordinal: 1,
		action: "decline" as const,
	};
	const lost = trial === "reply-only" || trial === "reopen-only";
	// The lost acknowledgement forces natural lease expiry before a new claim.
	const response = trial === "reopen-only" ? 1 : 300;
	const report = await reviewAttention(
		db,
		lost ? "lost" : trial === "withdraw" ? "withdraw" : "limited",
		planner,
		{
			arm,
			topic,
			expected:
				trial === "withdraw"
					? "denied"
					: trial === "both"
						? "accepted"
						: "limited",
			async afterCommit() {
				// First race isolates the one-slot allowance. Decline before lost response recovery.
				const initial =
					await db`select outcome from delivery_receipt order by outcome`;
				assert.deepEqual(
					[...initial],
					[{ outcome: "accepted" }, { outcome: "limited" }],
				);
				assert(await recordTopicDecision(db, decline));
			},
			async afterReset() {
				// Apply the response wait retroactively to the winner in the prior window.
				await db`update delivery_attention set response_seconds=${response},backoff_seconds=600 where person_id='owner'`;
				if (trial !== "reply-only") {
					assert(
						await recordTopicDecision(db, {
							...decline,
							action: "reopen",
							declineId: decline.eventId,
							eventId: crypto.randomUUID(),
							ordinal: 2,
						}),
					);
				}
				if (trial !== "reopen-only") {
					const [winner] =
						await db`select operation_id,link from delivery_receipt where outcome='accepted'`;
					assert(
						await recordOfferReply(db, {
							personId: "owner",
							operationId: winner.operation_id,
							linkId: winner.link,
							replyId: crypto.randomUUID(),
						}),
					);
				}
			},
		},
	);
	// Derive actor, cost and route from committed operations rather than fixture names.
	const ledger = [
		...(await db`select b.goal_id as goal,b.operation_id as operation,f.capability,
 a.agent_id as actor,a.agent_id=r.primary_id as "primary",b.spent::int,b.held::int,
 d.outcome,d.channel,d.result,d.link,p.proactive_agent=a.agent_id as consent
 from billing_usage b join commitment_effect f using(operation_id)
 join commitment_task t on t.id=f.task join agent_task a on a.task=t.id
 join commitment_goal g on g.id=t.goal and g.goal_id=b.goal_id and g.person_id=b.person_id
 join agent_roster r on r.person_id=b.person_id join delivery_policy p on p.goal=t.goal
 left join delivery_receipt d on d.operation_id=b.operation_id and d.goal=g.id
 where b.person_id='owner' and p.offer_topic=${topic} and a.root_id=a.agent_id
 order by b.goal_id,b.operation_id`),
	];
	assert.equal(ledger.length, 6);
	assert.equal(
		new Set(ledger.map((x) => x.actor)).size,
		arm === "team" ? 2 : 1,
	);
	for (const row of report.original) {
		const ops = ledger.filter((x) => x.goal === row.goal);
		const count = row.goal === report.goal ? 2 : 1;
		for (const capability of ["compute", "notify"])
			assert.equal(
				ops.filter((x) => x.capability === capability).length,
				count,
			);
		for (const op of ops) {
			assert.equal(op.primary, arm === "solo" || row.goal === "train");
			if (!op.primary) assert.equal(op.consent, true);
			if (op.capability === "notify") {
				if (op.operation !== row.operation)
					assert.equal(op.operation, report.operation);
				assert.equal(op.channel, row.goal === "train" ? "local" : "alternate");
				assert.equal(
					op.outcome,
					op.operation === row.operation ? row.outcome : report.outcome,
				);
			}
		}
	}
	assert.equal(
		new Set(ledger.filter((x) => x.result).map((x) => x.result)).size,
		3,
	);
	const original = report.original.find((x) => x.accepted);
	assert(original);
	const [window] =
		await db`select old.recorded_at<a.starts_at and fresh.recorded_at>=a.starts_at as reset,
 fresh.recorded_at>=old.recorded_at+make_interval(secs=>a.response_seconds) as expired,
 fresh.recorded_at<old.recorded_at+make_interval(secs=>a.response_seconds+a.backoff_seconds) as within,
 old.link<>fresh.link as distinct_routes
 from delivery_receipt old join delivery_attention a on a.person_id=old.suggestion_person
 join delivery_receipt fresh on fresh.suggestion_person=a.person_id
 where old.operation_id=${original.operation} and fresh.operation_id=${report.operation}`;
	assert.deepEqual(window, {
		reset: true,
		expired: trial === "reopen-only",
		within: true,
		distinct_routes: true,
	});
	const [history] = await db`select
 (select count(*)::int from delivery_topic_decision where topic_id=${topic}) as decisions,
 (select count(*)::int from delivery_offer_reply r join delivery_receipt d using(operation_id)
 where d.operation_id=${original.operation} and r.person_id=d.suggestion_person and r.received_at>=d.recorded_at and r.received_at<d.recorded_at+make_interval(secs=>${response})) as replies`;
	assert.deepEqual(history, {
		decisions: trial === "reply-only" ? 1 : 2,
		replies: trial === "reopen-only" ? 0 : 1,
	});
	return { ...report, ledger, history, window };
}

export async function runAttentionTeam(
	arm: Arm,
	trial: Trial,
	planner?: string,
) {
	assert(arm === "team" || arm === "solo");
	assert(["reply-only", "reopen-only", "both", "withdraw"].includes(trial));
	if (planner !== undefined) assert(isAbsolute(planner));
	let report!: Awaited<ReturnType<typeof observe>>;
	await syntheticTeam(
		scripted(() => wait),
		async ({ db }) => {
			report = await observe(db, arm, trial, planner);
		},
		false,
		true,
	);
	return report;
}
