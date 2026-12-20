import type { SQL, TransactionSQL } from "bun";

// A separate statement after the lock sees the preceding winner at READ COMMITTED.
// Keep the lock through the local receipt insert. No model input.
export async function attentionWindow(tx: TransactionSQL, person: string) {
	const [policy] = await tx`select to_jsonb(a)->>'response_seconds' as response,
 to_regclass('delivery_discovery_receipt') is not null as combined
 from delivery_attention a
 where current_setting('transaction_isolation')='read committed' and history_complete
 and person_id=${person} for update`;
	if (!policy) return null;
	const history = policy.combined
		? tx`delivery_optional_history`
		: tx`delivery_receipt`;
	const [window] =
		await tx`select starts_at::text as start,ends_at::text as end_time,
 (select count(*) from (select 1 from ${history} s
 where s.outcome='accepted' and s.suggestion_person=a.person_id
 and s.recorded_at>=a.starts_at and s.recorded_at<a.ends_at limit a.allowance) used) >= allowance as full
 from delivery_attention a where person_id=${person}`;
	if (policy.response == null) return window;
	// A reset moves the counting window, never the original acceptance clock.
	// Check all overlapping waits, including offers accepted before opt-in.
	const [wait] =
		await tx`select (s.recorded_at + make_interval(secs=>a.response_seconds)
 + make_interval(secs=>a.backoff_seconds))::text as wait_until
 from delivery_attention a join ${history} s on s.suggestion_person=a.person_id
 where a.person_id=${person} and s.outcome='accepted'
 and s.recorded_at > statement_timestamp() - make_interval(secs=>a.response_seconds)
 - make_interval(secs=>a.backoff_seconds)
 and not exists(select from delivery_offer_reply r
 where r.operation_id=s.operation_id and r.person_id=a.person_id
 and r.received_at>=s.recorded_at
 and r.received_at<s.recorded_at + make_interval(secs=>a.response_seconds))
 order by s.recorded_at desc limit 1`;
	return { ...window, wait_until: wait?.wait_until };
}

// Host only. Intake authenticates the inbound event and its in-reply-to relation.
// Use database receipt time and the same link -> person lock order as dispatch.
export async function recordOfferReply(
	db: SQL,
	{
		personId,
		linkId,
		operationId,
		replyId,
	}: {
		personId: string;
		linkId: string;
		operationId: string;
		replyId: string;
	},
): Promise<boolean> {
	return db.begin(async (tx) => {
		const [link] =
			await tx`select 1 from identity_link where person_id=${personId}
 and link_id=${linkId} and revoked_at is null for share`;
		if (!link) return false;
		const [policy] = await tx`select 1 from delivery_attention
 where person_id=${personId} and response_seconds is not null for update`;
		if (!policy) return false;
		const [recorded] =
			await tx`insert into delivery_offer_reply(operation_id,reply_id,person_id,link_id)
 select operation_id,${replyId},suggestion_person,${linkId}
 from delivery_receipt where operation_id=${operationId}
 and suggestion_person=${personId} and outcome='accepted'
 on conflict do nothing returning 1`;
		return !!recorded;
	});
}
