import type { TransactionSQL } from "bun";
import type { Execution } from "../../packages/identity";
import {
	type OwnerDecision,
	type Question,
	type Snapshot,
	validDecisionText,
} from "./owner-decision";

// The host locks immutable local source facts. The key includes every
// decision-relevant distinction that may not appear in the displayed text.
export type OwnerContext = (
	tx: TransactionSQL,
	ref: Omit<Snapshot, "body">,
) => Promise<{ body: string; key: string } | null>;

function equivalent(a: Question, b: Question) {
	return (
		a.question === b.question &&
		Array.isArray(b.choices) &&
		a.choices.length === b.choices.length &&
		a.choices.every((c) => b.choices.includes(c))
	);
}

export function repeatGuard(
	context: OwnerContext,
	reader: OwnerDecision,
	source: Execution,
	batch: string,
	version: number,
	snapshot: Snapshot,
	matches: (body: unknown, revision: string) => boolean,
	authorized: (tx: TransactionSQL) => Promise<boolean>,
) {
	const { revision, resource, reason } = snapshot;
	return async (tx: TransactionSQL, question: Question) => {
		const now = await context(tx, { revision, resource, reason });
		if (
			!now ||
			now.body !== snapshot.body ||
			!validDecisionText(now.key, 1024) ||
			!(await authorized(tx))
		)
			return false;
		const key = now.key;
		for (let prior = version - 1; prior > 0 && version - prior <= 8; prior--) {
			// Each step must have been admitted under the very same subscription
			// and assignment. Coalesced versions still need individual evidence.
			const [row] =
				await tx`select c.event_id as revision,w.batch,w.version,w.state
 from personal_batch active join personal_commitment s on s.id=active.subscription
 join personal_evidence e on e.subscription=s.id and e.version=${prior}
 join personal_batch b on b.subscription=s.id and b.id=e.batch and b.claimed
 join worker_discovery w on w.batch=b.id and w.version>=e.version and w.version<=${version}
 join personal_change c on c.person_id=s.person_id and c.workspace_id=s.workspace_id and c.goal_id=s.goal_id
 and c.source=s.source and c.grant_revision=s.grant_revision and c.resource=s.resource and c.version=e.version
 join billing_receipts r on r.operation_id=w.operation and r.operation_id='discovery/'||w.batch::text
 and r.person_id=${source.personId} and r.workspace_id=${source.workspaceId} and r.goal_id=${source.goalId}
 and r.grant_revision=${source.grantRevision} and r.resource='tokens' and r.state='settled' and not r.invalid and r.parent_id is null
 where active.id=${batch} and (w.version<>e.version or w.revision=c.event_id)
 and w.agent_id is not distinct from ${source.agentId ?? null} and w.agent_revision is not distinct from ${source.agentRevision ?? null}
 for share`;
			if (!row) return true;
			const ref = { revision: row.revision, resource, reason };
			const previous = await context(tx, { ...ref });
			if (
				!previous ||
				previous.key !== key ||
				!matches(previous.body, ref.revision)
			)
				return true;
			if (!(await authorized(tx))) return false;
			const past = await reader(tx, { ...ref, body: previous.body });
			if (!past || !equivalent(question, past)) return true;
			if (!(await authorized(tx))) return false;
			if (row.version !== prior) continue;
			if (row.state !== "done" && row.state !== "withheld") return true;
			const [saved] =
				await tx`select question,choices from worker_owner_decision where batch=${row.batch}
 and revision=${row.revision} and owner_id=${source.personId} for share`;
			if (!saved) {
				if (row.state === "withheld") continue;
				return true;
			}
			if (row.state !== "done" || !equivalent(question, saved)) return true;
			// Only the existence of a valid receipt matters, never the chosen value.
			const [proof] = await tx`select 1 from worker_owner_resolution a
 join worker_owner_decision q on q.batch=a.batch and q.revision=a.revision
 join worker_discovery w on w.batch=q.batch and w.revision=q.revision
 where a.batch=${row.batch} and a.revision=${row.revision} and w.note is null
 and (a.choice is null or q.choices ? a.choice) for share`;
			return !proof;
		}
		return true;
	};
}
