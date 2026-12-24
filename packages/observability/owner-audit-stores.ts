import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import type { SQL, TransactionSQL } from "bun";
import { isResource, type Resource } from "../billing";
import { WORKER_TRACE_SCHEMA, type WorkerWideEvent } from "./evlog";
import {
	inRange,
	parseInstant,
	toIsoOrNull,
	validIdentifierInput,
} from "./owner-audit-redaction";
import type {
	IntervalGapWindow,
	LocalTraceSourceConfig,
	NormalizedTimeRange,
	OwnerAuditReader,
	OwnerAuditScope,
	ReaderAuthorizeHook,
} from "./owner-audit-types";

const UUID_PATTERN =
	/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export interface AvailableTables {
	readonly user: boolean;
	readonly session: boolean;
	readonly identityPerson: boolean;
	readonly identityMember: boolean;
	readonly identityGoal: boolean;
	readonly identityLink: boolean;
	readonly identitySource: boolean;
	readonly billingUsage: boolean;
	readonly billingReceipts: boolean;
	readonly billingCancellations: boolean;
	readonly usageTraces: boolean;
	readonly replayRecords: boolean;
	readonly replayAudit: boolean;
	readonly workspaceProject: boolean;
	readonly workspaceProjectHasIsolation: boolean;
	readonly workspaceRevision: boolean;
	readonly workspacePublication: boolean;
	readonly memoryRecord: boolean;
	readonly memoryDisclosure: boolean;
	readonly commitmentGoal: boolean;
	readonly commitmentRevision: boolean;
	readonly commitmentTask: boolean;
	readonly commitmentEffect: boolean;
	readonly commitmentArtifact: boolean;
	readonly personalCommitment: boolean;
	readonly personalBatch: boolean;
	readonly personalChange: boolean;
	readonly skillVersion: boolean;
	readonly agentIdentity: boolean;
	readonly agentRoster: boolean;
	readonly agentTask: boolean;
	readonly agentEvent: boolean;
	readonly agentRequest: boolean;
	readonly agentFindingEvent: boolean;
	readonly agentFindingTurn: boolean;
	readonly agentPeerQuestion: boolean;
	readonly deliveryPolicy: boolean;
	readonly deliveryResult: boolean;
	readonly deliveryReceipt: boolean;
	readonly deliveryAttention: boolean;
	readonly deliveryOfferReply: boolean;
	readonly deliveryTopic: boolean;
	readonly workerDiscovery: boolean;
	readonly workerOwnerDecision: boolean;
	readonly workerOwnerResolution: boolean;
	readonly deliveryDiscoveryReceipt: boolean;
}

export interface BillingRow {
	readonly operationId: string;
	readonly parentId: string | null;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly resource: Resource;
	readonly state:
		| "pool"
		| "closed"
		| "reserved"
		| "started"
		| "pending"
		| "settled"
		| "cancelled";
	readonly maximum: number;
	readonly spent: number | null;
	readonly held: number;
	readonly allocated: number;
	readonly released: number;
	readonly invalid: boolean;
	readonly traceRecordedAt: string | null;
	readonly fallbackRecordedAt: string | null;
	readonly traceEvidenceId: string | null;
	readonly traceDelivery: string | null;
	readonly traceWorkerId: string | null;
	readonly effectEvidencePresent: boolean | null;
	readonly effectCapability: string | null;
	readonly agentId: string | null;
}

export interface CancellationRow {
	readonly workspaceId: string;
	readonly goalId: string;
}

export interface ReplayTombstoneRow {
	readonly operationId: string;
	readonly expiresMs: number;
	readonly tombstoned: boolean;
	readonly traceRecordedAt: string | null;
}

export interface ReplayAuditRow {
	readonly sequence: number;
	readonly accessedAt: string;
	readonly actorId: string;
	readonly operationId: string;
	readonly action: string;
	readonly purpose: string;
	readonly allowed: boolean;
	readonly workspaceId: string | null;
	readonly goalId: string | null;
}

export interface SourceStatusRow {
	readonly workspaceId: string;
	readonly goalId: string;
	readonly sourceId: string;
	readonly active: boolean;
}

export interface WorkspaceRevisionRow {
	readonly revisionId: string;
	readonly projectId: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly agentId: string | null;
	readonly projectDeletedAt: string | null;
	readonly digest: string;
	readonly stagedAt: string;
	readonly publishedAt: string | null;
}

export interface PersonalChangeRow {
	readonly workspaceId: string;
	readonly goalId: string;
	readonly sourceId: string;
	readonly eventId: string;
	readonly resource: string;
	readonly version: number;
	readonly occurredAt: string;
	readonly sourceActive: boolean | null;
}

export interface MemoryRecordRow {
	readonly revision: string;
	readonly supersedes: string | null;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly sourceId: string | null;
	readonly collection: string;
	readonly observedAt: string;
	readonly expiresAt: string;
	readonly sourceActive: boolean | null;
}

export interface MemoryDisclosureRow {
	readonly grantId: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly author: string;
	readonly reader: string;
	readonly recordId: string;
	readonly summaryPresent: boolean;
	readonly approvedAt: string;
	readonly publishedAt: string | null;
	readonly withdrawnAt: string | null;
	readonly current: boolean;
}

export interface GoalRevisionRow {
	readonly goalUuid: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly revision: number;
	readonly status: string;
}

export interface ArtifactVersionRow {
	readonly version: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly resource: string;
	readonly current: boolean;
	readonly conflict: boolean;
}

export interface SkillVersionRow {
	readonly id: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly operationId: string;
	readonly kind: string;
	readonly promoted: number | null;
	readonly withdrawn: boolean;
	readonly recordedAt: string | null;
}

export interface WaitingTaskRow {
	readonly taskId: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly state: string;
	readonly wakeAt: string | null;
	readonly leaseEnd: string | null;
	readonly fenced: boolean;
	readonly reason: string;
	readonly agentId: string | null;
}

export interface UnresolvedEffectRow {
	readonly operationId: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly capability: string;
	readonly agentId: string | null;
	readonly recordedAt: string | null;
}

export interface AgentRow {
	readonly agentId: string;
	readonly name: string;
	readonly state: "active" | "paused" | "retired";
	readonly initiative: boolean;
	readonly isPrimary: boolean | null;
}

export interface AgentTaskCountRow {
	readonly agentId: string;
	readonly count: number;
}

export interface AgentEventRow {
	readonly id: string;
	readonly sender: string;
	readonly recipient: string;
	readonly branch: string;
	readonly kind: string;
	readonly finalized: boolean;
	readonly expiresAt: string;
	readonly workspaceId: string;
	readonly goalId: string;
}

export interface AgentFindingRow {
	readonly id: string;
	readonly sender: string;
	readonly recipient: string;
	readonly correlation: string;
	readonly expiresAt: string;
	readonly workspaceId: string | null;
	readonly goalId: string | null;
	readonly publishedAt: string | null;
}

export interface AgentPeerQuestionRow {
	readonly id: string;
	readonly operationId: string;
	readonly requester: string;
	readonly responder: string;
	readonly deadline: string;
	readonly result: string | null;
	readonly workspaceId: string | null;
	readonly goalId: string | null;
	readonly recordedAt: string | null;
}

export interface DeliveryReceiptRow {
	readonly operationId: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly agentId: string | null;
	readonly resultId: string | null;
	readonly resultExists: boolean;
	readonly evidence: string | null;
	readonly linkId: string | null;
	readonly channel: string | null;
	readonly outcome: string;
	readonly recordedAt: string;
	readonly replyReceivedAt: string | null;
}

export interface DiscoveryDeliveryRow {
	readonly batch: string;
	readonly operationId: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly agentId: string;
	readonly revision: string;
	readonly linkId: string;
	readonly channel: string;
	readonly recordedAt: string;
	readonly billingSettled: boolean;
	readonly decisionExists: boolean;
}

export interface AttentionHistoryRow {
	readonly startsAt: string;
	readonly endsAt: string;
	readonly historyComplete: boolean;
}

export interface TopicHistoryRow {
	readonly topicId: string;
	readonly historyComplete: boolean;
}

export interface DiscoveryRow {
	readonly batch: string;
	readonly workspaceId: string;
	readonly goalId: string;
	readonly sourceId: string;
	readonly agentId: string | null;
	readonly checkedAt: string | null;
	readonly revision: string;
	readonly operationId: string | null;
	readonly state: string;
	readonly hasNote: boolean;
	readonly hasDecision: boolean;
	readonly decisionResolved: boolean;
	readonly resolvedAt: string | null;
	readonly sourceActive: boolean | null;
}

export interface DbAuditSnapshot {
	readonly tables: AvailableTables;
	readonly authorizedWorkspaces: readonly string[];
	readonly billing: readonly BillingRow[];
	readonly cancellations: readonly CancellationRow[];
	readonly replayTombstones: readonly ReplayTombstoneRow[];
	readonly replayAudit: readonly ReplayAuditRow[];
	readonly sources: readonly SourceStatusRow[];
	readonly workspaceRevisions: readonly WorkspaceRevisionRow[];
	readonly personalChanges: readonly PersonalChangeRow[];
	readonly memoryRecords: readonly MemoryRecordRow[];
	readonly memoryDisclosures: readonly MemoryDisclosureRow[];
	readonly goalRevisions: readonly GoalRevisionRow[];
	readonly artifactVersions: readonly ArtifactVersionRow[];
	readonly skillVersions: readonly SkillVersionRow[];
	readonly tasks: readonly WaitingTaskRow[];
	readonly unresolvedEffects: readonly UnresolvedEffectRow[];
	readonly agents: readonly AgentRow[];
	readonly agentTaskCounts: readonly AgentTaskCountRow[];
	readonly agentEvents: readonly AgentEventRow[];
	readonly agentFindings: readonly AgentFindingRow[];
	readonly agentPeerQuestions: readonly AgentPeerQuestionRow[];
	readonly deliveryReceipts: readonly DeliveryReceiptRow[];
	readonly discoveryDeliveries: readonly DiscoveryDeliveryRow[];
	readonly attentionHistory: readonly AttentionHistoryRow[];
	readonly topicHistory: readonly TopicHistoryRow[];
	readonly discoveries: readonly DiscoveryRow[];
}

