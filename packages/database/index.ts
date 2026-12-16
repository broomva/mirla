import type { SQL, TransactionSQL } from "bun";
import { ledger } from "../commitments/goals/authority";
import type { createAuth, Scope } from "../identity";

export type Auth = ReturnType<typeof createAuth>;

// Manual inspection does not require an autonomous execution. Bind the
// Better Auth session to current enrollment even when initiative is paused.
export function controls(db: SQL, auth: Auth) {
	async function authenticated<T>(
		headers: Headers,
		run: (tx: TransactionSQL, personId: string) => Promise<T>,
	) {
		const session = await auth.api.getSession({
			headers,
			query: { disableCookieCache: true },
		});
		if (!session?.user.emailVerified) return null;
		const person = session.user.id;
		return db.begin(async (tx) => {
			const [current] =
				await tx`select from "session" s join "user" u on u.id=s."userId"
 join identity_person p on p.person_id=u.id
 where s.id=${session.session.id} and u.id=${person} and u."emailVerified"
 and s."expiresAt">clock_timestamp() for share`;
			if (!current) return null;
			return run(tx, person);
		});
	}
	return {
		directory(headers: Headers) {
			return authenticated(
				headers,
				async (tx, person) => tx`
 select a.workspace_id as "workspaceId",a.goal_id as "goalId",a.role,a.state,
 a.expires_at as "expiresAt",g.status,g.revision,g.deadline
 from identity_authority a left join commitment_goal g using(person_id,workspace_id,goal_id)
 where a.person_id=${person} order by a.workspace_id,a.goal_id`,
			);
		},
		sources(headers: Headers, s: Scope) {
			return authenticated(headers, async (tx, person) => {
				const [access] =
					await tx`select from identity_authority where person_id=${person}
 and workspace_id=${s.workspaceId} and goal_id=${s.goalId} and role<>'viewer' for share`;
				if (!access) return null;
				return tx`select source_id as "sourceId",active,revision from identity_source
 where person_id=${person} and workspace_id=${s.workspaceId} and goal_id=${s.goalId} order by source_id`;
			});
		},
		disconnect(headers: Headers, s: Scope, sourceId: string, revision: string) {
			return authenticated(headers, async (tx, person) => {
				const [changed] = await tx`update identity_source set active=false
 where person_id=${person} and workspace_id=${s.workspaceId} and goal_id=${s.goalId}
 and source_id=${sourceId} and revision::text=${revision} and active
 and exists(select from identity_authority where person_id=${person}
 and workspace_id=${s.workspaceId} and goal_id=${s.goalId} and role<>'viewer' for share)
 returning active`;
				return !!changed;
			});
		},
		usage(headers: Headers, s: Scope) {
			return authenticated(headers, async (tx, personId) => {
				const [a] =
					await tx`select revision from identity_authority where person_id=${personId}
 and workspace_id=${s.workspaceId} and goal_id=${s.goalId} and role<>'viewer' for share`;
				if (!a) return null;
				const { receipts, ...summary } = await ledger(tx).inspect({
					personId,
					workspaceId: s.workspaceId,
					goalId: s.goalId,
					grantRevision: a.revision,
				});
				return {
					...summary,
					receipts: receipts.map(
						({
							operationId,
							resource,
							maximum,
							parentId,
							state,
							spent,
							held,
							allocated,
							released,
							invalid,
						}) => ({
							operationId,
							resource,
							maximum,
							parentId,
							state,
							spent,
							held,
							allocated,
							released,
							invalid,
						}),
					),
				};
			});
		},
	};
}
