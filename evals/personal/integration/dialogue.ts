// One disposable server-side conversation. Each completed answer closes its
// own worker goal. Never recover a previous revision's runtime checkpoint.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { SQL, TransactionSQL } from "bun";
import { createAgent } from "../../../apps/agent";
import {
	type Itinerary,
	withItinerary,
} from "../../../apps/agent/dialogue-source";
import { createWorker, type Host } from "../../../apps/worker";
import { scripted, syntheticTeam, wait } from "../../../apps/worker/handoff";
import { joined } from "../../../apps/worker/tools";
import { Goals, type Lease } from "../../../packages/commitments/goals";
import { pin } from "../../../packages/commitments/goals/authority";
import { Delivery } from "../../../packages/delivery";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import type { EveModel, EveTool, Runtime } from "../../../packages/runtime";
import { gradeDialogue, gradeTurn, prompts } from "./dialogue-grade";

type Message = { role: "user" | "assistant"; text: string };
type Team = Parameters<Parameters<typeof syntheticTeam>[1]>[0];
type Event =
	| "request.accepted"
	| "history.opened"
	| "model.started"
	| "model.finished"
	| "workspace.read.verified"
	| "workspace.read"
	| "worker.returned"
	| "ledger.checked"
	| "delivery.opened"
	| "silence.checked"
	| "model.reconciled"
	| "request.replayed";
type Session = {
	readonly free?: boolean;
	readonly portable?: boolean;
	readonly source?: Itinerary;
	db: SQL;
	host: Host;
	owner: Execution;
	session: string;
	link: string;
};

async function authorize(tx: TransactionSQL, s: Session) {
	const a = await pin(tx, s.owner, true);
	assert(a.notify);
	const [scope] =
		await tx`select g.id from commitment_goal g join identity_link l on l.person_id=g.person_id
 where g.person_id=${s.owner.personId} and g.workspace_id=${s.owner.workspaceId} and g.goal_id=${s.owner.goalId}
 and exists(select from conversation where id=${s.session} and owner_id=${s.owner.executionId} and link=l.link_id)
 and g.status='active' and g.revision=1 and g.deadline>clock_timestamp()
 and l.link_id=${s.link} and l.channel='local' and l.revoked_at is null for share`;
	assert(scope, "Dialogue no longer available");
	return s.source?.pin(tx);
}

async function provision({ db, host, root }: Team): Promise<Session> {
	await db`update identity_person set notify=true where person_id='owner'`;
	await db`update identity_workspace set notify=true where workspace_id='space'`;
	await db`update identity_goal set notify=true where goal_id='goal'`;
	const [owner] =
		await db`update identity_execution set grant_revision=(select revision from identity_authority where goal_id='goal')
 where execution_id=${root.executionId} returning grant_revision as "grantRevision"`;
	const [link] =
		await db`insert into identity_link(person_id,channel,subject,proof_id) values('owner','local','terminal',${crypto.randomUUID()}) returning link_id`;
	const session = crypto.randomUUID();
	await db`create table conversation(id uuid primary key, owner_id uuid not null, link uuid not null,
 executions uuid[] not null default '{}')`;
	await db`insert into conversation values(${session},${root.executionId},${link.link_id})`;
	// Retain the key when session revocation deletes its execution. A foreign
	// key here would block revocation or erase evidence of an unfinished turn.
	await db`create table dialogue(session uuid, turn int, message text not null, execution uuid not null unique,
 recovering boolean not null default false, previous_fence uuid, proof text, read_binding text,
 check ((recovering and (previous_fence is not null or read_binding is not null) and proof is not null)
 or (not recovering and previous_fence is null and proof is null)), status text check(status in ('complete','waiting')), calls jsonb, read_id text unique, feedback_digest text, primary key(session,turn))`;
	return {
		db,
		host,
		owner: { ...root, grantRevision: owner.grantRevision },
		session,
		link: link.link_id,
	};
}

