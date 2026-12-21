import { createHash } from "node:crypto";
import type { TransactionSQL } from "bun";
import { Events } from "../../packages/commitments/events";
import { ledger, pin } from "../../packages/commitments/goals/authority";
import { Delivery } from "../../packages/delivery";
import { type Execution, ExecutionDenied } from "../../packages/identity";
import {
	type DiscoveryRequest,
	discoveryRequest,
	type UsageLookup,
} from "./discovery-usage";
import type { Host } from "./index";
import {
	type OwnerDecision,
	type Snapshot,
	storeDecision,
} from "./owner-decision";
import { type OwnerContext, repeatGuard } from "./owner-repeat";
import { joined } from "./tools";

export interface Discovery {
	maximum: number;
	lookupUsage?: UsageLookup;
	ownerDecision?: OwnerDecision;
	ownerContext?: OwnerContext;
	ownerSession?: string;
	outreach?: boolean;
	read(revision: string): Promise<string | null>;
	decide(
		input: Snapshot & { notifyAllowed?: boolean },
		signal: AbortSignal,
		request: DiscoveryRequest,
	): Promise<
		// A trusted adapter can settle usage without manufacturing a decision.
		| { actual: number; note?: never; ask?: never; notify?: never }
		| {
				actual: number;
				note: string | null;
				ask?: string[];
				notify?: true;
		  }
	>;
}

export type Work = {
	batch: string;
	revision: string;
	version: number;
	resource: string;
	reason: string;
	state: string;
};
type Service = Pick<Host, "db" | "clock" | "key">;

export function matches(body: unknown, revision: string): body is string {
	return (
		typeof body === "string" &&
		Buffer.byteLength(body) <= 32768 &&
		!/[\uD800-\uDFFF]/u.test(body) &&
		createHash("sha256").update(body).digest("hex") === revision
	);
}

export function discoveryScope(
	direct: Execution,
	source: Execution,
	clock: Host["clock"],
) {
	const scope = (
		tx: TransactionSQL,
	) => tx`s.person_id=${source.personId} and s.workspace_id=${source.workspaceId}
 and s.goal_id=${source.goalId} and s.source=${source.sourceId} and s.grant_revision=${source.grantRevision}
 and s.kind='discovery'`;
	async function eligible(
		tx: TransactionSQL,
		expiry = Infinity,
		requireNotify = false,
	) {
		const a = await pin(tx, direct, true);
		const b = await pin(tx, source);
		const [row] =
			await tx`select clock_timestamp() as now,exists(select from commitment_goal
 where person_id=${direct.personId} and workspace_id=${direct.workspaceId} and goal_id=${direct.goalId} and status='active') as assigned`;
		return (
			a.initiative &&
			b.initiative &&
			(!requireNotify || (a.notify && b.notify)) &&
			!row.assigned &&
			Math.max(row.now.getTime(), Date.now(), clock().getTime()) <
				Math.min(
					expiry,
					a.mandateExpiresAt.getTime(),
					b.mandateExpiresAt.getTime(),
					a.sessionExpiresAt?.getTime() ?? Infinity,
					b.sessionExpiresAt?.getTime() ?? Infinity,
				)
		);
	}
	async function current(tx: TransactionSQL, w: Work, requireNotify = false) {
		// Take the intake lock before opening the proof snapshot. Even a gapped
		// change can invalidate the old snapshot without advancing the cursor.
		await tx`select s.id from personal_commitment s join personal_batch b on b.subscription=s.id
 where b.id=${w.batch} and ${scope(tx)} for update of s`;
		const [proof] =
			await tx`select s.expires_at from personal_batch b join personal_commitment s on s.id=b.subscription
 join personal_evidence ev on ev.batch=b.id and ev.subscription=s.id and ev.version=s.cursor
 join personal_change c on c.person_id=s.person_id and c.workspace_id=s.workspace_id and c.goal_id=s.goal_id
 and c.source=s.source and c.grant_revision=s.grant_revision and c.resource=s.resource and c.version=ev.version
 where ${scope(tx)} and b.id=${w.batch} and b.claimed and s.state='active' and s.reason=${w.reason}
 and s.resource=${w.resource} and c.event_id=${w.revision} and c.version=${w.version}
 and not exists(select from personal_change n where n.person_id=s.person_id and n.workspace_id=s.workspace_id
 and n.goal_id=s.goal_id and n.source=s.source and n.grant_revision=s.grant_revision and n.resource=s.resource and n.version>c.version)
 for share of b,ev,c`;
		if (!proof) return false;
		return eligible(tx, proof.expires_at.getTime(), requireNotify);
	}
	return { scope, eligible, current };
}

