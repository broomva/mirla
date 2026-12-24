import { resolve } from "node:path";
import type { SQL } from "bun";
import { WORKER_TRACE_SCHEMA, type WorkerWideEvent } from "./evlog";
import type {
	DecisionReceiptAdapter,
	DecisionReceiptBatch,
	DecisionReceiptQuery,
	DecisionReceiptRecord,
	SourceIntervalCoverage,
} from "./owner-audit-types";

export const LOCAL_AUDIT_MIGRATIONS = [
	"packages/identity/migrations/001_identity.sql",
	"packages/billing/migrations/002_billing.sql",
	"packages/workspace/migrations/003_workspace.sql",
	"packages/memory/migrations/004_memory.sql",
	"packages/commitments/goals/migrations/005_goals.sql",
	"packages/observability/migrations/006_observability.sql",
	"packages/commitments/events/migrations/007_events.sql",
	"packages/commitments/goals/migrations/008_event_order.sql",
	"packages/context/migrations/009_context.sql",
	"packages/skills/migrations/010_skills.sql",
	"packages/agents/migrations/011_agents.sql",
	"apps/worker/migrations/012_worker.sql",
	"packages/workspace/migrations/013_agent_isolation.sql",
	"packages/agents/migrations/014_agent_limits.sql",
	"packages/delivery/migrations/015_delivery.sql",
	"packages/agents/migrations/016_handoffs.sql",
	"packages/memory/migrations/017_records.sql",
	"packages/agents/migrations/018_findings.sql",
	"packages/agents/migrations/019_peer_question.sql",
	"packages/agents/migrations/020_finding_claims.sql",
	"apps/worker/migrations/021_peer_decision.sql",
	"apps/worker/migrations/022_discovery.sql",
	"apps/worker/migrations/023_owner_decision.sql",
	"apps/worker/migrations/024_owner_resolution.sql",
	"packages/delivery/migrations/025_attention.sql",
	"packages/delivery/migrations/026_backoff.sql",
	"packages/delivery/migrations/027_topics.sql",
	"apps/worker/migrations/028_discovery_delivery.sql",
] as const;

export async function applyLocalAuditMigrations(db: SQL): Promise<void> {
	const repoRoot = resolve(import.meta.dir, "../..");
	for (const relPath of LOCAL_AUDIT_MIGRATIONS) {
		await db.file(resolve(repoRoot, relPath));
	}
}

export interface FixtureDecisionAdapterOptions {
	readonly sourceId?: string;
	readonly receipts: readonly DecisionReceiptRecord[];
	readonly coverage?: readonly SourceIntervalCoverage[];
	readonly onRead?: (
		query: Readonly<DecisionReceiptQuery>,
	) => Promise<void> | void;
	readonly shouldThrow?: boolean;
}

export function createFixtureDecisionAdapter(
	options: FixtureDecisionAdapterOptions,
): DecisionReceiptAdapter {
	const sourceId = options.sourceId ?? "fixture-decision-receipts";
	return {
		sourceId,
		async read(query): Promise<DecisionReceiptBatch> {
			if (options.onRead) await options.onRead(query);
			if (options.shouldThrow) {
				throw new Error("Synthetic adapter failure");
			}
			const coverage: readonly SourceIntervalCoverage[] = options.coverage ?? [
				{
					sourceId,
					coveredStart: query.start.toISOString(),
					coveredEnd: query.end.toISOString(),
					complete: true,
				},
			];
			return {
				receipts: options.receipts,
				coverage,
			};
		},
	};
}

export function syntheticDecisionReceipt(
	overrides: Partial<DecisionReceiptRecord> & {
		readonly receiptId: string;
		readonly personId: string;
	},
): DecisionReceiptRecord {
	return {
		workspaceId: "ws-solo",
		goalId: "goal-solo",
		agentId: null,
		operationId: null,
		batchId: null,
		revisionId: null,
		sourceId: null,
		occurredAt: "2026-12-22T10:15:00.000Z",
		kind: "quiet_check",
		status: "silent",
		capability: "discovery.check",
		reasonCode: "no_material_change",
		evidenceRef: "ev-synthetic-001",
		resource: null,
		reportedUnits: null,
		deliveryOutcome: null,
		...overrides,
	};
}

