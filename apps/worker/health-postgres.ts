// Read-only PostgreSQL operational health probe over real Mirla tables.
// Runs inside a PostgreSQL READ ONLY transaction: zero writes, zero model spend,
// zero notices, and strict non-bypass of expired authority.
import type { SQL, TransactionSQL } from "bun";
import { type Execution, matchesFileSource } from "../../packages/identity";
import type {
	ApprovalHealthInput,
	AuthorityHealthInput,
	BudgetHealthInput,
	DependencyHealthInput,
	DependencyStatus,
	HealthProbeData,
	OperationalHealthScope,
	SourceHealthInput,
	UncertainOperationInput,
} from "./health";

export interface PostgresHealthProbeConfig {
	readonly db: SQL;
	readonly scope: OperationalHealthScope;
	readonly direct: Execution;
	readonly source?: Execution | null;
	readonly peer?: Execution | null;
	readonly mandateId?: string;
	readonly clock?: () => Date;
	readonly sourceConnected?:
		| boolean
		| (() => Promise<boolean | null> | boolean | null);
	readonly providerDependency?:
		| {
				readonly status: DependencyStatus;
				readonly observedAt?: number | null;
				readonly detail?: string;
		  }
		| (() =>
				| Promise<{
						readonly status: DependencyStatus;
						readonly observedAt?: number | null;
						readonly detail?: string;
				  }>
				| {
						readonly status: DependencyStatus;
						readonly observedAt?: number | null;
						readonly detail?: string;
				  });
	readonly brokerDependency?: {
		readonly status: DependencyStatus;
		readonly observedAt?: number | null;
		readonly detail?: string;
	};
	readonly expectedSourceIds?: readonly string[];
	readonly baselineModelSpend?: number;
	readonly baselineNotices?: number;
}

export interface IdleDatabaseCounters {
	readonly modelSpend: number;
	readonly unsolicitedNotices: number | null;
	readonly effectsCount: number | null;
	readonly dbWrites: number | null;
}

async function tableExists(tx: TransactionSQL, name: string) {
	const [row] = await tx`select to_regclass(${name}) is not null as exists`;
	return row?.exists === true;
}

// Discovery delivery is optional. Its policy or destination indicates the route is installed.
async function discoveryCoverage(
	tx: TransactionSQL,
	hasReceipts: boolean,
	hasEvents: boolean,
) {
	return hasReceipts
		? hasEvents
		: !(await tableExists(tx, "delivery_discovery_policy"));
}

function asMs(value: Date | string | number | null | undefined): number | null {
	if (value === null || value === undefined) return null;
	const ms =
		value instanceof Date ? value.getTime() : new Date(value).getTime();
	return Number.isFinite(ms) ? ms : null;
}

