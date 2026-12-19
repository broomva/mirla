import type { TransactionSQL } from "bun";

// A separate statement after the lock sees the preceding winner at READ COMMITTED.
// Keep the lock through the local receipt insert. No model input.
export async function attentionWindow(tx: TransactionSQL, person: string) {
	const [policy] =
		await tx`select history_complete and current_setting('transaction_isolation')='read committed' as complete
 from delivery_attention
 where person_id=${person} for update`;
	if (!policy?.complete) return null;
	const [window] =
		await tx`select starts_at::text as start,ends_at::text as end_time,
 (select count(*) from (select 1 from delivery_receipt s
 where s.outcome='accepted' and s.suggestion_person=a.person_id
 and s.recorded_at>=a.starts_at and s.recorded_at<a.ends_at limit a.allowance) used) >= allowance as full
 from delivery_attention a where person_id=${person}`;
	return window;
}
