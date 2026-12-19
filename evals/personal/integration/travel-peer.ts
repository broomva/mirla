import assert from "node:assert/strict";
import type { SQL, TransactionSQL } from "bun";
import { syntheticHost } from "../../../apps/worker/handoff";
import { joined } from "../../../apps/worker/tools";
import { Billing } from "../../../packages/billing";
import { Goals, type Lease } from "../../../packages/commitments/goals";
import { pinTask } from "../../../packages/commitments/goals/agents";
import { pinFinding } from "../../../packages/memory/records";
import { type EveModel, run, type Turn } from "../../../packages/runtime";
import type { Project } from "./travel-records";

export type PeerTrial =
	"move" | "swap" | "stale" | "unavailable" | "withdraw" | "restart" | "revoke";
export interface PeerRun {
	trial: PeerTrial;
	durableQuestion?: boolean;
	fresh: () => EveModel;
}
export async function peerJournal(db: SQL) {
	await db`create table travel_peer(question uuid primary key references agent_peer_question, task uuid unique references commitment_task, maximum bigint not null, available bigint not null, operation text unique references commitment_effect, revision uuid references memory_disclosure)`;
}

// Only an unambiguous disclosure to the planner can support a confirmation.
// Serialize against publication by this project author, as in the standing worker.
export async function peerFinding(tx: TransactionSQL, p: Project) {
	const { root, peer } = p.team;
	const [lock] =
		await tx`select pg_try_advisory_xact_lock(hashtextextended(${peer.agentId ?? null},0)) as acquired`;
	if (!lock.acquired) return null;
	const ref = await pinFinding(tx, root, p.ref.revision);
	if (
		!ref ||
		ref.author !== peer.agentId ||
		ref.recordId !== p.ref.recordId ||
		ref.projectId !== p.team.project ||
		ref.subject !== "transit"
	)
		return null;
	const alternatives =
		await tx`select d.grant_id from memory_disclosure d join memory_record m on m.revision=d.summary and m.agent_id=d.author
 where d.project_id=${ref.projectId} and d.reader=${root.agentId ?? null} and d.current and m.subject=${ref.subject} and m.assertion<>${ref.assertion}`;
	for (const other of alternatives)
		if (await pinFinding(tx, root, other.grant_id)) return null;
	return ref;
}

export async function decidePeer(
	p: Project,
	l: Lease,
	id: string,
	peer: PeerRun,
	signal: AbortSignal,
	authorized: (tx: TransactionSQL) => Promise<unknown>,
) {
	const { db, root, peer: actor } = p.team;
	const model = peer.fresh();
	const maximum = model.levels.get("default");
	assert(maximum && Number.isSafeInteger(maximum) && maximum > 0);
	const task = await db.begin(async (tx) => {
		const goals = new Goals(joined(tx));
		const [q] =
			await tx`select remaining from agent_peer_question where id=${id} and task=${l.task} and result is null and deadline>clock_timestamp() for update`;
		if (!q) return null;
		const [prior] = await tx`select from travel_peer where question=${id}`;
		if (prior) return null;
		const available = (await authorized(tx))
			? Math.min(Number(q.remaining), await goals.available(root, l))
			: 0;
		const branch =
			maximum <= available
				? await goals.delegate(
						root,
						l,
						{
							outcome:
								"Confirm the current approved transit finding. Answer confirm or decline, or yield.",
							stop: "One local decision",
							inputs: {},
							capabilities: ["compute", "initiative"],
						},
						maximum,
						actor,
					)
				: null;
		await tx`insert into travel_peer(question,task,maximum,available) values(${id},${branch},${maximum},${available})`;
		return branch;
	});
	if (!task) return null;
	const goals = new Goals(db);
	try {
		const claim = await goals.claim(actor, task, l.revision, 60000);
		assert(claim);
		if (peer.trial === "unavailable")
			assert(await p.team.withdraw(p.ref.revision));
		const turn: Turn = { execution: actor, claim, signal, trigger: "change" };
		const adapters = syntheticHost(db, model).start(turn);
		const status = await run(
			{
				...adapters,
				goals,
				billing: new Billing(db),
				// Answers are proposals for this one confirmation, never delivery requests.
				deferAnswer: async () => true,
				model: {
					profile: model.profile,
					levels: new Map([["default", maximum]]),
					async *stream(c, d) {
						await d.guard();
						const evidence = await db.begin(async (tx) => {
							// A runtime operation may settle without exposing evidence or invoking the model.
							const [started] =
								await tx`update travel_peer set operation=${d.id} where task=${task} and operation is null returning task`;
							assert(started);
							if (!(await authorized(tx))) return null;
							const [scope] =
								await tx`select t.goal from commitment_task t join agent_peer_question q on q.id=${id}
 where t.id=${task} and t.parent=q.task and t.fence=${claim.lease.fence} and t.execution=${actor.executionId} and q.responder=${actor.agentId ?? null}
 and q.revision=${p.ref.revision} and q.result is null and least(t.lease_end,q.deadline)>clock_timestamp() for share of t,q`;
							if (!scope) return null;
							await pinTask(tx, actor, scope.goal, task, true);
							const f = await peerFinding(tx, p);
							if (!f) return null;
							const [logged] =
								await tx`update travel_peer set revision=${f.revision} where task=${task} and operation=${d.id} and revision is null returning task`;
							assert(logged);
							return JSON.stringify({
								subject: f.subject,
								revision: f.revision,
								assertion: f.assertion,
							});
						});
						if (!evidence)
							return {
								actual: 0,
								decision: { kind: "yield", question: "Unavailable" },
							};
						const result = yield* model.stream(
							{ ...c, evidence: [evidence] },
							d,
						);
						if (
							result.decision.kind === "answer" ||
							result.decision.kind === "yield"
						)
							return result;
						return {
							actual: result.actual,
							decision: { kind: "yield", question: "Unsupported response" },
						};
					},
				},
			},
			turn,
		);
		assert(status === "waiting" || status === "budget");
	} finally {
		// Release the remainder of the one-turn allocation without creating a
		// second parent wake. The durable compute receipt survives cancellation.
		await goals.cancelBranch(root, l, task);
	}
	const [receipt] =
		await db`select f.evidence::jsonb->'decision' as decision from travel_peer p join commitment_effect f on f.operation_id=p.operation and f.task=p.task
 join billing_usage b using(operation_id) where p.question=${id} and f.capability='compute' and b.state='settled' and not b.invalid and b.held=0`;
	if (!receipt) return null;
	if (peer.trial === "withdraw") assert(await p.team.withdraw(p.ref.revision));
	if (peer.trial === "stale")
		await p.team.publish("transit", JSON.stringify({ closed: "rail" }), p.ref);
	const { decision } = receipt;
	if (decision.kind !== "answer") return null;
	return decision.text === "confirm" ? "answer" : "decline";
}

