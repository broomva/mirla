import type { SQL } from "bun";
import type { Principal, Receipt } from "../billing";

export {
	type CacheStatus,
	type ClaimReason,
	type ContextStatus,
	createLocalTraceSink,
	type DecisionStatus,
	type DecisionStepTrace,
	type EffectStatus,
	type ErrorCategory,
	extractModelTelemetry,
	type GuardStatus,
	type LedgerReadStatus,
	type LocalTraceSink,
	type LocalTraceSinkConfig,
	type LookupStatus,
	type LookupTrace,
	type ModelCacheCounts,
	type ModelTelemetryMetadata,
	mapOutcomeStatus,
	type OperationEffectTrace,
	type ParentOperationLink,
	type PolicyDecisionTrace,
	type PolicyVerdict,
	type ReconciledOperation,
	type RetryReason,
	readLocalTraces,
	reconcileTracesWithLedger,
	requireLocalDirectory,
	sanitizeOpaqueId,
	sanitizeOpaqueLabel,
	sanitizeWorkerTrace,
	type ToolStepStatus,
	type ToolStepTrace,
	type TraceLedgerReconciliation,
	type TriggerMode,
	type TurnOutcomeStatus,
	type TurnTrigger,
	type UsageStatus,
	WORKER_TRACE_SCHEMA,
	type WorkerTraceConfig,
	type WorkerTracePayload,
	type WorkerWideEvent,
} from "./evlog";
export { type Access, type Conversation, ReplayStore } from "./replay";

export interface Trace {
	workerId: string;
	slice: string;
	triggerId: string;
	permissionId: string;
	modelVersion: string;
	toolVersion: string;
	skillVersion: string;
	artifactVersion: string | null;
	delivery: "none" | "pending" | "delivered" | "failed";
	source: "trigger" | "tool" | "provider" | "cache";
	evidenceId: string | null;
	deadlineMs: number;
	context?: { uncached: number; read: number; written: number };
}

function label(value: string) {
	if (typeof value !== "string" || !/^[a-zA-Z0-9._/-]{1,128}$/.test(value))
		throw new Error("Invalid trace identifier");
	return value;
}
function count(value: number) {
	if (!Number.isSafeInteger(value) || value < 0)
		throw new Error("Invalid trace measurement");
	return value;
}

// Only persist typed dimensions. Never serialize the caller's event envelope.
function dimensions(t: Trace) {
	const { source, delivery, context } = t;
	if (
		typeof source !== "string" ||
		!["trigger", "tool", "provider", "cache"].includes(source) ||
		typeof delivery !== "string" ||
		!["none", "pending", "delivered", "failed"].includes(delivery)
	)
		throw new Error("Invalid trace category");
	if (
		context !== undefined &&
		(context === null || typeof context !== "object" || Array.isArray(context))
	)
		throw new Error("Invalid trace measurement");
	const cache =
		context !== undefined
			? {
					uncached: count(context.uncached),
					read: count(context.read),
					written: count(context.written),
				}
			: null;
	return {
		workerId: label(t.workerId),
		slice: label(t.slice),
		triggerId: label(t.triggerId),
		permissionId: label(t.permissionId),
		modelVersion: label(t.modelVersion),
		toolVersion: label(t.toolVersion),
		skillVersion: label(t.skillVersion),
		artifactVersion:
			t.artifactVersion === null ? null : label(t.artifactVersion),
		delivery,
		source,
		evidenceId: t.evidenceId === null ? null : label(t.evidenceId),
		deadlineMs: count(t.deadlineMs),
		context: cache && {
			...cache,
			occupied: count(cache.uncached + cache.read + cache.written),
		},
	};
}

export class Usage {
	constructor(private db: SQL) {}
	async attach(p: Principal, operationId: string, trace: Trace) {
		const metadata = dimensions(trace);
		const rows = await this.db`
			INSERT INTO usage_traces AS current (operation_id, metadata)
			SELECT operation_id, ${metadata}::jsonb FROM billing_receipts
			WHERE operation_id=${operationId} AND person_id=${p.personId} AND workspace_id=${p.workspaceId}
			AND goal_id=${p.goalId} AND grant_revision=${p.grantRevision}
			ON CONFLICT(operation_id) DO UPDATE SET metadata=current.metadata
			WHERE current.metadata=excluded.metadata RETURNING operation_id
		`;
		if (!rows.length) throw new Error("Missing or conflicting reservation");
	}

	async report(
		p: Principal,
		filter: { workerId?: string; slice?: string } = {},
	): Promise<
		Array<
			Receipt & {
				trace: ReturnType<typeof dimensions> | null;
				remainingMs: number | null;
				unknown: boolean;
			}
		>
	> {
		const worker = filter.workerId ?? null;
		const slice = filter.slice ?? null;
		return this.db`
			SELECT operation_id AS "operationId", person_id AS "personId", workspace_id AS "workspaceId",
			goal_id AS "goalId", grant_revision AS "grantRevision", parent_id AS "parentId",
			resource, state, invalid, maximum::float8 AS maximum, spent::float8 AS spent,
			held::float8 AS held, allocated::float8 AS allocated, released::float8 AS released,
			state IN ('pending', 'started') AS unknown, metadata AS trace,
			CASE WHEN metadata IS NOT NULL THEN greatest(0, (metadata->>'deadlineMs')::bigint -
			floor(extract(epoch FROM statement_timestamp())*1000))::float8 END AS "remainingMs"
			FROM billing_usage LEFT JOIN usage_traces USING(operation_id)
			WHERE person_id=${p.personId} AND workspace_id=${p.workspaceId} AND goal_id=${p.goalId}
			AND (${worker}::text IS NULL OR metadata->>'workerId'=${worker})
			AND (${slice}::text IS NULL OR metadata->>'slice'=${slice})
			ORDER BY operation_id
		`;
	}
}
export * from "./decision-provenance";
export {
	createDecisionProvenanceAdapter,
	DEFAULT_DECISION_PROVENANCE_SOURCE_ID,
	type DecisionProvenanceAdapterOptions,
	type DecisionProvenanceErrorCode,
} from "./owner-audit-provenance";