// The client supplies only an ordinal idempotency key and the new message.
async function admit(s: Session, turn: number, message: string) {
	return s.db.begin(async (tx) => {
		// Lock the session before its turns, in the same order as settlement.
		const [count] =
			await tx`select cardinality(executions) as n from conversation where id=${s.session} for update`;
		const revisionId = await authorize(tx, s);
		const [prior] =
			await tx`select * from dialogue where session=${s.session} and turn=${turn}`;
		if (prior) {
			assert(
				prior.message === message && prior.status,
				"Conflicting or unfinished request",
			);
			return null;
		}
		assert.equal(count.n, turn - 1);
		await readHistory(tx, s, turn - 1, "prior");
		const goalId = crypto.randomUUID();
		await tx`insert into identity_goal(person_id,workspace_id,goal_id,work,notify,expires_at)
 values(${s.owner.personId},${s.owner.workspaceId},${goalId},true,true,now()+interval '5 minutes')`;
		const [row] =
			await tx`insert into identity_execution(person_id,workspace_id,goal_id,grant_revision,session_id)
 select a.person_id,a.workspace_id,a.goal_id,a.revision,x.session_id
 from identity_authority a join identity_execution x using(person_id,workspace_id)
 where a.goal_id=${goalId} and x.execution_id=${s.owner.executionId}
 returning execution_id as "executionId",grant_revision as "grantRevision"`;
		const e: Execution = {
			...s.owner,
			goalId,
			executionId: row.executionId,
			grantRevision: row.grantRevision,
		};
		assert(e.agentId && e.agentRevision);
		await tx`insert into agent_assignment(execution_id,person_id,agent_id,agent_revision)
 values(${e.executionId},${e.personId},${e.agentId},${e.agentRevision})`;
		// Claim the ordinal independently of the transcript. Losing the last
		// message must never make its key available for a second dispatch.
		const claimed =
			await tx`update conversation set executions=array_append(executions,${e.executionId}::uuid)
 where id=${s.session} and cardinality(executions)=${turn - 1} returning id`;
		assert.equal(claimed.length, 1, "Previously admitted turn");
		await tx`insert into dialogue(session,turn,message,execution,status) values(${s.session},${turn},${message},${e.executionId},null)`;
		await new Goals(joined(tx)).create(
			e,
			{
				outcome: message,
				success: "Respect the latest user request",
				stop: "One response or yield",
				audience: "owner",
				inputs: revisionId ? { itinerary: revisionId } : {},
				capabilities: [
					"compute",
					"notify",
					...(revisionId ? ["workspace.read"] : []),
				],
			},
			new Date(Date.now() + 240000),
			"tokens",
			50,
		);
		const policies =
			await tx`insert into delivery_policy(goal,evidence,preferences,interruption_cost,allowed,link,channel,opens_at,closes_at,fresh_until,zone)
 select id,${goalId},'Requested replies only','Local',true,${s.link},'local',now()-interval '1 minute',deadline,deadline,'UTC' from commitment_goal
 where person_id=${e.personId} and workspace_id=${e.workspaceId} and goal_id=${goalId} returning goal`;
		assert.equal(policies.length, 1, "Missing scoped policy");
		return e;
	});
}

