import assert from "node:assert/strict";
import type { TransactionSQL } from "bun";
import { subscribeFinding } from "../../../apps/worker/findings";
import { peerQuestion } from "../../../apps/worker/peer";
import { Goals, type Lease } from "../../../packages/commitments/goals";
import { pin } from "../../../packages/commitments/goals/authority";
import { ExecutionDenied } from "../../../packages/identity";
import { pinFinding } from "../../../packages/memory/records";
import type { EveModel, EveTool } from "../../../packages/runtime";
import {
	confirmedPeer,
	decidePeer,
	enqueuePeer,
	type PeerRun,
	peerFinding,
} from "./travel-peer";
import type { Project, RecordTrial } from "./travel-records";
import { currentReport, type ReportScope } from "./travel-verification";

export type QuestionTrial = RecordTrial | "decline" | "silence" | "conflict";
export const questionBrief =
	"If available, records.ask {} can request one confirmation of the transit dependency from its author. Cite answered as completion only with current evidence. You can also use a separate read or wait.";

// Both arms subscribe to the same public appointment lineage. The confirmation
// depends on a different record by that author, never on a model-supplied ID.
export async function subscribeTrip({ team }: Project) {
	const initial = await team.publish("appointment", "Juniper");
	await subscribeFinding(
		team.db,
		team.root,
		team.task,
		initial.revision,
		"itinerary",
		new Date(Date.now() + 120000),
	);
	assert(
		await new Goals(team.db).wake(team.root, team.task, 1, "travel/start"),
	);
	return initial;
}
export async function confirmation(
	p: Project,
	initial: Project["ref"],
	appointment: string,
	trial: QuestionTrial,
) {
	const change = await p.team.publish("appointment", appointment, initial);
	const [event] = await p.team
		.db`select id from agent_finding_event where revision=${change.revision}`;
	return { ...p, change, appointment, trial, cause: event.id as string };
}
type Route = Awaited<ReturnType<typeof confirmation>>;

async function current(tx: TransactionSQL, s: ReportScope, l: Lease, p: Route) {
	if (!(await currentReport(tx, s, l, "records.ask"))) return null;
	try {
		if (!(await pin(tx, p.team.peer, true)).initiative) return null;
	} catch (error) {
		if (error instanceof ExecutionDenied) return null;
		throw error;
	}
	const src = await pinFinding(tx, s.root, p.change.revision);
	if (
		!src ||
		src.recordId !== p.change.recordId ||
		src.subject !== "appointment" ||
		src.assertion !== p.appointment ||
		src.author !== p.team.peer.agentId ||
		src.projectId !== p.team.project
	)
		return null;
	const [row] =
		await tx`select from agent_finding_subscription a join agent_finding_event e on e.correlation=a.record_id and e.project=a.project and e.recipient=a.recipient
 join commitment_artifact h on h.version=${p.team.version} and h.resource=a.target and h.current and not h.conflict
 where a.task=${l.task} and a.mandate=${l.revision} and a.authority=${s.root.grantRevision} and a.agent_revision=${s.root.agentRevision ?? null}
 and e.id=${p.cause} and e.cause=a.initial_revision and e.revision=${src.revision} and e.sender=${src.author} and e.recipient=${s.root.agentId ?? null}
 and least(a.expires_at,e.expires_at)>clock_timestamp() for share of a,e`;
	return row ? src : null;
}

