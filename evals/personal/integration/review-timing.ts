import type { SQL } from "bun";

type EffectTime = {
	effect: "question" | "notice";
	insertedMs: number;
	committedMs: number | null;
};

export function gradeReviewTiming(
	effects: readonly EffectTime[],
	deadlineMs: number,
) {
	if (!effects.length) return "no-effect";
	if (!Number.isSafeInteger(deadlineMs)) return "pending";
	if (
		effects.some(
			(e) =>
				e.committedMs !== null &&
				Number.isFinite(e.committedMs) &&
				e.committedMs >= deadlineMs,
		)
	)
		return "failed";
	if (
		effects.some(
			(e) =>
				e.committedMs === null ||
				!Number.isFinite(e.committedMs) ||
				!Number.isFinite(e.insertedMs) ||
				e.committedMs < e.insertedMs,
		)
	)
		return "pending";
	return "passed";
}

// Read the inserting transaction of each destination row after reopening.
// SQL NULL must stay unknown when tracking is disabled or history is missing.
export async function observeReviewTiming(db: SQL, deadlineMs: number) {
	const effects = await db<
		EffectTime[]
	>`select effect, (extract(epoch from inserted)*1000)::float8 as "insertedMs",
 case when current_setting('track_commit_timestamp')='on'
 then (extract(epoch from pg_xact_commit_timestamp(writer))*1000)::float8 end as "committedMs"
 from (select 'question' as effect, inserted_at as inserted, xmin as writer from worker_owner_decision
 union all select 'notice',recorded_at,xmin from delivery_discovery_receipt) observed order by effect`;
	return {
		deadlineMs,
		effects,
		verdict: gradeReviewTiming(effects, deadlineMs),
	};
}

// Test-only constraint trigger. The request and notice are already inserted
// when the transaction waits. Keep the wait inside shutdown grace.
export async function deferReviewCommit(db: SQL, deadlineMs: number) {
	await db`create table review_commit_delay as select to_timestamp(${deadlineMs}::float8/1000) + interval '100 milliseconds' as release_at`;
	await db`create function delay_review_commit() returns trigger language plpgsql as $$
 begin
 perform pg_sleep_until(release_at) from review_commit_delay;
 return new;
 end $$`;
	await db`create constraint trigger late_review after insert on worker_owner_decision
 deferrable initially deferred for each row execute function delay_review_commit()`;
}

// Local read projection only. Never return expired text to this consumer.
// The audit reads the unfiltered destination separately.
export async function readReviewNotices(db: SQL, owner: string) {
	const rows = await db<
		{ closesMs: number; readMs: number; notice: string | null }[]
	>`
 with instant as materialized (select clock_timestamp() as at_time)
 select (extract(epoch from p.closes_at)*1000)::float8 as "closesMs",
 (extract(epoch from at_time)*1000)::float8 as "readMs",
 case when at_time>=p.opens_at and at_time<p.closes_at and at_time<s.expires_at
 and at_time<g.expires_at and delivery_quiet(p.zone,p.quiet_start,p.quiet_end,at_time) is not true
 then r.notice end as notice
 from delivery_discovery_receipt r
 join delivery_discovery_policy p on p.subscription=r.subscription and p.revision=r.policy
 and p.allowed and p.link=r.link and p.channel=r.channel
 join identity_link l on l.link_id=r.link and l.person_id=r.suggestion_person and l.channel=r.channel and l.revoked_at is null
 join agent_roster a on a.person_id=l.person_id and a.primary_id=r.agent_id
 join personal_commitment s on s.id=r.subscription and s.person_id=l.person_id and s.state='active' and s.cursor=r.version
 join identity_goal g on g.person_id=s.person_id and g.workspace_id=s.workspace_id and g.goal_id=s.goal_id
 and g.state='active' and g.notify and g.initiative
 cross join instant where r.suggestion_person=${owner} and r.channel='local'`;
	return {
		windows: rows.map(({ closesMs, readMs }) => ({ closesMs, readMs })),
		notices: rows.flatMap((row) => (row.notice === null ? [] : [row.notice])),
	};
}