async function reopenForRead(s: Session, turn: number) {
	return s.db.begin(async (tx) => {
		const current = await authorize(tx, s);
		const [row] =
			await tx`select g.mandate from dialogue d join identity_execution x on d.execution=x.execution_id join commitment_goal g using(person_id,workspace_id,goal_id) where d.session=${s.session} and d.turn=${turn} and d.status is null`;
		assert(current && current === row.mandate.inputs.itinerary);
		return current;
	});
}
async function reopen(s: Session, turn: number) {
	return s.db.begin((tx) => readHistory(tx, s, turn, "running"));
}
function privateMarker(id: string) {
	return JSON.stringify({ name: "workspace.read", id, status: "private" });
}
async function readHistory(
	tx: TransactionSQL,
	s: Session,
	turn: number,
	mode: "prior" | "running" | "receipt",
) {
	await tx`select id from conversation where id=${s.session} for share`;
	const revisionId = await authorize(tx, s);
	// Only the final receipt needs later contributions. Pin and verify them
	// in the same snapshot as their costs, without replaying later messages.
	const usage = { spent: 0, held: 0, pending: 0 };
	const rows =
		await tx`select d.turn,d.message,d.status,d.calls,d.read_id,d.feedback_digest,charges.*,
 cardinality(c.executions) as session_turns, c.executions[d.turn] as admitted,
 (select count(*)::int from commitment_effect f join commitment_task t on t.id=f.task
 where t.goal=g.id and f.capability='compute') as computations,
 exists(select from billing_usage u join commitment_effect f using(operation_id) join commitment_task t on t.id=f.task
 where u.person_id=x.person_id and u.workspace_id=x.workspace_id and u.goal_id=x.goal_id
 and u.grant_revision=x.grant_revision and u.state='started' and not u.invalid and u.resource='tokens'
 and t.goal=g.id and f.revision=g.revision and f.capability='compute'
 and t.execution=d.execution and t.fence is not null and t.lease_end>clock_timestamp() and g.deadline>clock_timestamp()) as running,
 (select jsonb_object_agg(u.operation_id,u.spent) from billing_usage u
 join commitment_effect f using(operation_id) join commitment_task t on t.id=f.task
 where u.person_id=x.person_id and u.workspace_id=x.workspace_id and u.goal_id=x.goal_id
 and u.grant_revision=x.grant_revision and u.state='settled' and not u.invalid and u.resource='tokens'
 and t.goal=g.id and f.revision=g.revision and f.capability='compute') as billed,
 x.goal_id,x.grant_revision,d.execution,g.status as state,g.revision,g.mandate,
 r.result,r.operation_id,r.link,r.outcome,g.id,
 exists(select from billing_receipts b join commitment_effect f using(operation_id) join commitment_task t on f.task=t.id
 where b.person_id=x.person_id and b.workspace_id=x.workspace_id and not b.invalid and b.resource='tokens'
 and b.operation_id=r.operation_id and b.state='settled' and b.goal_id=g.goal_id and b.grant_revision=x.grant_revision
 and t.goal=g.id and f.revision=g.revision and f.capability='notify') as settled from dialogue d join conversation c on c.id=d.session join identity_execution x on d.execution=x.execution_id
 join commitment_goal g using(person_id,workspace_id,goal_id)
 cross join lateral (select count(*)=count(distinct operation_id) as unique_usage,
 coalesce(bool_and((not b.invalid and b.resource='tokens' and b.grant_revision=x.grant_revision
 and b.held=case when b.state in ('reserved','started','pending') then b.maximum else 0 end) is true),true) as scoped,
 jsonb_agg(to_jsonb(b) - 'held' - 'allocated' - 'released' order by operation_id) is not distinct from
 (select jsonb_agg(to_jsonb(raw) order by operation_id) from billing_receipts raw
 where raw.person_id=x.person_id and raw.workspace_id=x.workspace_id and raw.goal_id=x.goal_id) as consistent,
 coalesce(sum(spent),0)::int as spent,coalesce(sum(held),0)::int as held,
 count(*) filter(where state in ('reserved','started','pending'))::int as pending from billing_usage b
 where b.person_id=x.person_id and b.workspace_id=x.workspace_id and b.goal_id=x.goal_id) charges
 left join delivery_receipt r on r.goal=g.id
 where d.session=${s.session} and (d.turn<=${turn} or ${mode === "receipt"}) order by d.turn for share of d,x,g`;
	assert(rows.length >= turn);
	// A missing execution or goal can drop a trailing key without leaving an ordinal gap.
	assert.equal(
		rows.length,
		mode === "receipt" ? rows[0].session_turns : turn,
		"Incomplete dialogue evidence",
	);
	let readId: string | null = null;
	let readDigest: string | undefined;
	const history: Message[] = [];
	let delivery: string | null = null;
	const reader = new Delivery(joined(tx));
	for (const [i, row] of rows.entries()) {
		const e = {
			...s.owner,
			executionId: row.execution,
			goalId: row.goal_id,
			grantRevision: row.grant_revision,
		};
		assert((await pin(tx, e, true)).notify);
		assert(
			row.turn === i + 1 &&
				row.admitted === row.execution &&
				row.revision === 1 &&
				row.message === row.mandate.outcome,
		);
		if (row.turn === turn && mode === "running") assert.equal(row.status, null);
		if (!s.portable || row.status === null || row.read_id === null)
			assert.equal(row.feedback_digest, null, "Unexpected private feedback");
		let readCost = 0;
		if (s.source) {
			const pinned = row.mandate.inputs.itinerary;
			assert(typeof pinned === "string");
			if (row.status === null)
				assert.equal(pinned, revisionId, "Itinerary changed during dispatch");
			const reads =
				await tx`select f.operation_id,f.evidence,b.state,b.spent::float8 as cost,b.goal_id,b.grant_revision,f.revision,
 b.person_id,b.workspace_id,b.invalid,b.resource,t.parent
 from commitment_effect f join commitment_task t on t.id=f.task left join billing_receipts b using(operation_id)
 where t.goal=${row.id} and f.capability='workspace.read'`;
			assert(reads.length <= 1);
			const read = reads[0];
			if (read) {
				assert(
					read.state === "settled" &&
						read.invalid === false &&
						read.resource === "tokens" &&
						read.parent === null &&
						read.person_id === e.personId &&
						read.workspace_id === e.workspaceId &&
						read.cost === (s.portable ? 1 : 0) &&
						read.goal_id === row.goal_id &&
						read.grant_revision === row.grant_revision &&
						read.revision === row.revision,
				);
				readCost = read.cost;
				const expected = await s.source.expected(tx, pinned, read.operation_id);
				assert.deepEqual(JSON.parse(read.evidence), {
					evidence: s.portable ? privateMarker(read.operation_id) : expected,
				});
				if (s.portable) {
					const digest = createHash("sha256").update(expected).digest("hex");
					if (row.status !== null)
						assert.equal(
							row.feedback_digest,
							digest,
							"Private feedback changed",
						);
					if (row.turn === turn) readDigest = digest;
				}
				if (row.turn === turn) readId = read.operation_id;
			}
			if (row.status !== null) {
				assert.equal(row.read_id, read?.operation_id ?? null);
				assert.equal(row.computations, read ? 2 : 1);
			}
		} else assert(!row.mandate.inputs.itinerary);
		if (row.status !== null) {
			assert(
				row.calls && Object.keys(row.calls).length > 0,
				"Missing model observation",
			);
			assert.deepEqual(row.billed, row.calls, "Missing model settlement");
		} else if (row.turn > turn) {
			// An unfinished key alone cannot distinguish a live inference
			// from a completed operation whose final verification rolled back.
			assert(
				row.turn === rows.length &&
					row.state === "active" &&
					row.running &&
					row.computations === 1 &&
					row.pending === 1 &&
					row.held > 0 &&
					row.spent === 0,
				"Unverified later turn",
			);
		}
		assert(row.unique_usage, "Duplicate usage");
		assert(row.scoped && row.consistent, "Usage differs from receipts");
		if (row.status !== null) {
			const costs = Object.values(row.calls) as number[];
			assert(
				row.held === 0 &&
					row.pending === 0 &&
					row.spent === costs.reduce((a, b) => a + b, readCost),
				"Unexpected settled usage",
			);
		}
		usage.spent += row.spent;
		usage.held += row.held;
		usage.pending += row.pending;
		if (row.turn <= turn) history.push({ role: "user", text: row.message });
		if (row.status === "complete") {
			assert(
				row.state === "complete" &&
					row.outcome === "accepted" &&
					row.link === s.link &&
					row.settled === true &&
					row.result &&
					row.operation_id,
			);
			if (row.turn > turn) continue;
			const saved = await reader.retrieve(e, row.result);
			assert(saved?.artifact);
			if (row.turn === turn) delivery = saved.artifact;
			else history.push({ role: "assistant", text: saved.artifact });
		} else {
			assert(
				row.state === "active" &&
					!row.outcome &&
					(row.turn === turn && mode === "running"
						? row.status === null
						: row.status === "waiting" ||
							(row.turn > turn && row.status === null)),
			);
		}
	}
	return {
		history,
		delivery,
		readId,
		readDigest,
		revisionId,
		usage,
		execution: rows[turn - 1]?.execution,
		operation: (rows[turn - 1]?.operation_id ?? null) as string | null,
	};
}