export interface LocalTraceSnapshot {
	readonly configured: boolean;
	readonly sourceId: string;
	readonly deleted: boolean;
	readonly unreadable: boolean;
	readonly unreadableFiles: number;
	readonly events: readonly WorkerWideEvent[];
	readonly crossOwnerCount: number;
	readonly corruptLines: number;
	readonly missingIntervals: readonly IntervalGapWindow[];
}

async function detectTables(tx: TransactionSQL): Promise<AvailableTables> {
	const [row] = await tx`
		SELECT
			(to_regclass('"user"') IS NOT NULL) AS "user",
			(to_regclass('"session"') IS NOT NULL) AS "session",
			(to_regclass('identity_person') IS NOT NULL) AS "identityPerson",
			(to_regclass('identity_member') IS NOT NULL) AS "identityMember",
			(to_regclass('identity_goal') IS NOT NULL) AS "identityGoal",
			(to_regclass('identity_link') IS NOT NULL) AS "identityLink",
			(to_regclass('identity_source') IS NOT NULL) AS "identitySource",
			(to_regclass('billing_usage') IS NOT NULL) AS "billingUsage",
			(to_regclass('billing_receipts') IS NOT NULL) AS "billingReceipts",
			(to_regclass('billing_cancellations') IS NOT NULL) AS "billingCancellations",
			(to_regclass('usage_traces') IS NOT NULL) AS "usageTraces",
			(to_regclass('protected_replay.records') IS NOT NULL) AS "replayRecords",
			(to_regclass('protected_replay.audit') IS NOT NULL) AS "replayAudit",
			(to_regclass('workspace_project') IS NOT NULL) AS "workspaceProject",
			(EXISTS(
				SELECT 1 FROM pg_attribute
				WHERE attrelid = to_regclass('workspace_project')
				  AND attname = 'deleted_at'
				  AND NOT attisdropped
			)) AS "workspaceProjectHasIsolation",
			(to_regclass('workspace_revision') IS NOT NULL) AS "workspaceRevision",
			(to_regclass('workspace_publication') IS NOT NULL) AS "workspacePublication",
			(to_regclass('memory_record') IS NOT NULL) AS "memoryRecord",
			(to_regclass('memory_disclosure') IS NOT NULL) AS "memoryDisclosure",
			(to_regclass('commitment_goal') IS NOT NULL) AS "commitmentGoal",
			(to_regclass('commitment_revision') IS NOT NULL) AS "commitmentRevision",
			(to_regclass('commitment_task') IS NOT NULL) AS "commitmentTask",
			(to_regclass('commitment_effect') IS NOT NULL) AS "commitmentEffect",
			(to_regclass('commitment_artifact') IS NOT NULL) AS "commitmentArtifact",
			(to_regclass('personal_commitment') IS NOT NULL) AS "personalCommitment",
			(to_regclass('personal_batch') IS NOT NULL) AS "personalBatch",
			(to_regclass('personal_change') IS NOT NULL) AS "personalChange",
			(to_regclass('skill_version') IS NOT NULL) AS "skillVersion",
			(to_regclass('agent_identity') IS NOT NULL) AS "agentIdentity",
			(to_regclass('agent_roster') IS NOT NULL) AS "agentRoster",
			(to_regclass('agent_task') IS NOT NULL) AS "agentTask",
			(to_regclass('agent_event') IS NOT NULL) AS "agentEvent",
			(to_regclass('agent_request') IS NOT NULL) AS "agentRequest",
			(to_regclass('agent_finding_event') IS NOT NULL) AS "agentFindingEvent",
			(to_regclass('agent_finding_turn') IS NOT NULL) AS "agentFindingTurn",
			(to_regclass('agent_peer_question') IS NOT NULL) AS "agentPeerQuestion",
			(to_regclass('delivery_policy') IS NOT NULL) AS "deliveryPolicy",
			(to_regclass('delivery_result') IS NOT NULL) AS "deliveryResult",
			(to_regclass('delivery_receipt') IS NOT NULL) AS "deliveryReceipt",
			(to_regclass('delivery_attention') IS NOT NULL) AS "deliveryAttention",
			(to_regclass('delivery_offer_reply') IS NOT NULL) AS "deliveryOfferReply",
			(to_regclass('delivery_topic') IS NOT NULL) AS "deliveryTopic",
			(to_regclass('worker_discovery') IS NOT NULL) AS "workerDiscovery",
			(to_regclass('worker_owner_decision') IS NOT NULL) AS "workerOwnerDecision",
			(to_regclass('worker_owner_resolution') IS NOT NULL) AS "workerOwnerResolution",
			(to_regclass('delivery_discovery_receipt') IS NOT NULL) AS "deliveryDiscoveryReceipt"
	`;
	return row as AvailableTables;
}

export type ReaderAuthResult =
	| { readonly authorized: false }
	| {
			readonly authorized: true;
			readonly authorizedWorkspaces: ReadonlySet<string>;
	  };

export async function verifyOwnerReaderInTx(
	tx: TransactionSQL,
	tables: AvailableTables,
	reader: Readonly<OwnerAuditReader>,
	scope: Readonly<OwnerAuditScope>,
	now: Date,
	useWallClock: boolean,
	authorizeReader?: ReaderAuthorizeHook,
): Promise<ReaderAuthResult> {
	if (
		!validIdentifierInput(reader.personId) ||
		!validIdentifierInput(scope.personId)
	) {
		return { authorized: false };
	}
	// Strict owner boundary: one person can never audit another owner's records.
	if (reader.personId !== scope.personId) return { authorized: false };
	if (!tables.user || !tables.identityPerson || !tables.identityMember) {
		return { authorized: false };
	}

	if (reader.credential.kind === "session") {
		if (!tables.session || !validIdentifierInput(reader.credential.sessionId)) {
			return { authorized: false };
		}
		const [sessionRow] = useWallClock
			? await tx`
				SELECT s.id
				FROM "session" s
				JOIN "user" u ON u.id = s."userId"
				JOIN identity_person p ON p.person_id = u.id
				WHERE s.id = ${reader.credential.sessionId}
				  AND u.id = ${reader.personId}
				  AND u."emailVerified"
				  AND s."expiresAt" > ${now}
				  AND s."expiresAt" > clock_timestamp()`
			: await tx`
				SELECT s.id
				FROM "session" s
				JOIN "user" u ON u.id = s."userId"
				JOIN identity_person p ON p.person_id = u.id
				WHERE s.id = ${reader.credential.sessionId}
				  AND u.id = ${reader.personId}
				  AND u."emailVerified"
				  AND s."expiresAt" > ${now}`;
		if (!sessionRow) return { authorized: false };
	} else if (reader.credential.kind === "link") {
		if (
			!tables.identityLink ||
			!validIdentifierInput(reader.credential.linkId) ||
			!UUID_PATTERN.test(reader.credential.linkId)
		) {
			return { authorized: false };
		}
		const [linkRow] = await tx`
			SELECT l.link_id
			FROM identity_link l
			JOIN "user" u ON u.id = l.person_id
			JOIN identity_person p ON p.person_id = u.id
			WHERE l.link_id = ${reader.credential.linkId}::uuid
			  AND l.person_id = ${reader.personId}
			  AND u."emailVerified"
			  AND l.revoked_at IS NULL`;
		if (!linkRow) return { authorized: false };
	} else {
		return { authorized: false };
	}

	let authorizedWorkspaces: Set<string>;
	if (scope.workspaceId !== undefined) {
		if (!validIdentifierInput(scope.workspaceId)) {
			return { authorized: false };
		}
		const [member] = await tx`
			SELECT workspace_id AS "workspaceId"
			FROM identity_member
			WHERE person_id = ${reader.personId}
			  AND workspace_id = ${scope.workspaceId}
			  AND active
			  AND role <> 'viewer'`;
		if (!member) return { authorized: false };
		authorizedWorkspaces = new Set([member.workspaceId as string]);
	} else {
		// Always enforce active non-viewer workspace membership even when workspaceId is omitted.
		const members: Array<{ workspaceId: string }> = await tx`
			SELECT workspace_id AS "workspaceId"
			FROM identity_member
			WHERE person_id = ${reader.personId}
			  AND active
			  AND role <> 'viewer'
			ORDER BY workspace_id`;
		if (members.length === 0) return { authorized: false };
		authorizedWorkspaces = new Set(members.map((m) => m.workspaceId));
	}

	if (scope.goalId !== undefined) {
		if (
			scope.workspaceId === undefined ||
			!tables.identityGoal ||
			!validIdentifierInput(scope.goalId)
		) {
			return { authorized: false };
		}
		const [goal] = await tx`
			SELECT goal_id
			FROM identity_goal
			WHERE person_id = ${reader.personId}
			  AND workspace_id = ${scope.workspaceId}
			  AND goal_id = ${scope.goalId}`;
		if (!goal) return { authorized: false };
	}

	if (authorizeReader) {
		const allowed = await authorizeReader(tx, reader, scope);
		if (allowed !== true) return { authorized: false };
	}

	return { authorized: true, authorizedWorkspaces };
}

export async function recheckOwnerReader(
	db: SQL,
	reader: Readonly<OwnerAuditReader>,
	scope: Readonly<OwnerAuditScope>,
	now: Date,
	useWallClock: boolean,
	expectedWorkspaces: readonly string[],
	authorizeReader?: ReaderAuthorizeHook,
): Promise<boolean> {
	return db.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async (tx) => {
		const tables = await detectTables(tx);
		const result = await verifyOwnerReaderInTx(
			tx,
			tables,
			reader,
			scope,
			now,
			useWallClock,
			authorizeReader,
		);
		if (!result.authorized) return false;
		// Deny if any workspace authorized during the snapshot was revoked mid-read.
		for (const ws of expectedWorkspaces) {
			if (!result.authorizedWorkspaces.has(ws)) return false;
		}
		return true;
	});
}