export function syntheticWorkerTraceEvent(
	overrides: {
		readonly timestamp?: string;
		readonly turnId?: string;
		readonly personId?: string;
		readonly workspaceId?: string;
		readonly goalId?: string;
		readonly agentId?: string | null;
		readonly sourceId?: string | null;
		readonly outcome?: WorkerWideEvent["decision"]["outcome"];
		readonly denyCount?: number;
		readonly operations?: WorkerWideEvent["effects"]["operations"];
	} = {},
): WorkerWideEvent {
	const turnId = overrides.turnId ?? "turn-synthetic-1";
	const ops = overrides.operations ?? [];
	return {
		schema: WORKER_TRACE_SCHEMA,
		timestamp: overrides.timestamp ?? "2026-12-22T10:10:00.000Z",
		level: "info",
		service: "mirla-worker",
		environment: "test",
		operation: turnId,
		trigger: {
			mode: "wake",
			turnTrigger: "change",
			claimReason: "wake",
			gapsCount: 0,
		},
		lineage: {
			turnId,
			taskId: "task-synthetic-1",
			parentTaskId: null,
			executionId: "exec-synthetic-1",
			sourceId: overrides.sourceId ?? null,
			agentId: overrides.agentId ?? null,
			agentRevision: null,
			personId: overrides.personId ?? "owner-solo",
			workspaceId: overrides.workspaceId ?? "ws-solo",
			goalId: overrides.goalId ?? "goal-solo",
			grantRevision: "1",
			revision: 1,
			fence: "fence-1",
			operationIds: ops.map((op) => op.operationId),
			parentOperations: ops.map((op) => ({
				operationId: op.operationId,
				parentOperationId: op.parentOperationId,
			})),
			childTaskIds: [],
		},
		context: {
			status: "observed",
			eventsCount: 1,
			evidenceCount: 1,
			artifactsCount: 0,
			questionsCount: 0,
			recentCount: 1,
			capabilitiesCount: 2,
			effortLevelsCount: 1,
			resource: "tokens",
			spent: 10,
			held: 0,
			unknown: 0,
			remaining: 90,
		},
		decision: {
			status: "yield",
			outcome: overrides.outcome ?? "quiet",
			malformedCount: 0,
			steps: [],
			policy: {
				allow: 1,
				deny: overrides.denyCount ?? 0,
				approval: 0,
				error: 0,
				decisions: [],
			},
		},
		model: {
			profile: "synthetic",
			provider: "synthetic-model",
			effortLevel: "low",
			inferences: 1,
			chunks: 1,
			usage: {
				status: "known",
				reportedActual: 10,
				maximum: 100,
				unknownOperations: 0,
			},
		},
		timing: {
			startedAt: overrides.timestamp ?? "2026-12-22T10:10:00.000Z",
			durationMs: 25,
			firstTokenMs: 5,
			modelDurationMs: 10,
			toolDurationMs: 5,
			lookupDurationMs: 0,
			deadlineRemainingMs: 50000,
			leaseRemainingMs: 30000,
		},
		cache: {
			status: "known",
			uncached: 6,
			read: 2,
			written: 2,
		},
		retries: {
			attemptCount: 1,
			modelRetries: 0,
			recovery: false,
			pendingOperationId: null,
			lookupCount: 0,
			retryReason: "none",
			lookups: [],
		},
		tools: {
			callCount: 0,
			deliveryCount: 0,
			calls: [],
		},
		effects: {
			ledgerReadStatus: "verified",
			attempted: ops.filter((op) => op.attempted).length,
			verified: ops.filter((op) => op.effectStatus === "verified").length,
			undispatched: ops.filter((op) => op.effectStatus === "undispatched")
				.length,
			deferred: ops.filter((op) => op.effectStatus === "deferred").length,
			pendingUnknown: ops.filter((op) => op.effectStatus === "pending_unknown")
				.length,
			cancelled: ops.filter((op) => op.effectStatus === "cancelled").length,
			invalid: ops.filter((op) => op.ledgerInvalid === true).length,
			unreconciled: ops.filter((op) => op.effectStatus === "unreconciled")
				.length,
			missingEvidence: ops.filter((op) => op.evidencePresent === false).length,
			operations: ops,
		},
		errorCategory: "none",
	};
}