async function checkExecutionAuthority(
	tx: TransactionSQL,
	exec: Execution,
	hostNowMs: number,
	dbNowMs: number,
	requireDirect: boolean,
	hasAgents: boolean,
	mandateId?: string,
): Promise<AuthorityHealthInput> {
	const effectiveNowMs = Math.max(hostNowMs, dbNowMs);
	const entityKey = exec.agentId
		? `${exec.goalId}:${exec.agentId}:${exec.executionId}`
		: `${exec.goalId}:${exec.executionId}`;

	const [cancelled] = await tx`
		select 1 as hit from billing_cancellations
		where person_id=${exec.personId}
		  and workspace_id=${exec.workspaceId}
		  and goal_id=${exec.goalId}
	`;
	if (cancelled) {
		return {
			entityKey,
			mandateId,
			goalId: exec.goalId,
			agentId: exec.agentId,
			valid: false,
			observedAt: hostNowMs,
			reason: "cancelled_goal",
			protectedDetailsWithheld: true,
		};
	}

	const [row] = await tx`
		select x.session_id, x.link_id, x.source_id, x.grant_revision,
		       a.work, a.state, a.paused, a.expires_at, a.revision as authority_revision,
		       (select s.revision from identity_source s
		        where s.person_id=x.person_id and s.workspace_id=x.workspace_id
		          and s.goal_id=x.goal_id and s.source_id=x.source_id and s.active) as source_revision
		from identity_execution x
		left join identity_authority a using (person_id, workspace_id, goal_id)
		where x.execution_id=${exec.executionId}
		  and x.person_id=${exec.personId}
		  and x.workspace_id=${exec.workspaceId}
		  and x.goal_id=${exec.goalId}
		  and x.source_id is not distinct from ${exec.sourceId}
	`;

	if (!row || (requireDirect && exec.sourceId !== null)) {
		return {
			entityKey,
			mandateId,
			goalId: exec.goalId,
			agentId: exec.agentId,
			valid: false,
			observedAt: hostNowMs,
			reason: "execution_missing_or_scope_mismatch",
			protectedDetailsWithheld: true,
		};
	}

	if (!row.authority_revision) {
		return {
			entityKey,
			mandateId,
			goalId: exec.goalId,
			agentId: exec.agentId,
			valid: false,
			observedAt: hostNowMs,
			reason: "authority_missing",
			protectedDetailsWithheld: true,
		};
	}

	const expectedRevision =
		exec.sourceId === null
			? String(row.authority_revision)
			: row.source_revision
				? `${row.authority_revision}/${row.source_revision}`
				: null;

	if (
		!expectedRevision ||
		row.grant_revision !== exec.grantRevision ||
		exec.grantRevision !== expectedRevision
	) {
		return {
			entityKey,
			mandateId,
			goalId: exec.goalId,
			agentId: exec.agentId,
			valid: false,
			observedAt: hostNowMs,
			expiresAt: asMs(row.expires_at),
			reason: "grant_revision_mismatch",
			protectedDetailsWithheld: true,
		};
	}

	if (row.state !== "active" || row.paused === true || row.work !== true) {
		return {
			entityKey,
			mandateId,
			goalId: exec.goalId,
			agentId: exec.agentId,
			valid: false,
			observedAt: hostNowMs,
			expiresAt: asMs(row.expires_at),
			reason: `authority_${row.paused ? "paused" : row.state}`,
			protectedDetailsWithheld: true,
		};
	}

	const mandateExpiresMs = asMs(row.expires_at);
	if (mandateExpiresMs === null || mandateExpiresMs <= effectiveNowMs) {
		return {
			entityKey,
			mandateId,
			goalId: exec.goalId,
			agentId: exec.agentId,
			valid: false,
			observedAt: hostNowMs,
			expiresAt: mandateExpiresMs,
			reason: "expired_goal_authority",
			protectedDetailsWithheld: true,
		};
	}

	let effectiveExpiresMs = mandateExpiresMs;
	if (row.session_id !== null) {
		const [session] = await tx`
			select "expiresAt" from "session"
			where id=${row.session_id} and "userId"=${exec.personId}
		`;
		const sessionExpiresMs = asMs(session?.expiresAt);
		if (sessionExpiresMs === null || sessionExpiresMs <= effectiveNowMs) {
			return {
				entityKey,
				mandateId,
				goalId: exec.goalId,
				agentId: exec.agentId,
				valid: false,
				observedAt: hostNowMs,
				expiresAt: sessionExpiresMs,
				reason: "expired_session",
				protectedDetailsWithheld: true,
			};
		}
		effectiveExpiresMs = Math.min(effectiveExpiresMs, sessionExpiresMs);
	} else {
		const [link] = await tx`
			select revoked_at from identity_link
			where link_id=${row.link_id} and person_id=${exec.personId}
		`;
		if (!link || link.revoked_at !== null) {
			return {
				entityKey,
				mandateId,
				goalId: exec.goalId,
				agentId: exec.agentId,
				valid: false,
				observedAt: hostNowMs,
				expiresAt: mandateExpiresMs,
				reason: "revoked_link",
				protectedDetailsWithheld: true,
			};
		}
	}

	if (hasAgents || exec.agentId || exec.agentRevision) {
		if (!hasAgents || !exec.agentId || !exec.agentRevision) {
			return {
				entityKey,
				mandateId,
				goalId: exec.goalId,
				agentId: exec.agentId,
				valid: false,
				observedAt: hostNowMs,
				expiresAt: effectiveExpiresMs,
				reason: "missing_agent_assignment",
				protectedDetailsWithheld: true,
			};
		}
		const [agent] = await tx`
			select a.agent_revision as assigned_revision, i.state, i.revision as current_revision
			from agent_assignment a
			join agent_identity i using (person_id, agent_id)
			where a.execution_id=${exec.executionId}
			  and a.person_id=${exec.personId}
			  and a.agent_id=${exec.agentId}
		`;
		if (
			agent?.state !== "active" ||
			String(agent.assigned_revision) !== exec.agentRevision ||
			String(agent.current_revision) !== exec.agentRevision
		) {
			return {
				entityKey,
				mandateId,
				goalId: exec.goalId,
				agentId: exec.agentId,
				valid: false,
				observedAt: hostNowMs,
				expiresAt: effectiveExpiresMs,
				reason: !agent
					? "agent_assignment_missing"
					: agent.state !== "active"
						? `agent_${agent.state}`
						: "agent_revision_mismatch",
				protectedDetailsWithheld: true,
			};
		}
	}

	return {
		entityKey,
		mandateId,
		goalId: exec.goalId,
		agentId: exec.agentId,
		valid: true,
		observedAt: hostNowMs,
		expiresAt: effectiveExpiresMs,
		protectedDetailsWithheld: false,
	};
}

