import { createHmac, timingSafeEqual } from "node:crypto";
import type { SQL, TransactionSQL } from "bun";
import type { Execution } from "../../identity";
import { pinTask } from "../goals/agents";
import { pin } from "../goals/authority";

export class InvalidCommitment extends Error {}

export interface Change {
	id: string;
	resource: string;
	version: number;
	occurredAt: Date;
	// Trusted adapters propagate the batch responsible for a generated effect.
	parent: string | null;
}
export interface Weekly {
	zone: string;
	isoDay: number;
	time: string;
}
type Trigger =
	| { kind: "once"; at: Date }
	| { kind: "weekly"; weekly: Weekly }
	| { kind: "watch"; resource: string; cursor: number; at: Date | null }
	| { kind: "discovery"; resource: string; cursor: number };
export type Booking = Trigger & {
	key: string;
	reason: string;
	expiresAt: Date;
	revision: number | null;
};

interface Subscription {
	id: string;
	task: string | null;
	revision: number | null;
	resource: string | null;
	cursor: number;
	next_at: Date | null;
	weekly: Weekly | null;
	reason: string;
	kind: Trigger["kind"];
	state: string;
	expires_at: Date;
}
function required(s: string) {
	if (
		typeof s !== "string" ||
		!s.trim() ||
		s.length > 256 ||
		s.includes("\0") ||
		/\p{Surrogate}/u.test(s)
	)
		throw new InvalidCommitment("Invalid identifier");
}
function valid(d: Date) {
	if (!(d instanceof Date) || !Number.isFinite(d.getTime()))
		throw new InvalidCommitment("Invalid instant");
}
export function envelope(e: Execution, c: Change) {
	return JSON.stringify([
		e.personId,
		e.workspaceId,
		e.goalId,
		e.sourceId,
		e.grantRevision,
		c.id,
		c.resource,
		c.version,
		c.occurredAt.toISOString(),
		c.parent,
	]);
}

// Resolve each occurrence from local wall time, including after missed weeks.
// PostgreSQL uses its standard-time interpretation for ambiguous local times.
async function nextWeek(
	tx: TransactionSQL,
	w: Weekly,
	now: Date,
): Promise<Date> {
	if (
		typeof w?.zone !== "string" ||
		!w.zone.trim() ||
		typeof w.time !== "string" ||
		!Number.isInteger(w.isoDay) ||
		w.isoDay < 1 ||
		w.isoDay > 7 ||
		!/^([01]\d|2[0-3]):[0-5]\d$/.test(w.time)
	)
		throw new InvalidCommitment("Invalid routine");
	// Numeric offsets can have opposite signs in Intl and PostgreSQL.
	let zone: string;
	try {
		zone = new Intl.DateTimeFormat("en", {
			timeZone: w.zone,
		}).resolvedOptions().timeZone;
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		throw new InvalidCommitment("Invalid routine");
	}
	if (/^[+-]/.test(zone)) throw new InvalidCommitment("Invalid routine");
	const [row] =
		await tx`with local_day as (select (${now}::timestamptz at time zone ${w.zone})::date as d),
 candidates as (select ((d+i)+${w.time}::time) at time zone ${w.zone} as instant from local_day,generate_series(0,7) i where extract(isodow from d+i)=${w.isoDay})
 select min(instant) as at from candidates where instant>${now}`;
	valid(row.at);
	return row.at;
}

