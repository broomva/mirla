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