function scopeMatches(
	scope: Readonly<OwnerAuditScope>,
	workspaceId: string | null | undefined,
	goalId: string | null | undefined,
	authorizedWorkspaces?: ReadonlySet<string>,
): boolean {
	if (authorizedWorkspaces !== undefined) {
		if (!workspaceId || !authorizedWorkspaces.has(workspaceId)) {
			return false;
		}
	}
	if (scope.workspaceId !== undefined && workspaceId !== scope.workspaceId) {
		return false;
	}
	if (scope.goalId !== undefined && goalId !== scope.goalId) {
		return false;
	}
	return true;
}

export async function readOwnerAuditDbSnapshot(
	db: SQL,
	reader: Readonly<OwnerAuditReader>,
	scope: Readonly<OwnerAuditScope>,
	range: NormalizedTimeRange,
	now: Date,
	useWallClock: boolean,
	authorizeReader?: ReaderAuthorizeHook,
): Promise<
	| { readonly authorized: false }
	| { readonly authorized: true; readonly snapshot: DbAuditSnapshot }
> {
	return db.begin("ISOLATION LEVEL REPEATABLE READ READ ONLY", async (tx) => {
		const tables = await detectTables(tx);
		const auth = await verifyOwnerReaderInTx(
			tx,
			tables,
			reader,
			scope,
			now,
			useWallClock,
			authorizeReader,
		);
		if (!auth.authorized) return { authorized: false as const };
		const { authorizedWorkspaces } = auth;
		const inAuthorizedScope = (
			workspaceId: string | null | undefined,
			goalId: string | null | undefined,
		) => scopeMatches(scope, workspaceId, goalId, authorizedWorkspaces);

		const personId = scope.personId;
		const startDate = new Date(range.startMs);
		const endDate = new Date(range.endMs);

		// 1. Billing + traces + effects + agent attribution (each optional table enriched independently & person-scoped)
		let billing: BillingRow[] = [];
		if (tables.billingUsage) {
			const baseRows: Array<{
				operationId: string;
				parentId: string | null;
				workspaceId: string;
				goalId: string;
				resource: string;
				state: BillingRow["state"];
				maximum: number;
				spent: number | null;
				held: number;
				allocated: number;
				released: number;
				invalid: boolean;
			}> = await tx`
				SELECT
					b.operation_id AS "operationId",
					b.parent_id AS "parentId",
					b.workspace_id AS "workspaceId",
					b.goal_id AS "goalId",
					b.resource,
					b.state,
					b.maximum::float8 AS maximum,
					b.spent::float8 AS spent,
					b.held::float8 AS held,
					b.allocated::float8 AS allocated,
					b.released::float8 AS released,
					b.invalid
				FROM billing_usage b
				WHERE b.person_id = ${personId}
				ORDER BY b.operation_id`;

			const inScopeBilling = baseRows.filter(
				(row) =>
					isResource(row.resource) &&
					inAuthorizedScope(row.workspaceId, row.goalId),
			);

			const traceByOp = new Map<
				string,
				{
					readonly recordedAt: string | null;
					readonly evidenceId: string | null;
					readonly delivery: string | null;
					readonly workerId: string | null;
				}
			>();
			if (inScopeBilling.length > 0 && tables.usageTraces) {
				const traceRows: Array<{
					operationId: string;
					recordedAt: Date | null;
					evidenceId: string | null;
					delivery: string | null;
					workerId: string | null;
				}> = await tx`
					SELECT
						t.operation_id AS "operationId",
						t.recorded_at AS "recordedAt",
						t.metadata->>'evidenceId' AS "evidenceId",
						t.metadata->>'delivery' AS delivery,
						t.metadata->>'workerId' AS "workerId"
					FROM usage_traces t
					JOIN billing_usage b USING (operation_id)
					WHERE b.person_id = ${personId}`;
				for (const tr of traceRows) {
					traceByOp.set(tr.operationId, {
						recordedAt: toIsoOrNull(tr.recordedAt),
						evidenceId: tr.evidenceId,
						delivery: tr.delivery,
						workerId: tr.workerId,
					});
				}
			}

			const effectByOp = new Map<
				string,
				{
					readonly evidencePresent: boolean;
					readonly capability: string;
				}
			>();
			if (
				inScopeBilling.length > 0 &&
				tables.commitmentEffect &&
				tables.commitmentTask &&
				tables.commitmentGoal
			) {
				const effectRows: Array<{
					operationId: string;
					evidencePresent: boolean;
					capability: string;
				}> = await tx`
					SELECT
						f.operation_id AS "operationId",
						(f.evidence IS NOT NULL) AS "evidencePresent",
						f.capability
					FROM commitment_effect f
					JOIN commitment_task t ON t.id = f.task
					JOIN commitment_goal g ON g.id = t.goal
					WHERE g.person_id = ${personId}`;
				for (const ef of effectRows) {
					effectByOp.set(ef.operationId, {
						evidencePresent: ef.evidencePresent,
						capability: ef.capability,
					});
				}
			}

			const billingAgentByOp = new Map<string, string>();
			if (
				inScopeBilling.length > 0 &&
				tables.commitmentEffect &&
				tables.commitmentTask &&
				tables.commitmentGoal &&
				tables.agentTask
			) {
				const agentRows: Array<{
					operationId: string;
					agentId: string;
				}> = await tx`
					SELECT
						f.operation_id AS "operationId",
						at.agent_id::text AS "agentId"
					FROM commitment_effect f
					JOIN agent_task at ON at.task = f.task
					JOIN commitment_task t ON t.id = f.task
					JOIN commitment_goal g ON g.id = t.goal
					WHERE g.person_id = ${personId}`;
				for (const ar of agentRows) {
					billingAgentByOp.set(ar.operationId, ar.agentId);
				}
			}

			const billingFallbackTsByOp = new Map<string, string>();
			if (
				inScopeBilling.length > 0 &&
				tables.deliveryReceipt &&
				tables.commitmentGoal
			) {
				const delTsRows: Array<{
					operationId: string;
					recordedAt: Date;
				}> = await tx`
					SELECT
						d.operation_id AS "operationId",
						d.recorded_at AS "recordedAt"
					FROM delivery_receipt d
					JOIN commitment_goal g ON g.id = d.goal
					WHERE g.person_id = ${personId}`;
				for (const dr of delTsRows) {
					billingFallbackTsByOp.set(
						dr.operationId,
						dr.recordedAt.toISOString(),
					);
				}
			}
			if (
				inScopeBilling.length > 0 &&
				tables.deliveryDiscoveryReceipt &&
				tables.personalBatch &&
				tables.personalCommitment
			) {
				const discDelTsRows: Array<{
					operationId: string;
					recordedAt: Date;
				}> = await tx`
					SELECT
						d.operation_id AS "operationId",
						d.recorded_at AS "recordedAt"
					FROM delivery_discovery_receipt d
					JOIN personal_batch b ON b.id = d.batch
					JOIN personal_commitment s ON s.id = b.subscription
					WHERE s.person_id = ${personId}`;
				for (const ddr of discDelTsRows) {
					if (!billingFallbackTsByOp.has(ddr.operationId)) {
						billingFallbackTsByOp.set(
							ddr.operationId,
							ddr.recordedAt.toISOString(),
						);
					}
				}
			}

			billing = inScopeBilling.map((row) => {
				const trace = traceByOp.get(row.operationId);
				const effect = effectByOp.get(row.operationId);
				return {
					operationId: row.operationId,
					parentId: row.parentId,
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					resource: row.resource as Resource,
					state: row.state,
					maximum: row.maximum,
					spent: row.spent,
					held: row.held,
					allocated: row.allocated,
					released: row.released,
					invalid: row.invalid,
					traceRecordedAt: trace?.recordedAt ?? null,
					fallbackRecordedAt:
						billingFallbackTsByOp.get(row.operationId) ?? null,
					traceEvidenceId: trace?.evidenceId ?? null,
					traceDelivery: trace?.delivery ?? null,
					traceWorkerId: trace?.workerId ?? null,
					effectEvidencePresent: effect ? effect.evidencePresent : null,
					effectCapability: effect ? effect.capability : null,
					agentId: billingAgentByOp.get(row.operationId) ?? null,
				};
			});
		}

		// 2. Billing cancellations
		let cancellations: CancellationRow[] = [];
		if (tables.billingCancellations) {
			const rows: CancellationRow[] = await tx`
				SELECT workspace_id AS "workspaceId", goal_id AS "goalId"
				FROM billing_cancellations
				WHERE person_id = ${personId}
				ORDER BY workspace_id, goal_id`;
			cancellations = rows.filter((row) =>
				inAuthorizedScope(row.workspaceId, row.goalId),
			);
		}

		// 3. Protected replay tombstones & audit metadata (never ciphertext!)
		let replayTombstones: ReplayTombstoneRow[] = [];
		if (tables.replayRecords && tables.billingReceipts) {
			const rows: Array<{
				operationId: string;
				expiresMs: number;
				tombstoned: boolean;
				traceRecordedAt: Date | null;
				workspaceId: string;
				goalId: string;
			}> = tables.usageTraces
				? await tx`
					SELECT
						r.operation_id AS "operationId",
						r.expires_ms::float8 AS "expiresMs",
						(r.ciphertext IS NULL) AS tombstoned,
						t.recorded_at AS "traceRecordedAt",
						b.workspace_id AS "workspaceId",
						b.goal_id AS "goalId"
					FROM protected_replay.records r
					JOIN billing_receipts b USING (operation_id)
					LEFT JOIN usage_traces t USING (operation_id)
					WHERE b.person_id = ${personId}
					ORDER BY r.operation_id`
				: await tx`
					SELECT
						r.operation_id AS "operationId",
						r.expires_ms::float8 AS "expiresMs",
						(r.ciphertext IS NULL) AS tombstoned,
						NULL::timestamptz AS "traceRecordedAt",
						b.workspace_id AS "workspaceId",
						b.goal_id AS "goalId"
					FROM protected_replay.records r
					JOIN billing_receipts b USING (operation_id)
					WHERE b.person_id = ${personId}
					ORDER BY r.operation_id`;
			replayTombstones = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					operationId: row.operationId,
					expiresMs: row.expiresMs,
					tombstoned: row.tombstoned,
					traceRecordedAt: toIsoOrNull(row.traceRecordedAt),
				}));
		}

		let replayAudit: ReplayAuditRow[] = [];
		if (tables.replayAudit && tables.billingReceipts) {
			const rows: Array<{
				sequence: number;
				accessedAt: Date;
				actorId: string;
				operationId: string;
				action: string;
				purpose: string;
				allowed: boolean;
				workspaceId: string;
				goalId: string;
			}> = await tx`
				SELECT
					a.sequence::float8 AS sequence,
					a.accessed_at AS "accessedAt",
					a.actor_id AS "actorId",
					a.operation_id AS "operationId",
					a.action,
					a.purpose,
					a.allowed,
					b.workspace_id AS "workspaceId",
					b.goal_id AS "goalId"
				FROM protected_replay.audit a
				JOIN billing_receipts b USING (operation_id)
				WHERE b.person_id = ${personId}
				  AND a.accessed_at >= ${startDate}
				  AND a.accessed_at < ${endDate}
				ORDER BY a.sequence`;
			replayAudit = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					sequence: row.sequence,
					accessedAt: row.accessedAt.toISOString(),
					actorId: row.actorId,
					operationId: row.operationId,
					action: row.action,
					purpose: row.purpose,
					allowed: row.allowed,
					workspaceId: row.workspaceId,
					goalId: row.goalId,
				}));
		}

		// 4. Identity sources (active vs disconnected/deleted)
		let sources: SourceStatusRow[] = [];
		if (tables.identitySource) {
			const rows: SourceStatusRow[] = await tx`
				SELECT workspace_id AS "workspaceId", goal_id AS "goalId", source_id AS "sourceId", active
				FROM identity_source
				WHERE person_id = ${personId}
				ORDER BY workspace_id, goal_id, source_id`;
			sources = rows.filter((row) =>
				inAuthorizedScope(row.workspaceId, row.goalId),
			);
		}

		// 5. Workspace revisions / publications (NO content bytes!)
		let workspaceRevisions: WorkspaceRevisionRow[] = [];
		if (tables.workspaceProject && tables.workspaceRevision) {
			const rows: Array<{
				revisionId: string;
				projectId: string;
				workspaceId: string;
				goalId: string;
				agentId: string | null;
				projectDeletedAt: Date | null;
				digest: string;
				stagedAt: Date;
				publishedAt: Date | null;
			}> =
				tables.workspaceProjectHasIsolation && tables.workspacePublication
					? await tx`
						SELECT
							r.revision_id::text AS "revisionId",
							r.project_id::text AS "projectId",
							p.workspace_id AS "workspaceId",
							p.goal_id AS "goalId",
							p.agent_id::text AS "agentId",
							p.deleted_at AS "projectDeletedAt",
							r.digest,
							r.staged_at AS "stagedAt",
							pub.published_at AS "publishedAt"
						FROM workspace_revision r
						JOIN workspace_project p USING (project_id)
						LEFT JOIN workspace_publication pub USING (revision_id)
						WHERE p.person_id = ${personId}
						  AND (
						    (r.staged_at >= ${startDate} AND r.staged_at < ${endDate})
						    OR (pub.published_at >= ${startDate} AND pub.published_at < ${endDate})
						    OR (p.deleted_at >= ${startDate} AND p.deleted_at < ${endDate})
						  )
						ORDER BY r.staged_at, r.revision_id`
					: tables.workspaceProjectHasIsolation
						? await tx`
							SELECT
								r.revision_id::text AS "revisionId",
								r.project_id::text AS "projectId",
								p.workspace_id AS "workspaceId",
								p.goal_id AS "goalId",
								p.agent_id::text AS "agentId",
								p.deleted_at AS "projectDeletedAt",
								r.digest,
								r.staged_at AS "stagedAt",
								NULL::timestamptz AS "publishedAt"
							FROM workspace_revision r
							JOIN workspace_project p USING (project_id)
							WHERE p.person_id = ${personId}
							  AND (
							    (r.staged_at >= ${startDate} AND r.staged_at < ${endDate})
							    OR (p.deleted_at >= ${startDate} AND p.deleted_at < ${endDate})
							  )
							ORDER BY r.staged_at, r.revision_id`
						: tables.workspacePublication
							? await tx`
								SELECT
									r.revision_id::text AS "revisionId",
									r.project_id::text AS "projectId",
									p.workspace_id AS "workspaceId",
									p.goal_id AS "goalId",
									NULL::text AS "agentId",
									NULL::timestamptz AS "projectDeletedAt",
									r.digest,
									r.staged_at AS "stagedAt",
									pub.published_at AS "publishedAt"
								FROM workspace_revision r
								JOIN workspace_project p USING (project_id)
								LEFT JOIN workspace_publication pub USING (revision_id)
								WHERE p.person_id = ${personId}
								  AND (
								    (r.staged_at >= ${startDate} AND r.staged_at < ${endDate})
								    OR (pub.published_at >= ${startDate} AND pub.published_at < ${endDate})
								  )
								ORDER BY r.staged_at, r.revision_id`
							: await tx`
								SELECT
									r.revision_id::text AS "revisionId",
									r.project_id::text AS "projectId",
									p.workspace_id AS "workspaceId",
									p.goal_id AS "goalId",
									NULL::text AS "agentId",
									NULL::timestamptz AS "projectDeletedAt",
									r.digest,
									r.staged_at AS "stagedAt",
									NULL::timestamptz AS "publishedAt"
								FROM workspace_revision r
								JOIN workspace_project p USING (project_id)
								WHERE p.person_id = ${personId}
								  AND r.staged_at >= ${startDate}
								  AND r.staged_at < ${endDate}
								ORDER BY r.staged_at, r.revision_id`;
			workspaceRevisions = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					revisionId: row.revisionId,
					projectId: row.projectId,
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					agentId: row.agentId,
					projectDeletedAt: toIsoOrNull(row.projectDeletedAt),
					digest: row.digest,
					stagedAt: row.stagedAt.toISOString(),
					publishedAt: toIsoOrNull(row.publishedAt),
				}));
		}

		// 6. Personal changes
		let personalChanges: PersonalChangeRow[] = [];
		if (tables.personalChange) {
			const rows: Array<{
				workspaceId: string;
				goalId: string;
				sourceId: string;
				eventId: string;
				resource: string;
				version: number;
				occurredAt: Date;
				sourceActive: boolean | null;
			}> = tables.identitySource
				? await tx`
					SELECT
						c.workspace_id AS "workspaceId",
						c.goal_id AS "goalId",
						c.source AS "sourceId",
						c.event_id AS "eventId",
						c.resource,
						c.version,
						c.occurred_at AS "occurredAt",
						s.active AS "sourceActive"
					FROM personal_change c
					LEFT JOIN identity_source s
					  ON s.person_id = c.person_id
					 AND s.workspace_id = c.workspace_id
					 AND s.goal_id = c.goal_id
					 AND s.source_id = c.source
					WHERE c.person_id = ${personId}
					  AND c.occurred_at >= ${startDate}
					  AND c.occurred_at < ${endDate}
					ORDER BY c.occurred_at, c.event_id`
				: await tx`
					SELECT
						c.workspace_id AS "workspaceId",
						c.goal_id AS "goalId",
						c.source AS "sourceId",
						c.event_id AS "eventId",
						c.resource,
						c.version,
						c.occurred_at AS "occurredAt",
						NULL::boolean AS "sourceActive"
					FROM personal_change c
					WHERE c.person_id = ${personId}
					  AND c.occurred_at >= ${startDate}
					  AND c.occurred_at < ${endDate}
					ORDER BY c.occurred_at, c.event_id`;
			personalChanges = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					sourceId: row.sourceId,
					eventId: row.eventId,
					resource: row.resource,
					version: row.version,
					occurredAt: row.occurredAt.toISOString(),
					sourceActive: row.sourceActive,
				}));
		}

		// 7. Memory records & disclosures (NO subject/assertion text!)
		let memoryRecords: MemoryRecordRow[] = [];
		if (tables.memoryRecord) {
			const rows: Array<{
				revision: string;
				supersedes: string | null;
				workspaceId: string;
				goalId: string;
				sourceId: string | null;
				collection: string;
				observedAt: Date;
				expiresAt: Date;
				sourceActive: boolean | null;
			}> = tables.identitySource
				? await tx`
					SELECT
						m.revision::text AS revision,
						m.supersedes::text AS supersedes,
						m.workspace_id AS "workspaceId",
						m.goal_id AS "goalId",
						m.source_id AS "sourceId",
						m.collection,
						m.observed_at AS "observedAt",
						m.expires_at AS "expiresAt",
						s.active AS "sourceActive"
					FROM memory_record m
					LEFT JOIN identity_source s
					  ON s.person_id = m.person_id
					 AND s.workspace_id = m.workspace_id
					 AND s.goal_id = m.goal_id
					 AND s.source_id = m.source_id
					WHERE m.person_id = ${personId}
					  AND m.observed_at >= ${startDate}
					  AND m.observed_at < ${endDate}
					ORDER BY m.observed_at, m.revision`
				: await tx`
					SELECT
						m.revision::text AS revision,
						m.supersedes::text AS supersedes,
						m.workspace_id AS "workspaceId",
						m.goal_id AS "goalId",
						m.source_id AS "sourceId",
						m.collection,
						m.observed_at AS "observedAt",
						m.expires_at AS "expiresAt",
						NULL::boolean AS "sourceActive"
					FROM memory_record m
					WHERE m.person_id = ${personId}
					  AND m.observed_at >= ${startDate}
					  AND m.observed_at < ${endDate}
					ORDER BY m.observed_at, m.revision`;
			memoryRecords = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					revision: row.revision,
					supersedes: row.supersedes,
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					sourceId: row.sourceId,
					collection: row.collection,
					observedAt: row.observedAt.toISOString(),
					expiresAt: row.expiresAt.toISOString(),
					sourceActive: row.sourceActive,
				}));
		}

		let memoryDisclosures: MemoryDisclosureRow[] = [];
		if (tables.memoryDisclosure) {
			const rows: Array<{
				grantId: string;
				workspaceId: string;
				goalId: string;
				author: string;
				reader: string;
				recordId: string;
				summaryPresent: boolean;
				approvedAt: Date;
				publishedAt: Date | null;
				withdrawnAt: Date | null;
				current: boolean;
			}> = await tx`
				SELECT
					grant_id::text AS "grantId",
					workspace_id AS "workspaceId",
					goal_id AS "goalId",
					author::text AS author,
					reader::text AS reader,
					record_id::text AS "recordId",
					(summary IS NOT NULL) AS "summaryPresent",
					approved_at AS "approvedAt",
					published_at AS "publishedAt",
					withdrawn_at AS "withdrawnAt",
					current
				FROM memory_disclosure
				WHERE person_id = ${personId}
				  AND (
				    (approved_at >= ${startDate} AND approved_at < ${endDate})
				    OR (published_at >= ${startDate} AND published_at < ${endDate})
				    OR (withdrawn_at >= ${startDate} AND withdrawn_at < ${endDate})
				  )
				ORDER BY approved_at, grant_id`;
			memoryDisclosures = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					grantId: row.grantId,
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					author: row.author,
					reader: row.reader,
					recordId: row.recordId,
					summaryPresent: row.summaryPresent,
					approvedAt: row.approvedAt.toISOString(),
					publishedAt: toIsoOrNull(row.publishedAt),
					withdrawnAt: toIsoOrNull(row.withdrawnAt),
					current: row.current,
				}));
		}

		// 8. Commitment goal revisions, artifacts, skills, waiting tasks, unresolved effects
		let goalRevisions: GoalRevisionRow[] = [];
		if (tables.commitmentGoal && tables.commitmentRevision) {
			const rows: GoalRevisionRow[] = await tx`
				SELECT
					g.id::text AS "goalUuid",
					g.workspace_id AS "workspaceId",
					g.goal_id AS "goalId",
					r.revision,
					r.status
				FROM commitment_revision r
				JOIN commitment_goal g ON g.id = r.goal
				WHERE g.person_id = ${personId}
				ORDER BY g.workspace_id, g.goal_id, r.revision`;
			goalRevisions = rows.filter((row) =>
				inAuthorizedScope(row.workspaceId, row.goalId),
			);
		}

		let artifactVersions: ArtifactVersionRow[] = [];
		if (tables.commitmentGoal && tables.commitmentArtifact) {
			const rows: ArtifactVersionRow[] = await tx`
				SELECT
					a.version::text AS version,
					g.workspace_id AS "workspaceId",
					g.goal_id AS "goalId",
					a.resource,
					a.current,
					a.conflict
				FROM commitment_artifact a
				JOIN commitment_goal g ON g.id = a.goal
				WHERE g.person_id = ${personId}
				ORDER BY a.version`;
			artifactVersions = rows.filter((row) =>
				inAuthorizedScope(row.workspaceId, row.goalId),
			);
		}

		let skillVersions: SkillVersionRow[] = [];
		if (tables.commitmentGoal && tables.skillVersion) {
			const rows: Array<{
				id: string;
				workspaceId: string;
				goalId: string;
				operationId: string;
				kind: string;
				promoted: number | null;
				withdrawn: boolean;
				recordedAt: Date | null;
			}> = tables.usageTraces
				? await tx`
					SELECT
						s.id::text AS id,
						g.workspace_id AS "workspaceId",
						g.goal_id AS "goalId",
						s.operation_id AS "operationId",
						s.kind,
						s.promoted::float8 AS promoted,
						s.withdrawn,
						t.recorded_at AS "recordedAt"
					FROM skill_version s
					JOIN commitment_goal g ON g.id = s.goal
					LEFT JOIN usage_traces t ON t.operation_id = s.operation_id
					WHERE g.person_id = ${personId}
					ORDER BY s.id`
				: await tx`
					SELECT
						s.id::text AS id,
						g.workspace_id AS "workspaceId",
						g.goal_id AS "goalId",
						s.operation_id AS "operationId",
						s.kind,
						s.promoted::float8 AS promoted,
						s.withdrawn,
						NULL::timestamptz AS "recordedAt"
					FROM skill_version s
					JOIN commitment_goal g ON g.id = s.goal
					WHERE g.person_id = ${personId}
					ORDER BY s.id`;
			skillVersions = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					id: row.id,
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					operationId: row.operationId,
					kind: row.kind,
					promoted: row.promoted,
					withdrawn: row.withdrawn,
					recordedAt: toIsoOrNull(row.recordedAt),
				}));
		}

		let tasks: WaitingTaskRow[] = [];
		if (tables.commitmentGoal && tables.commitmentTask) {
			const rows: Array<{
				taskId: string;
				workspaceId: string;
				goalId: string;
				state: string;
				wakeAt: Date | null;
				leaseEnd: Date | null;
				fenced: boolean;
				reason: string;
				agentId: string | null;
			}> = tables.agentTask
				? await tx`
					SELECT
						t.id::text AS "taskId",
						g.workspace_id AS "workspaceId",
						g.goal_id AS "goalId",
						t.state,
						t.wake_at AS "wakeAt",
						t.lease_end AS "leaseEnd",
						(t.fence IS NOT NULL) AS fenced,
						t.reason,
						at.agent_id::text AS "agentId"
					FROM commitment_task t
					JOIN commitment_goal g ON g.id = t.goal
					LEFT JOIN agent_task at ON at.task = t.id
					WHERE g.person_id = ${personId}
					  AND t.state IN ('waiting', 'ready')
					ORDER BY t.id`
				: await tx`
					SELECT
						t.id::text AS "taskId",
						g.workspace_id AS "workspaceId",
						g.goal_id AS "goalId",
						t.state,
						t.wake_at AS "wakeAt",
						t.lease_end AS "leaseEnd",
						(t.fence IS NOT NULL) AS fenced,
						t.reason,
						NULL::text AS "agentId"
					FROM commitment_task t
					JOIN commitment_goal g ON g.id = t.goal
					WHERE g.person_id = ${personId}
					  AND t.state IN ('waiting', 'ready')
					ORDER BY t.id`;
			tasks = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					taskId: row.taskId,
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					state: row.state,
					wakeAt: toIsoOrNull(row.wakeAt),
					leaseEnd: toIsoOrNull(row.leaseEnd),
					fenced: row.fenced,
					reason: row.reason,
					agentId: row.agentId,
				}));
		}

		let unresolvedEffects: UnresolvedEffectRow[] = [];
		if (
			tables.commitmentEffect &&
			tables.commitmentTask &&
			tables.commitmentGoal
		) {
			const rows: Array<{
				operationId: string;
				workspaceId: string;
				goalId: string;
				capability: string;
				agentId: string | null;
				recordedAt: Date | null;
			}> =
				tables.agentTask && tables.usageTraces
					? await tx`
					SELECT
						f.operation_id AS "operationId",
						g.workspace_id AS "workspaceId",
						g.goal_id AS "goalId",
						f.capability,
						at.agent_id::text AS "agentId",
						u.recorded_at AS "recordedAt"
					FROM commitment_effect f
					JOIN commitment_task t ON t.id = f.task
					JOIN commitment_goal g ON g.id = t.goal
					LEFT JOIN agent_task at ON at.task = f.task
					LEFT JOIN usage_traces u ON u.operation_id = f.operation_id
					WHERE g.person_id = ${personId}
					  AND f.evidence IS NULL
					ORDER BY f.operation_id`
					: tables.agentTask
						? await tx`
						SELECT
							f.operation_id AS "operationId",
							g.workspace_id AS "workspaceId",
							g.goal_id AS "goalId",
							f.capability,
							at.agent_id::text AS "agentId",
							NULL::timestamptz AS "recordedAt"
						FROM commitment_effect f
						JOIN commitment_task t ON t.id = f.task
						JOIN commitment_goal g ON g.id = t.goal
						LEFT JOIN agent_task at ON at.task = f.task
						WHERE g.person_id = ${personId}
						  AND f.evidence IS NULL
						ORDER BY f.operation_id`
						: tables.usageTraces
							? await tx`
							SELECT
								f.operation_id AS "operationId",
								g.workspace_id AS "workspaceId",
								g.goal_id AS "goalId",
								f.capability,
								NULL::text AS "agentId",
								u.recorded_at AS "recordedAt"
							FROM commitment_effect f
							JOIN commitment_task t ON t.id = f.task
							JOIN commitment_goal g ON g.id = t.goal
							LEFT JOIN usage_traces u ON u.operation_id = f.operation_id
							WHERE g.person_id = ${personId}
							  AND f.evidence IS NULL
							ORDER BY f.operation_id`
							: await tx`
							SELECT
								f.operation_id AS "operationId",
								g.workspace_id AS "workspaceId",
								g.goal_id AS "goalId",
								f.capability,
								NULL::text AS "agentId",
								NULL::timestamptz AS "recordedAt"
							FROM commitment_effect f
							JOIN commitment_task t ON t.id = f.task
							JOIN commitment_goal g ON g.id = t.goal
							WHERE g.person_id = ${personId}
							  AND f.evidence IS NULL
							ORDER BY f.operation_id`;
			unresolvedEffects = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					operationId: row.operationId,
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					capability: row.capability,
					agentId: row.agentId,
					recordedAt: toIsoOrNull(row.recordedAt),
				}));
		}

		// 9. Persistent agents, tasks, handoffs, findings, peer questions
		let agents: AgentRow[] = [];
		if (tables.agentIdentity) {
			agents = tables.agentRoster
				? await tx`
					SELECT
						a.agent_id::text AS "agentId",
						a.name,
						a.state,
						a.initiative,
						CASE WHEN r.primary_id IS NULL THEN NULL ELSE (r.primary_id = a.agent_id) END AS "isPrimary"
					FROM agent_identity a
					LEFT JOIN agent_roster r ON r.person_id = a.person_id
					WHERE a.person_id = ${personId}
					ORDER BY (r.primary_id = a.agent_id) DESC NULLS LAST, a.agent_id`
				: await tx`
					SELECT
						a.agent_id::text AS "agentId",
						a.name,
						a.state,
						a.initiative,
						NULL::boolean AS "isPrimary"
					FROM agent_identity a
					WHERE a.person_id = ${personId}
					ORDER BY a.agent_id`;
		}

		let agentTaskCounts: AgentTaskCountRow[] = [];
		if (tables.agentTask && tables.commitmentTask && tables.commitmentGoal) {
			const rows: Array<{
				agentId: string;
				workspaceId: string;
				goalId: string;
				count: number;
			}> = await tx`
				SELECT
					at.agent_id::text AS "agentId",
					g.workspace_id AS "workspaceId",
					g.goal_id AS "goalId",
					count(*)::int AS count
				FROM agent_task at
				JOIN commitment_task t ON t.id = at.task
				JOIN commitment_goal g ON g.id = t.goal
				WHERE g.person_id = ${personId}
				GROUP BY at.agent_id, g.workspace_id, g.goal_id`;
			const byAgent = new Map<string, number>();
			for (const row of rows) {
				if (!inAuthorizedScope(row.workspaceId, row.goalId)) continue;
				byAgent.set(row.agentId, (byAgent.get(row.agentId) ?? 0) + row.count);
			}
			agentTaskCounts = [...byAgent.entries()]
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([agentId, count]) => ({ agentId, count }));
		}

		let agentEvents: AgentEventRow[] = [];
		if (tables.agentEvent && tables.commitmentTask && tables.commitmentGoal) {
			const rows: Array<{
				id: string;
				sender: string;
				recipient: string;
				branch: string;
				kind: string;
				finalized: boolean;
				expiresAt: Date;
				workspaceId: string;
				goalId: string;
			}> = await tx`
				SELECT
					e.id::text AS id,
					e.sender::text AS sender,
					e.recipient::text AS recipient,
					e.branch::text AS branch,
					e.kind,
					e.finalized,
					e.expires_at AS "expiresAt",
					g.workspace_id AS "workspaceId",
					g.goal_id AS "goalId"
				FROM agent_event e
				JOIN commitment_task t ON t.id = e.branch
				JOIN commitment_goal g ON g.id = t.goal
				WHERE e.owner_id = ${personId}
				  AND g.person_id = ${personId}
				ORDER BY e.sequence`;
			agentEvents = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					id: row.id,
					sender: row.sender,
					recipient: row.recipient,
					branch: row.branch,
					kind: row.kind,
					finalized: row.finalized,
					expiresAt: row.expiresAt.toISOString(),
					workspaceId: row.workspaceId,
					goalId: row.goalId,
				}));
		}

		let agentFindings: AgentFindingRow[] = [];
		if (tables.agentFindingEvent) {
			const rows: Array<{
				id: string;
				sender: string;
				recipient: string;
				correlation: string;
				expiresAt: Date;
				workspaceId: string | null;
				goalId: string | null;
				publishedAt: Date | null;
			}> = tables.memoryDisclosure
				? await tx`
					SELECT
						f.id::text AS id,
						f.sender::text AS sender,
						f.recipient::text AS recipient,
						f.correlation::text AS correlation,
						f.expires_at AS "expiresAt",
						d.workspace_id AS "workspaceId",
						d.goal_id AS "goalId",
						d.published_at AS "publishedAt"
					FROM agent_finding_event f
					LEFT JOIN memory_disclosure d
					  ON d.grant_id = f.revision
					 AND d.person_id = ${personId}
					WHERE f.owner_id = ${personId}
					ORDER BY f.id`
				: await tx`
					SELECT
						f.id::text AS id,
						f.sender::text AS sender,
						f.recipient::text AS recipient,
						f.correlation::text AS correlation,
						f.expires_at AS "expiresAt",
						NULL::text AS "workspaceId",
						NULL::text AS "goalId",
						NULL::timestamptz AS "publishedAt"
					FROM agent_finding_event f
					WHERE f.owner_id = ${personId}
					ORDER BY f.id`;
			agentFindings = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					id: row.id,
					sender: row.sender,
					recipient: row.recipient,
					correlation: row.correlation,
					expiresAt: row.expiresAt.toISOString(),
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					publishedAt: toIsoOrNull(row.publishedAt),
				}));
		}

		let agentPeerQuestions: AgentPeerQuestionRow[] = [];
		if (
			tables.agentPeerQuestion &&
			tables.commitmentTask &&
			tables.commitmentGoal
		) {
			const rows: Array<{
				id: string;
				operationId: string;
				requester: string;
				responder: string;
				deadline: Date;
				result: string | null;
				workspaceId: string;
				goalId: string;
				recordedAt: Date | null;
			}> = tables.usageTraces
				? await tx`
					SELECT
						q.id::text AS id,
						q.operation_id AS "operationId",
						q.requester::text AS requester,
						q.responder::text AS responder,
						q.deadline,
						q.result,
						g.workspace_id AS "workspaceId",
						g.goal_id AS "goalId",
						u.recorded_at AS "recordedAt"
					FROM agent_peer_question q
					JOIN commitment_task t ON t.id = q.task
					JOIN commitment_goal g ON g.id = t.goal
					LEFT JOIN usage_traces u ON u.operation_id = q.operation_id
					WHERE g.person_id = ${personId}
					ORDER BY q.id`
				: await tx`
					SELECT
						q.id::text AS id,
						q.operation_id AS "operationId",
						q.requester::text AS requester,
						q.responder::text AS responder,
						q.deadline,
						q.result,
						g.workspace_id AS "workspaceId",
						g.goal_id AS "goalId",
						NULL::timestamptz AS "recordedAt"
					FROM agent_peer_question q
					JOIN commitment_task t ON t.id = q.task
					JOIN commitment_goal g ON g.id = t.goal
					WHERE g.person_id = ${personId}
					ORDER BY q.id`;
			agentPeerQuestions = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					id: row.id,
					operationId: row.operationId,
					requester: row.requester,
					responder: row.responder,
					deadline: row.deadline.toISOString(),
					result: row.result,
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					recordedAt: toIsoOrNull(row.recordedAt),
				}));
		}

		// 10. Delivery receipts & discovery deliveries (NO artifact/notice/judgment body!)
		let deliveryReceipts: DeliveryReceiptRow[] = [];
		if (tables.deliveryReceipt && tables.commitmentGoal) {
			const baseRows: Array<{
				operationId: string;
				workspaceId: string;
				goalId: string;
				resultId: string | null;
				resultExists: boolean;
				evidence: string | null;
				linkId: string | null;
				channel: string | null;
				outcome: string;
				recordedAt: Date;
			}> = tables.deliveryResult
				? await tx`
					SELECT
						d.operation_id AS "operationId",
						g.workspace_id AS "workspaceId",
						g.goal_id AS "goalId",
						d.result::text AS "resultId",
						(r.id IS NOT NULL) AS "resultExists",
						d.evidence,
						d.link::text AS "linkId",
						d.channel,
						d.outcome,
						d.recorded_at AS "recordedAt"
					FROM delivery_receipt d
					JOIN commitment_goal g ON g.id = d.goal
					LEFT JOIN delivery_result r ON r.id = d.result
					WHERE g.person_id = ${personId}
					  AND d.recorded_at >= ${startDate}
					  AND d.recorded_at < ${endDate}
					ORDER BY d.recorded_at, d.operation_id`
				: await tx`
					SELECT
						d.operation_id AS "operationId",
						g.workspace_id AS "workspaceId",
						g.goal_id AS "goalId",
						d.result::text AS "resultId",
						false AS "resultExists",
						d.evidence,
						d.link::text AS "linkId",
						d.channel,
						d.outcome,
						d.recorded_at AS "recordedAt"
					FROM delivery_receipt d
					JOIN commitment_goal g ON g.id = d.goal
					WHERE g.person_id = ${personId}
					  AND d.recorded_at >= ${startDate}
					  AND d.recorded_at < ${endDate}
					ORDER BY d.recorded_at, d.operation_id`;

			const inScopeRows = baseRows.filter((row) =>
				inAuthorizedScope(row.workspaceId, row.goalId),
			);

			const agentByOp = new Map<string, string>();
			if (
				inScopeRows.length > 0 &&
				tables.commitmentEffect &&
				tables.commitmentTask &&
				tables.agentTask
			) {
				const agentRows: Array<{ operationId: string; agentId: string }> =
					await tx`
						SELECT
							f.operation_id AS "operationId",
							at.agent_id::text AS "agentId"
						FROM commitment_effect f
						JOIN agent_task at ON at.task = f.task
						JOIN commitment_task t ON t.id = f.task
						JOIN commitment_goal g ON g.id = t.goal
						WHERE g.person_id = ${personId}`;
				for (const ar of agentRows) {
					agentByOp.set(ar.operationId, ar.agentId);
				}
			}

			const replyByOp = new Map<string, string>();
			if (inScopeRows.length > 0 && tables.deliveryOfferReply) {
				const replyRows: Array<{ operationId: string; receivedAt: Date }> =
					await tx`
						SELECT
							operation_id AS "operationId",
							received_at AS "receivedAt"
						FROM delivery_offer_reply
						WHERE person_id = ${personId}`;
				for (const rr of replyRows) {
					replyByOp.set(rr.operationId, rr.receivedAt.toISOString());
				}
			}

			deliveryReceipts = inScopeRows.map((row) => ({
				operationId: row.operationId,
				workspaceId: row.workspaceId,
				goalId: row.goalId,
				agentId: agentByOp.get(row.operationId) ?? null,
				resultId: row.resultId,
				resultExists: row.resultExists,
				evidence: row.evidence,
				linkId: row.linkId,
				channel: row.channel,
				outcome: row.outcome,
				recordedAt: row.recordedAt.toISOString(),
				replyReceivedAt: replyByOp.get(row.operationId) ?? null,
			}));
		}

		let discoveryDeliveries: DiscoveryDeliveryRow[] = [];
		if (tables.deliveryDiscoveryReceipt && tables.personalCommitment) {
			const rows: Array<{
				batch: string;
				operationId: string;
				workspaceId: string;
				goalId: string;
				agentId: string;
				revision: string;
				linkId: string;
				channel: string;
				recordedAt: Date;
				billingSettled: boolean;
				decisionExists: boolean;
			}> =
				tables.billingReceipts && tables.workerOwnerDecision
					? await tx`
						SELECT
							d.batch::text AS batch,
							d.operation_id AS "operationId",
							c.workspace_id AS "workspaceId",
							c.goal_id AS "goalId",
							d.agent_id::text AS "agentId",
							d.revision,
							d.link::text AS "linkId",
							d.channel,
							d.recorded_at AS "recordedAt",
							COALESCE(b.state = 'settled' AND NOT b.invalid, false) AS "billingSettled",
							(od.batch IS NOT NULL) AS "decisionExists"
						FROM delivery_discovery_receipt d
						JOIN personal_commitment c ON c.id = d.subscription
						LEFT JOIN billing_receipts b
						  ON b.operation_id = d.operation_id
						 AND b.person_id = ${personId}
						LEFT JOIN worker_owner_decision od
						  ON od.batch = d.batch
						 AND od.owner_id = ${personId}
						WHERE d.suggestion_person = ${personId}
						  AND c.person_id = ${personId}
						  AND d.recorded_at >= ${startDate}
						  AND d.recorded_at < ${endDate}
						ORDER BY d.recorded_at, d.operation_id`
					: tables.billingReceipts
						? await tx`
							SELECT
								d.batch::text AS batch,
								d.operation_id AS "operationId",
								c.workspace_id AS "workspaceId",
								c.goal_id AS "goalId",
								d.agent_id::text AS "agentId",
								d.revision,
								d.link::text AS "linkId",
								d.channel,
								d.recorded_at AS "recordedAt",
								COALESCE(b.state = 'settled' AND NOT b.invalid, false) AS "billingSettled",
								false AS "decisionExists"
							FROM delivery_discovery_receipt d
							JOIN personal_commitment c ON c.id = d.subscription
							LEFT JOIN billing_receipts b
							  ON b.operation_id = d.operation_id
							 AND b.person_id = ${personId}
							WHERE d.suggestion_person = ${personId}
							  AND c.person_id = ${personId}
							  AND d.recorded_at >= ${startDate}
							  AND d.recorded_at < ${endDate}
							ORDER BY d.recorded_at, d.operation_id`
						: tables.workerOwnerDecision
							? await tx`
								SELECT
									d.batch::text AS batch,
									d.operation_id AS "operationId",
									c.workspace_id AS "workspaceId",
									c.goal_id AS "goalId",
									d.agent_id::text AS "agentId",
									d.revision,
									d.link::text AS "linkId",
									d.channel,
									d.recorded_at AS "recordedAt",
									false AS "billingSettled",
									(od.batch IS NOT NULL) AS "decisionExists"
								FROM delivery_discovery_receipt d
								JOIN personal_commitment c ON c.id = d.subscription
								LEFT JOIN worker_owner_decision od
								  ON od.batch = d.batch
								 AND od.owner_id = ${personId}
								WHERE d.suggestion_person = ${personId}
								  AND c.person_id = ${personId}
								  AND d.recorded_at >= ${startDate}
								  AND d.recorded_at < ${endDate}
								ORDER BY d.recorded_at, d.operation_id`
							: await tx`
								SELECT
									d.batch::text AS batch,
									d.operation_id AS "operationId",
									c.workspace_id AS "workspaceId",
									c.goal_id AS "goalId",
									d.agent_id::text AS "agentId",
									d.revision,
									d.link::text AS "linkId",
									d.channel,
									d.recorded_at AS "recordedAt",
									false AS "billingSettled",
									false AS "decisionExists"
								FROM delivery_discovery_receipt d
								JOIN personal_commitment c ON c.id = d.subscription
								WHERE d.suggestion_person = ${personId}
								  AND c.person_id = ${personId}
								  AND d.recorded_at >= ${startDate}
								  AND d.recorded_at < ${endDate}
								ORDER BY d.recorded_at, d.operation_id`;
			discoveryDeliveries = rows
				.filter((row) => inAuthorizedScope(row.workspaceId, row.goalId))
				.map((row) => ({
					batch: row.batch,
					operationId: row.operationId,
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					agentId: row.agentId,
					revision: row.revision,
					linkId: row.linkId,
					channel: row.channel,
					recordedAt: row.recordedAt.toISOString(),
					billingSettled: row.billingSettled,
					decisionExists: row.decisionExists,
				}));
		}

		// 11. Delivery attention & topic completeness flags (retention gaps!)
		let attentionHistory: AttentionHistoryRow[] = [];
		if (tables.deliveryAttention) {
			const rows: Array<{
				startsAt: Date;
				endsAt: Date;
				historyComplete: boolean;
			}> = await tx`
				SELECT starts_at AS "startsAt", ends_at AS "endsAt", history_complete AS "historyComplete"
				FROM delivery_attention
				WHERE person_id = ${personId}`;
			attentionHistory = rows.map((row) => ({
				startsAt: row.startsAt.toISOString(),
				endsAt: row.endsAt.toISOString(),
				historyComplete: row.historyComplete,
			}));
		}

		let topicHistory: TopicHistoryRow[] = [];
		if (tables.deliveryTopic) {
			topicHistory = await tx`
				SELECT topic_id::text AS "topicId", history_complete AS "historyComplete"
				FROM delivery_topic
				WHERE person_id = ${personId}
				ORDER BY topic_id`;
		}

		// 12. Worker discovery checks & owner decisions (NO question/choices/note text!)
		let discoveries: DiscoveryRow[] = [];
		if (
			tables.workerDiscovery &&
			tables.personalBatch &&
			tables.personalCommitment
		) {
			const baseRows: Array<{
				batch: string;
				workspaceId: string;
				goalId: string;
				sourceId: string;
				agentId: string | null;
				checkedAt: Date | null;
				revision: string;
				operationId: string | null;
				state: string;
				hasNote: boolean;
			}> = await tx`
				SELECT
					w.batch::text AS batch,
					c.workspace_id AS "workspaceId",
					c.goal_id AS "goalId",
					c.source AS "sourceId",
					w.agent_id AS "agentId",
					w.checked_at AS "checkedAt",
					w.revision,
					w.operation AS "operationId",
					w.state,
					(w.note IS NOT NULL) AS "hasNote"
				FROM worker_discovery w
				JOIN personal_batch pb ON pb.id = w.batch
				JOIN personal_commitment c ON c.id = pb.subscription
				WHERE c.person_id = ${personId}
				ORDER BY w.checked_at NULLS LAST, w.batch`;

			const inScopeRows = baseRows.filter((row) =>
				inAuthorizedScope(row.workspaceId, row.goalId),
			);

			const decisionBatches = new Set<string>();
			const resolutionByBatch = new Map<string, string>();
			if (inScopeRows.length > 0 && tables.workerOwnerDecision) {
				const decisionRows: Array<{
					batch: string;
					resolvedAt: Date | null;
				}> = tables.workerOwnerResolution
					? await tx`
						SELECT
							od.batch::text AS batch,
							orv.resolved_at AS "resolvedAt"
						FROM worker_owner_decision od
						LEFT JOIN worker_owner_resolution orv ON orv.batch = od.batch
						WHERE od.owner_id = ${personId}`
					: await tx`
						SELECT
							od.batch::text AS batch,
							NULL::timestamptz AS "resolvedAt"
						FROM worker_owner_decision od
						WHERE od.owner_id = ${personId}`;
				for (const dr of decisionRows) {
					decisionBatches.add(dr.batch);
					if (dr.resolvedAt !== null) {
						resolutionByBatch.set(dr.batch, dr.resolvedAt.toISOString());
					}
				}
			}

			const sourceActiveByKey = new Map<string, boolean>();
			if (tables.identitySource) {
				for (const s of sources) {
					sourceActiveByKey.set(
						`${s.workspaceId}\0${s.goalId}\0${s.sourceId}`,
						s.active,
					);
				}
			}

			discoveries = inScopeRows.map((row) => {
				const sourceKey = `${row.workspaceId}\0${row.goalId}\0${row.sourceId}`;
				const resolvedAt = resolutionByBatch.get(row.batch) ?? null;
				return {
					batch: row.batch,
					workspaceId: row.workspaceId,
					goalId: row.goalId,
					sourceId: row.sourceId,
					agentId: row.agentId,
					checkedAt: toIsoOrNull(row.checkedAt),
					revision: row.revision,
					operationId: row.operationId,
					state: row.state,
					hasNote: row.hasNote,
					hasDecision: decisionBatches.has(row.batch),
					decisionResolved: resolvedAt !== null,
					resolvedAt,
					sourceActive: tables.identitySource
						? (sourceActiveByKey.get(sourceKey) ?? null)
						: null,
				};
			});
		}

		return {
			authorized: true as const,
			snapshot: {
				tables,
				authorizedWorkspaces: [...authorizedWorkspaces].sort(),
				billing,
				cancellations,
				replayTombstones,
				replayAudit,
				sources,
				workspaceRevisions,
				personalChanges,
				memoryRecords,
				memoryDisclosures,
				goalRevisions,
				artifactVersions,
				skillVersions,
				tasks,
				unresolvedEffects,
				agents,
				agentTaskCounts,
				agentEvents,
				agentFindings,
				agentPeerQuestions,
				deliveryReceipts,
				discoveryDeliveries,
				attentionHistory,
				topicHistory,
				discoveries,
			},
		};
	});
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOptionalNullableString(value: unknown): boolean {
	return value === undefined || value === null || typeof value === "string";
}

