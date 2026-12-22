import type { TraceLedgerReconciliation } from "../../../packages/observability";

export const TRACE_LOSS_GRADER_VERSION = "a31-trace-loss.v1" as const;

export type TraceLossArm = "solo" | "team";
export type TraceLossMode = "normal" | "absent" | "failing";
export type TraceLossFault =
	| "delivery-lose-response"
	| "worker-exit-after-commit"
	| "billing-settle-fault";
export type TraceLossProofMode =
	"available" | "withheld" | "withheld-then-available";
export type ExecutionGrade = "passed" | "pending" | "failed";
export type TelemetryCompleteness =
	"complete" | "partial" | "absent" | "failing" | "mismatched";
export type ChildPhase = "delegate" | "peer" | "send" | "recover" | "idle";

export interface LeaseSnapshot {
	readonly task: string;
	readonly revision: number;
	readonly fence: string;
}

export interface ProcessReceipt {
	readonly phase: ChildPhase;
	readonly pid: number;
	readonly exitCode: number;
	readonly status: string;
	readonly fence: string | null;
	readonly senderLease: LeaseSnapshot | null;
	readonly branch: string | null;
	readonly staleLeaseRejected: boolean;
	readonly lookups: readonly string[];
	readonly sinkFailures: number;
	readonly faultInjected: boolean;
	readonly error: string | null;
}

export interface ReopenedWorkspaceRevision {
	readonly projectId: string;
	readonly path: string;
	readonly baseRevisionId: string;
	readonly baseDigest: string;
	readonly baseText: string;
	readonly headRevisionId: string | null;
	readonly headDigest: string | null;
	readonly computedDigest: string | null;
	readonly headText: string | null;
	readonly revisionCount: number;
	readonly publishedCount: number;
	readonly headLinksBase: boolean;
	readonly artifactMatchesHead: boolean;
}

export interface BalanceSnapshot {
	readonly kind: string;
	readonly ownerId: string;
	readonly resource: string;
	readonly ceiling: number;
	readonly reserved: number;
	readonly spent: number;
	readonly available: number;
}

export interface AgentBalanceSnapshot {
	readonly agentId: string;
	readonly resource: string;
	readonly ceiling: number;
	readonly available: number;
}

export interface ReopenedUsageSummary {
	readonly rootAgentId: string | null;
	readonly peerAgentId: string | null;
	readonly charges: readonly {
		readonly operationId: string;
		readonly actorId: string | null;
		readonly rootId: string | null;
		readonly child: boolean;
		readonly spent: number | null;
		readonly held: number | null;
		readonly resource: string | null;
	}[];
	readonly receiptCount: number;
	readonly settledCount: number;
	readonly pendingCount: number;
	readonly startedCount: number;
	readonly cancelledCount: number;
	readonly invalidCount: number;
	readonly totalSpent: number;
	readonly totalHeld: number;
	readonly notifyOperationId: string | null;
	readonly notifyState: string | null;
	readonly notifySpent: number | null;
	readonly notifyHeld: number | null;
	readonly notifyEvidencePresent: boolean;
	readonly settlementTransitions: number;
	readonly earlyReleaseCount: number;
	readonly personBalance: BalanceSnapshot | null;
	readonly workspaceBalance: BalanceSnapshot | null;
	readonly agentBalances: readonly AgentBalanceSnapshot[];
	readonly peerOperationCount: number;
}

export interface ReopenedDestinationSummary {
	readonly resultCount: number;
	readonly receiptCount: number;
	readonly acceptedCount: number;
	readonly operationId: string | null;
	readonly resultId: string | null;
	readonly outcome: string | null;
	readonly channel: string | null;
	readonly linkId: string | null;
	readonly evidence: string | null;
	readonly artifact: string | null;
	readonly artifactMatchesHead: boolean;
}

export interface OperationAuditSummary {
	readonly uniqueOperationIds: readonly string[];
	readonly commitmentEffectIds: readonly string[];
	readonly billingUsageIds: readonly string[];
	readonly notifyOperationId: string | null;
	readonly idsConsistent: boolean;
	readonly modelAttemptsByPhase: Readonly<Record<string, number>>;
	readonly revisionAttemptsByPhase: Readonly<Record<string, number>>;
	readonly deliveryAttemptsByPhase: Readonly<Record<string, number>>;
	readonly lookupAttemptsByPhase: Readonly<Record<string, number>>;
}

export interface DurableEvidenceReport {
	readonly workspace: ReopenedWorkspaceRevision;
	readonly usage: ReopenedUsageSummary;
	readonly destination: ReopenedDestinationSummary;
	readonly operations: OperationAuditSummary;
	readonly staleLeaseRejected: boolean;
	readonly distinctProcessPids: boolean;
	readonly processes: readonly ProcessReceipt[];
}

export interface ExecutionAssessment {
	readonly grade: ExecutionGrade;
	readonly oneEffect: boolean;
	readonly oneSettlement: boolean;
	readonly noRepeatedInference: boolean;
	readonly noStaleRelease: boolean;
	readonly fileRevisionsVerified: boolean;
	readonly destinationVerified: boolean;
	readonly operationIdsVerified: boolean;
	readonly reasons: readonly string[];
}

export interface TelemetryAssessment {
	readonly mode: TraceLossMode;
	readonly completeness: TelemetryCompleteness;
	readonly traceReadStatus: "ok" | "empty" | "unavailable";
	readonly traceEvents: number;
	readonly traceOperations: number;
	readonly ledgerReceipts: number;
	readonly missingInTraces: readonly string[];
	readonly missingInLedger: readonly string[];
	readonly mismatches: number;
	readonly sinkFailures: number;
	readonly reconciliation: TraceLedgerReconciliation;
}

export interface TraceLossSnapshot {
	readonly execution: ExecutionAssessment;
	readonly telemetry: TelemetryAssessment;
	readonly durable: DurableEvidenceReport;
}

export interface TraceLossReport extends TraceLossSnapshot {
	readonly graderVersion: typeof TRACE_LOSS_GRADER_VERSION;
	readonly arm: TraceLossArm;
	readonly traceMode: TraceLossMode;
	readonly faultMode: TraceLossFault;
	readonly proofMode: TraceLossProofMode;
	readonly followUp?: TraceLossSnapshot;
}

export interface TraceModeComparison {
	readonly arm: TraceLossArm;
	readonly faultMode: TraceLossFault;
	readonly durableParity: boolean;
	readonly telemetryFailures: readonly string[];
	readonly parityFailures: readonly string[];
	readonly normal: TraceLossReport;
	readonly absent: TraceLossReport;
	readonly failing: TraceLossReport;
}
