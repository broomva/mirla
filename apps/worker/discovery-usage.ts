import { isDeepStrictEqual } from "node:util";
import type { SQL, TransactionSQL } from "bun";
import { ledger } from "../../packages/commitments/goals/authority";
import type { Execution } from "../../packages/identity";

// Private adapter metadata, separate from the model input. A replacement
// session may account for the original grant but cannot rebind it.
export function discoveryRequest(
	source: Execution,
	batch: string,
	version: number,
	revision: string,
	maximum: number,
) {
	const {
		personId,
		workspaceId,
		goalId,
		sourceId,
		grantRevision,
		agentId,
		agentRevision,
	} = source;
	return {
		operationId: `discovery/${batch}`,
		batch,
		version,
		revision,
		maximum,
		resource: "tokens" as const,
		scope: {
			personId,
			workspaceId,
			goalId,
			sourceId,
			grantRevision,
			...(agentId === undefined ? {} : { agentId, agentRevision }),
		},
	};
}
export type DiscoveryRequest = ReturnType<typeof discoveryRequest>;
export type DiscoveryUsage = DiscoveryRequest & { actual: number };
export type UsageLookup = (
	operationId: string,
	signal: AbortSignal,
) => Promise<DiscoveryUsage | null>;

// Prove the historical binding even after the current cursor or grant changes.
// No snapshot, note, task or new reservation is available to this path.
async function original(
	tx: TransactionSQL,
	source: Execution,
	id: string,
	lock: boolean,
) {
	// Lock before reading the joined receipt so a waiter sees the winner's
	// committed billing state under READ COMMITTED.
	if (lock)
		await tx`select batch from worker_discovery where operation=${id} for update`;
	const [row] =
		await tx`select w.batch,w.version,w.revision,w.state,r.maximum::float8 as maximum,r.state as charge,r.spent::float8 as spent
 from worker_discovery w join personal_batch b on b.id=w.batch and b.claimed
 join personal_commitment s on s.id=b.subscription and s.kind='discovery'
 join personal_evidence ev on ev.subscription=s.id and ev.batch=b.id and ev.version=w.version
 join personal_change c on c.person_id=s.person_id and c.workspace_id=s.workspace_id and c.goal_id=s.goal_id
 and c.source=s.source and c.grant_revision=s.grant_revision and c.resource=s.resource and c.version=w.version and c.event_id=w.revision
 join billing_receipts r on r.operation_id=w.operation and r.person_id=s.person_id and r.workspace_id=s.workspace_id
 and r.goal_id=s.goal_id and r.grant_revision=s.grant_revision and r.resource='tokens' and r.parent_id is null and not r.invalid
 where w.operation=${id} and w.operation='discovery/'||w.batch::text and w.state in ('started','pending') and w.note is null
 and s.person_id=${source.personId} and s.workspace_id=${source.workspaceId} and s.goal_id=${source.goalId}
 and s.source=${source.sourceId} and s.grant_revision=${source.grantRevision}
 and w.agent_id is not distinct from ${source.agentId ?? null} and w.agent_revision is not distinct from ${source.agentRevision ?? null}
 ${lock ? tx`for share of b,s,ev,c` : tx``}`;
	if (!row) return null;
	return {
		request: discoveryRequest(
			source,
			row.batch,
			row.version,
			row.revision,
			row.maximum,
		),
		state: row.state,
		charge: row.charge,
		spent: row.spent,
	};
}

export async function reconcileDiscovery(
	db: SQL,
	source: Execution,
	id: string,
	lookup: UsageLookup,
) {
	if (typeof id !== "string" || !/^discovery\/[a-f0-9-]{36}$/.test(id))
		return "pending";
	const before = await db.begin((tx) => original(tx, source, id, false));
	if (!before) return "pending";
	if (before.state === "pending")
		return before.charge === "settled" ? "settled" : "pending";
	if (before.charge !== "started" && before.charge !== "pending")
		return "pending";
	let actual: number;
	try {
		// One local receipt read, outside database locks. A stalled adapter
		// cannot delay the caller indefinitely or settle from a late result.
		const timeout = AbortSignal.timeout(5000);
		const expired = new Promise<null>((resolve) =>
			timeout.addEventListener("abort", () => resolve(null), { once: true }),
		);
		const proof = structuredClone(
			await Promise.race([lookup(id, timeout), expired]),
		);
		if (
			!proof ||
			!Number.isSafeInteger(proof.actual) ||
			proof.actual < 0 ||
			proof.actual > before.request.maximum ||
			!isDeepStrictEqual(proof, { ...before.request, actual: proof.actual })
		)
			return "pending";
		actual = proof.actual;
	} catch {
		return "pending";
	}
	return db.begin(async (tx) => {
		// The original decision may have completed while the local proof was read.
		const current = await original(tx, source, id, true);
		if (!current || !isDeepStrictEqual(current.request, before.request))
			return "pending";
		if (current.charge === "settled")
			return current.state === "pending" && current.spent === actual
				? "settled"
				: "pending";
		if (
			current.state !== "started" ||
			(current.charge !== "started" && current.charge !== "pending")
		)
			return "pending";
		const receipt = await ledger(tx).reconcile(source, id, {
			resource: "tokens",
			actual,
		});
		if (receipt?.state !== "settled" || receipt.spent !== actual)
			throw Error("Missing usage settlement");
		const [updated] =
			await tx`update worker_discovery set state='pending' where operation=${id} and state='started' returning batch`;
		if (updated?.batch !== before.request.batch)
			throw Error("Missing discovery journal");
		return "settled";
	});
}