async function scope(
	tx: TransactionSQL,
	e: Execution,
	mode: "lock" | "snapshot" = "lock",
) {
	const [goal] =
		await tx`select g.id,g.revision,g.status,g.deadline,g.mandate,t.id as task,t.state
 from commitment_goal g join commitment_task t on t.goal=g.id and t.parent is null
 where g.person_id=${e.personId} and g.workspace_id=${e.workspaceId} and g.goal_id=${e.goalId} ${mode === "lock" ? tx`for update of g` : tx``}`;
	const grant = goal ? await pinTask(tx, e, goal.id) : await pin(tx, e);
	return { goal, grant };
}
async function records(
	tx: TransactionSQL,
	e: Execution,
	mode: "lock" | "snapshot" = "lock",
): Promise<Subscription[]> {
	return tx`select * from personal_commitment where person_id=${e.personId} and workspace_id=${e.workspaceId} and goal_id=${e.goalId} and source=${e.sourceId ?? ""} and grant_revision=${e.grantRevision} order by id ${mode === "lock" ? tx`for update` : tx``}`;
}
function eligible(
	s: Subscription,
	{ goal, grant }: Awaited<ReturnType<typeof scope>>,
	now: Date,
) {
	return (
		s.state === "active" &&
		s.expires_at > now &&
		grant.mandateExpiresAt > now &&
		(s.kind === "discovery"
			? grant.initiative
			: goal?.status === "active" &&
				goal.task === s.task &&
				goal.revision === s.revision &&
				goal.deadline > now)
	);
}