function isWorkerWideEventLike(value: unknown): value is WorkerWideEvent {
	if (!isRecord(value)) return false;
	if (value.schema !== WORKER_TRACE_SCHEMA) return false;
	if (
		typeof value.timestamp !== "string" ||
		parseInstant(value.timestamp) === null
	) {
		return false;
	}
	if (typeof value.operation !== "string") return false;

	const lineage = value.lineage;
	if (!isRecord(lineage)) return false;
	if (typeof lineage.turnId !== "string") return false;
	if (
		!Array.isArray(lineage.operationIds) ||
		!lineage.operationIds.every((id) => typeof id === "string")
	) {
		return false;
	}
	if (
		!isOptionalNullableString(lineage.personId) ||
		!isOptionalNullableString(lineage.workspaceId) ||
		!isOptionalNullableString(lineage.goalId) ||
		!isOptionalNullableString(lineage.agentId) ||
		!isOptionalNullableString(lineage.sourceId)
	) {
		return false;
	}

	const decision = value.decision;
	if (!isRecord(decision) || typeof decision.outcome !== "string") return false;
	if (!isRecord(decision.policy) || typeof decision.policy.deny !== "number") {
		return false;
	}

	const effects = value.effects;
	if (!isRecord(effects) || !Array.isArray(effects.operations)) return false;
	for (const op of effects.operations) {
		if (!isRecord(op)) return false;
		if (
			typeof op.operationId !== "string" ||
			typeof op.kind !== "string" ||
			typeof op.attempted !== "boolean" ||
			typeof op.effectStatus !== "string"
		) {
			return false;
		}
		if (
			op.reportedActual !== null &&
			op.reportedActual !== undefined &&
			(typeof op.reportedActual !== "number" ||
				!Number.isFinite(op.reportedActual))
		) {
			return false;
		}
	}

	return true;
}