export async function probePostgresHealth(
	config: PostgresHealthProbeConfig,
): Promise<HealthProbeData> {
	const clock = config.clock ?? (() => new Date());
	const hostNowMs = clock().getTime();

	const sourceConnected =
		typeof config.sourceConnected === "function"
			? await config.sourceConnected()
			: (config.sourceConnected ?? null);

	const providerDep =
		typeof config.providerDependency === "function"
			? await config.providerDependency()
			: (config.providerDependency ?? {
					status: "missing" as const,
					observedAt: null,
				});

	return config.db.begin("READ ONLY", async (tx) => {
		const [timeRow] = await tx`select clock_timestamp() as now`;
		const dbNowMs = asMs(timeRow?.now) ?? hostNowMs;

		const hasAgents = await tableExists(tx, "agent_assignment");
		const hasAgentLimits = await tableExists(tx, "agent_balance");
		const hasAgentEvents = await tableExists(tx, "agent_event");
		const hasEvents = await tableExists(tx, "personal_commitment");
		const hasDiscovery = await tableExists(tx, "worker_discovery");
		const hasOwnerDecision = await tableExists(tx, "worker_owner_decision");
		const hasOwnerResolution = await tableExists(tx, "worker_owner_resolution");
		const hasDelivery = await tableExists(tx, "delivery_receipt");
		const hasDiscoveryDelivery = await tableExists(
			tx,
			"delivery_discovery_receipt",
		);
		const hasGoals = await tableExists(tx, "commitment_goal");

		// 1. Authority observations (direct, optional source, optional peer)
		const authorities: AuthorityHealthInput[] = [];
		const directAuth = await checkExecutionAuthority(
			tx,
			config.direct,
			hostNowMs,
			dbNowMs,
			true,
			hasAgents,
			config.mandateId,
		);
		authorities.push(directAuth);

		if (config.source) {
			if (!matchesFileSource(config.direct, config.source)) {
				authorities.push({
					entityKey: `${config.source.goalId}:source:${config.source.sourceId}`,
					mandateId: config.mandateId,
					goalId: config.source.goalId,
					agentId: config.source.agentId,
					valid: false,
					observedAt: hostNowMs,
					reason: "source_scope_mismatch",
					protectedDetailsWithheld: true,
				});
			} else {
				authorities.push(
					await checkExecutionAuthority(
						tx,
						config.source,
						hostNowMs,
						dbNowMs,
						false,
						hasAgents,
						config.mandateId,
					),
				);
			}
		}

		if (
			config.scope === "team" &&
			(!config.peer?.agentId ||
				!config.direct.agentId ||
				config.peer.agentId === config.direct.agentId ||
				config.peer.goalId !== config.direct.goalId ||
				config.peer.personId !== config.direct.personId ||
				config.peer.workspaceId !== config.direct.workspaceId)
		)
			throw Error("Expected a distinct teammate in this goal");
		if (config.peer) {
			authorities.push(
				await checkExecutionAuthority(
					tx,
					config.peer,
					hostNowMs,
					dbNowMs,
					true,
					hasAgents,
					config.mandateId,
				),
			);
		}

		const anyAuthorityInvalid = authorities.some((a) => a.valid !== true);

		if (anyAuthorityInvalid)
			return {
				observedAt: hostNowMs,
				authorities,
				protectedDetailsWithheld: true,
				dependencies:
					config.peer && authorities.at(-1)?.valid !== true
						? [
								{
									name: "peer",
									kind: "teammate" as const,
									status: "unavailable" as const,
									observedAt: hostNowMs,
								},
							]
						: null,
			};
		// 2. Source freshness (metadata only — zero raw content or credentials)
		const sources: SourceHealthInput[] = [];
		const sourceRows = await tx`
			select source_id, active
			from identity_source
			where person_id=${config.direct.personId}
			  and workspace_id=${config.direct.workspaceId}
			  and goal_id=${config.direct.goalId}
		`;
		const sourceMap = new Map<string, boolean>();
		for (const row of sourceRows) {
			sourceMap.set(String(row.source_id), row.active === true);
		}
		if (config.source?.sourceId && !sourceMap.has(config.source.sourceId)) {
			sourceMap.set(config.source.sourceId, false);
		}
		for (const expected of config.expectedSourceIds ?? []) {
			if (!sourceMap.has(expected)) sourceMap.set(expected, false);
		}

		for (const [sourceId, grantActive] of sourceMap.entries()) {
			let subscriptionActive = false;
			let lastChangeAt: number | null = null;
			let unclaimedBatches = 0;
			let gapCount = 0;
			if (hasEvents) {
				const [sub] = await tx`
					select count(*) filter (where state='active')::int as active_subs
					from personal_commitment
					where person_id=${config.direct.personId}
					  and workspace_id=${config.direct.workspaceId}
					  and goal_id=${config.direct.goalId}
					  and source=${sourceId}
				`;
				subscriptionActive = (sub?.active_subs ?? 0) > 0;

				const [change] = await tx`
					select coalesce(sum(missing),0) as gaps
					from (
					 select max(c.version)-s.cursor-count(*) as missing
					 from (select grant_revision,resource,min(cursor) as cursor
					 from personal_commitment
					 where person_id=${config.direct.personId} and workspace_id=${config.direct.workspaceId}
					 and goal_id=${config.direct.goalId} and source=${sourceId} and state='active'
					 group by grant_revision,resource) s
					 join personal_change c on c.grant_revision=s.grant_revision and c.resource=s.resource
					 where c.person_id=${config.direct.personId} and c.workspace_id=${config.direct.workspaceId}
					 and c.goal_id=${config.direct.goalId} and c.source=${sourceId} and c.version>s.cursor
					 group by s.grant_revision,s.resource,s.cursor
					) streams
					`;
				gapCount = Number(change.gaps);
				const [latest] = await tx`
                    select max(occurred_at) as last_at from personal_change
                    where person_id=${config.direct.personId} and workspace_id=${config.direct.workspaceId}
                      and goal_id=${config.direct.goalId} and source=${sourceId}`;
				lastChangeAt = asMs(latest.last_at);

				const [batch] = await tx`
					select count(*)::int as unclaimed
					from personal_batch b
					join personal_commitment s on s.id=b.subscription
					where s.person_id=${config.direct.personId}
					  and s.workspace_id=${config.direct.workspaceId}
					  and s.goal_id=${config.direct.goalId}
					  and s.source=${sourceId}
					  and not b.claimed
				`;
				unclaimedBatches = Number(batch?.unclaimed ?? 0);
			}

			sources.push({
				sourceId,
				mandateId: config.mandateId,
				agentId: config.source?.agentId ?? config.direct.agentId,
				connected: sourceConnected,
				grantActive,
				subscriptionActive,
				lastCheckedAt: hostNowMs,
				lastChangeAt,
				unclaimedBatches,
				gapCount,
				detail: !grantActive
					? `Source ${sourceId} grant inactive`
					: sourceConnected === false
						? `Source ${sourceId} disconnected`
						: undefined,
			});
		}

		// 3. Approvals (metadata & timestamps only — never select private question/choices!)
		const approvals: ApprovalHealthInput[] = [];
		if (hasOwnerDecision && hasDiscovery && hasEvents) {
			const rows = hasOwnerResolution
				? await tx`
						select d.batch::text as batch_id,
						       coalesce(w.checked_at, max(c.occurred_at)) as requested_at,
						       w.agent_id
						from worker_owner_decision d
						join worker_discovery w on w.batch=d.batch
						join personal_batch b on b.id=d.batch
						join personal_commitment s on s.id=b.subscription
						left join personal_change c
						  on c.person_id=s.person_id and c.workspace_id=s.workspace_id
						 and c.goal_id=s.goal_id and c.source=s.source
						 and c.grant_revision=s.grant_revision and c.resource=s.resource
						 and c.version=w.version
						left join worker_owner_resolution r on r.batch=d.batch
						where d.owner_id=${config.direct.personId}
						  and s.workspace_id=${config.direct.workspaceId}
						  and s.goal_id=${config.direct.goalId}
						  and r.batch is null
						group by d.batch, w.checked_at, w.agent_id
					`
				: await tx`
						select d.batch::text as batch_id,
						       coalesce(w.checked_at, max(c.occurred_at)) as requested_at,
						       w.agent_id
						from worker_owner_decision d
						join worker_discovery w on w.batch=d.batch
						join personal_batch b on b.id=d.batch
						join personal_commitment s on s.id=b.subscription
						left join personal_change c
						  on c.person_id=s.person_id and c.workspace_id=s.workspace_id
						 and c.goal_id=s.goal_id and c.source=s.source
						 and c.grant_revision=s.grant_revision and c.resource=s.resource
						 and c.version=w.version
						where d.owner_id=${config.direct.personId}
						  and s.workspace_id=${config.direct.workspaceId}
						  and s.goal_id=${config.direct.goalId}
						group by d.batch, w.checked_at, w.agent_id
					`;
			for (const row of rows) {
				approvals.push({
					entityKey: `owner-decision:${row.batch_id}`,
					mandateId: config.mandateId,
					goalId: config.direct.goalId,
					agentId: row.agent_id ? String(row.agent_id) : undefined,
					requestedAt: asMs(row.requested_at),
					pending: true,
				});
			}
		}

		if (hasAgentEvents && hasGoals) {
			const teamApprovals = await tx`
				select e.id::text as event_id,
				       e.branch::text as branch_id,
				       e.sender::text as agent_id,
				       e.expires_at,
				       g.goal_id
				from agent_event e
				join commitment_task t on t.id=e.branch
				join commitment_goal g on g.id=t.goal
				where e.owner_id=${config.direct.personId}
				  and g.workspace_id=${config.direct.workspaceId}
				  and g.goal_id=${config.direct.goalId}
				  and e.kind='approval.requested'
				  and t.state in ('ready', 'waiting')
				  and not exists (
						select 1 from agent_event term
						where term.branch=e.branch
						  and term.kind in ('work.completed', 'work.declined')
						  and term.finalized
				  )
			`;
			for (const row of teamApprovals) {
				// agent_event has no creation timestamp. Expiry is independent evidence.
				const expiresAt = asMs(row.expires_at);
				const requestedAt = null;
				approvals.push({
					entityKey: `team-approval:${row.event_id}`,
					mandateId: config.mandateId,
					goalId: String(row.goal_id),
					agentId: String(row.agent_id),
					requestedAt,
					expiresAt,
					pending: true,
				});
			}
		}

		// 4. Uncertain operations (pending/started/invalid billing receipts & pending discovery)
		const uncertainOperations: UncertainOperationInput[] = [];
		const owners = new Map<string, string>();
		if (
			hasAgents &&
			(await tableExists(tx, "agent_task")) &&
			(await tableExists(tx, "commitment_effect"))
		) {
			const rows = await tx`select u.operation_id, a.agent_id::text as agent_id
                from billing_usage u
                join commitment_effect e on e.operation_id=u.operation_id
                join agent_task a on a.task=e.task
                where u.person_id=${config.direct.personId}
                  and u.workspace_id=${config.direct.workspaceId}
                  and u.goal_id=${config.direct.goalId}
                  and (u.state in ('pending','started') or u.invalid)`;
			for (const row of rows)
				owners.set(String(row.operation_id), String(row.agent_id));
		}
		const receiptRows = await tx`
			select u.operation_id, u.resource, u.state, u.held::float8 as held, u.invalid
			from billing_usage u
			where u.person_id=${config.direct.personId}
			  and u.workspace_id=${config.direct.workspaceId}
			  and u.goal_id=${config.direct.goalId}
			  and (u.state in ('pending', 'started') or u.invalid)
		`;
		for (const row of receiptRows) {
			uncertainOperations.push({
				operationId: String(row.operation_id),
				mandateId: config.mandateId,
				goalId: config.direct.goalId,
				agentId: owners.get(String(row.operation_id)),
				state:
					row.invalid === true
						? "invalid"
						: (row.state as "pending" | "started"),
				resource: String(row.resource),
				held: Number(row.held ?? 0),
				// billing_usage stores no start time. A read cannot establish a recent start.
				observedAt: null,
				detail:
					row.invalid === true
						? `Invalid billing usage on ${row.operation_id}`
						: `Billing receipt ${row.operation_id} in ${row.state} state`,
			});
		}

		if (hasDiscovery && hasEvents) {
			const pendingDiscovery = await tx`
				select w.batch::text as batch_id, w.operation, w.agent_id
				from worker_discovery w
				join personal_batch b on b.id=w.batch
				join personal_commitment s on s.id=b.subscription
				where s.person_id=${config.direct.personId}
				  and s.workspace_id=${config.direct.workspaceId}
				  and s.goal_id=${config.direct.goalId}
				  and w.state='pending'
			`;
			for (const row of pendingDiscovery) {
				const opId = row.operation
					? String(row.operation)
					: `discovery:${row.batch_id}`;
				if (!uncertainOperations.some((u) => u.operationId === opId)) {
					uncertainOperations.push({
						operationId: opId,
						mandateId: config.mandateId,
						goalId: config.direct.goalId,
						agentId: row.agent_id ? String(row.agent_id) : undefined,
						state: "pending",
						// checked_at changes on inspection and cannot date the original hold.
						observedAt: null,
						detail: `Discovery batch ${row.batch_id} pending reconciliation`,
					});
				}
			}
		}

		// 5. Budgets (person, workspace, and agent limits when installed)
		const budgets: BudgetHealthInput[] = [];
		const balanceRows = await tx`
			select kind, owner_id, resource, ceiling, reserved, spent, available
			from billing_balances
			where (kind='person' and owner_id=${config.direct.personId})
			   or (kind='workspace' and owner_id=${config.direct.workspaceId})
		`;
		const [invalidRow] = await tx`
			select exists (
				select 1 from billing_receipts
				where invalid
				  and (person_id=${config.direct.personId}
				       or workspace_id=${config.direct.workspaceId})
			) as has_invalid
		`;
		const hasInvalidUsage = invalidRow?.has_invalid === true;

		for (const row of balanceRows) {
			budgets.push({
				entityKey: `${row.kind}:${row.owner_id}`,
				ownerKind: row.kind as "person" | "workspace",
				resource: String(row.resource),
				ceiling: Number(row.ceiling),
				reserved: Number(row.reserved),
				spent: Number(row.spent),
				available: Number(row.available),
				invalidUsage: hasInvalidUsage,
				observedAt: hostNowMs,
				goalId: config.direct.goalId,
			});
		}

		if (hasAgentLimits) {
			const agentIds = [config.direct.agentId, config.peer?.agentId].filter(
				(id): id is string => typeof id === "string" && id.length > 0,
			);
			const uniqueAgentIds = [...new Set(agentIds)];
			for (const agentId of uniqueAgentIds) {
				const agentRows = await tx`
					select agent_id::text as agent_id, resource, ceiling::float8 as ceiling, available
					from agent_balance
					where agent_id = ${agentId}::uuid
				`;
				for (const row of agentRows) {
					const ceiling = Number(row.ceiling);
					const available = Number(row.available);
					budgets.push({
						entityKey: `agent:${row.agent_id}`,
						ownerKind: "agent",
						resource: String(row.resource),
						ceiling,
						reserved: 0,
						spent: Math.max(0, ceiling - available),
						available,
						invalidUsage: hasInvalidUsage,
						observedAt: hostNowMs,
						agentId: String(row.agent_id),
						goalId: config.direct.goalId,
					});
				}
			}
		}

		// 6. Spend & unsolicited notice counters (read-only)
		const [spendRow] = await tx`
			select coalesce(sum(spent), 0)::float8 as total_spent
			from billing_receipts
			where person_id=${config.direct.personId}
			  and workspace_id=${config.direct.workspaceId}
			  and goal_id=${config.direct.goalId}
			  and state='settled'
		`;
		let totalNotices = 0;
		if (hasDelivery && hasGoals) {
			const [dRow] = await tx`
				select count(*)::int as cnt
				from delivery_receipt r
				join commitment_goal g on g.id=r.goal
				where g.person_id=${config.direct.personId}
				  and g.workspace_id=${config.direct.workspaceId}
				  and g.goal_id=${config.direct.goalId}
				  and r.outcome='accepted'
			`;
			totalNotices += Number(dRow?.cnt ?? 0);
		}
		if (hasDiscoveryDelivery && hasEvents) {
			const [ddRow] = await tx`
				select count(*)::int as cnt
				from delivery_discovery_receipt r
				join personal_commitment s on s.id=r.subscription
				where s.person_id=${config.direct.personId}
				  and s.workspace_id=${config.direct.workspaceId}
				  and s.goal_id=${config.direct.goalId}
			`;
			totalNotices += Number(ddRow?.cnt ?? 0);
		}

		// 7. Dependencies
		const dependencies: DependencyHealthInput[] = [
			{
				name: "postgres",
				kind: "database",
				status: "ok",
				observedAt: hostNowMs,
				detail: "read-only transaction succeeded",
			},
			{
				name: "provider",
				kind: "provider",
				status: providerDep.status,
				observedAt: providerDep.observedAt ?? null,
				detail: providerDep.detail,
			},
		];
		if (config.brokerDependency) {
			dependencies.push({
				name: "broker",
				kind: "broker",
				status: config.brokerDependency.status,
				observedAt: config.brokerDependency.observedAt ?? null,
				detail: config.brokerDependency.detail,
			});
		}
		if (config.scope === "team" && config.peer?.agentId && hasAgents) {
			const peerAuth = authorities.find(
				(a) => a.agentId === config.peer?.agentId,
			);
			dependencies.push({
				name: `teammate:${config.peer.agentId}`,
				kind: "teammate",
				status: peerAuth?.valid === true ? "ok" : "unavailable",
				observedAt: hostNowMs,
				detail:
					peerAuth?.valid === true
						? "teammate identity active"
						: (peerAuth?.reason ?? "teammate unavailable"),
			});
		}

		// A lifetime aggregate alone cannot establish activity during idle.
		function delta(total: number, baseline?: number) {
			return baseline !== undefined &&
				Number.isSafeInteger(baseline) &&
				baseline >= 0 &&
				Number.isSafeInteger(total) &&
				total >= baseline
				? total - baseline
				: null;
		}
		const idleModelSpend = delta(
			Number(spendRow?.total_spent),
			config.baselineModelSpend,
		);
		const unsolicitedNotices =
			hasDelivery &&
			hasGoals &&
			(await discoveryCoverage(tx, hasDiscoveryDelivery, hasEvents))
				? delta(totalNotices, config.baselineNotices)
				: null;
		return {
			observedAt: hostNowMs,
			sources,
			dependencies,
			authorities,
			approvals,
			uncertainOperations,
			budgets,
			idleModelSpend,
			unsolicitedNotices,
			protectedDetailsWithheld: anyAuthorityInvalid,
			requiredEvidencePresent: {
				process: true,
				sources: hasEvents,
				dependencies: true,
				authority: true,
				approvals:
					hasOwnerDecision &&
					hasDiscovery &&
					hasEvents &&
					hasOwnerResolution &&
					(!hasAgents || (hasAgentEvents && hasGoals)),
				uncertainOperations: hasDiscovery && hasEvents,
				budgets: !hasAgents || hasAgentLimits,
			},
		};
	});
}