// A trusted adapter can reopen a terminal model receipt by operation ID.
// A client retry, a lease timeout or a missing receipt is never a decision.
export type ModelReceipt = {
	// Required after a read. Persist the exact evidence observed by this inference.
	readEvidence?: string;
	// Portable only. SHA-256 of the exact transient feedback string.
	feedbackDigest?: string;
	operation: string;
	history: Message[];
	profile: string;
	actual: number;
	decision:
		| { kind: "answer"; text: string }
		| { kind: "yield"; question: string };
};
type Chain = {
	first: string;
	cost: number;
	read: string;
	evidence: string;
	feedbackDigest?: string;
};
type Recovery = {
	e: Execution;
	receipt: ModelReceipt;
	proof: string;
	chain?: Chain;
};

// Seal the two settled effects and the actual second dispatch before yielding
// to the adapter. A later checkpoint or a standalone answer is insufficient.
function binding(
	e: Execution,
	chain: Chain,
	operation: string,
	maximum: number,
	checkpoint: string,
	history: Message[],
) {
	return createHash("sha256")
		.update(
			JSON.stringify([
				e.personId,
				e.workspaceId,
				e.goalId,
				e.executionId,
				e.grantRevision,
				e.agentId,
				e.agentRevision,
				chain.first,
				chain.cost,
				chain.read,
				chain.evidence,
				...(chain.feedbackDigest ? [chain.feedbackDigest] : []),
				operation,
				maximum,
				checkpoint,
				history,
			]),
		)
		.digest("hex");
}
async function readChain(
	tx: TransactionSQL,
	e: Execution,
	task: string,
	current: Awaited<ReturnType<typeof readHistory>>,
	checkpoint: string,
) {
	const { readId: read, readDigest: feedbackDigest, revisionId } = current;
	if (!read) return;
	const input = feedbackDigest ? JSON.stringify({ revisionId }) : "{}";
	const [row] =
		await tx`select f.operation_id,f.evidence,b.spent::float8 as cost from commitment_effect f join billing_receipts b using(operation_id)
 where f.task=${task} and f.revision=1 and f.capability='compute'
 and f.evidence is not null
 and b.person_id=${e.personId} and b.workspace_id=${e.workspaceId} and b.goal_id=${e.goalId}
 and b.grant_revision=${e.grantRevision} and not b.invalid and b.resource='tokens' and b.state='settled'`;
	const evidence = JSON.parse(checkpoint).evidence;
	if (
		!row ||
		!isDeepStrictEqual(JSON.parse(row.evidence), {
			decision: { kind: "call", name: "workspace.read", input },
		}) ||
		!Array.isArray(evidence) ||
		evidence.length !== 1 ||
		typeof evidence[0] !== "string" ||
		(feedbackDigest && evidence[0] !== privateMarker(read))
	)
		return;
	const [same] =
		await tx`select from commitment_effect where task=${task} and operation_id=${read} and capability='workspace.read' and evidence=${JSON.stringify({ evidence: evidence[0] })}`;
	if (same)
		return {
			first: row.operation_id as string,
			cost: row.cost as number,
			read,
			evidence: evidence[0] as string,
			...(feedbackDigest ? { feedbackDigest } : {}),
		};
}

