import assert from "node:assert/strict";
import type { SQL } from "bun";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { pinTask } from "../../../packages/commitments/goals/agents";
import { attentionWindow } from "../../../packages/delivery/attention";
import type { AttentionRace } from "./attention";
import { reviewAttention } from "./attention-reset";
import { type Route, runAttentionRoutes } from "./attention-worker";
import { instrument } from "./silence";
import { assessWindow, day, type Sample, silenceGrade } from "./silence-grade";

type Arm = AttentionRace["arm"];
type Point = Sample & { writes: number; wakes: number; ready: boolean };
const processId = crypto.randomUUID();

// Keep evidence of even reversed writes. Eligibility changes invalidate coverage.
async function counters(db: SQL) {
	const [stats] =
		await db`select extract(epoch from clock_timestamp())::float8*1000 as stamp,
 current_database()||'/'||pg_postmaster_start_time()::text as server,
 (select count(*)::int-2 from attention_attempt where kind='model') as calls,
 (select sum(spent)::int-2 from billing_usage) as spent,
 (select sum(held)::int from billing_usage) as holds,
 count(*)::int as writes,
 count(*) filter(where relation='commitment_event')::int as wakes,
 count(*) filter(where relation in ('delivery_receipt','delivery_result'))::int as notices,
 count(*) filter(where relation not in ('identity_person','identity_goal','identity_member','identity_workspace',
 'identity_link','session','agent_identity','agent_roster','delivery_policy','delivery_topic','delivery_attention'))::int as effects,
 not exists(select from pg_tables p where schemaname='public' and tablename<>'idle_change'
 and (select count(*) from pg_trigger where tgrelid=to_regclass(format('public.%I',p.tablename))
 and tgname in ('idle_write','idle_clear') and tgenabled='O')<>2) as covered
 from idle_change`;
	return stats;
}

async function eligible(db: SQL, routes: Route[], topic: string) {
	return db.begin(async (tx) => {
		for (const { execution: e } of routes) {
			const [row] = await tx`select g.id,t.id as task from commitment_goal g
 join commitment_task t on t.goal=g.id and t.parent is null and t.revision=g.revision
 join delivery_policy p on p.goal=g.id join identity_link l on l.link_id=p.link and l.channel=p.channel
 join delivery_attention a on a.person_id=g.person_id join delivery_topic k on k.person_id=a.person_id and k.topic_id=p.offer_topic
 join agent_roster r on r.person_id=g.person_id join delivery_receipt d on d.goal=g.id
 where g.goal_id=${e.goalId} and g.person_id=${e.personId} and l.person_id=g.person_id and l.revoked_at is null
 and p.optional_suggestion and p.allowed and p.offer_topic=${topic} and p.opens_at<=clock_timestamp()
 and (r.primary_id=${e.agentId} or p.proactive_agent=${e.agentId})
 and a.history_complete and k.history_complete and a.allowance=1 and a.starts_at<=clock_timestamp()
 and clock_timestamp()<least(a.ends_at,p.closes_at,p.fresh_until,g.deadline)
 and t.wake_at is null and t.fence is null and
 ((d.outcome='limited' and g.status='active' and t.state='waiting')
 or (d.outcome='accepted' and g.status='complete' and t.state='complete'))`;
			if (!row) return false;
			const grant = await pinTask(tx, e, row.id, row.task, true);
			if (!grant.initiative || !grant.notify) return false;
		}
		return true;
	});
}