export function computeIntervalGaps(
	range: NormalizedTimeRange,
	coveredStart: Date | string | null | undefined,
	coveredEnd: Date | string | null | undefined,
	explicitMissing: readonly IntervalGapWindow[] | undefined,
	defaultReason: string,
): IntervalGapWindow[] {
	const gaps: IntervalGapWindow[] = [];
	const hasRawStart = coveredStart !== null && coveredStart !== undefined;
	const hasRawEnd = coveredEnd !== null && coveredEnd !== undefined;
	const parsedStart = parseInstant(coveredStart);
	const parsedEnd = parseInstant(coveredEnd);

	if (
		(hasRawStart && !parsedStart) ||
		(hasRawEnd && !parsedEnd) ||
		(parsedStart && parsedEnd && parsedStart.getTime() > parsedEnd.getTime())
	) {
		const invalidGaps: IntervalGapWindow[] = [
			{
				start: range.start,
				end: range.end,
				reason: defaultReason,
			},
		];
		for (const window of explicitMissing ?? []) {
			const wStart = parseInstant(window.start);
			const wEnd = parseInstant(window.end);
			if (!wStart || !wEnd || wStart.getTime() >= wEnd.getTime()) {
				invalidGaps.push({
					start: range.start,
					end: range.end,
					reason: window.reason || defaultReason,
				});
			}
		}
		return invalidGaps;
	}

	if (parsedStart && parsedStart.getTime() > range.startMs) {
		const endMs = Math.min(parsedStart.getTime(), range.endMs);
		if (endMs > range.startMs) {
			gaps.push({
				start: range.start,
				end: new Date(endMs).toISOString(),
				reason: defaultReason,
			});
		}
	}
	if (parsedEnd && parsedEnd.getTime() < range.endMs) {
		const startMs = Math.max(parsedEnd.getTime(), range.startMs);
		if (startMs < range.endMs) {
			gaps.push({
				start: new Date(startMs).toISOString(),
				end: range.end,
				reason: defaultReason,
			});
		}
	}
	for (const window of explicitMissing ?? []) {
		const wStart = parseInstant(window.start);
		const wEnd = parseInstant(window.end);
		if (!wStart || !wEnd || wStart.getTime() >= wEnd.getTime()) {
			gaps.push({
				start: range.start,
				end: range.end,
				reason: window.reason || defaultReason,
			});
			continue;
		}
		const overlapStart = Math.max(wStart.getTime(), range.startMs);
		const overlapEnd = Math.min(wEnd.getTime(), range.endMs);
		if (overlapStart < overlapEnd) {
			gaps.push({
				start: new Date(overlapStart).toISOString(),
				end: new Date(overlapEnd).toISOString(),
				reason: window.reason,
			});
		}
	}
	return gaps;
}