// The goal serializes effects. Queue a reference while records.ask is
// started, then execute the peer only after the request has settled.
export async function enqueuePeer(
	tx: TransactionSQL,
	p: Project,
	l: Lease,
	operation: string,
	cause: string,
	durableQuestion = false,
) {
	const { root, peer } = p.team;
	const ref = await peerFinding(tx, p);
	if (!ref) return false;
	// The process exercise gives an already admitted question a deadline independent
	// of the claim. Admission and peer exposure still require the original live lease.
	// This request settles at zero. Quote the post-settlement allowance
	// including its temporary hold. Admission also checks the live balance
	// after verifying the zero-cost settlement.
	const remaining = await new Goals(joined(tx)).available(root, l);
	const [row] =
		await tx`insert into agent_peer_question(operation_id,task,cause,requester,responder,revision,deadline,remaining)
 select f.operation_id,t.id,${cause},${root.agentId ?? null},${peer.agentId ?? null},${ref.revision},least(g.deadline,case when ${durableQuestion} then clock_timestamp()+interval '60 seconds' else t.lease_end end,${ref.expiresAt}),${remaining}+b.held
 from commitment_task t join commitment_goal g on g.id=t.goal join commitment_effect f on f.task=t.id join billing_usage b using(operation_id)
 where t.id=${l.task} and t.fence=${l.fence} and f.operation_id=${operation} and f.capability='records.ask' and b.state='started'
 and clock_timestamp()<least(g.deadline,t.lease_end,${ref.expiresAt}) returning id`;
	return !!row;
}

export async function confirmedPeer(tx: TransactionSQL, id: string) {
	const [proof] =
		await tx`select from travel_peer p join agent_peer_question q on p.question=q.id
 join commitment_effect f on f.operation_id=p.operation and f.task=p.task join billing_receipts b on b.operation_id=f.operation_id
 join agent_task a on a.task=p.task and a.agent_id=q.responder and a.root_id=q.requester
 join commitment_task t on t.id=p.task and t.parent=q.task
 where q.operation_id=${id} and p.revision=q.revision and f.capability='compute' and f.revision=t.revision
 and b.state='settled' and not b.invalid and f.evidence::jsonb->'decision'='{"kind":"answer","text":"confirm"}'::jsonb for share of p,q,f,a,t,b`;
	return !!proof;
}
