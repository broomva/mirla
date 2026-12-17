import type { SQL, TransactionSQL } from "bun";
import { Goals, type Lease } from "../../packages/commitments/goals";
import { ledger, pin } from "../../packages/commitments/goals/authority";
import type { Execution } from "../../packages/identity";
import { pinFinding } from "../../packages/memory/records";
import { joined } from "./tools";

export interface PeerRoute {
	peer: Execution;
	revision: string;
	deadline: Date;
	// Local, unmetered confirmation only. No text or tools travel to the peer.
	respond(question: {
		id: string;
		revision: string;
		cause: string;
	}): Promise<"answer" | "decline" | "conflict" | null>;
}
export type Ask = () => Promise<{
	subject: string;
	assertion: string;
	revision: string;
} | null>;

export function peerQuestion(
	db: SQL,
	e: Execution,
	lease: Lease,
	operation: string,
	cause: string,
	route: PeerRoute,
	current: (
		tx: TransactionSQL,
		beforeDecision: boolean,
	) => Promise<{
		author: string;
		projectId: string;
		subject: string;
		recordId: string;
	} | null>,
) {
	const { peer, revision, deadline } = structuredClone({
		peer: route.peer,
		revision: route.revision,
		deadline: route.deadline,
	});
	const respond = route.respond.bind(route);
	let used = false,
		closed = false;
	let accepted: string | undefined;
	async function proof(tx: TransactionSQL, beforeDecision = false) {
		const source = await current(tx, beforeDecision);
		if (
			!source ||
			source.author !== peer.agentId ||
			peer.personId !== e.personId ||
			peer.workspaceId !== e.workspaceId ||
			peer.goalId !== e.goalId ||
			peer.grantRevision !== e.grantRevision ||
			peer.agentId === e.agentId ||
			!(await pin(tx, peer, true)).initiative
		)
			return null;
		// Serialize with publication by the project owner. Never wait for
		// the author lock while holding the standing task's locks.
		const [lock] =
			await tx`select pg_try_advisory_xact_lock(hashtextextended(${source.author},0)) as acquired`;
		if (!lock.acquired) return null;
		const dependency = await pinFinding(tx, e, revision);
		if (
			!dependency ||
			dependency.projectId !== source.projectId ||
			dependency.author !== source.author ||
			dependency.recordId === source.recordId ||
			dependency.subject === source.subject
		)
			return null;
		// A confirmation cannot arbitrate different current assertions.
		// Only consider evidence the requester can independently reopen.
		const alternatives = await tx`select d.grant_id from memory_disclosure d
 join memory_record m on m.revision=d.summary and m.agent_id=d.author
 where d.project_id=${source.projectId} and d.reader=${e.agentId} and d.current
 and m.subject=${dependency.subject} and m.assertion<>${dependency.assertion}`;
		for (const other of alternatives)
			if (await pinFinding(tx, e, other.grant_id)) return null;
		const [live] = await tx`select 1 where clock_timestamp()<${deadline}`;
		return live ? dependency : null;
	}
	async function active(tx: TransactionSQL) {
		const evidence = await proof(tx, true);
		if (!evidence || closed) return null;
		const budget = await ledger(tx).inspect(e);
		const receipt = budget.receipts.find((x) => x.operationId === operation);
		if (budget.cancelled || budget.blocked || receipt?.state !== "started")
			return null;
		const remaining = await new Goals(joined(tx)).available(e, lease);
		return remaining >= 0 ? { evidence, remaining } : null;
	}
	async function ask(...args: unknown[]) {
		if (used || closed) return null;
		used = true;
		if (args.length) return null;
		const question = await db.begin(async (tx) => {
			const scope = await active(tx);
			if (!scope) return null;
			const [row] =
				await tx`insert into agent_peer_question(operation_id,task,cause,requester,responder,revision,deadline,remaining)
 select ${operation},${lease.task},${cause},${e.agentId},${peer.agentId},${revision},least(${deadline},t.lease_end,g.deadline,${scope.evidence.expiresAt}),${scope.remaining}
 from commitment_task t join commitment_goal g on t.goal=g.id where t.id=${lease.task} and t.fence=${lease.fence}
 and clock_timestamp()<least(${deadline},t.lease_end,g.deadline,${scope.evidence.expiresAt})
 returning id`;
			return row?.id as string | undefined;
		});
		if (!question || closed) return null;
		let answer = false;
		try {
			answer = (await respond({ id: question, revision, cause })) === "answer";
		} catch {
			/* unavailable is a gap */
		}
		const finding = await db.begin(async (tx) => {
			const scope = answer ? await active(tx) : null;
			const [row] =
				await tx`update agent_peer_question set result=case when ${!!scope} and deadline>clock_timestamp() then 'answer' else 'gap' end
 where id=${question} and result is null returning result`;
			return row?.result === "answer" ? scope?.evidence : null;
		});
		if (!finding || closed) return null;
		accepted = question;
		return { subject: finding.subject, assertion: finding.assertion, revision };
	}
	return {
		ask: (async (...args: unknown[]) => {
			try {
				return await ask(...args);
			} catch {
				return null;
			}
		}) as Ask,
		close() {
			closed = true;
		},
		async valid(tx: TransactionSQL) {
			if (!used) return true;
			if (!accepted) {
				await tx`update agent_peer_question set result='gap' where operation_id=${operation} and result is null`;
				return false;
			}
			if (!(await proof(tx))) return false;
			const [confirmed] =
				await tx`select from agent_peer_question where id=${accepted} and operation_id=${operation}
 and task=${lease.task} and cause=${cause} and revision=${revision} and requester=${e.agentId} and responder=${peer.agentId}
 and result='answer' and deadline>clock_timestamp() for share`;
			return !!confirmed;
		},
	};
}