export async function lockRecovery(
	tx: TransactionSQL,
	s: Session,
	turn: number,
) {
	// The goal lock conflicts with the foreign-key checks on new delivery
	// rows. Skip a busy writer, then inspect evidence in a fresh snapshot.
	return tx`select g.id from dialogue d
 join identity_execution x on x.execution_id=d.execution
 join commitment_goal g using(person_id,workspace_id,goal_id)
 join delivery_policy p on p.goal=g.id
 join commitment_task t on t.goal=g.id and t.parent is null
 where d.session=${s.session} and d.turn=${turn} and d.status is null
 and ((t.lease_end<=clock_timestamp() and t.fence is not null and (not d.recovering or d.previous_fence is distinct from t.fence))
 or (${!!s.source} and not d.recovering and d.read_binding is not null and t.state='waiting' and t.reason in ('uncertain','interrupted')
 and t.execution is null and t.fence is null and t.lease_end is null and t.wake_at is null))
 and p.reply_execution is null and p.reply_fence is null
 for update of g,t,p skip locked`;
}
export async function reconcileDialogue(
	s: Session,
	turn: number,
	lookup: (operation: string) => Promise<ModelReceipt | null>,
) {
	assert(Number.isInteger(turn) && turn >= 1 && turn <= (s.free ? 6 : 3));
	const pending = { status: "pending" } as const;
	const effects = s.source ? 3 : 1;
	const inspect = async (tx: TransactionSQL) => {
		const [session] =
			await tx`select cardinality(executions) as n from conversation where id=${s.session} for update`;
		await authorize(tx, s);
		if (session?.n !== turn) return null;
		const locked = await lockRecovery(tx, s, turn);
		if (locked.length !== 1) return null;
		const rows =
			await tx`select t.checkpoint::text as checkpoint,t.fence,d.read_binding,d.proof,d.message,d.execution,x.goal_id,x.grant_revision,t.id,t.checkpoint->>'progress' as progress,
 f.operation_id,b.maximum::int as maximum
 from dialogue d join identity_execution x on x.execution_id=d.execution
 join commitment_goal g using(person_id,workspace_id,goal_id)
 join commitment_task t on t.goal=g.id and t.parent is null
 join commitment_effect f on f.task=t.id join billing_usage b using(operation_id)
 where g.id=${locked[0].id} and d.session=${s.session} and d.turn=${turn} and d.status is null
 and (not d.recovering or d.previous_fence is distinct from t.fence)
 and not exists(select from delivery_receipt dr where dr.goal=g.id)
 and not exists(select from delivery_result dr where dr.goal=g.id)
 and exists(select from delivery_policy p where p.goal=g.id and p.reply_execution is null and p.reply_fence is null)
 and g.status='active' and g.revision=1 and g.deadline>clock_timestamp()
 and jsonb_typeof(t.checkpoint->'progress')='string'
 and t.revision=g.revision and t.assignment=g.mandate
 and ((t.execution=d.execution and t.lease_end<=clock_timestamp() and t.fence is not null)
 or (${!!s.source} and t.fence is null and b.state='pending'))
 and f.capability='compute' and f.revision=g.revision and f.evidence is null
 and b.person_id=x.person_id and b.workspace_id=x.workspace_id and b.goal_id=x.goal_id
 and b.grant_revision=x.grant_revision and not b.invalid and b.resource='tokens'
 and (b.state='started' or (${!!s.source} and b.state='pending')) and b.held=b.maximum
 and (select count(*) from commitment_effect where task=t.id)=${effects}
 and (select count(*) from billing_receipts where person_id=x.person_id and workspace_id=x.workspace_id and goal_id=x.goal_id)=${effects}
 for update of t`;
		if (rows.length !== 1) return null;
		const [r] = rows;
		const state = (() => {
			try {
				return JSON.parse(r.progress);
			} catch {
				return null;
			}
		})();
		const e = {
			...s.owner,
			executionId: r.execution,
			goalId: r.goal_id,
			grantRevision: r.grant_revision,
		};
		if (
			typeof state?.profile !== "string" ||
			!state.profile.trim() ||
			state.reason !== "dispatch" ||
			state.grant !== e.grantRevision ||
			state.agentId !== e.agentId ||
			state.agentRevision !== e.agentRevision ||
			state.task !== r.id ||
			state.revision !== 1 ||
			state.pending?.revision !== 1 ||
			state.pending.id !== r.operation_id ||
			state.pending.proposal?.kind !== "model" ||
			state.pending.proposal.level !== "default"
		)
			return null;
		const current = await readHistory(tx, s, turn, "running");
		const { history } = current;
		const chain = s.source
			? await readChain(tx, e, r.id, current, r.checkpoint)
			: undefined;
		if (
			s.source &&
			(!chain ||
				binding(e, chain, r.operation_id, r.maximum, r.checkpoint, history) !==
					r.read_binding)
		)
			return null;
		return {
			e,
			history,
			chain,
			task: r.id as string,
			fence: r.fence as string | null,
			proof: r.proof as string | null,
			checkpoint: r.checkpoint as string,
			operation: r.operation_id as string,
			maximum: r.maximum as number,
			profile: state.profile as string,
			message: r.message as string,
		};
	};
	const status = () => {
		return s.db.begin(async (tx) => {
			await tx`select id from conversation where id=${s.session} for share`;
			await authorize(tx, s);
			const [row] =
				await tx`select status from dialogue where session=${s.session} and turn=${turn}`;
			if (!row?.status) return pending;
			await readHistory(tx, s, turn, "receipt");
			return { status: "settled" } as const;
		});
	};
	const unavailable = (error: unknown) => {
		if (
			!s.source ||
			!(
				error instanceof ExecutionDenied ||
				error instanceof assert.AssertionError ||
				error instanceof SyntaxError
			)
		)
			throw error;
		return null;
	};
	const outcome = async () => (await status().catch(unavailable)) ?? pending;
	const candidate = await s.db.begin(inspect).catch(unavailable);
	if (!candidate) return outcome();
	// Do not hold database locks over the independent receipt lookup.
	let receipt: ModelReceipt | null;
	try {
		receipt = structuredClone(await lookup(candidate.operation));
	} catch {
		return outcome();
	}
	if (
		!receipt ||
		Object.getPrototypeOf(receipt) !== Object.prototype ||
		receipt.operation !== candidate.operation ||
		receipt.profile !== candidate.profile ||
		receipt.readEvidence !== candidate.chain?.evidence ||
		receipt.feedbackDigest !== candidate.chain?.feedbackDigest ||
		!isDeepStrictEqual(receipt.history, candidate.history) ||
		!Number.isSafeInteger(receipt.actual) ||
		receipt.actual < 0 ||
		receipt.actual > candidate.maximum
	)
		return outcome();
	const decision = receipt.decision;
	if (!decision || Object.getPrototypeOf(decision) !== Object.prototype)
		return outcome();
	const value =
		decision?.kind === "answer"
			? decision.text
			: decision?.kind === "yield"
				? decision.question
				: null;
	if (
		typeof value !== "string" ||
		!value.trim() ||
		value.includes("\0") ||
		/[\uD800-\uDFFF]/u.test(value) ||
		Object.keys(decision).length !== 2
	)
		return outcome();
	// Pin the exact accepted evidence before handing control to the worker.
	// The next attempt must also see a different, expired worker fence.
	const proof = createHash("sha256")
		.update(
			JSON.stringify([
				candidate.e.executionId,
				candidate.checkpoint,
				...(candidate.chain ? [candidate.chain] : []),
				candidate.maximum,
				receipt.operation,
				receipt.profile,
				receipt.actual,
				receipt.history.map((m) => [m.role, m.text]),
				decision.kind,
				value,
			]),
		)
		.digest("hex");
	if (candidate.proof !== null && candidate.proof !== proof) return outcome();
	const reserved = await s.db
		.begin(async (tx) => {
			const current = await inspect(tx);
			if (!current || !isDeepStrictEqual(current, candidate)) return false;

			const rows =
				await tx`update dialogue set recovering=true,previous_fence=${current.fence},proof=${proof} where execution=${current.e.executionId} and status is null
 and (not recovering or (proof=${proof} and previous_fence is distinct from ${current.fence})) returning execution`;
			if (rows.length !== 1) return false;
			if (current.fence === null) {
				const released =
					await tx`update commitment_task set state='ready' where id=${current.task} and state='waiting' and fence is null returning id`;
				assert.equal(released.length, 1);
			}
			return true;
		})
		.catch(unavailable);
	if (!reserved) return outcome();
	const model = {
		profile: receipt.profile,
		levels: new Map([["default", candidate.maximum]]),
		stream(): never {
			throw Error("Reconciliation cannot start inference");
		},
	};
	const result = await runDialogue(s, model, {
		e: candidate.e,
		receipt,
		proof,
		chain: candidate.chain,
	})(turn, candidate.message).catch(unavailable);
	if (!result) return outcome();
	return { status: "reconciled", result } as const;
}