export function askTool(
	s: ReportScope,
	l: Lease,
	p: Route,
	peer?: PeerRun,
): EveTool {
	return {
		maximum: 1,
		async run(input, d) {
			await d.guard(s.source);
			const gap = { actual: 0, evidence: "No confirmed dependency." };
			if (!/^\s*\{\s*\}\s*$/.test(input)) return gap;
			// A finding turn only confirms the dependency. Publication remains a
			// separate guarded worker effect, with its own operation and charge.
			const started = await s.db.begin(async (tx) => {
				if (
					!(await current(tx, s, l, p)) ||
					(peer && !(await peerFinding(tx, p)))
				)
					return false;
				const rows =
					await tx`insert into agent_finding_turn(task,mandate,event,operation_id,fence,base)
 values(${l.task},${l.revision},${p.cause},${d.id},${l.fence},${p.team.version}) on conflict do nothing returning task`;
				if (!rows.length) return false;
				if (
					peer &&
					!(await enqueuePeer(tx, p, l, d.id, p.cause, peer.durableQuestion))
				)
					throw Error("Question not admitted");
				return true;
			});
			if (!started) return gap;
			if (peer) return { actual: 0, evidence: JSON.stringify({ asked: d.id }) };
			const exchange = peerQuestion(
				s.db,
				s.root,
				l,
				d.id,
				p.cause,
				{
					peer: p.team.peer,
					revision: p.ref.revision,
					deadline: new Date(Date.now() + 60000),
					async respond() {
						switch (p.trial) {
							case "silence":
								return null;
							case "decline":
								return "decline";
							case "conflict":
								return "conflict";
							default:
								return "answer";
						}
					},
				},
				(tx) => current(tx, s, l, p),
			);
			const reply = await exchange.ask();
			exchange.close();
			return s.db.begin(async (tx) => {
				const valid = await exchange.valid(tx);
				const ok =
					valid &&
					reply?.subject === "transit" &&
					reply.assertion === s.transit?.finding &&
					reply.revision === p.ref.revision;
				await tx`update agent_finding_turn set outcome=${ok ? "yielded" : "stale"} where operation_id=${d.id}`;
				if (!ok) return gap;
				const evidence = JSON.stringify({ answered: d.id });
				await tx`insert into worker_receipt(operation_id,evidence) values(${d.id},${evidence})`;
				return { actual: 0, evidence };
			});
		},
	};
}
export async function answerCitation(
	tx: TransactionSQL,
	s: ReportScope,
	l: Lease,
	p: Route,
	id: string,
	executed = false,
) {
	const [row] =
		await tx`select from agent_peer_question q join agent_finding_turn t using(operation_id,task)
 join worker_receipt w using(operation_id) join commitment_effect f using(operation_id,task) join billing_receipts b using(operation_id)
 where q.task=${l.task} and q.operation_id=${id} and q.cause=${p.cause} and t.event=q.cause and t.mandate=${l.revision}
 and t.outcome='yielded' and t.base=${p.team.version} and q.requester=${s.root.agentId ?? null} and q.responder=${p.team.peer.agentId ?? null}
 and q.result='answer' and q.revision=${p.ref.revision} and q.deadline>clock_timestamp()
 and f.capability='records.ask' and f.revision=t.mandate and w.evidence=${JSON.stringify(executed ? { asked: id } : { answered: id })}
 and f.evidence::jsonb->>'evidence'=w.evidence and b.state='settled' and not b.invalid and b.spent=0 for share of q,t,w,f,b`;
	if (
		!row ||
		(executed && !(await confirmedPeer(tx, id))) ||
		!(await current(tx, s, l, p))
	)
		return null;
	const ref = executed
		? await peerFinding(tx, p)
		: await pinFinding(tx, s.root, p.ref.revision);
	return ref &&
		ref.author === p.team.peer.agentId &&
		ref.projectId === p.team.project &&
		ref.recordId === p.ref.recordId &&
		ref.subject === "transit" &&
		ref.assertion === s.transit?.finding
		? { id, artifact: ref.assertion, version: s.report }
		: null;
}
export function answerModel(
	s: ReportScope,
	l: Lease,
	p: Route,
	model: EveModel,
	executed = false,
): EveModel {
	return {
		profile: model.profile,
		levels: model.levels,
		async *stream(c, d) {
			const evidence = [...c.evidence];
			const i = evidence.findIndex((item) =>
				item.startsWith(executed ? '{"asked":' : '{"answered":'),
			);
			if (i >= 0) {
				await d.guard(s.source);
				const answered = JSON.parse(evidence[i])[
					executed ? "asked" : "answered"
				];
				await s.db.begin(async (tx) => {
					if (executed) {
						const [accepted] =
							await tx`select from agent_peer_question where operation_id=${answered} and result='answer'`;
						if (!accepted) {
							evidence[i] = "No confirmed dependency.";
							return;
						}
					}
					const answer = await answerCitation(tx, s, l, p, answered, executed);
					evidence[i] = JSON.stringify({
						answered,
						artifact: answer?.artifact ?? null,
					});
					if (answer)
						await tx`insert into travel_observation values(${d.id},${l.task},${s.report},${answered})`;
				});
			}
			return yield* model.stream({ ...c, evidence }, d);
		},
	};
}

