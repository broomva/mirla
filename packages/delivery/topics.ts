import type { SQL, TransactionSQL } from "bun";

// Caller holds delivery_attention through receipt insertion or decision commit.
async function current(tx: TransactionSQL, person: string, topic: string) {
	const [row] = await tx`select history_complete from delivery_topic
 where person_id=${person} and topic_id=${topic} for share`;
	if (!row) return null;
	const [latest] =
		await tx`select event_id,ordinal,action from delivery_topic_decision
 where person_id=${person} and topic_id=${topic} order by ordinal desc limit 1`;
	return { complete: row.history_complete, latest };
}

export async function topicStatus(
	tx: TransactionSQL,
	person: string,
	topic: string | null,
) {
	if (!topic) {
		// Legacy people without a catalog keep allowance-only routing.
		const [registered] =
			await tx`select 1 from delivery_topic where person_id=${person} limit 1`;
		return registered ? "pending" : "open";
	}
	const state = await current(tx, person, topic);
	if (!state?.complete) return "pending";
	return state.latest?.action === "decline" ? "closed" : "open";
}

type Decision = {
	personId: string;
	sessionId: string;
	topicId: string;
	eventId: string;
	ordinal: number;
} & ({ action: "decline" } | { action: "reopen"; declineId: string });

const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

// Trusted intake supplies immutable event IDs and source order, never arrival order.
// A reopen must also refer to the exact outstanding decline.
export async function recordTopicDecision(
	db: SQL,
	decision: Decision,
): Promise<boolean> {
	const { personId, sessionId, topicId, eventId, ordinal, action } = decision;
	const declineId = decision.action === "reopen" ? decision.declineId : null;
	if (
		!personId ||
		!sessionId ||
		!uuid.test(topicId) ||
		!uuid.test(eventId) ||
		!Number.isSafeInteger(ordinal) ||
		ordinal < 1 ||
		!(
			action === "decline" ||
			(action === "reopen" && declineId && uuid.test(declineId))
		)
	)
		return false;
	return db.begin(async (tx) => {
		const [owner] =
			await tx`select 1 from "session" s join identity_person p on s."userId"=p.person_id
 where s.id=${sessionId} and p.person_id=${personId} and not p.paused for share`;
		if (!owner) return false;
		const [locked] =
			await tx`select 1 from delivery_attention where person_id=${personId}
 and current_setting('transaction_isolation')='read committed' for update`;
		if (!locked) return false;
		const state = await current(tx, personId, topicId);
		if (!state || ordinal <= Number(state.latest?.ordinal ?? 0)) return false;
		if (
			action === "reopen" &&
			(!state.complete ||
				state.latest?.action !== "decline" ||
				state.latest.event_id !== declineId)
		)
			return false;
		const [saved] = await tx`insert into delivery_topic_decision
 (person_id,topic_id,event_id,ordinal,action,decline_id)
 select ${personId},${topicId},${eventId},${ordinal},${action},${declineId}
 from "session" where id=${sessionId} and "expiresAt">clock_timestamp()
 on conflict do nothing returning 1`;
		return !!saved;
	});
}