export class Events {
	// Both clock and per-source signing key are supplied by the trusted host.
	constructor(
		private db: SQL,
		private key: (scope: Execution) => Uint8Array,
		private clock: () => Date = () => new Date(),
	) {}
	async book(execution: Execution, input: Booking) {
		const [e, b] = structuredClone([execution, input] as const);
		required(b.key);
		required(b.reason);
		valid(b.expiresAt);
		const watches = b.kind === "discovery" || b.kind === "watch";
		if (
			!["once", "weekly", "discovery", "watch"].includes(b.kind) ||
			"at" in b !== (b.kind === "once" || b.kind === "watch") ||
			"weekly" in b !== (b.kind === "weekly") ||
			"cursor" in b !== watches ||
			"resource" in b !== watches
		)
			throw new InvalidCommitment("Invalid trigger");
		const resource = "resource" in b ? b.resource : null;
		if (b.kind === "discovery" || b.kind === "watch") {
			required(b.resource);
			if (
				!e.sourceId ||
				!Number.isInteger(b.cursor) ||
				b.cursor < 0 ||
				b.cursor > 2_147_483_647
			)
				throw new InvalidCommitment("Invalid watch");
		}
		return this.db.begin(async (tx) => {
			const { goal, grant } = await scope(tx, e);
			const now = this.clock();
			if (b.expiresAt <= now || b.expiresAt > grant.mandateExpiresAt)
				throw new InvalidCommitment("Invalid expiry");
			if (b.kind === "discovery") {
				if (!grant.initiative || b.revision !== null)
					throw new InvalidCommitment("Discovery denied");
			} else if (
				goal?.status !== "active" ||
				goal.revision !== b.revision ||
				goal.deadline <= now ||
				!goal.mandate.capabilities.includes(
					b.kind === "weekly"
						? "create_routine"
						: b.kind === "watch"
							? "watch_resource"
							: "schedule_followup",
				)
			)
				throw new InvalidCommitment("Booking denied");
			const weekly = b.kind === "weekly" ? b.weekly : null;
			if (b.kind === "weekly" && !weekly)
				throw new InvalidCommitment("Invalid routine");
			if (weekly) {
				required(weekly.zone);
				required(weekly.time);
				if (!Number.isInteger(weekly.isoDay))
					throw new InvalidCommitment("Invalid routine");
			}
			const requested = "at" in b ? b.at : null;
			if (requested !== null) valid(requested);
			// Compare immutable booking inputs, never the advanced cursor or next occurrence.
			const original = JSON.stringify([
				b.kind,
				b.revision,
				b.reason,
				b.expiresAt,
				resource,
				"cursor" in b ? b.cursor : null,
				weekly ? [weekly.zone, weekly.isoDay, weekly.time] : requested,
			]);
			const [existing] =
				await tx`select id,original_booking=${original}::jsonb and grant_revision=${e.grantRevision}
 and state in ('active','paused') as matches from personal_commitment
 where person_id=${e.personId} and workspace_id=${e.workspaceId} and goal_id=${e.goalId}
 and source=${e.sourceId ?? ""} and booking=${b.key} for update`;
			if (existing) {
				if (!existing.matches)
					throw new InvalidCommitment(
						"Stale booking or conflicting parameters",
					);
				return existing.id as string;
			}
			const at = weekly ? await nextWeek(tx, weekly, now) : requested;
			if (
				(b.kind === "once" && !at) ||
				(at && (at >= b.expiresAt || at >= goal.deadline))
			)
				throw new InvalidCommitment("Invalid wake");
			const [row] =
				await tx`insert into personal_commitment(person_id,workspace_id,goal_id,source,grant_revision,booking,original_booking,task,revision,reason,kind,resource,cursor,next_at,weekly,expires_at)
 values(${e.personId},${e.workspaceId},${e.goalId},${e.sourceId ?? ""},${e.grantRevision},${b.key},${original}::jsonb,${b.kind === "discovery" ? null : goal.task},${b.revision},${b.reason},${b.kind},${resource},${"cursor" in b ? b.cursor : 0},${at},${weekly},${b.expiresAt})
 on conflict(person_id,workspace_id,goal_id,source,booking) do update set booking=excluded.booking where personal_commitment.grant_revision=excluded.grant_revision and personal_commitment.original_booking=excluded.original_booking
 and personal_commitment.state in ('active','paused') returning id`;
			if (!row)
				throw new InvalidCommitment("Stale booking or conflicting parameters");
			return row.id as string;
		});
	}
	async list(execution: Execution) {
		const e = structuredClone(execution);
		return this.db.begin("ISOLATION LEVEL REPEATABLE READ", async (tx) => {
			const ctx = await scope(tx, e, "snapshot");
			const now = this.clock();
			return (await records(tx, e, "snapshot")).map((s) => ({
				id: s.id,
				kind: s.kind,
				reason: s.reason,
				cursor: s.cursor,
				resource: s.resource,
				weekly: s.weekly,
				expiresAt: s.expires_at,
				state:
					s.expires_at <= now && (s.state === "active" || s.state === "paused")
						? "expired"
						: s.state,
				next: eligible(s, ctx, now) ? s.next_at : null,
			}));
		});
	}
	async edit(
		execution: Execution,
		id: string,
		action: "pause" | "cancel" | "resume" | Weekly | Date,
	) {
		const [e, a] = structuredClone([execution, action] as const);
		return this.db.begin(async (tx) => {
			const ctx = await scope(tx, e);
			const s = (await records(tx, e)).find((r) => r.id === id);
			const now = this.clock();
			// A final weekly wake is still editable until a lease observes it.
			// The goal lock serializes this check and withdrawal with claim.
			if (
				s?.state === "spent" &&
				s.kind === "weekly" &&
				typeof a === "object" &&
				a &&
				!(a instanceof Date)
			) {
				const [pending] =
					await tx`select from personal_batch b join commitment_event ev on ev.event_id=b.id::text
 where b.subscription=${s.id} and ev.task=${s.task} and ev.revision=${s.revision}
 and not ev.processed and ev.observed_by is null limit 1`;
				if (pending) s.state = "active";
			}
			if (
				!s ||
				s.expires_at <= now ||
				!(
					["paused", "active"].includes(s.state) ||
					(s.state === "spent" && a === "cancel")
				)
			)
				throw new InvalidCommitment("Inactive commitment");
			if (a === "cancel" || a === "pause") {
				if (s.task && s.task === ctx.goal?.task)
					await withdraw(tx, s, ctx.goal.revision);
				await tx`update personal_commitment set state=${a === "cancel" ? "cancelled" : "paused"} where id=${id}`;
				return;
			}
			if (!eligible({ ...s, state: "active" }, ctx, now))
				throw new InvalidCommitment("Inactive commitment");
			if (a === "resume" && s.state === "active") return;
			let at = s.next_at,
				w = s.weekly;
			if (a instanceof Date) {
				valid(a);
				if (w || s.kind === "discovery")
					throw new InvalidCommitment("Wrong schedule");
				if (s.kind === "watch") {
					if (s.next_at?.getTime() === a.getTime()) return;
					const [fired] =
						await tx`select from personal_batch where subscription=${s.id} and due_at=${a} limit 1`;
					if (fired) return;
				}
				at = a;
			} else if (a !== "resume") {
				if (!w || !a) throw new InvalidCommitment("Wrong schedule");
				if (a.zone === w.zone && a.isoDay === w.isoDay && a.time === w.time)
					return;
				w = a;
			}
			if (w) at = await nextWeek(tx, w, now);
			if (at && (at >= s.expires_at || at >= ctx.goal.deadline))
				throw new InvalidCommitment("Invalid wake");
			if (a !== "resume" && (s.kind === "weekly" || s.kind === "watch")) {
				// Preserve causal references and signed changes when replacing a timer.
				await withdraw(tx, s, ctx.goal.revision, true);
				await tx`update personal_batch b set due_at=null where b.subscription=${s.id}
 and not exists(select from personal_evidence where batch=b.id)
 and b.due_at is not null and not exists(select from commitment_event ev where ev.task=${s.task} and ev.event_id=b.id::text)`;
			}
			const resuming = a === "resume" && s.state === "paused";
			const wakes: string[] = [];
			if (resuming && s.kind === "discovery") {
				// Drain appends only newly created batches. Include unclaimed work first.
				const held =
					await tx`select ev.batch from personal_evidence ev join personal_batch b on b.id=ev.batch
 where ev.subscription=${s.id} and not b.claimed group by ev.batch order by min(ev.version)`;
				for (const row of held) wakes.push(row.batch);
			}
			if (resuming && s.kind === "watch") {
				const held =
					await tx`select b.id from personal_batch b where b.subscription=${s.id}
                and (b.due_at is not null or exists(select from personal_evidence where batch=b.id))
                and not exists(select from commitment_event ev where ev.task=${s.task} and ev.event_id=b.id::text)
 order by (select min(version) from personal_evidence where batch=b.id) nulls last,b.due_at,b.id`;
				for (const batch of held) {
					await deliver(tx, s, batch.id);
					wakes.push(batch.id);
				}
			}
			await tx`update personal_commitment set weekly=${w},next_at=${at},state=${resuming ? "active" : s.state} where id=${id}`;
			if (resuming && s.resource) {
				const gaps: { subscription: string; missing: number }[] = [];
				s.next_at = at;
				await drain(tx, e, s, wakes, gaps);
				return { wakes, gaps };
			}
		});
	}
	async ingest(execution: Execution, change: Change, signature: Uint8Array) {
		const [e, c, sig] = structuredClone([
			execution,
			change,
			signature,
		] as const);
		required(c.id);
		required(c.resource);
		valid(c.occurredAt);
		if (c.parent !== null) required(c.parent);
		if (!e.sourceId || !Number.isInteger(c.version) || c.version < 1)
			throw Error("Invalid change");
		const key = this.key(e);
		if (!(key instanceof Uint8Array) || key.byteLength === 0)
			throw Error("Invalid signing key");
		const expected = createHmac("sha256", key).update(envelope(e, c)).digest();
		if (sig.length !== expected.length || !timingSafeEqual(expected, sig))
			throw Error("Invalid signature");
		return this.dispatch(e, c);
	}
	// Sweep the direct grant and each source on startup, before claiming work and at the next due or
	// expiry instant. Withdrawal only applies to work no lease has observed.
	async due(execution: Execution) {
		return this.dispatch(structuredClone(execution));
	}
	private async dispatch(e: Execution, c?: Change) {
		return this.db.begin(async (tx) => {
			const ctx = await scope(tx, e);
			// A revoked source cannot sweep itself. The direct grant can retract
			// stale wakes across this goal without admitting their evidence.
			if (!c && ctx.goal) {
				const stale: Subscription[] =
					await tx`select s.* from personal_commitment s
 left join identity_source a on a.person_id=s.person_id and a.workspace_id=s.workspace_id
 and a.goal_id=s.goal_id and a.source_id=s.source and a.active
 where s.task=${ctx.goal.task} and s.person_id=${e.personId} and s.workspace_id=${e.workspaceId} and s.goal_id=${e.goalId}
 and ${e.sourceId === null ? tx`s.grant_revision <> concat_ws('/',${e.grantRevision}::text,a.revision)` : tx`s.source=${e.sourceId} and s.grant_revision<>${e.grantRevision}`}
 and exists(select from personal_batch b join commitment_event ev on ev.event_id=b.id::text
 where b.subscription=s.id and ev.task=s.task and ev.revision=${ctx.goal.revision}
 and not ev.processed and ev.observed_by is null) order by s.id for update of s`;
				for (const s of stale) await withdraw(tx, s, ctx.goal.revision);
			}
			const all = await records(tx, e);
			const now = this.clock();
			for (const s of all) {
				if (s.task && s.task === ctx.goal?.task && s.expires_at <= now)
					await withdraw(tx, s, ctx.goal.revision);
			}
			const active = all.filter(
				(s) => eligible(s, ctx, now) && (!c || s.resource === c.resource),
			);
			const wakes: string[] = [],
				gaps: { subscription: string; missing: number }[] = [];
			// Keep signed versions while paused so resume can close gaps without inference.
			if (
				!active.length &&
				!(
					c &&
					all.some(
						(s) =>
							s.resource === c.resource &&
							s.state === "paused" &&
							eligible({ ...s, state: "active" }, ctx, now),
					)
				)
			)
				return { wakes, gaps };
			if (c) {
				if (c.parent) {
					const [origin] =
						await tx`select from personal_batch b join personal_commitment s on s.id=b.subscription
 where b.id=${c.parent} and s.person_id=${e.personId} and s.workspace_id=${e.workspaceId} and s.goal_id=${e.goalId} and s.task is not null`;
					if (!origin) throw Error("Unknown cause");
				}
				const [accepted] =
					await tx`insert into personal_change(person_id,workspace_id,goal_id,source,grant_revision,event_id,resource,version,occurred_at,parent)
 values(${e.personId},${e.workspaceId},${e.goalId},${e.sourceId},${e.grantRevision},${c.id},${c.resource},${c.version},${c.occurredAt},${c.parent})
 on conflict(person_id,workspace_id,goal_id,source,grant_revision,event_id) do nothing returning event_id`;
				if (!accepted) {
					const [same] =
						await tx`select from personal_change where person_id=${e.personId} and workspace_id=${e.workspaceId}
 and goal_id=${e.goalId} and source=${e.sourceId} and grant_revision=${e.grantRevision} and event_id=${c.id}
 and resource=${c.resource} and version=${c.version} and occurred_at=${c.occurredAt} and parent is not distinct from ${c.parent}::uuid`;
					if (!same) throw Error("Conflicting event ID");
					// Drain from the durable cursor again so a lost gap report is recoverable.
				}
			}
			for (const s of active) {
				if (s.resource) await drain(tx, e, s, wakes, gaps);
				if (s.next_at && s.next_at <= now) {
					await enqueue(tx, s, null, null, wakes);
					const next = s.weekly ? await nextWeek(tx, s.weekly, now) : null;
					const spent =
						s.kind === "once" ||
						!!(next && (next >= s.expires_at || next >= ctx.goal.deadline));
					await tx`update personal_commitment set next_at=${spent ? null : next},state=${spent ? "spent" : "active"} where id=${s.id}`;
				}
			}
			return { wakes, gaps };
		});
	}
	// Explicit private handoff for a standing discovery grant without a task.
	// The host still gates any computation, approval or delivery separately.
	async discover(execution: Execution) {
		const e = structuredClone(execution);
		return this.db.begin(async (tx) => {
			const ctx = await scope(tx, e);
			for (const s of await records(tx, e)) {
				if (s.kind !== "discovery" || !eligible(s, ctx, this.clock())) continue;
				const [b] = await tx`with earliest as (
 select ev.batch,max(ev.version) as cursor from personal_evidence ev join personal_batch b on b.id=ev.batch
 where ev.subscription=${s.id} and not b.claimed group by ev.batch order by min(ev.version) limit 1
 ) update personal_batch b set claimed=true from earliest where b.id=earliest.batch returning b.id,earliest.cursor`;
				if (b)
					return {
						batch: b.id as string,
						reason: s.reason,
						resource: s.resource,
						cursor: b.cursor,
						notifyAllowed: ctx.grant.notify,
					};
			}
			return null;
		});
	}
	// A claim freezes batch membership. Reading it still needs current authority.
	async evidence(execution: Execution, batch: string) {
		const e = structuredClone(execution);
		return this.db.begin(async (tx) => {
			const ctx = await scope(tx, e);
			const [b] =
				await tx`select b.subscription,b.due_at,ev.revision from personal_batch b join personal_commitment s on s.id=b.subscription
 left join commitment_event ev on ev.task=s.task and ev.event_id=b.id::text and ev.revision=${ctx.goal?.revision ?? null}
 where b.id=${batch}`;
			const s = (await records(tx, e)).find((r) => r.id === b?.subscription);
			if (
				!s ||
				!eligible(
					{
						...s,
						revision: b.revision,
						state: s.state === "spent" ? "active" : s.state,
					},
					ctx,
					this.clock(),
				)
			)
				throw Error("Evidence denied");
			const changes = await tx<
				Change[]
			>`select c.event_id as id,c.resource,c.version,c.occurred_at as "occurredAt",c.parent from personal_evidence ev join personal_change c on c.version=ev.version
 where ev.batch=${batch} and c.person_id=${e.personId} and c.workspace_id=${e.workspaceId} and c.goal_id=${e.goalId} and c.source=${e.sourceId} and c.grant_revision=${e.grantRevision} and c.resource=${s.resource} order by c.version`;
			return { reason: s.reason, resource: s.resource, at: b.due_at, changes };
		});
	}
}