export interface SeededOwner {
	readonly personId: string;
	readonly sessionId: string;
	readonly linkId: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly goalUuid: string;
	readonly primaryAgentId: string;
	readonly rootTaskId: string;
	readonly executionId: string;
}

export async function seedOwnerAccount(
	db: SQL,
	input: {
		readonly personId: string;
		readonly workspaceId: string;
		readonly goalId: string;
		readonly sessionId: string;
		readonly expiresAt: Date;
		readonly role?: "owner" | "editor" | "viewer";
		readonly sourceId?: string;
		readonly sourceActive?: boolean;
		readonly createWorkspace?: boolean;
	},
): Promise<SeededOwner> {
	const role = input.role ?? "owner";
	const sourceId = input.sourceId ?? "src-calendar";
	const sourceActive = input.sourceActive ?? true;
	const now = new Date("2026-12-22T09:00:00.000Z");

	await db`
		INSERT INTO "user"(id, name, email, "emailVerified", "createdAt", "updatedAt")
		VALUES (
			${input.personId},
			${`Synthetic ${input.personId}`},
			${`${input.personId}@example.invalid`},
			true,
			${now},
			${now}
		)
		ON CONFLICT (id) DO NOTHING`;

	await db`
		INSERT INTO "session"(id, "expiresAt", token, "createdAt", "updatedAt", "userId")
		VALUES (
			${input.sessionId},
			${input.expiresAt},
			${`tok-${input.sessionId}`},
			${now},
			${now},
			${input.personId}
		)`;

	await db`
		INSERT INTO identity_person(person_id, work, notify, initiative, paused)
		VALUES (${input.personId}, true, true, true, false)
		ON CONFLICT (person_id) DO NOTHING`;

	if (input.createWorkspace !== false) {
		await db`
			INSERT INTO identity_workspace(workspace_id, work, notify, initiative)
			VALUES (${input.workspaceId}, true, true, true)
			ON CONFLICT (workspace_id) DO NOTHING`;
	}

	await db`
		INSERT INTO identity_member(person_id, workspace_id, role, active)
		VALUES (${input.personId}, ${input.workspaceId}, ${role}, true)
		ON CONFLICT (person_id, workspace_id) DO NOTHING`;

	await db`
		INSERT INTO identity_goal(person_id, workspace_id, goal_id, work, notify, initiative, state, expires_at)
		VALUES (${input.personId}, ${input.workspaceId}, ${input.goalId}, true, true, true, 'active', ${input.expiresAt})
		ON CONFLICT (person_id, workspace_id, goal_id) DO NOTHING`;

	const [roster] = await db`
		SELECT primary_id::text AS "primaryAgentId"
		FROM agent_roster
		WHERE person_id = ${input.personId}`;
	const primaryAgentId = roster.primaryAgentId as string;

	await db`
		INSERT INTO identity_source(person_id, workspace_id, goal_id, source_id, active, agent_id)
		VALUES (${input.personId}, ${input.workspaceId}, ${input.goalId}, ${sourceId}, ${sourceActive}, ${primaryAgentId}::uuid)
		ON CONFLICT (person_id, workspace_id, goal_id, source_id) DO NOTHING`;

	const [linkRow] = await db`
		INSERT INTO identity_link(person_id, channel, subject, proof_id)
		VALUES (${input.personId}, 'synthetic-chat', ${`sub-${input.personId}-${input.workspaceId}`}, ${`proof-${input.personId}-${input.workspaceId}`})
		RETURNING link_id::text AS "linkId"`;
	const linkId = linkRow.linkId as string;

	const [execRow] = await db`
		INSERT INTO identity_execution(person_id, workspace_id, goal_id, source_id, session_id, grant_revision)
		VALUES (${input.personId}, ${input.workspaceId}, ${input.goalId}, NULL, ${input.sessionId}, '1')
		RETURNING execution_id::text AS "executionId"`;
	const executionId = execRow.executionId as string;

	const [goalRow] = await db`
		INSERT INTO commitment_goal(person_id, workspace_id, goal_id, revision, status, mandate, deadline, resource, ceiling)
		VALUES (
			${input.personId},
			${input.workspaceId},
			${input.goalId},
			1,
			'active',
			${{ outcome: "PRIVATE_SYNTHETIC_MANDATE_DO_NOT_LEAK" }},
			${input.expiresAt},
			'tokens',
			10000
		)
		RETURNING id::text AS "goalUuid"`;
	const goalUuid = goalRow.goalUuid as string;

	const [taskRow] = await db`
		INSERT INTO commitment_task(goal, revision, assignment, share, state, reason)
		VALUES (
			${goalUuid}::uuid,
			1,
			${{ task: "PRIVATE_TASK_ASSIGNMENT_DO_NOT_LEAK" }},
			1000,
			'ready',
			'initial'
		)
		RETURNING id::text AS "rootTaskId"`;
	const rootTaskId = taskRow.rootTaskId as string;

	await db`
		INSERT INTO agent_task(task, agent_id, root_id)
		VALUES (${rootTaskId}::uuid, ${primaryAgentId}::uuid, ${primaryAgentId}::uuid)`;

	return {
		personId: input.personId,
		sessionId: input.sessionId,
		linkId,
		workspaceId: input.workspaceId,
		goalId: input.goalId,
		goalUuid,
		primaryAgentId,
		rootTaskId,
		executionId,
	};
}

