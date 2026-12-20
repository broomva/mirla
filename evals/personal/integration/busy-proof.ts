import type { SQL } from "bun";
import { joined } from "../../../apps/worker/tools";
import type { Lease } from "../../../packages/commitments/goals";
import { Delivery } from "../../../packages/delivery";
import type { Execution } from "../../../packages/identity";

// The destination has a single receipt per operation. Multiple observations
// can corroborate it, but they never select the operation or change its scope.
export async function lookupSignal(
	db: SQL,
	e: Execution,
	lease: Lease,
	events: readonly string[],
	id: string,
) {
	await db`insert into reply_claim values(${lease.fence},${lease.task},${lease.revision},${id},${JSON.stringify(events)}::text::jsonb)`;
	const signals = events.filter((event) => event.startsWith(`receipt/${id}/`));
	if (!signals.length) return null;
	return db.begin(async (tx) => {
		const [match] = await tx`select from delivery_receipt r
 join reply_proof p on p.receipt=to_jsonb(r)
 join commitment_event ev on ev.event_id=p.signal and ev.observed_by=${lease.fence}
 and ev.task=${lease.task} and ev.revision=${lease.revision}
 and ev.event_id in (select jsonb_array_elements_text(${JSON.stringify(signals)}::text::jsonb))
 join delivery_result d on d.id=r.result and d.goal=r.goal and d.evidence=r.evidence
 join commitment_task t on t.id=${lease.task} and t.goal=d.goal and t.execution=${e.executionId} and t.fence=${lease.fence}
 join commitment_goal g on g.id=t.goal and g.revision=t.revision and g.revision=${lease.revision}
 join commitment_effect f on f.task=t.id and f.operation_id=r.operation_id and f.revision=d.goal_revision
 join billing_receipts b on b.operation_id=r.operation_id and b.state='pending' and not b.invalid
 join identity_link l on l.link_id=r.link and l.person_id=${e.personId} and l.channel=r.channel
 where r.operation_id=${id} and r.channel='local' and r.outcome='accepted'
 and f.capability='notify' and f.revision=${lease.revision} and d.grant_revision=${e.grantRevision}
 limit 1 for update of g for share of p,r,d,t,ev`;
		return match ? new Delivery(joined(tx)).lookup(id) : null;
	});
}