export function connect(s: Session, model: EveModel) {
	return runDialogue(s, model);
}
// Do not wait behind recovery with a lease checked before the wait.
// Take both locks first, then check the database clock at the write.
export async function bindReply(
	tx: TransactionSQL,
	e: Execution,
	lease: Lease,
) {
	const locked = await tx`select t.goal from commitment_task t
 join commitment_goal g on g.id=t.goal join delivery_policy p on p.goal=t.goal
 where t.id=${lease.task} and t.execution=${e.executionId} and t.fence=${lease.fence}
 and t.revision=${lease.revision} and g.revision=t.revision and g.status='active'
 and g.person_id=${e.personId} and g.workspace_id=${e.workspaceId} and g.goal_id=${e.goalId}
 for update of t,p skip locked`;
	if (locked.length !== 1) return false;
	const bound =
		await tx`update delivery_policy p set reply_execution=${e.executionId},reply_fence=${lease.fence}
 from commitment_task t where t.id=${lease.task} and t.goal=p.goal and p.goal=${locked[0].goal}
 and t.lease_end>clock_timestamp() and p.reply_execution is null and p.reply_fence is null returning p.goal`;
	return bound.length === 1;
}

// The runtime repeats policy checks at each guard. Only consume the
// single read after both guards and the second source check have passed.
function readRuntime(
	s: Session,
	turn: number,
	base: Pick<Runtime, "policy">,
	models: () => number,
	record: (id: string) => void,
): Partial<Pick<Runtime, "policy" | "tools">> {
	const source = s.source;
	if (!source) return {};
	if (s.portable)
		return {
			async policy(proposal, context, signal) {
				const revisionId = await reopenForRead(s, turn);
				if (
					proposal.kind === "call" &&
					(models() !== 1 ||
						proposal.name !== "workspace.read" ||
						proposal.input !== JSON.stringify({ revisionId }))
				)
					return "deny";
				if (
					proposal.kind === "model" &&
					(models() >= 2 || (models() === 1 && !context.evidence.length))
				)
					return "deny";
				return base.policy(proposal, context, signal);
			},
		};
	let used = false;
	const tool: EveTool = {
		maximum: 1,
		async run(input, d) {
			assert(input === "{}" && !used && models() === 1);
			await d.guard();
			const before = await reopenForRead(s, turn);
			const evidence = await source.read(before, d.id);
			await d.guard();
			assert.equal(await reopenForRead(s, turn), before);
			used = true;
			record(d.id);
			return { actual: 0, evidence };
		},
	};
	return {
		tools: new Map([["workspace.read", () => tool]]),
		async policy(proposal, context, signal) {
			if (
				proposal.kind === "call" &&
				(used ||
					proposal.name !== "workspace.read" ||
					proposal.input !== "{}" ||
					models() !== 1)
			)
				return "deny";
			if (proposal.kind === "model" && models() >= (used ? 2 : 1))
				return "deny";
			return base.policy(proposal, context, signal);
		},
	};
}