// Resume and intake share the subscription lock, cursor and evidence transaction.
async function drain(
	tx: TransactionSQL,
	e: Execution,
	s: Subscription,
	wakes: string[],
	gaps: { subscription: string; missing: number }[],
) {
	const previous = s.cursor;
	// Missing versions are filled through the same authenticated intake.
	const changes =
		await tx`select version,parent from personal_change where person_id=${e.personId} and workspace_id=${e.workspaceId} and goal_id=${e.goalId}
 and source=${e.sourceId} and grant_revision=${e.grantRevision} and resource=${s.resource} and version>${s.cursor} order by version`;
	for (const change of changes) {
		if (change.version !== s.cursor + 1) {
			gaps.push({ subscription: s.id, missing: s.cursor + 1 });
			break;
		}
		s.cursor++;
		let root = null;
		if (change.parent) {
			const [cause] =
				await tx`select subscription,coalesce(root,id) as root from personal_batch where id=${change.parent}`;
			if (cause.subscription === s.id) continue;
			root = cause.root;
		}
		if (await enqueue(tx, s, root, s.cursor, wakes)) s.next_at = null;
	}
	if (previous !== s.cursor)
		await tx`update personal_commitment set cursor=${s.cursor},next_at=${s.next_at} where id=${s.id}`;
}