export async function insertBillingAndTrace(
	db: SQL,
	input: {
		readonly operationId: string;
		readonly personId: string;
		readonly workspaceId: string;
		readonly goalId: string;
		readonly resource:
			| "tokens"
			| "providerMicros"
			| "toolCalls"
			| "runtimeMs"
			| "storageBytes"
			| "externalMicros";
		readonly state:
			| "pool"
			| "closed"
			| "reserved"
			| "started"
			| "pending"
			| "settled"
			| "cancelled";
		readonly maximum: number;
		readonly spent?: number | null;
		readonly invalid?: boolean;
		readonly recordedAt?: Date | null;
		readonly evidenceId?: string | null;
		readonly taskId?: string;
		readonly capability?: string;
		readonly effectEvidence?: string | null;
	},
): Promise<void> {
	const spent =
		input.state === "settled" ? (input.spent ?? input.maximum) : null;
	await db`
		INSERT INTO billing_receipts(
			operation_id, person_id, workspace_id, goal_id, grant_revision,
			resource, maximum, parent_id, state, spent, invalid
		)
		VALUES (
			${input.operationId},
			${input.personId},
			${input.workspaceId},
			${input.goalId},
			'1',
			${input.resource},
			${input.maximum},
			NULL,
			${input.state},
			${spent},
			${input.invalid ?? false}
		)`;

	if (input.recordedAt !== null && input.recordedAt !== undefined) {
		await db`
			INSERT INTO usage_traces(operation_id, metadata, recorded_at)
			VALUES (
				${input.operationId},
				${{
					workerId: "worker-synthetic",
					slice: "audit",
					triggerId: "trig-1",
					permissionId: "grant-1",
					modelVersion: "m1",
					toolVersion: "t1",
					skillVersion: "s1",
					artifactVersion: null,
					delivery: "none",
					source: "provider",
					evidenceId:
						input.evidenceId === undefined ? "proof-1" : input.evidenceId,
					deadlineMs: input.recordedAt.getTime() + 60000,
				}},
				${input.recordedAt}
			)`;
	}

	if (input.taskId) {
		await db`
			INSERT INTO commitment_effect(operation_id, task, revision, capability, evidence)
			VALUES (
				${input.operationId},
				${input.taskId}::uuid,
				1,
				${input.capability ?? "tool.run"},
				${input.effectEvidence === undefined ? "effect-proof-1" : input.effectEvidence}
			)`;
	}
}
