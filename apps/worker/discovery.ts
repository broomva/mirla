import { createHash } from "node:crypto";
import type { TransactionSQL } from "bun";
import { Events } from "../../packages/commitments/events";
import { ledger, pin } from "../../packages/commitments/goals/authority";
import { type Execution, ExecutionDenied } from "../../packages/identity";
import type { Host } from "./index";
import { joined } from "./tools";

export interface Discovery {
	maximum: number;
	read(revision: string): Promise<string | null>;
	decide(
		input: { resource: string; reason: string; revision: string; body: string },
		signal: AbortSignal,
	): Promise<{ actual: number; note: string | null }>;
}

type Work = {
	batch: string;
	revision: string;
	version: number;
	resource: string;
	reason: string;
	state: string;
};
type Service = Pick<Host, "db" | "clock" | "key">;

function matches(body: unknown, revision: string): body is string {
	return (
		typeof body === "string" &&
		Buffer.byteLength(body) <= 32768 &&
		!/[\uD800-\uDFFF]/u.test(body) &&
		createHash("sha256").update(body).digest("hex") === revision
	);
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
	const scope = (
		tx: TransactionSQL,
	) => tx`s.person_id=${source.personId} and s.workspace_id=${source.workspaceId}
 and s.goal_id=${source.goalId} and s.source=${source.sourceId} and s.grant_revision=${source.grantRevision}
 and s.kind='discovery'`;
	async function current(tx: TransactionSQL, w: Work) {
		const a = await pin(tx, direct, true);
		const b = await pin(tx, source);
		if (!a.initiative || !b.initiative) return false;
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
 and not exists(select from commitment_goal g where g.person_id=s.person_id and g.workspace_id=s.workspace_id and g.goal_id=s.goal_id and g.status='active')
 for share of b,ev,c`;
		if (!proof) return false;
		const [time] = await tx`select clock_timestamp() as now`;
		return (
			Math.max(time.now.getTime(), Date.now(), clock().getTime()) <
			Math.min(
				proof.expires_at.getTime(),
				a.mandateExpiresAt.getTime(),
				b.mandateExpiresAt.getTime(),
				a.sessionExpiresAt?.getTime() ?? Infinity,
				b.sessionExpiresAt?.getTime() ?? Infinity,
			)
		);
	}
	const work = await db.begin(async (tx) => {
		signal.throwIfAborted();
		await pin(tx, direct, true);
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
		const [row] = await tx<
			Work[]
		>`select w.*,s.resource,s.reason from worker_discovery w join personal_batch b on b.id=w.batch
 join personal_commitment s on s.id=b.subscription where ${scope(tx)} and w.state in ('ready','started','pending')
 and w.agent_id is not distinct from ${source.agentId ?? null} and w.agent_revision is not distinct from ${source.agentRevision ?? null}
 order by (w.state='ready' and s.state='active' and s.cursor=w.version and s.expires_at>clock_timestamp()) desc,w.checked_at nulls first,w.batch limit 1 for update of w skip locked`;
		if (row?.state === "ready")
			await tx`update worker_discovery set checked_at=clock_timestamp() where batch=${row.batch} and state='ready'`;
		signal.throwIfAborted();
		return row;
	});
	if (!work) return "idle";
	if (work.state !== "ready") return "pending";
	const { batch, revision, resource, reason } = work;
	const operation = `discovery/${batch}`;
	if (!(await db.begin((tx) => current(tx, work)))) return "pending";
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
	async function authorized(tx: TransactionSQL) {
		return current(tx, work).catch((error) => {
			if (error instanceof ExecutionDenied) return false;
			throw error;
		});
	}
	const contact =
		(await db.begin(async (tx) => {
			const [receipt] =
				await tx`select 1 from billing_receipts where operation_id=${operation} and state='started' and not invalid for share`;
			return !!receipt && (await authorized(tx));
		})) && !signal.aborted;
	let result: Awaited<ReturnType<Discovery["decide"]>> | undefined;
	if (contact) {
		try {
			result = structuredClone(
				await adapter.decide({ revision, resource, reason, body }, signal),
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
	const proof =
		note === null ||
		(contact &&
			!signal.aborted &&
			(await db.begin(authorized)) &&
			matches(await adapter.read(revision).catch(() => null), revision));
	return db.begin(async (tx) => {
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
		const state =
			!allowed || signal.aborted
				? "withheld"
				: !valid || !proof
					? "pending"
					: "done";
		const [saved] =
			await tx`update worker_discovery set state=${state},note=${state === "done" ? note : null} where batch=${batch} and operation=${operation} and state='started' and revision=${revision} and version=${work.version} returning batch`;
		if (!saved) throw Error("Missing discovery journal");
		return state === "done" ? (note === null ? "quiet" : "noted") : state;
	});
}