// Serialize with Goals.claim and checkpoint. A claim freezes its evidence.
// Any later change gets a fresh inbox entry, even before checkpoint.
async function enqueue(
	tx: TransactionSQL,
	s: Subscription,
	root: string | null,
	version: number | null,
	wakes: string[],
) {
	const [pending] =
		await tx`select b.id,b.root from personal_batch b left join commitment_event ev on ev.task=${s.task} and ev.revision=${s.revision} and ev.event_id=b.id::text
 where b.subscription=${s.id} and not b.claimed
 and ${version !== null || s.kind !== "watch"}
 and (${s.task === null} or (ev.event_id is not null and ev.observed_by is null and not ev.processed))
 and ((b.root is not distinct from ${root} and
       (${version === null} or exists(select from personal_evidence prev where prev.batch=b.id and prev.version=${version}::int-1)))
   or (b.root is null and b.due_at is not null and not exists(select from personal_evidence where batch=b.id)
       and not exists(select from personal_batch child where child.root=b.id)))
 order by exists(select from personal_evidence where batch=b.id) desc, b.id limit 1`;
	// Attach more evidence to an existing descendant even at the fan-out limit.
	// A timer-only fallback adopts the first change's root and counts as a descendant.
	if (root && pending?.root !== root) {
		const [limit] =
			await tx`select count(*)>=4 or bool_or(b.subscription=${s.id} and
 (b.id=${root} or b.claimed or ev.observed_by is not null or ev.processed)) as blocked
 from personal_batch b left join commitment_event ev on ev.task=${s.task} and ev.revision=${s.revision} and ev.event_id=b.id::text
 where b.id=${root} or b.root=${root}`;
		if (limit.blocked) return false;
		if (pending)
			await tx`update personal_batch set root=${root} where id=${pending.id}`;
	}
	let id = pending?.id;
	if (!id) {
		const [batch] =
			await tx`insert into personal_batch(subscription,root,due_at) values(${s.id},${root},${version === null ? s.next_at : null}) returning id`;
		id = batch.id;
		if (s.task) await deliver(tx, s, id);
		wakes.push(id);
	}
	if (version !== null)
		await tx`insert into personal_evidence(subscription,version,batch) values(${s.id},${version},${id})`;
	return true;
}

