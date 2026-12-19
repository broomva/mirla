import { isDeepStrictEqual } from "node:util";
import type { SQL, TransactionSQL } from "bun";
import { type Execution, ExecutionDenied } from "../../packages/identity";
import {
	type Discovery,
	discoveryScope,
	matches,
	type Work,
} from "./discovery";
import type { Host } from "./index";

type Answer = { batch: string; revision: string; choice: string | null };
type Request = Pick<Answer, "batch" | "revision"> & {
	question: string;
	choices: string[];
};

// Trusted host only. A wake identifies historical work, never the caller.
export function ownerDecisions(
	db: SQL,
	clock: Host["clock"],
	direct: Execution,
	source: Execution | null,
	adapter?: Discovery,
) {
	async function access(
		batch: string,
		answer?: Answer,
	): Promise<Request | null> {
		const session = adapter?.ownerSession;
		const reader = adapter?.ownerDecision;
		if (
			!source ||
			!reader ||
			!adapter ||
			typeof session !== "string" ||
			!session ||
			session.includes("\0") ||
			typeof batch !== "string" ||
			!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(batch)
		)
			return null;
		const { scope, current } = discoveryScope(direct, source, clock);
		const { personId, agentId, agentRevision } = source;
		async function authorized(tx: TransactionSQL, work: Work) {
			const [owner] =
				await tx`select s."expiresAt" from "session" s join "user" u on u.id=s."userId"
 where s.id=${session} and u.id=${personId} and u."emailVerified" and s."expiresAt">clock_timestamp()
 and not exists(select from billing_cancellations where person_id=${personId} and workspace_id=${direct.workspaceId} and goal_id=${direct.goalId}) for share`;
			return (
				!!owner &&
				(await current(tx, work, true)) &&
				Math.max(Date.now(), clock().getTime()) < owner.expiresAt.getTime()
			);
		}
		async function pending(tx: TransactionSQL) {
			// Serialize contenders on the subscription before inspecting resolution.
			const [work] = await tx<
				Work[]
			>`select w.*,s.resource,s.reason from worker_discovery w
 join personal_batch b on b.id=w.batch join personal_commitment s on s.id=b.subscription
 join billing_receipts r on r.operation_id=w.operation and r.operation_id='discovery/'||w.batch::text
 and r.person_id=s.person_id and r.workspace_id=s.workspace_id and r.goal_id=s.goal_id
 and r.grant_revision=s.grant_revision and r.resource='tokens' and r.state='settled' and not r.invalid and r.parent_id is null
 where w.batch=${batch} and w.state='done' and w.note is null and ${scope(tx)}
 and w.agent_id is not distinct from ${agentId ?? null} and w.agent_revision is not distinct from ${agentRevision ?? null}
 for update of s for share of w,r`;
			if (
				!work ||
				(answer && work.revision !== answer.revision) ||
				!(await authorized(tx, work))
			)
				return null;
			const [request] = await tx<
				Request[]
			>`select batch,revision,question,choices from worker_owner_decision q
 where batch=${batch} and owner_id=${personId} and revision=${work.revision}
 and not exists(select from worker_owner_resolution where batch=q.batch) for share of q`;
			return request ? { work, request } : null;
		}
		try {
			const first = await db.begin(pending);
			if (!first) return null;
			// Read outside locks, then reacquire all evidence before exposure or use.
			const revision = first.work.revision;
			let body: string | null;
			try {
				body = await adapter.read(revision);
			} catch {
				return null;
			}
			if (!matches(body, revision)) return null;
			return await db.begin(async (tx) => {
				const live = await pending(tx);
				if (!live || !isDeepStrictEqual(first, live)) return null;
				const { work, request } = live;
				const canonical = await reader(tx, {
					revision,
					resource: work.resource,
					reason: work.reason,
					body,
				});
				if (
					!canonical ||
					canonical.question !== request.question ||
					!isDeepStrictEqual(canonical.choices, request.choices)
				)
					return null;
				if (answer) {
					const { choice } = answer;
					if (choice !== null && !request.choices.includes(choice)) return null;
					const [saved] =
						await tx`insert into worker_owner_resolution(batch,revision,choice) values(${batch},${revision},${choice}) on conflict do nothing returning batch,revision,choice`;
					if (!saved) return null;
					if (
						saved.batch !== batch ||
						saved.revision !== revision ||
						saved.choice !== choice
					)
						throw new ExecutionDenied();
				}
				if (!(await authorized(tx, work))) throw new ExecutionDenied();
				return request;
			});
		} catch (error) {
			if (error instanceof ExecutionDenied) return null;
			throw error;
		}
	}
	return {
		currentOwnerDecision(batch: string) {
			return access(batch);
		},
		async resolveOwnerDecision(answer: Answer) {
			if (!answer || !Object.hasOwn(answer, "choice")) return false;
			const { batch, revision, choice } = answer;
			return !!(await access(batch, { batch, revision, choice }));
		},
	};
}