// Only the latest signed snapshot is eligible. The journal binds the original
// batch and cursor even if another version arrives while the adapter is running.
export async function discover(
	host: Service,
	direct: Execution,
	source: Execution,
	adapter: Discovery,
	signal: AbortSignal,
) {
	const { db, clock, key } = host;
	const maximum = adapter.maximum;
	const { scope, eligible, current } = discoveryScope(direct, source, clock);
	const denied = new ExecutionDenied();
	const work = await db
		.begin(async (tx) => {
			signal.throwIfAborted();
			if (!(await eligible(tx))) return;
			const events = new Events(joined(tx), key, clock);
			const claim = await events.discover(source);
			if (claim) {
				const { changes } = await events.evidence(source, claim.batch);
				const latest = changes.at(-1);
				if (!latest || latest.version !== claim.cursor)
					throw Error("Missing discovery evidence");
				await tx`insert into worker_discovery(batch,revision,version,agent_id,agent_revision)
 values(${claim.batch},${latest.id},${latest.version},${source.agentId ?? null},${source.agentRevision ?? null})`;
			}
			// Retire only provably obsolete, unstarted work. Never drop uncertain starts.
			const now = new Date(Math.max(Date.now(), clock().getTime()));
			await tx`with stale as (
 select w.batch from worker_discovery w join personal_batch b on b.id=w.batch
 join personal_commitment s on s.id=b.subscription where ${scope(tx)} and w.state='ready'
 and w.agent_id is not distinct from ${source.agentId ?? null} and w.agent_revision is not distinct from ${source.agentRevision ?? null}
 and (s.cursor>w.version or exists(select from personal_change n where n.person_id=s.person_id
 and n.workspace_id=s.workspace_id and n.goal_id=s.goal_id and n.source=s.source
 and n.grant_revision=s.grant_revision and n.resource=s.resource and n.version>w.version) or s.state='cancelled' or s.expires_at<=greatest(clock_timestamp(),${now}))
 for update of w skip locked)
 update worker_discovery w set state='obsolete' from stale where w.batch=stale.batch`;
			const [row] = await tx<
				Work[]
			>`select w.*,s.resource,s.reason from worker_discovery w join personal_batch b on b.id=w.batch
 join personal_commitment s on s.id=b.subscription where ${scope(tx)} and w.state in ('ready','started','pending')
 and w.agent_id is not distinct from ${source.agentId ?? null} and w.agent_revision is not distinct from ${source.agentRevision ?? null}
 order by (w.state='ready' and s.state='active' and s.cursor=w.version and s.expires_at>clock_timestamp()) desc,w.checked_at nulls first,w.batch limit 1`;
			signal.throwIfAborted();
			if (claim && !(await eligible(tx))) throw denied;
			if (row?.state === "ready") {
				// Keep contended work visible without waiting on a starter that needs the subscription lock.
				const [available] =
					await tx`select batch from worker_discovery where batch=${row.batch} and state='ready' for update skip locked`;
				if (!available) return "busy" as const;
				await tx`update worker_discovery set checked_at=clock_timestamp() where batch=${row.batch}`;
			}
			signal.throwIfAborted();

			return row;
		})
		.catch((error) => {
			if (error instanceof ExecutionDenied) return denied;
			throw error;
		});
	if (work instanceof ExecutionDenied) return "denied";
	if (!work) return "idle";
	if (work === "busy") return "pending";
	if (work.state !== "ready") return "pending";
	const { batch, revision, resource, reason } = work;
	const request = discoveryRequest(
		source,
		batch,
		work.version,
		revision,
		maximum,
	);
	const operation = request.operationId;
	const authorized = async (tx: TransactionSQL, requireNotify = false) => {
		return current(tx, work, requireNotify).catch((error) => {
			if (error instanceof ExecutionDenied) return false;
			throw error;
		});
	};
	if (!(await db.begin(authorized))) return "pending";
	signal.throwIfAborted();
	const body = await adapter.read(revision);
	if (!matches(body, revision)) return "pending";

	// No inference under a database lock. Only the caller that committed a
	// fresh billing start may contact the model. Unknown starts stay held.
	const started = await db
		.begin(async (tx) => {
			const [ready] =
				await tx`select 1 from worker_discovery where batch=${batch} and revision=${revision} and state='ready' for update`;
			if (!ready) return false;
			const billing = ledger(tx);
			await billing.reserve(source, {
				operationId: operation,
				resource: "tokens",
				maximum,
			});
			if (!(await billing.start(source, operation)))
				throw Error("Discovery already started");
			await tx`update worker_discovery set operation=${operation},state='started' where batch=${batch}`;
			if (!(await current(tx, work))) throw new ExecutionDenied();
			signal.throwIfAborted();
			return true;
		})
		.catch((error) => {
			if (error instanceof ExecutionDenied) return false;
			if (error instanceof Error && error.message === "Budget unavailable")
				return "budget";
			throw error;
		});
	if (started === "budget") return "budget";
	if (!started) return "pending";
	const permission = await db.begin(async (tx) => {
		const [receipt] =
			await tx`select 1 from billing_receipts where operation_id=${operation} and state='started' and not invalid
 and not exists(select from billing_cancellations where person_id=${source.personId} and workspace_id=${source.workspaceId} and goal_id=${source.goalId}) for share`;
		if (!receipt) return null;
		const notifyAllowed =
			!!adapter.ownerDecision && (await authorized(tx, true));
		if (!notifyAllowed && !(await authorized(tx))) return null;
		const route =
			adapter.outreach && notifyAllowed
				? await Delivery.discoveryRoute(tx, batch, direct)
				: null;
		return { notifyAllowed, route };
	});
	const contact = permission !== null && !signal.aborted;
	const snapshot = { revision, resource, reason, body };
	let result: Awaited<ReturnType<Discovery["decide"]>> | undefined;
	if (contact) {
		try {
			result = structuredClone(
				await adapter.decide(
					adapter.ownerDecision
						? { ...snapshot, notifyAllowed: permission?.notifyAllowed }
						: { ...snapshot },
					signal,
					request,
				),
			);
		} catch {
			// The provider may have accepted the original operation.
		}
	}
	const actual = contact ? result?.actual : 0;
	if (
		typeof actual !== "number" ||
		!Number.isSafeInteger(actual) ||
		actual < 0 ||
		actual > maximum
	) {
		await db.begin((tx) =>
			ledger(tx).settle(source, operation, {
				resource: "tokens",
				actual: null,
			}),
		);
		return "pending";
	}
	const note = result?.note;
	const valid =
		note === null ||
		(typeof note === "string" &&
			!!note.trim() &&
			Buffer.byteLength(note) <= 4096 &&
			!note.includes("\0") &&
			!/[\uD800-\uDFFF]/u.test(note));
	let proof = false;
	if (contact && !signal.aborted && (await db.begin(authorized))) {
		try {
			proof = matches(await adapter.read(revision), revision);
		} catch {
			// Failure to refresh cannot erase the known cost of a completed decision.
		}
	}
	return db.begin(async (tx) => {
		// A late usage receipt can win this race. It closes billing only.
		const [active] =
			await tx`select 1 from worker_discovery where operation=${operation} and batch=${batch} and state='started' for update`;
		if (!active) return "pending";
		const billing = ledger(tx);
		const receipt = await billing.reconcile(source, operation, {
			resource: "tokens",
			actual,
		});
		if (receipt?.state !== "settled" || receipt.spent !== actual)
			throw Error("Missing discovery settlement");
		const [cancelled] =
			await tx`select 1 from billing_cancellations where person_id=${source.personId} and workspace_id=${source.workspaceId} and goal_id=${source.goalId}`;
		const allowed = contact && !cancelled && (await authorized(tx));

		let outcome =
			!allowed || signal.aborted ? "withheld" : !proof ? "pending" : "done";
		if (outcome === "done" && result && result.ask !== undefined) {
			const canAsk = async (client: TransactionSQL) =>
				(await authorized(client, true)) && !signal.aborted;
			outcome =
				adapter.ownerDecision &&
				permission?.notifyAllowed &&
				note === null &&
				Object.keys(result).every(
					(key) =>
						["actual", "note", "ask"].includes(key) ||
						(key === "notify" &&
							adapter.outreach === true &&
							result.notify === true),
				) &&
				(await authorized(tx, true))
					? await storeDecision(
							tx,
							adapter.ownerDecision,
							snapshot,
							result.ask,
							batch,
							source.personId,
							canAsk,
							adapter.ownerContext
								? repeatGuard(
										adapter.ownerContext,
										adapter.ownerDecision,
										source,
										batch,
										work.version,
										snapshot,
										matches,
										canAsk,
									)
								: undefined,
						)
					: "withheld";
		} else if (outcome === "done" && !valid) outcome = "pending";
		// Only this transition may attempt the local notice. Once the journal
		// leaves started, even a previously private request is ineligible.
		let delivery: string | undefined;
		if (
			outcome === "requested" &&
			adapter.outreach &&
			result?.notify === true
		) {
			const route = permission?.route;
			if (!route) delivery = "denied";
			else {
				// Destination and private work commit together. A failed local insert
				// must preserve the settled cost and private request without retrying.
				try {
					delivery = await tx.savepoint((client) =>
						Delivery.deliverDiscovery(
							client,
							direct,
							source,
							batch,
							route,
							(client) => authorized(client, true),
							signal,
						),
					);
				} catch {
					delivery = "pending";
				}
			}
		}
		const state = outcome === "requested" ? "done" : outcome;
		const [saved] =
			await tx`update worker_discovery set state=${state},note=${state === "done" ? note : null} where batch=${batch} and operation=${operation} and state='started' and revision=${revision} and version=${work.version} returning batch`;
		if (!saved) throw Error("Missing discovery journal");
		if (delivery) return delivery;
		return outcome === "done" ? (note === null ? "quiet" : "noted") : outcome;
	});
}