export async function observeOfferSilence(
	arm: Arm,
	duration: number,
	emit: (point: Point) => void = () => {},
	intervene?: (db: SQL) => Promise<void>,
) {
	assert(arm === "solo" || arm === "team");
	assert(Number.isSafeInteger(duration) && duration > 0 && duration <= day);
	const topic = crypto.randomUUID();
	const samples: Point[] = [];
	const controls: string[] = [];
	const actors: string[] = [];
	let before = false,
		after = false,
		stopped = false,
		activity = false;
	await syntheticTeam(
		scripted(() => wait),
		async ({ db }) => {
			let watching = false;
			try {
				const result = await reviewAttention(db, "limited", undefined, {
					arm,
					topic,
					expected: "accepted",
					async afterCommit() {
						const initial =
							await db`select a.agent_id,d.operation_id,d.outcome,d.channel
 from delivery_receipt d join commitment_effect f using(operation_id)
 join agent_task a on a.task=f.task join commitment_task t on t.id=a.task and t.goal=d.goal
 join agent_roster r on r.person_id=d.suggestion_person
 where d.suggestion_person='owner' and (a.agent_id=r.primary_id)=(d.channel='local' or ${arm === "solo"})
 order by d.outcome`;
						assert.deepEqual(
							initial.map((x: { outcome: string }) => x.outcome),
							["accepted", "limited"],
						);
						assert.notEqual(initial[0].channel, initial[1].channel);
						for (const x of initial) {
							actors.push(x.agent_id);
							controls.push(x.operation_id);
						}
						assert.equal(new Set(actors).size, arm === "team" ? 2 : 1);
						await db`update delivery_attention set response_seconds=1,backoff_seconds=3 where person_id='owner'`;
					},
					async afterReset() {},
					async observe(input) {
						const [bounds] =
							await db`select count(*)::int as covered from delivery_policy p
 join commitment_goal g on g.id=p.goal
 join identity_goal i on i.person_id=g.person_id and i.goal_id=g.goal_id
 join delivery_attention a on a.person_id=i.person_id
 join "session" s on s.id='session'
 where least(g.deadline,i.expires_at,s."expiresAt",a.ends_at,p.closes_at,p.fresh_until)
 > clock_timestamp()+interval '24 hours'`;
						assert.equal(bounds.covered, 2);
						before = true;
						await instrument(db);
						watching = true;
						const [wait] =
							await db`select extract(epoch from d.recorded_at+make_interval(secs=>a.response_seconds+a.backoff_seconds))*1000 as deadline
 from delivery_receipt d join delivery_attention a on a.person_id=d.suggestion_person
 where d.operation_id=${controls[0]} and d.recorded_at<a.starts_at`;
						const deadline = Number(wait.deadline);
						let start = -1;
						for (;;) {
							const allowance = await db.begin((tx) =>
								attentionWindow(tx, "owner"),
							);
							assert(allowance && !allowance.full);
							const statuses = await runAttentionRoutes(db, {
								...input,
								phase: "idle",
							});
							const valid = await eligible(db, input.routes, topic);
							const s = await counters(db);
							const point: Point = {
								wall: Date.now(),
								mono: Number(process.hrtime.bigint() / 1000000n),
								database: s.stamp,
								processId,
								serverId: s.server,
								eligible:
									valid &&
									s.covered &&
									s.writes === 0 &&
									statuses.every((x) => x === "idle"),
								calls: s.calls,
								spent: s.spent,
								holds: s.holds,
								effects: s.effects,
								notices: s.notices,
								writes: s.writes,
								wakes: s.wakes,
								ready: !allowance.wait_until && s.stamp >= deadline,
							};
							samples.push(point);
							emit({ ...point });
							const observed = assessWindow(samples);
							if (observed.activity || observed.gap)
								throw Error("Interrupted coverage");
							if (samples.length === 1) {
								assert(allowance.wait_until && !point.ready);
								await intervene?.(db);
							}
							if (point.ready && start < 0) start = samples.length - 1;
							const elapsed =
								start < 0 ? 0 : assessWindow(samples.slice(start)).elapsed;
							if (start >= 0 && elapsed >= duration) break;
							await db`select pg_sleep(${Math.min(intervene && samples.length === 1 ? 25 : 30000, Math.max(10, start < 0 ? deadline - s.stamp : duration - elapsed)) / 1000})`;
						}
						watching = false;
					},
				});
				assert(
					result.status === "complete" &&
						result.spent === 3 &&
						result.held === 0,
				);
				assert(!controls.includes(result.operation));
				const [fresh] = await db`select a.agent_id from delivery_receipt d
 join commitment_effect f using(operation_id) join agent_task a on a.task=f.task
 where d.operation_id=${result.operation} and d.outcome='accepted'
 and extract(epoch from d.recorded_at)*1000 > ${samples.at(-1)?.database}`;
				assert.equal(fresh.agent_id, actors[1]);
				controls.push(result.operation);
				after = true;
			} catch {
				stopped = true;
				if (watching) {
					const s = await counters(db).catch(() => null);
					activity =
						!!s && (s.calls > 0 || s.effects > 0 || s.spent > 0 || s.holds > 0);
				}
			}
		},
		true,
		true,
	);
	const ready = samples.filter((s) => s.ready);
	const window = assessWindow(samples);
	const grade =
		activity || window.activity
			? "failed"
			: silenceGrade(ready, before && !window.gap, after && duration === day);
	return {
		arm,
		actors,
		controls,
		before,
		after,
		stopped,
		grade,
		samples,
		elapsed: assessWindow(ready).elapsed,
		maximumGap: window.maximumGap,
		gap: window.gap || stopped,
		activity: grade === "failed",
	};
}

if (import.meta.main) {
	const mode = Bun.argv[2];
	assert(mode === "--short" || mode === "--24h");
	const duration = mode === "--short" ? 1000 : day;
	await Promise.all(
		(["solo", "team"] as const).map(async (arm) => {
			const write = (data: object) =>
				console.log(JSON.stringify({ arm, duration, ...data }));
			write({ stage: "start", grade: "pending" });
			const { samples, ...report } = await observeOfferSilence(
				arm,
				duration,
				(s) => write({ stage: "sample", ...s }),
			);
			write({ stage: "end", ...report, count: samples.length });
			if (
				!report.after ||
				report.grade === "failed" ||
				(duration === day && report.grade !== "passed")
			)
				process.exitCode = 1;
		}),
	);
}