// Only retract unobserved work. A running lease is fenced by Goals.steer.
// Transfer the prior wait to another pending wake if it still needs the task.
async function withdraw(
	tx: TransactionSQL,
	s: Subscription,
	revision: number,
	timerOnly = false,
) {
	const removed =
		await tx`delete from commitment_event ev using personal_batch b
 where ev.task=${s.task} and ev.revision=${revision} and ev.event_id=b.id::text
 and b.subscription=${s.id} and not ev.processed and ev.observed_by is null
 and (not ${timerOnly} or (b.due_at is not null and not exists(select from personal_evidence where batch=b.id))) returning b.id,b.prior_reason,b.prior_wake`;
	// Steering independently readies the task. Its new inbox must not inherit an old wait.
	if (revision !== s.revision) return;
	for (const row of removed) {
		if (row.prior_reason === null) continue;
		await tx`update personal_batch set prior_reason=null,prior_wake=null where id=${row.id}`;
		const [other] =
			await tx`select ev.event_id,c.reason from commitment_event ev
 left join personal_batch b on b.id::text=ev.event_id
 left join personal_commitment c on c.id=b.subscription and c.task=ev.task
 where ev.task=${s.task} and ev.revision=${revision} and not ev.processed
 order by c.reason is null,ev.event_id limit 1`;
		if (other) {
			await tx`update commitment_task set reason=${other.reason ?? "Pending event"} where id=${s.task} and state='ready' and fence is null`;
			if (other.reason === null) continue;
			await tx`update personal_batch set prior_reason=${row.prior_reason},prior_wake=${row.prior_wake} where id::text=${other.event_id}`;
		} else {
			await tx`update commitment_task set state='waiting',reason=${row.prior_reason},wake_at=${row.prior_wake}
 where id=${s.task} and state='ready' and fence is null`;
		}
	}
}

async function deliver(tx: TransactionSQL, s: Subscription, id: string) {
	await tx`insert into commitment_event(task,revision,event_id) values(${s.task},${s.revision},${id})`;
	await tx`update personal_batch b set prior_reason=t.reason,prior_wake=t.wake_at from commitment_task t
 where b.id=${id} and t.id=${s.task} and t.state='waiting'`;
	await tx`update commitment_task set state='ready',reason=${s.reason},wake_at=null where id=${s.task} and state='waiting'`;
}
