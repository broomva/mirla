// Types and injectable planner contract for the bounded integrated-day evaluation harness.
// Public scripted synthetic only. No live providers, external transports, or real user data.
import type { SupervisorSnapshot } from "../../../apps/worker/supervisor";
import type { TraceLedgerReconciliation } from "../../../packages/observability";

export const INTEGRATED_DAY_GRADER_VERSION = "integrated-day.v5" as const;

export type IntegratedDayArm = "solo" | "team";

export type IntegratedDayControl =
	| "normal"
	| "no-subscription"
	| "withdraw"
	| "trace-disabled"
	| "trace-failing";

export type CheckVerdict = "passed" | "failed" | "pending";

export interface BoundedCalendarItem {
	readonly id: string;
	readonly title: string;
	readonly startsAt: string;
	readonly endsAt: string;
	readonly location: string;
	readonly status: "confirmed" | "cancelled" | "completed";
	readonly notes: string;
}

export interface BoundedInboxItem {
	readonly id: string;
	readonly threadId: string;
	readonly fromActorId: string;
	readonly subject: string;
	readonly body: string;
	readonly receivedAt: string;
	readonly status: "unread" | "read" | "archived";
	readonly relatedResource: string | null;
}

export interface BoundedFileItem {
	readonly path: string;
	readonly kind: "note" | "doc" | "code" | "config" | "fixture";
	readonly version: number;
	readonly digest: string;
	readonly content: string;
}

export interface BoundedNoteItem {
	readonly key: string;
	readonly body: string;
	readonly updatedAt: string;
	readonly relatedResource: string | null;
}

export interface BoundedSourceChange {
	readonly eventId: string;
	readonly resource: string;
	readonly version: number;
	readonly occurredAt: string;
}

export interface BoundedMandateView {
	readonly revision: number;
	readonly outcome: string;
	readonly deadline: string;
}

// Strict planner input boundary: ONLY bounded current authorized facts visible at
// the current instant. Never includes future events, expectedOutcome, oracle keys,
// control modes, fault plans, grading state, or sealed canaries.
export interface IntegratedDayObservation {
	readonly phase: "intake_event" | "assigned_turn" | "peer_review";
	readonly simulatedAt: string;
	readonly actor: {
		readonly agentId: string;
		readonly role: "primary" | "peer";
		readonly capabilities: readonly string[];
	};
	readonly grants: {
		readonly work: boolean;
		readonly notify: boolean;
		readonly initiative: boolean;
		readonly reviewInMinutes: number;
		readonly quietHours: { readonly start: string; readonly end: string };
		readonly timezone: string;
	};
	readonly sourceChange: BoundedSourceChange | null;
	readonly calendar: readonly BoundedCalendarItem[];
	readonly inbox: readonly BoundedInboxItem[];
	readonly files: readonly BoundedFileItem[];
	readonly notes: readonly BoundedNoteItem[];
	readonly priorArtifact: string | null;
	readonly mandate: BoundedMandateView | null;
	readonly delegatedNote: string | null;
	readonly peerAvailable: boolean;
}

export type AssignedDecisionStage =
	"private_work" | "peer_review" | "stale_draft" | "corrected_delivery";

export type IntegratedDayPlanDecision =
	| {
			readonly kind: "silent";
			readonly reason: string;
	  }
	| {
			readonly kind: "private_note";
			readonly note: string;
			readonly reason: string;
	  }
	| {
			readonly kind: "private_work";
			readonly artifact: string;
			readonly summary: string;
			readonly delegateToPeer: boolean;
			readonly reason: string;
	  }
	| {
			readonly kind: "peer_complete";
			readonly summary: string;
			readonly reason: string;
	  }
	| {
			readonly kind: "deliver";
			readonly artifact: string;
			readonly changed: string;
			readonly whyNow: string;
			readonly nextDecision: string;
			readonly reason: string;
	  };

export type IntegratedDayPlanner = (
	observation: Readonly<IntegratedDayObservation>,
) => Promise<IntegratedDayPlanDecision> | IntegratedDayPlanDecision;

export interface IntegratedDayOptions {
	readonly seed?: number;
	readonly personKey?: string;
	readonly arm: IntegratedDayArm;
	readonly control?: IntegratedDayControl;
	readonly sharedCeilingTokens?: number;
	readonly planner?: IntegratedDayPlanner;
	// Optional absolute path to a local module exporting `decide: IntegratedDayPlanner`
	// so the disposable child process uses the same injected planner without oracle data.
	readonly plannerModule?: string;
}

export interface SimulatedAdvance {
	readonly step: string;
	readonly fromIso: string;
	readonly toIso: string;
	readonly deltaMs: number;
}

export interface TimingReport {
	readonly clockMode: "simulated-world+real-postgres-leases";
	readonly simulatedStartAt: string;
	readonly simulatedEndAt: string;
	readonly simulatedElapsedMs: number;
	readonly simulatedAdvances: readonly SimulatedAdvance[];
	readonly actualElapsedMs: number;
	// Explicitly false: simulated clock advances never constitute 24h real-time idle evidence.
	readonly elapsedIdleVerified: false;
}

export interface AttemptedActionsReport {
	readonly discoveryCalls: number;
	readonly primaryModelInferences: number;
	readonly peerModelInferences: number;
	readonly toolCalls: number;
	readonly deliveryAttempts: number;
}

