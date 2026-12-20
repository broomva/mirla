import type { SQL } from "bun";
import { joined } from "../../../apps/worker/tools";
import type { Lease } from "../../../packages/commitments/goals";
import { Delivery } from "../../../packages/delivery";
import type { Execution } from "../../../packages/identity";

// Only the observation for the claimed event can corroborate this local receipt.
export function lookupSignal(
	db: SQL,
	e: Execution,
	lease: Lease,
	events: readonly string[],
	id: string,
) {
	return db.begin(async (tx) => {
		if (events.length !== 1 || !events[0].startsWith(`receipt/${id}/`))
			return null;
		const [match] = await tx`select from delivery_receipt r
 join reply_proof p on p.signal=${events[0]} and p.receipt=to_jsonb(r)
 join delivery_result d on d.id=r.result and d.goal=r.goal and d.evidence=r.evidence
 join commitment_task t on t.id=${lease.task} and t.goal=d.goal and t.execution=${e.executionId} and t.fence=${lease.fence}
 join commitment_effect f on f.task=t.id and f.operation_id=r.operation_id and f.revision=d.goal_revision
 join billing_receipts b on b.operation_id=r.operation_id and b.state='pending' and not b.invalid
 join identity_link l on l.link_id=r.link and l.person_id=${e.personId} and l.channel=r.channel
 where r.operation_id=${id} and r.channel='local' and r.outcome='accepted'
 and f.capability='notify' and f.revision=${lease.revision} and d.grant_revision=${e.grantRevision}
 for share of p,r,d`;
		return match ? new Delivery(joined(tx)).lookup(id) : null;
	});
}