function runDialogue(s: Session, model: EveModel, recovery?: Recovery) {
	return async (
		turn: number,
		message: string,
		signal = new AbortController().signal,
	) => {
		signal.throwIfAborted();
		assert(
			Number.isInteger(turn) &&
				turn >= 1 &&
				turn <= (s.free ? 6 : 3) &&
				typeof message === "string" &&
				message.trim() &&
				message.length <= 1024,
		);
		const events: Event[] = [];
		let observed: Message[] | undefined;
		let dispatched: string | undefined;
		const e = recovery?.e ?? (await admit(s, turn, message));
		const delivery = new Delivery(s.db);
		const calls = new Map<string, number>();
		let readOperation: string | undefined;
		let feedbackDigest: string | undefined;
		let settled: string | undefined;
		if (e) {
			if (!recovery) events.push("request.accepted");
			const host: Host = {
				...s.host,
				targets: undefined,
				start(t) {
					const base = s.host.start(t);
					return {
						...base,
						...readRuntime(
							s,
							turn,
							base,
							() => calls.size,
							(id) => {
								readOperation = id;
								events.push("workspace.read");
							},
						),
						profile: model.profile,
						async lookup(id) {
							if (!recovery) return delivery.lookup(id);
							const { receipt } = recovery;
							assert.equal(id, receipt.operation);
							const reopened = await s.db.begin(async (tx) => {
								const current = await readHistory(tx, s, turn, "running");
								if (recovery.chain) {
									const [task] =
										await tx`select t.checkpoint::text as checkpoint,d.read_binding from commitment_task t join dialogue d on d.execution=t.execution where t.id=${t.claim.lease.task} and t.fence=${t.claim.lease.fence} and d.execution=${e.executionId} and d.recovering and d.proof=${recovery.proof} and d.status is null and t.lease_end>clock_timestamp()`;
									assert(task);
									const actual = await readChain(
										tx,
										e,
										t.claim.lease.task,
										current,
										task.checkpoint,
									);
									assert.deepEqual(actual, recovery.chain);
									assert.equal(
										binding(
											e,
											recovery.chain,
											id,
											model.levels.get("default") ?? -1,
											task.checkpoint,
											current.history,
										),
										task.read_binding,
									);
								}
								return current;
							});
							observed = reopened.history;
							if (recovery.chain) {
								const chain = recovery.chain;
								assert.equal(reopened.readId, chain.read);
								calls.set(chain.first, chain.cost);
								readOperation = chain.read;
								feedbackDigest = chain.feedbackDigest;
								events.push("workspace.read.verified");
							}
							assert.deepEqual(observed, receipt.history);
							calls.set(id, receipt.actual);
							events.push("history.opened", "model.reconciled");
							return {
								actual: receipt.actual,
								result: { decision: receipt.decision },
							};
						},
						model: {
							profile: model.profile,
							levels: model.levels,
							async *stream(ctx, d) {
								await d.guard();
								const { history, readId, readDigest } = await reopen(s, turn);
								observed = history;
								d.signal.throwIfAborted();
								if (s.portable && calls.size === 0) {
									assert(!readId && ctx.evidence.length === 0);
								} else if (s.portable) {
									assert(
										calls.size === 1 && !readOperation && readId && readDigest,
									);
									assert.deepEqual(ctx.evidence, [privateMarker(readId)]);
									const feedback = ctx.recent.at(-1);
									assert(
										feedback &&
											createHash("sha256").update(feedback).digest("hex") ===
												readDigest,
										"Missing or changed private feedback",
									);
									feedbackDigest = readDigest;
									readOperation = readId;
									events.push("workspace.read");
								}
								events.push("history.opened");
								if (readOperation) {
									const [[first, cost]] = calls;
									assert.equal(ctx.evidence.length, 1);
									const chain = {
										first,
										cost,
										read: readOperation,
										evidence: ctx.evidence[0],
										feedbackDigest,
									};
									const [task] =
										await s.db`select checkpoint::text as checkpoint from commitment_task where id=${t.claim.lease.task} and fence=${t.claim.lease.fence} and execution=${e.executionId}`;
									const hash = binding(
										e,
										chain,
										d.id,
										d.maximum,
										task.checkpoint,
										history,
									);
									const saved =
										await s.db`update dialogue d set read_binding=${hash} from commitment_task t
 where t.id=${t.claim.lease.task} and t.fence=${t.claim.lease.fence} and t.lease_end>clock_timestamp()
 and t.checkpoint::text=${task.checkpoint} and t.execution=d.execution and d.execution=${e.executionId}
 and d.status is null and d.read_binding is null returning d.execution`;
									assert.equal(saved.length, 1);
									await d.guard();
								}
								events.push("model.started");
								const result = yield* model.stream(
									{
										...ctx,
										recent: [
											...ctx.recent,
											JSON.stringify({ dialogue: history }),
										],
									},
									d,
								);
								assert(!calls.has(d.id));
								calls.set(d.id, result.actual);
								events.push("model.finished");
								return result;
							},
						},
						delivery: {
							maximum: 1,
							async run(text, d) {
								assert.deepEqual((await reopen(s, turn)).history, observed);
								dispatched = d.id;
								await d.guard();
								const bound = await s.db.begin((tx) =>
									bindReply(tx, e, t.claim.lease),
								);
								assert(bound, "Reply policy unavailable");
								const review = await delivery.review(e);
								const saved = await delivery.save(
									e,
									t.claim.lease,
									review.revision,
									text,
									{
										work: false,
										notify: true,
										reason: "Reply to a local request",
										changed: review.evidence,
										whyNow: "User turn",
										nextDecision: "Review reply",
									},
								);
								// Guard first, then lock the running request through acceptance.
								// The worker guard uses a separate connection to check the lease.
								return s.db.begin(async (tx) => {
									const tool = new Delivery(joined(tx)).tool(
										e,
										t.claim.lease,
										saved,
									);
									return tool.run(text, {
										...d,
										async guard() {
											await d.guard();
											const current = await readHistory(tx, s, turn, "running");
											assert.equal(current.execution, e.executionId);
											if (s.portable) {
												assert.equal(current.readId, readOperation ?? null);
												assert.equal(current.readDigest, feedbackDigest);
											}
											assert.deepEqual(current.history, observed);
										},
									});
								});
							},
						},
					};
				},
			};
			const worker = (h: Host) => {
				if (!s.portable) return createWorker(h, e);
				const source = s.source;
				assert(source);
				return createAgent(
					{
						...h,
						start(t) {
							const adapters = h.start(t);
							return { ...adapters, reply: adapters.delivery };
						},
					},
					e,
					{
						file: {
							async export(scope, id) {
								assert.deepEqual(scope, e);
								assert.equal(await reopenForRead(s, turn), id);
								const file = await source.export(id);
								assert.equal(await reopenForRead(s, turn), id);
								return file;
							},
						},
					},
				);
			};
			const { status } = await worker(host).dispatch(signal, "request");
			events.push("worker.returned");
			assert(
				status === "complete" || status === "waiting",
				"Unsettled dialogue turn",
			);
			settled = status;
			const idle = await worker({
				...host,
				start() {
					throw Error("Idle worker attempted dispatch");
				},
			}).dispatch(signal);
			assert.equal(idle.status, "idle");
		} else events.push("request.replayed");
		// No replay or successor may observe a settled key until the idle
		// check and the evidence comparisons have all succeeded.
		return s.db.begin(async (tx) => {
			if (e) {
				await tx`select id from conversation where id=${s.session} for update`;
				const updated =
					await tx`update dialogue set status=${settled ?? null},read_id=${readOperation ?? null},feedback_digest=${feedbackDigest ?? null},calls=${Object.fromEntries(calls)} where execution=${e.executionId} and status is null returning status`;
				assert(updated.length === 1 && updated[0].status);
			}
			const {
				history,
				delivery: text,
				readId,
				operation,
				usage,
			} = await readHistory(tx, s, turn, "receipt");
			signal.throwIfAborted();
			// A replay reports the current ledger, including holds from later turns.
			if (e) {
				assert(usage.held === 0 && usage.pending === 0);
				assert.deepEqual(history, observed);
				assert.equal(operation, dispatched ?? null);
				assert.equal(readId, readOperation ?? null);
			}
			events.push(
				"ledger.checked",
				text === null ? "silence.checked" : "delivery.opened",
			);
			return {
				session: s.session,
				turn,
				operation,
				events,
				history,
				text,
				...(s.source ? { readId } : {}),
				turnGrade: s.free ? ("pending" as const) : gradeTurn(turn, text),
				grade: s.free
					? ("pending" as const)
					: gradeDialogue(turn, history, text),
				spent: usage.spent as number,
				held: usage.held as number,
				pending: usage.pending as number,
			};
		});
	};
}

