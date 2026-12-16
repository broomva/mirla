import type { SQL, TransactionSQL } from "bun";
import type { Resource } from "../../billing";
import type { Execution } from "../../identity";
import {
	agentRemaining,
	bindChild,
	bindRoot,
	DelegationDenied,
	pinTask,
	takeAttempt,
} from "./agents";
import { billingIsolation, ledger, pin } from "./authority";

export interface Assignment {
	outcome: string;
	stop: string;
	inputs: Record<string, string>;
	capabilities: string[];
}
export interface Mandate extends Assignment {
	success: string;
	audience: string;
}
export interface Checkpoint {
	progress: string;
	evidence: string[];
	artifacts: string[];
	questions: string[];
}
export interface Lease {
	task: string;
	revision: number;
	fence: string;
}
interface Goal {
	id: string;
	revision: number;
	status: "active" | "complete" | "paused" | "cancelled";
	mandate: Mandate;
	deadline: Date;
	resource: Resource;
	ceiling: number;
}
interface Task {
	fence: string;
	id: string;
	parent: string | null;
	assignment: Assignment;
	checkpoint: Checkpoint | null;
	share: number;
	state: "ready" | "waiting" | "complete" | "cancelled";
}
function required(value: string) {
	if (typeof value !== "string" || !value.trim())
		throw Error("Missing goal detail");
}
function plain(value: unknown) {
	return (
		typeof value === "object" &&
		value !== null &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}
export function validateAssignment(a: Assignment) {
	if (!plain(a.inputs)) throw Error("Invalid assignment inputs");
	required(a.outcome);
	required(a.stop);
	if (!Array.isArray(a.capabilities)) throw Error("Invalid capabilities");
	for (const c of a.capabilities) required(c);
	for (const [key, value] of Object.entries(a.inputs)) {
		required(key);
		required(value);
	}
}
function units(n: number) {
	if (!Number.isSafeInteger(n) || n < 1) throw Error("Invalid allocation");
	return n;
}
async function lock(
	tx: TransactionSQL,
	e: Pick<Execution, "personId" | "workspaceId" | "goalId">,
): Promise<Goal> {
	const [g] =
		await tx`select id,revision,status,mandate,deadline,resource,ceiling::float8 from commitment_goal where person_id=${e.personId}
 and workspace_id=${e.workspaceId} and goal_id=${e.goalId} for update`;
	if (!g) throw Error("Unknown goal");
	return g;
}
async function record(tx: TransactionSQL, g: string, e: Execution) {
	const { channel } = await pin(tx, e, true);
	await tx`insert into commitment_revision select id,revision,person_id,${channel},status,mandate,deadline from commitment_goal where id=${g}`;
}
async function invalidate(tx: TransactionSQL, g: string) {
	await tx`update commitment_task set fence=null,execution=null,lease_end=null,wake_at=null,
 state=case when parent is null then 'ready' else 'cancelled' end,reason='steering'
 where goal=${g} and state <> 'complete'`;
	await tx`select pg_notify('commitment_stop',${g})`;
}

// Count an outstanding delegation at its entire share. Once it finishes,
// only its verified usage and unresolved holds count against the root.
async function remaining(tx: TransactionSQL, g: Goal, t: Task) {
	const [row] =
		await tx`select (sum(case when parent is not null and state in ('ready','waiting')
 and ${t.parent === null} then share else used end))::float8 as allocated
 from (select c.id,c.parent,c.state,c.share,coalesce(sum(coalesce(b.spent,b.held)),0) as used
 from commitment_task c left join commitment_effect f on f.task=c.id
 left join billing_usage b using(operation_id)
 where c.goal=${g.id} and (${t.parent === null} or c.id=${t.id}) group by c.id) amounts`;
	return t.share - row.allocated;
}

async function availableTo(tx: TransactionSQL, e: Execution, g: Goal, t: Task) {
	const share = await remaining(tx, g, t);
	return e.agentId
		? Math.min(share, await agentRemaining(tx, t.id, g.resource))
		: share;
}

async function signalParent(
	tx: TransactionSQL,
	g: Goal,
	parent: string,
	child: string,
) {
	const eventId = `child/${child}`;
	await tx`insert into commitment_event(task,revision,event_id) values(${parent},${g.revision},${eventId})`;
	await tx`update commitment_task set state='ready',reason=${eventId},wake_at=null where id=${parent} and state='waiting'`;
}
async function publish(
	tx: TransactionSQL,
	g: Goal,
	resource: string,
	base: string | null,
	artifact: string,
) {
	required(resource);
	required(artifact);
	const [head] =
		await tx`select version from commitment_artifact where goal=${g.id} and resource=${resource} and current`;
	const conflict = (head?.version ?? null) !== base;
	if (head && !conflict)
		await tx`update commitment_artifact set current=false where version=${base}`;
	const [candidate] =
		await tx`insert into commitment_artifact(goal,resource,base,artifact,current,conflict)
 values(${g.id},${resource},${base},${artifact},${!conflict},${conflict}) returning version`;
	return {
		version: candidate.version as string,
		conflict,
		current: conflict ? (head?.version ?? null) : candidate.version,
	};
}

export class UnknownGoalOperation extends Error {}

// Server only. Never expose execution handles, steering, grants, destination
// evidence or cost ceilings to a worker as caller-controlled parameters.
export class Goals {
	constructor(private readonly db: SQL) {}
	async create(
		execution: Execution,
		mandate: Mandate,
		deadline: Date,
		resource: Resource,
		ceiling: number,
	) {
		const [e, m, expires] = structuredClone([
			execution,
			mandate,
			deadline,
		] as const);
		validateAssignment(m);
		if (!(expires instanceof Date) || !Number.isFinite(expires.getTime()))
			throw Error("Invalid deadline");
		required(m.success);
		required(m.audience);
		return this.db.begin(async (tx) => {
			// Retirement holds the roster exclusively while enumerating roots.
			// Join that order before inserting a goal that a claim could lock.
			if (e.agentId !== undefined || e.agentRevision !== undefined) {
				const [schema] =
					await tx`select to_regclass('agent_roster') is not null as installed`;
				if (!schema.installed) throw Error("Agent access denied");
				await tx`select 1 from agent_roster where person_id=${e.personId} for share`;
			}
			const [g] =
				await tx`insert into commitment_goal(person_id,workspace_id,goal_id,mandate,deadline,resource,ceiling)
 values(${e.personId},${e.workspaceId},${e.goalId},${m},${expires},${resource},${units(ceiling)}) returning id`;
			await record(tx, g.id, e);
			const [root] =
				await tx`insert into commitment_task(goal,assignment,share,reason) values(${g.id},${m},${ceiling},'request') returning id`;
			await bindRoot(tx, e, root.id);
			return root.id as string;
		});
	}
	async inspect(execution: Execution) {
		const e = structuredClone(execution);
		return this.db.begin(async (tx) => {
			const g = await lock(tx, e);
			const { mandateExpiresAt } = await pinTask(tx, e, g.id, undefined, true);
			const tasks =
				await tx`select id,parent,assignment,share::float8,state,checkpoint-'legacyAgentId' as checkpoint,wake_at,reason,lease_end from commitment_task where goal=${g.id}`;
			const history =
				await tx`select * from commitment_revision where goal=${g.id} order by revision`;
			const artifacts =
				await tx`select * from commitment_artifact where goal=${g.id}`;
			const effects =
				await tx`select f.*,b.state,b.spent::float8,b.held::float8 from commitment_effect f join commitment_task t on t.id=f.task join billing_usage b using(operation_id) where t.goal=${g.id}`;
			const [clock] =
				await tx`select clock_timestamp()>=${g.deadline} as expired`;
			return {
				...g,
				mandateExpiresAt,
				needsReassessment: g.status === "active" && clock.expired,
				tasks,
				history,
				effects,
				artifacts,
				remaining: await remaining(
					tx,
					g,
					tasks.find((t: Task) => !t.parent),
				),
			};
		});
	}
	async steer(
		execution: Execution,
		revision: number,
		change: "cancel" | "pause" | { outcome: string; deadline: Date },
	) {
		const [e, input] = structuredClone([execution, change] as const);
		if (
			input !== "cancel" &&
			input !== "pause" &&
			(!(input?.deadline instanceof Date) ||
				!Number.isFinite(input.deadline.getTime()))
		)
			throw Error("Invalid steering");
		await this.db.begin(billingIsolation, async (tx) => {
			const g = await lock(tx, e);
			await pinTask(tx, e, g.id, undefined, true);
			if (
				g.status === "cancelled" ||
				g.status === "complete" ||
				(input !== "cancel" && g.revision !== revision)
			)
				throw Error("Goal changed");

			const status =
				input === "cancel"
					? "cancelled"
					: input === "pause"
						? "paused"
						: "active";
			const continuous =
				input === "pause" ||
				(typeof input === "object" && input.outcome === g.mandate.outcome);
			if (typeof input === "object") {
				required(input.outcome);
				g.mandate.outcome = input.outcome;
				g.deadline = input.deadline;
			}
			await tx`update commitment_goal set revision=revision+1,status=${status},mandate=${g.mandate},deadline=${g.deadline} where id=${g.id}`;
			await record(tx, g.id, e);
			await invalidate(tx, g.id);
			if (continuous) {
				// Carry the root inbox and its deduplication keys across fencing revisions.
				// A changed outcome starts a new inbox. Effect receipts retain their original revision.
				await tx`update commitment_event ev set revision=ev.revision+1,observed_by=null
 from commitment_task t where ev.task=t.id and t.goal=${g.id} and t.parent is null and ev.revision=${g.revision}`;
				await tx`update commitment_task set revision=revision+1
 where goal=${g.id} and parent is not null and state='complete' and revision=${g.revision}`;
			}
			await tx`update commitment_task set assignment=${g.mandate},revision=revision+1,state=${status === "cancelled" ? "cancelled" : "ready"} where goal=${g.id} and parent is null`;
			if (input === "cancel") await ledger(tx).cancel(e);
		});
	}
	async edit(
		execution: Execution,
		resource: string,
		base: string | null,
		artifact: string,
	) {
		const e = structuredClone(execution);
		return this.db.begin(async (tx) => {
			const g = await lock(tx, e);
			await pinTask(tx, e, g.id, undefined, true);
			return publish(tx, g, resource, base, artifact);
		});
	}
	async claim(
		execution: Execution,
		task: string,
		revision: number,
		ttlMs: number,
	) {
		const e = structuredClone(execution);
		return this.db.begin(async (tx) => {
			const g = await lock(tx, e);
			const { mandateExpiresAt } = await pinTask(tx, e, g.id, task);
			if (g.status !== "active" || revision !== g.revision) return null;
			const [t] =
				await tx`update commitment_task set fence=gen_random_uuid(),execution=${e.executionId},
 lease_end=least(${mandateExpiresAt},clock_timestamp()+${units(ttlMs)}*interval '1 millisecond'),state='ready',wake_at=null
 where goal=${g.id} and id=${task} and ${g.deadline} > clock_timestamp()
 and (state='ready' or (state='waiting' and wake_at<=clock_timestamp()))
 and (fence is null or lease_end<=clock_timestamp())
 returning id,parent,assignment,checkpoint-'legacyAgentId' as checkpoint,
 checkpoint->>'legacyAgentId' as legacy_agent_id,share::float8,fence,reason,lease_end`;
			if (!t) return null;
			if (t.parent && !(await takeAttempt(tx, e, task))) {
				// Only a claimable child reaches this point. Commit cancellation
				// and the parent wake together without issuing a ninth lease.
				await tx`update commitment_task set state='cancelled',reason='attempts exhausted',
 execution=null,fence=null,lease_end=null,wake_at=null where id=${task}`;
				await signalParent(tx, g, t.parent, task);
				await tx`select pg_notify('commitment_stop',${g.id})`;
				return null;
			}
			// Capture a stable batch. A replacement receives every uncheckpointed event.
			const events = await tx`with observed as (
 update commitment_event set observed_by=${t.fence}
 where task=${task} and revision=${revision} and not processed returning event_id,enqueue_order
) select event_id from observed order by enqueue_order`;
			const results = t.parent
				? []
				: await tx`select id,assignment,checkpoint from commitment_task
 where parent=${task} and revision=${revision} and state='complete'`;
			return {
				lease: { task, revision, fence: t.fence as string },
				assignment: t.assignment as Assignment,
				events: events.map(
					(row: { event_id: string }) => row.event_id,
				) as string[],
				results: results as {
					id: string;
					assignment: Assignment;
					checkpoint: Checkpoint;
				}[],
				deadline: g.deadline,
				mandateExpiresAt,
				leaseEndsAt: t.lease_end as Date,
				resource: g.resource,
				checkpoint: t.checkpoint as Checkpoint | null,
				...(t.legacy_agent_id
					? { legacyAgentId: t.legacy_agent_id as string }
					: {}),
				reason: t.reason as string,
				remaining: await availableTo(tx, e, g, t),
			};
		});
	}
	private async run<T>(
		execution: Execution,
		lease: Lease,
		fn: (tx: TransactionSQL, g: Goal, t: Task) => Promise<T>,
	) {
		const [e, l] = structuredClone([execution, lease] as const);
		return this.db.begin(billingIsolation, async (tx) => {
			const g = await lock(tx, e);
			const [t] =
				await tx`select id,parent,assignment,checkpoint,share::float8,state,lease_end,fence from commitment_task
 where goal=${g.id} and id=${l.task} and execution=${e.executionId} and fence=${l.fence} and lease_end>clock_timestamp() and ${g.deadline}>clock_timestamp()`;
			if (!t || g.status !== "active" || g.revision !== l.revision)
				throw Error("Stale lease");
			await pinTask(tx, e, g.id, t.id);
			const result = await fn(tx, g, t);
			await pinTask(tx, e, g.id, t.id);
			const [valid] =
				await tx`select 1 where clock_timestamp()<${t.lease_end} and clock_timestamp()<${g.deadline}`;
			if (!valid) throw Error("Stale lease");
			return result;
		});
	}
	// Use the same task share, child allocations and unsettled holds as start().
	async available(e: Execution, lease: Lease) {
		const actor = structuredClone(e);
		return this.run(actor, lease, (tx, g, t) => availableTo(tx, actor, g, t));
	}
	async delegate(
		e: Execution,
		l: Lease,
		assignment: Assignment,
		share: number,
		target?: Execution,
	) {
		const [actor, draft, receiver] = structuredClone([
			e,
			assignment,
			target,
		] as const);
		validateAssignment(draft);
		const { outcome, stop, inputs, capabilities } = draft;
		const a = { outcome, stop, inputs, capabilities };
		return this.run(actor, l, async (tx, g, t) => {
			if (
				t.parent ||
				a.capabilities.some((c) => !t.assignment.capabilities.includes(c)) ||
				Object.entries(a.inputs).some(([k, v]) => t.assignment.inputs[k] !== v)
			)
				throw new DelegationDenied("Delegation exceeds scope");
			const [count] =
				await tx`select count(*)::int as total from commitment_task where parent=${t.id}`;
			if (count.total >= 8)
				throw new DelegationDenied("Delegation limit reached");
			if (units(share) > (await remaining(tx, g, t)))
				throw new DelegationDenied("Share unavailable");
			const [child] =
				await tx`insert into commitment_task(goal,parent,revision,assignment,share,reason) values(${g.id},${t.id},${g.revision},${a},${share},'delegation') returning id`;
			await bindChild(tx, actor, child.id, receiver);
			return child.id as string;
		});
	}
	// A parent may withdraw one branch. A receiver can decline its own lease.
	async cancelBranch(e: Execution, l: Lease, child: string) {
		await this.run(e, l, async (tx, g, t) => {
			const [cancelled] =
				await tx`update commitment_task set state='cancelled',execution=null,fence=null,lease_end=null,wake_at=null,reason='cancelled'
 where id=${child} and goal=${g.id} and parent is not null and (parent=${t.id} or id=${t.id})
 and state in ('ready','waiting') returning id`;
			if (!cancelled) throw Error("Branch unavailable");
			if (t.parent) await signalParent(tx, g, t.parent, t.id);
			await tx`select pg_notify('commitment_stop',${g.id})`;
		});
	}
	async checkpoint(
		e: Execution,
		l: Lease,
		data: Checkpoint,
		next?: "complete" | { reason: string; at: Date | null },
	) {
		const [value, step] = structuredClone([data, next] as const);
		if (!plain(value) || Object.keys(value).length !== 4)
			throw Error("Invalid checkpoint");
		required(value.progress);
		for (const list of [value.evidence, value.artifacts, value.questions]) {
			if (!Array.isArray(list)) throw Error("Invalid checkpoint");
			for (const item of list) required(item);
		}
		if (step !== undefined && step !== "complete") {
			if (
				!plain(step) ||
				(step.at !== null &&
					(!(step.at instanceof Date) || !Number.isFinite(step.at.getTime())))
			)
				throw Error("Invalid wake time");
			required(step.reason);
		}
		await this.run(e, l, async (tx, g, t) => {
			await tx`update commitment_task set checkpoint=${value} where id=${t.id}`;
			await tx`update commitment_event set processed=true where task=${t.id} and observed_by=${t.fence} and not processed`;
			if (!step) return;
			const [late] =
				await tx`select event_id from commitment_event where task=${t.id} and revision=${g.revision} and not processed limit 1`;
			if (late) {
				await tx`update commitment_task set fence=null,lease_end=null,execution=null,state='ready',reason=${late.event_id},wake_at=null where id=${t.id}`;
				return;
			}
			if (step === "complete" && t.parent) {
				const [pending] =
					await tx`select from commitment_effect where task=${t.id} and evidence is null limit 1`;
				if (pending) throw Error("Unfinished work");
				await signalParent(tx, g, t.parent, t.id);
			}
			if (step === "complete" && !t.parent) {
				const [pending] =
					await tx`select from commitment_task c left join commitment_effect f on f.task=c.id where c.goal=${g.id}
 and ((c.parent is not null and c.state in ('ready','waiting')) or (f.operation_id is not null and f.evidence is null)) limit 1`;
				if (pending) throw Error("Unfinished work");
				await tx`update commitment_goal set status='complete' where id=${g.id}`;
			}
			const done = step === "complete";

			await tx`update commitment_task set fence=null,lease_end=null,execution=null,state=${done ? "complete" : "waiting"},
 reason=${done ? "complete" : step.reason},wake_at=${done ? null : step.at} where id=${t.id}`;
		});
	}
	async publish(
		e: Execution,
		l: Lease,
		resource: string,
		base: string | null,
		artifact: string,
	) {
		return this.run(e, l, async (tx, g, t) => {
			if (t.parent || !t.assignment.capabilities.includes("publish"))
				throw Error("Publication denied");
			return publish(tx, g, resource, base, artifact);
		});
	}
	// Called by an authenticated event adapter with a stable evidence ID.
	async wake(
		execution: Execution,
		task: string,
		revision: number,
		eventId: string,
	) {
		const e = structuredClone(execution);
		required(eventId);
		if (eventId.startsWith("child/")) throw Error("Reserved event ID");
		return this.db.begin(async (tx) => {
			const g = await lock(tx, e);
			await pinTask(tx, e, g.id, task);
			if (g.revision !== revision || g.status !== "active") return false;
			const [eligible] =
				await tx`select from commitment_task where goal=${g.id} and id=${task} and state in ('ready','waiting') and clock_timestamp()<${g.deadline}`;
			if (!eligible) return false;
			const [fresh] =
				await tx`insert into commitment_event(task,revision,event_id) values(${task},${revision},${eventId}) on conflict do nothing returning task`;
			if (!fresh) return false;
			await tx`update commitment_task set state='ready',reason=${eventId},wake_at=null where id=${task} and state='waiting'`;
			return true;
		});
	}
	// Only a true return authorizes the trusted adapter to submit. An unknown
	// outcome blocks even a different operation ID until verified recovery.
	async start(
		execution: Execution,
		l: Lease,
		operationId: string,
		capability: string,
		maximum: number,
	) {
		const e = structuredClone(execution);
		return this.run(e, l, async (tx, g, t) => {
			const authority = await pin(tx, e);
			if (
				!t.assignment.capabilities.includes(capability) ||
				(capability === "notify" && !authority.notify) ||
				(capability === "initiative" && !authority.initiative)
			)
				throw Error("Capability denied");
			const [prior] =
				await tx`select from commitment_effect f join commitment_task c on c.id=f.task where c.goal=${g.id}
 and (f.operation_id=${operationId} or f.evidence is null) limit 1`;
			if (prior) return false;
			if (units(maximum) > (await remaining(tx, g, t)))
				throw Error("Share unavailable");
			// A standalone billing reservation cannot be adopted as a goal effect.
			const [existing] =
				await tx`select from billing_receipts where operation_id=${operationId}`;
			if (existing) throw Error("Operation unavailable");
			const billing = ledger(tx);
			const receipt = await billing.reserve(e, {
				operationId,
				maximum,
				resource: g.resource,
			});
			if (
				receipt.state !== "reserved" ||
				!(await billing.start(e, operationId))
			)
				throw Error("Operation unavailable");
			await tx`insert into commitment_effect(operation_id,task,revision,capability) values(${operationId},${t.id},${g.revision},${capability})`;
			// Billing still holds the person/workspace locks. A rejected
			// ancestor limit rolls back the dispatch and journal together.
			if (e.agentId && (await agentRemaining(tx, t.id, g.resource)) < 0)
				throw Error("Budget unavailable");
			return true;
		});
	}
	// Trusted recovery service only. Lookup happens outside locks, even after
	// cancellation. Never grant the recovering process permission to resubmit.
	async recover(
		operationId: string,
		lookup: (
			id: string,
		) => Promise<{ evidence: string | null; actual: number } | null>,
		expectedTask?: string,
	) {
		const [p] = await this
			.db`select b.person_id as "personId",b.workspace_id as "workspaceId",b.goal_id as "goalId",
 b.grant_revision as "grantRevision",b.resource,b.maximum::float8 as maximum,f.task,f.evidence from commitment_effect f join billing_receipts b using(operation_id)
 where operation_id=${operationId}`;
		if (!p) throw new UnknownGoalOperation("Unknown operation");
		if (expectedTask !== undefined && p.task !== expectedTask)
			throw Error("Goal access denied");
		if (p.evidence) return p.evidence as string;
		const proof = await lookup(operationId);
		if (proof && proof.evidence !== null) required(proof.evidence);
		// Missing evidence keeps a valid charge pending. Invalid usage still
		// reaches Billing so it can freeze spending against the durable bound.
		const pending =
			proof &&
			proof.evidence === null &&
			Number.isSafeInteger(proof.actual) &&
			proof.actual >= 0 &&
			proof.actual <= p.maximum;
		const result = await this.db.begin(billingIsolation, async (tx) => {
			// Serialize settlement with inspection and dispatch, always goal before effect.
			await lock(tx, p);
			const [current] =
				await tx`select evidence from commitment_effect where operation_id=${operationId} for update`;
			if (current.evidence) return current.evidence as string;
			const billing = ledger(tx);
			try {
				if (!proof || pending) {
					await billing.settle(p, operationId, {
						resource: p.resource,
						actual: null,
					});
					return null;
				}
				await billing.reconcile(p, operationId, {
					resource: p.resource,
					actual: proof.actual,
				});
			} catch (error) {
				// Preserve Billing's durable freeze on a malformed usage report.
				if (
					error instanceof Error &&
					error.message === "Usage requires reconciliation"
				)
					return false;
				throw error;
			}
			if (proof.evidence === null) throw Error("Missing settlement evidence");
			await tx`update commitment_effect set evidence=${proof.evidence} where operation_id=${operationId}`;
			return proof.evidence;
		});
		if (result === false) throw Error("Usage requires reconciliation");
		return result;
	}
}