export function readLocalTraceSnapshot(
	config: LocalTraceSourceConfig | undefined,
	scope: Readonly<OwnerAuditScope>,
	range: NormalizedTimeRange,
	authorizedWorkspaces?: ReadonlySet<string>,
): LocalTraceSnapshot {
	if (!config) {
		return {
			configured: false,
			sourceId: "local_traces",
			deleted: false,
			unreadable: false,
			unreadableFiles: 0,
			events: [],
			crossOwnerCount: 0,
			corruptLines: 0,
			missingIntervals: [],
		};
	}

	const sourceId = config.sourceId?.trim() || "local_traces";
	const rawDir = config.dir?.trim();
	if (
		!rawDir ||
		rawDir.includes("\0") ||
		rawDir.includes("://") ||
		!isAbsolute(rawDir)
	) {
		return {
			configured: true,
			sourceId,
			deleted: true,
			unreadable: false,
			unreadableFiles: 0,
			events: [],
			crossOwnerCount: 0,
			corruptLines: 0,
			missingIntervals: [
				{
					start: range.start,
					end: range.end,
					reason: "invalid_or_unavailable_trace_directory",
				},
			],
		};
	}

	const dir = resolve(rawDir);
	let dirStat: ReturnType<typeof lstatSync>;
	try {
		if (!existsSync(dir)) {
			return {
				configured: true,
				sourceId,
				deleted: true,
				unreadable: false,
				unreadableFiles: 0,
				events: [],
				crossOwnerCount: 0,
				corruptLines: 0,
				missingIntervals: [
					{
						start: range.start,
						end: range.end,
						reason: "deleted_local_trace_directory",
					},
				],
			};
		}
		dirStat = lstatSync(dir);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		return {
			configured: true,
			sourceId,
			deleted: code === "ENOENT",
			unreadable: code !== "ENOENT",
			unreadableFiles: 0,
			events: [],
			crossOwnerCount: 0,
			corruptLines: 0,
			missingIntervals: [
				{
					start: range.start,
					end: range.end,
					reason:
						code === "ENOENT"
							? "deleted_local_trace_directory"
							: "unreadable_local_trace_directory",
				},
			],
		};
	}

	if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
		return {
			configured: true,
			sourceId,
			deleted: true,
			unreadable: false,
			unreadableFiles: 0,
			events: [],
			crossOwnerCount: 0,
			corruptLines: 0,
			missingIntervals: [
				{
					start: range.start,
					end: range.end,
					reason: "unavailable_local_trace_directory",
				},
			],
		};
	}

	let files: string[];
	try {
		files = readdirSync(dir)
			.filter((name) => name.endsWith(".jsonl"))
			.sort();
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | null)?.code;
		return {
			configured: true,
			sourceId,
			deleted: code === "ENOENT",
			unreadable: code !== "ENOENT",
			unreadableFiles: 0,
			events: [],
			crossOwnerCount: 0,
			corruptLines: 0,
			missingIntervals: [
				{
					start: range.start,
					end: range.end,
					reason:
						code === "ENOENT"
							? "deleted_local_trace_directory"
							: "unreadable_local_trace_directory",
				},
			],
		};
	}

	const events: WorkerWideEvent[] = [];
	let crossOwnerCount = 0;
	let corruptLines = 0;
	let unreadableFiles = 0;
	const ioMissingIntervals: IntervalGapWindow[] = [];

	for (const name of files) {
		const fullPath = join(dir, name);
		let content: string;
		try {
			const fileStat = lstatSync(fullPath);
			if (fileStat.isSymbolicLink() || !fileStat.isFile()) continue;
			content = readFileSync(fullPath, "utf8");
		} catch {
			unreadableFiles += 1;
			ioMissingIntervals.push({
				start: range.start,
				end: range.end,
				reason: "unreadable_local_trace_file",
			});
			continue;
		}
		for (const rawLine of content.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				corruptLines += 1;
				continue;
			}
			if (!isWorkerWideEventLike(parsed)) {
				corruptLines += 1;
				continue;
			}
			if (!inRange(parsed.timestamp, range)) continue;
			const tracePerson = parsed.lineage.personId ?? null;
			if (tracePerson !== scope.personId) {
				if (
					scope.workspaceId !== undefined &&
					parsed.lineage.workspaceId === scope.workspaceId
				) {
					crossOwnerCount += 1;
				} else if (tracePerson !== null) {
					crossOwnerCount += 1;
				}
				continue;
			}
			if (
				!scopeMatches(
					scope,
					parsed.lineage.workspaceId ?? null,
					parsed.lineage.goalId ?? null,
					authorizedWorkspaces,
				)
			) {
				continue;
			}
			events.push(parsed);
		}
	}

	const missingIntervals = [
		...computeIntervalGaps(
			range,
			config.coveredStart,
			config.coveredEnd,
			config.missingIntervals,
			"local_trace_retention_window_incomplete",
		),
		...ioMissingIntervals,
	];

	return {
		configured: true,
		sourceId,
		deleted: false,
		unreadable: false,
		unreadableFiles,
		events,
		crossOwnerCount,
		corruptLines,
		missingIntervals,
	};
}