export async function withDialogue(
	exercise: (session: Session) => Promise<void>,
	{ free = false, itinerary = false, portable = false } = {},
) {
	assert(
		/^\/tmp\/mirla\.[0-9a-f]{32}$/.test(process.env.MIRLA_TEST_SOCKET ?? ""),
	);
	assert(
		typeof free === "boolean" &&
			typeof itinerary === "boolean" &&
			typeof portable === "boolean" &&
			(!portable || itinerary) &&
			(!itinerary || free),
	);
	await syntheticTeam(
		scripted(() => wait),
		async (team) => {
			const session = { ...(await provision(team)), free, portable };
			if (itinerary)
				return withItinerary(session.db, session.owner, (source) =>
					exercise({ ...session, source }),
				);
			return exercise(session);
		},
	);
}

// Consume the whole submitted line even on mismatch. Leave subsequent
// lines to the caller and never retain more than one byte of input.
export function readCommand(command: string, fd = 0) {
	const byte = Buffer.alloc(1);
	let matched = true;
	let cr = false;
	let index = 0;
	while (readSync(fd, byte, 0, 1, null) === 1) {
		if (byte[0] === 10) return matched && index === command.length;
		if (cr) matched = false;
		cr = byte[0] === 13;
		if (!cr && byte[0] !== command.charCodeAt(index++)) matched = false;
	}
	return false;
}

if (import.meta.main) {
	try {
		const args = process.argv.slice(2);
		assert(!args.length || (args.length === 1 && args[0] === "--interactive"));
		await withDialogue(async (s) => {
			const commands = ["brief", "correct", "quiet"];

			for (const [index, command] of commands.entries()) {
				if (args.length) {
					process.stderr.write(`${command}> `);
					assert(readCommand(command));
				}
				const model = scripted((ctx) => {
					const { dialogue } = JSON.parse(ctx.recent.at(-1) ?? "{}");
					if (dialogue.at(-1).text === prompts[2]) return wait;
					return {
						kind: "answer",
						text:
							dialogue.length === 1
								? "Meeting room Juniper, 14:30 UTC."
								: "Meeting room Willow, 14:30 UTC.",
					};
				});
				const { history, text, ...report } = await connect(s, model)(
					index + 1,
					prompts[index],
				);
				assert.equal(report.grade, "passed");
				if (text !== null) console.log(text);
				process.stderr.write(
					`${JSON.stringify({
						...report,
						messages: history.length,
						liveContinuity: "pending",
					})}\n`,
				);
			}
		});
	} catch {
		console.error(
			"Dialogue incomplete. Check the synthetic fixture and worker.",
		);
		process.exitCode = 1;
	}
}