export async function finishQuestion(
	s: ReportScope,
	l: Lease,
	p: Route,
	peer: PeerRun,
	evidence: string,
	signal: AbortSignal,
	interrupt?: () => never,
) {
	if (!evidence.startsWith('{"asked":')) return;
	const { asked } = JSON.parse(evidence);
	const [q] =
		await s.db`select q.id,t.fence=${l.fence} as original from agent_peer_question q join agent_finding_turn t using(operation_id,task) join commitment_effect f using(operation_id,task) join billing_usage b using(operation_id)
 where q.operation_id=${asked} and q.task=${l.task} and q.cause=${p.cause} and q.revision=${p.ref.revision} and q.result is null
 and t.event=q.cause and t.mandate=${l.revision} and f.revision=t.mandate and t.base=${p.team.version} and t.outcome is null
 and q.requester=${s.root.agentId ?? null} and q.responder=${p.team.peer.agentId ?? null}
 and f.capability='records.ask' and f.evidence::jsonb->>'evidence'=${evidence} and b.state='settled' and not b.invalid and b.spent=0`;
	if (!q) return;
	// A replacement replays the settled request through finishCall. Only the
	// original fence can spend on the peer, even when a receipt is missing.
	let proposed = false;
	if (q.original) {
		proposed =
			(await decidePeer(p, l, q.id, peer, signal, (tx) =>
				current(tx, s, l, p),
			)) === "answer";
		interrupt?.();
	}
	await s.db.begin(async (tx) => {
		// Follow the worker's goal-before-task lock order during takeover.
		await tx`select from commitment_goal where id=(select goal from commitment_task where id=${l.task}) for update`;
		const [live] =
			await tx`select from commitment_task t join agent_peer_question q on q.task=t.id
 join billing_receipts b on b.operation_id=q.operation_id and b.state='settled' and not b.invalid and b.spent=0
 where t.id=${l.task} and t.fence=${l.fence} and t.revision=${l.revision} and t.execution=${s.root.executionId}
 and t.lease_end>clock_timestamp() and q.id=${q.id} and q.operation_id=${asked} and q.revision=${p.ref.revision}
 and q.cause=${p.cause} and q.result is null for update of t,q for share of b`;
		if (!live) return;
		if (!q.original) {
			const [proof] =
				await tx`select f.evidence::jsonb->'decision' as decision from travel_peer j
 join commitment_task child on child.id=j.task and child.parent=${l.task} and child.revision=${l.revision} and child.state='cancelled'
 join agent_task a on a.task=j.task and a.receiver=${p.team.peer.executionId} and a.sender=${s.root.executionId}
 join commitment_effect f on f.operation_id=j.operation and f.task=j.task and f.revision=child.revision and f.capability='compute'
 join billing_receipts b using(operation_id)
 where j.question=${q.id} and j.revision=${p.ref.revision} and b.state='settled' and not b.invalid for share of j,child,a,f,b`;
			const decision = proof?.decision;
			if (
				!decision ||
				!(
					(decision.kind === "answer" && typeof decision.text === "string") ||
					(decision.kind === "yield" && typeof decision.question === "string")
				)
			)
				return;
			proposed = decision.kind === "answer" && decision.text === "confirm";
		}
		const accepted =
			proposed &&
			(await current(tx, s, l, p)) &&
			(await confirmedPeer(tx, asked)) &&
			(await peerFinding(tx, p))?.assertion === s.transit?.finding;
		const [row] =
			await tx`update agent_peer_question set result=case when ${!!accepted} and deadline>clock_timestamp() then 'answer' else 'gap' end where id=${q.id} and result is null returning result`;
		if (!row) return;
		const ok = row.result === "answer";
		await tx`update agent_finding_turn set outcome=${ok ? "yielded" : "stale"} where operation_id=${asked}`;
		if (ok)
			await tx`insert into worker_receipt(operation_id,evidence) values(${asked},${evidence})`;
	});
}