export async function captureIdleCounters(
	db: SQL,
	scope: { personId: string; workspaceId: string; goalId: string },
	writeLogTable?: string,
): Promise<IdleDatabaseCounters> {
	return db.begin("READ ONLY", async (tx) => {
		const [spend] = await tx`
			select coalesce(sum(spent), 0)::float8 as spent
			from billing_receipts
			where person_id=${scope.personId}
			  and workspace_id=${scope.workspaceId}
			  and goal_id=${scope.goalId}
			  and state='settled'
		`;
		const hasEffects = await tableExists(tx, "commitment_effect");
		let effectsCount: number | null = null;
		if (hasEffects) {
			const [eff] = await tx`
				select count(*)::int as cnt
				from commitment_effect e
				join commitment_task t on t.id=e.task
				join commitment_goal g on g.id=t.goal
				where g.person_id=${scope.personId}
				  and g.workspace_id=${scope.workspaceId}
				  and g.goal_id=${scope.goalId}
			`;
			effectsCount = Number(eff?.cnt ?? 0);
		}

		let notices = 0;
		const assignedAvailable =
			(await tableExists(tx, "delivery_receipt")) &&
			(await tableExists(tx, "commitment_goal"));
		if (assignedAvailable) {
			const [d] = await tx`
				select count(*)::int as cnt
				from delivery_receipt r
				join commitment_goal g on g.id=r.goal
				where g.person_id=${scope.personId}
				  and g.workspace_id=${scope.workspaceId}
				  and g.goal_id=${scope.goalId}
				  and r.outcome='accepted'
			`;
			notices += Number(d?.cnt ?? 0);
		}
		const hasReceipts = await tableExists(tx, "delivery_discovery_receipt");
		const hasEvents = await tableExists(tx, "personal_commitment");
		const discoveryAvailable = hasReceipts && hasEvents;
		if (discoveryAvailable) {
			const [dd] = await tx`
				select count(*)::int as cnt
				from delivery_discovery_receipt r
				join personal_commitment s on s.id=r.subscription
				where s.person_id=${scope.personId}
				  and s.workspace_id=${scope.workspaceId}
				  and s.goal_id=${scope.goalId}
			`;
			notices += Number(dd?.cnt ?? 0);
		}

		let dbWrites: number | null = null;
		if (writeLogTable && /^[a-z_][a-z0-9_]*$/.test(writeLogTable)) {
			if (await tableExists(tx, writeLogTable)) {
				const [w] =
					await tx`select count(*)::int as cnt from ${tx(writeLogTable)}`;
				dbWrites = Number(w?.cnt ?? 0);
			}
		}

		return {
			modelSpend: Number(spend?.spent ?? 0),
			unsolicitedNotices:
				assignedAvailable &&
				(await discoveryCoverage(tx, hasReceipts, hasEvents))
					? notices
					: null,
			effectsCount,
			dbWrites,
		};
	});
}