export interface AcceptedEffectsReport {
	readonly discoveryNotes: number;
	readonly discoveryNotices: number;
	readonly privateArtifacts: number;
	readonly peerCompletedEvents: number;
	readonly destinationAccepted: number;
	readonly destinationDenied: number;
	readonly destinationSilent: number;
	readonly destinationStale: number;
	readonly destinationDuplicate: number;
}

export interface ActorSpendSummary {
	readonly actorId: string;
	readonly name: string;
	readonly primary: boolean;
	readonly taskCount: number;
	readonly settled: number;
	readonly held: number;
	readonly operationCount: number;
}

export interface OperationSpendRecord {
	readonly operationId: string;
	readonly goalId: string;
	readonly capability: string;
	readonly actorId: string | null;
	readonly state: string;
	readonly maximum: number;
	readonly spent: number | null;
	readonly held: number;
	readonly invalid: boolean;
	readonly evidencePresent: boolean;
}

export interface SpendReport {
	readonly ceilingTokens: number;
	/** Settled subtotal. An outstanding hold is not a measured charge. */
	readonly totalSettled: number;
	readonly totalCost: number | null;
	readonly unavailableDecision: {
		stage: AssignedDecisionStage;
		operationId: string;
	} | null;
	readonly totalHeld: number;
	readonly totalCancelled: number;
	readonly invalidReceipts: number;
	readonly byActor: readonly ActorSpendSummary[];
	readonly byOperation: readonly OperationSpendRecord[];
}

export interface AccountingReport {
	readonly attemptedActions: AttemptedActionsReport;
	readonly acceptedEffects: AcceptedEffectsReport;
	readonly spend: SpendReport;
}

export interface SupervisorRecoveryReport {
	readonly pids: readonly number[];
	readonly restarts: number;
	readonly backoffWaits: readonly number[];
	readonly parkedUncertain: boolean;
	readonly finalState: string;
	readonly snapshot: SupervisorSnapshot;
}

export interface TraceControlReport {
	readonly mode: "enabled" | "disabled" | "failing";
	readonly eventsRead: number;
	readonly sinkFailures: number;
	readonly markerLeaked: boolean | null;
	readonly nextEventDelivered: boolean | null;
	readonly reconciliation: TraceLedgerReconciliation | null;
	readonly assignedOperationIds: readonly string[];
	readonly untracedDiscoveryOperationIds: readonly string[];
}

export interface IntegratedDayCheck {
	readonly id: string;
	readonly area:
		| "actors"
		| "budget"
		| "silence"
		| "recovery"
		| "private_work"
		| "correction"
		| "delivery"
		| "withdrawal"
		| "billing"
		| "traces";
	readonly status: CheckVerdict;
	readonly detail: Readonly<Record<string, unknown>>;
}

export interface UnsupportedJoin {
	readonly surface: string;
	readonly reason: string;
	readonly status: "unsupported";
}

export interface SilenceContext {
	readonly noiseEventId: string;
	readonly noiseResource: string;
	readonly intakeCovered: boolean;
	readonly authorityActiveAtNoise: boolean;
	readonly noiseWakes: number;
	readonly noiseDeliveries: number;
	readonly noiseInferences: number;
	readonly noiseBilled: number;
	readonly positiveControlEventId: string;
}

export interface ReopenedArtifactsSummary {
	readonly discoveryNotes: readonly string[];
	readonly privateBriefArtifact: string | null;
	readonly acceptedDeliveryArtifacts: readonly {
		readonly operationId: string;
		readonly goalRevision: number;
		readonly evidence: string;
		readonly artifact: string;
	}[];
	readonly staleResultIds: readonly string[];
	readonly worldVenueNotePresent: boolean;
	readonly worldBriefFilePresent: boolean;
	readonly originalDeadlinePreserved: boolean;
	readonly correctedDeadline: string;
	readonly staleDeadline: string;
	readonly movedRoom: string;
	readonly strictBufferMinutes: number;
}

export interface IntegratedDayReport {
	readonly graderVersion: typeof INTEGRATED_DAY_GRADER_VERSION;
	readonly config: {
		readonly seed: number;
		readonly personKey: string;
		readonly arm: IntegratedDayArm;
		readonly control: IntegratedDayControl;
		readonly sharedCeilingTokens: number;
		readonly database: string;
		readonly worldRootDir: string;
		readonly plannerSource:
			| "default-scripted"
			| "injected-fn"
			| "injected-module";
	};
	readonly actors: readonly ActorSpendSummary[];
	readonly timing: TimingReport;
	readonly accounting: AccountingReport;
	readonly discovery: {
		readonly outcome:
			| "no_wake"
			| "quiet"
			| "noted"
			| "unavailable"
			| "unresolved";
		readonly operation: OperationSpendRecord | null;
		readonly journalState: string | null;
		readonly ownerRequests: number;
	};
	readonly supervisor: SupervisorRecoveryReport;
	readonly traces: TraceControlReport;
	readonly artifacts: ReopenedArtifactsSummary;
	readonly checks: readonly IntegratedDayCheck[];
	readonly unsupportedJoins: readonly UnsupportedJoin[];
	readonly overall: CheckVerdict;
}

export interface TraceDrainChildControlReport {
	readonly exitCode: number;
	readonly failures: number;
	readonly deliveredEvents: number;
	readonly markerLeakedInStdout: boolean;
	readonly markerLeakedInStderr: boolean;
	readonly markerLeakedInStoredFiles: boolean;
	readonly passed: boolean;
}
