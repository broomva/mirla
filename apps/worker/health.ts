// Local, bounded operational health observation extending apps/worker/supervisor.
// Pull-only: no paid heartbeat, no outbound alerts, no background schedules,
// no model spend, and no bypass of expired authority.
//
// Parent wiring hooks (parent owns edits to existing files and shared docs):
// 1. Supervisor event feed (apps/worker/supervisor.ts):
//      Pass `health.onSupervisorEvent` to `createSupervisor({ ..., onEvent })`,
//      or compose with an existing handler via `composeSupervisorEvents(health.onSupervisorEvent, onEvent)`.
// 2. Child process freshness (apps/worker/supervisor-process.ts):
//      Call `health.recordProcessSignal(mandateId, { pid, alive, lastSeenAt, phase })`
//      on child spawn, RPC reply, and exit/close.
// 3. Read-only DB probe (apps/worker/health-postgres.ts):
//      Pass `() => probePostgresHealth(...)` as `input.probe` to `health.observe(...)`.
//      Queries run inside a PostgreSQL READ ONLY transaction and withhold
//      protected details whenever authority is expired, paused, or revoked.
// 4. Short vs elapsed idle verification:
//      Use `health.measureShortIdle(...)` for bounded local short runs and
//      `health.evaluateElapsedIdle(...)` only for independent multi-clock elapsed runs.
//      Missing elapsed proof remains `"pending"`.
import { ExecutionDenied } from "../../packages/identity";
import type {
	MandateSnapshot,
	ShortIdleMeasurement,
	SupervisorEvent,
	SupervisorSnapshot,
} from "./supervisor";

export type OperationalHealthScope = "solo" | "team";

export type HealthCondition =
	| "lost_worker"
	| "disconnected_source"
	| "expired_authority"
	| "overdue_approval"
	| "uncertain_operation"
	| "depleted_budget";

export type EvidenceState = "present" | "stale" | "missing";
export type FreshnessState = "fresh" | "stale" | "missing";

export type DependencyKind =
	"database" | "provider" | "source" | "broker" | "runtime" | "teammate";

export type DependencyStatus =
	"ok" | "degraded" | "unavailable" | "stale" | "missing";

export type OverallHealthStatus =
	"healthy_idle" | "healthy_active" | "degraded" | "unhealthy" | "incomplete";

export type RecoveryActionCode =
	| "bounded_respawn_after_lease_reconcile"
	| "park_and_require_operator_inspection"
	| "pause_source_reads_and_reverify_grant"
	| "halt_work_and_request_fresh_grant"
	| "hold_blocked_work_until_explicit_decision"
	| "reconcile_receipt_before_retry"
	| "pause_autonomous_spend_and_allow_inspection";

export interface SafeRecoveryAction {
	readonly code: RecoveryActionCode;
	readonly safeAutomatic: boolean;
	readonly requiresOperator: boolean;
	readonly maySpendTokens: false;
	readonly maySendUnsolicitedNotice: false;
	readonly mayBypassAuthority: false;
	readonly summary: string;
	readonly preconditions: readonly string[];
}

export interface ProcessSignalInput {
	readonly pid: number | null;
	readonly alive: boolean;
	readonly lastSeenAt: number | null;
	readonly phase?:
		| "startup"
		| "idle"
		| "receive"
		| "dispatch"
		| "next"
		| "exit";
	readonly exitCode?: number | null;
	readonly exitSignal?: string | number | null;
}

export interface ProcessFreshnessObservation {
	readonly mandateId: string;
	readonly state: MandateSnapshot["state"];
	readonly pid: number | null;
	readonly alive: boolean | null;
	readonly lastSeenAt: number | null;
	readonly ageMs: number | null;
	readonly freshness: FreshnessState;
	readonly restarts: number;
	readonly maxRestarts: number;
	readonly boundedRestartsRespected: boolean;
	readonly cleanupPending: boolean;
	readonly lastStatus: string | null;
}

export interface SourceHealthInput {
	readonly sourceId: string;
	readonly mandateId?: string;
	readonly agentId?: string;
	readonly connected: boolean | null;
	readonly grantActive: boolean | null;
	readonly subscriptionActive: boolean;
	readonly lastCheckedAt: number | null;
	readonly lastChangeAt?: number | null;
	readonly unclaimedBatches?: number;
	readonly gapCount?: number;
	readonly detail?: string;
}

export interface SourceFreshnessObservation {
	readonly sourceId: string;
	readonly mandateId?: string;
	readonly agentId?: string;
	readonly connected: boolean | null;
	readonly grantActive: boolean | null;
	readonly subscriptionActive: boolean;
	readonly lastCheckedAt: number | null;
	readonly ageMs: number | null;
	readonly freshness: FreshnessState;
	readonly gapCount: number;
	readonly detail?: string;
}

export interface DependencyHealthInput {
	readonly name: string;
	readonly kind: DependencyKind;
	readonly status: DependencyStatus;
	readonly observedAt: number | null;
	readonly detail?: string;
}

export interface DependencyObservation {
	readonly name: string;
	readonly kind: DependencyKind;
	readonly status: DependencyStatus;
	readonly observedAt: number | null;
	readonly ageMs: number | null;
	readonly freshness: FreshnessState;
	readonly detail?: string;
}

export interface AuthorityHealthInput {
	readonly entityKey: string;
	readonly mandateId?: string;
	readonly goalId?: string;
	readonly agentId?: string;
	readonly valid: boolean | null;
	readonly observedAt: number | null;
	readonly expiresAt?: number | null;
	readonly reason?: string;
	readonly protectedDetailsWithheld?: boolean;
}

export interface ApprovalHealthInput {
	readonly entityKey: string;
	readonly mandateId?: string;
	readonly goalId?: string;
	readonly agentId?: string;
	readonly requestedAt: number | null;
	readonly expiresAt?: number | null;
	readonly pending: boolean;
	readonly detail?: string;
}

export interface UncertainOperationInput {
	readonly operationId: string;
	readonly mandateId?: string;
	readonly goalId?: string;
	readonly agentId?: string;
	readonly state: "pending" | "started" | "invalid";
	readonly resource?: string;
	readonly held?: number;
	readonly observedAt: number | null;
	readonly detail?: string;
}

export interface BudgetHealthInput {
	readonly entityKey: string;
	readonly ownerKind: "person" | "workspace" | "agent";
	readonly resource: string;
	readonly ceiling: number;
	readonly reserved: number;
	readonly spent: number;
	readonly available: number;
	readonly invalidUsage?: boolean;
	readonly observedAt: number | null;
	readonly agentId?: string;
	readonly goalId?: string;
}

export interface BlockedWorkObservation {
	readonly entityKey: string;
	readonly mandateId?: string;
	readonly goalId?: string;
	readonly agentId?: string;
	readonly condition: HealthCondition;
	readonly sinceAt: number | null;
	readonly ageMs: number | null;
	readonly evidenceState: EvidenceState;
	readonly detail: string;
}

export interface HealthProbeData {
	readonly observedAt?: number;
	readonly sources?: readonly SourceHealthInput[] | null;
	readonly dependencies?: readonly DependencyHealthInput[] | null;
	readonly authorities?: readonly AuthorityHealthInput[] | null;
	readonly approvals?: readonly ApprovalHealthInput[] | null;
	readonly uncertainOperations?: readonly UncertainOperationInput[] | null;
	readonly budgets?: readonly BudgetHealthInput[] | null;
	readonly idleModelSpend?: number | null;
	readonly unsolicitedNotices?: number | null;
	readonly protectedDetailsWithheld?: boolean;
	readonly requiredEvidencePresent?: {
		readonly process?: boolean;
		readonly sources?: boolean;
		readonly dependencies?: boolean;
		readonly authority?: boolean;
		readonly approvals?: boolean;
		readonly uncertainOperations?: boolean;
		readonly budgets?: boolean;
	};
}

export interface OperationalHealthInput {
	readonly scopeId: string;
	readonly supervisor: SupervisorSnapshot | (() => SupervisorSnapshot) | null;
	readonly probe?:
		| HealthProbeData
		| (() => Promise<HealthProbeData> | HealthProbeData)
		| null;
	readonly shortIdle?: ShortHealthIdleReceipt | null;
	readonly elapsedIdle?: ElapsedHealthIdleReceipt | null;
}

export interface HealthFinding {
	readonly dedupeKey: string;
	readonly scope: OperationalHealthScope;
	readonly scopeId: string;
	readonly condition: HealthCondition;
	readonly severity: "warning" | "critical";
	readonly entityKey: string;
	readonly mandateId?: string;
	readonly goalId?: string;
	readonly agentId?: string;
	readonly evidenceState: EvidenceState;
	readonly firstObservedAt: number;
	readonly lastObservedAt: number;
	readonly observations: number;
	readonly ageMs: number | null;
	readonly detail: string;
	readonly recovery: SafeRecoveryAction;
}

export interface HealthStatusTransition {
	readonly dedupeKey: string;
	readonly scope: OperationalHealthScope;
	readonly condition: HealthCondition;
	readonly entityKey: string;
	readonly transition: "opened" | "updated" | "resolved";
	readonly at: number;
	readonly severity: "warning" | "critical";
	readonly recoveryCode: RecoveryActionCode;
}

export interface EvidenceGap {
	readonly surface:
		| "supervisor"
		| "process"
		| "source"
		| "dependency"
		| "authority"
		| "approval"
		| "uncertain_operation"
		| "budget"
		| "short_idle"
		| "elapsed_idle";
	readonly entityKey: string;
	readonly state: "stale" | "missing";
	readonly ageMs: number | null;
	readonly reason: string;
}

export interface ShortHealthIdleReceipt {
	readonly horizon: "short";
	readonly scope: OperationalHealthScope;
	readonly status: "passed" | "failed" | "pending";
	readonly observedAt: number;
	readonly durationMs: number;
	readonly supervisorIdle: ShortIdleMeasurement | null;
	readonly modelSpendDelta: number;
	readonly unsolicitedNoticesDelta: number;
	readonly restartsDelta: number;
	readonly dbWritesDelta: number | null;
	readonly evidenceState: EvidenceState;
	readonly missingProofs: readonly string[];
	readonly failureReasons: readonly string[];
}

export interface ElapsedHealthSample {
	readonly wall: number;
	readonly mono: number;
	readonly database: number;
	readonly processId: string;
	readonly serverId: string;
	readonly eligible: boolean;
	readonly modelCalls: number;
	readonly modelSpend: number;
	readonly effects: number;
	readonly unsolicitedNotices: number;
	readonly holds: number;
	readonly unexpectedRestarts: number;
}

export interface ElapsedHealthIdleReceipt {
	readonly horizon: "elapsed";
	readonly scope: OperationalHealthScope;
	readonly status: "passed" | "failed" | "pending";
	readonly targetDurationMs: number;
	readonly elapsedMs: number;
	readonly sampleCount: number;
	readonly beforeControl: boolean;
	readonly afterControl: boolean;
	readonly activityDetected: boolean;
	readonly gapDetected: boolean;
	readonly maximumGapMs: number;
	readonly evidenceState: EvidenceState;
	readonly missingProofs: readonly string[];
	readonly failureReasons: readonly string[];
}

export interface OperationalHealthSnapshot {
	readonly scope: OperationalHealthScope;
	readonly scopeId: string;
	readonly observedAt: number;
	readonly overallStatus: OverallHealthStatus;
	readonly evidenceState: EvidenceState;
	readonly supervisorStatus: SupervisorSnapshot["status"] | "missing";
	readonly processes: readonly ProcessFreshnessObservation[];
	readonly sources: readonly SourceFreshnessObservation[];
	readonly dependencies: readonly DependencyObservation[];
	readonly blockedWork: readonly BlockedWorkObservation[];
	readonly activeFindings: readonly HealthFinding[];
	readonly recentTransitions: readonly HealthStatusTransition[];
	readonly evidenceGaps: readonly EvidenceGap[];
	readonly pendingProofs: readonly string[];
	readonly invariants: {
		readonly zeroIdleModelSpend: boolean | null;
		readonly noUnsolicitedNotices: boolean | null;
		readonly boundedRestartsRespected: boolean;
		readonly deduplicatedLocalStatus: true;
		readonly expiredAccessBlocked: boolean;
		readonly noPaidHeartbeatOrSchedule: true;
	};
	readonly shortIdle: ShortHealthIdleReceipt;
	readonly elapsedIdle: ElapsedHealthIdleReceipt;
}

export interface OperationalHealthOptions {
	readonly scope: OperationalHealthScope;
	readonly clock?: () => Date;
	readonly maxRestarts?: number;
	readonly maxFindings?: number;
	readonly maxTransitions?: number;
	readonly maxEvents?: number;
	readonly maxProbeMs?: number;
	readonly processFreshnessMs?: number;
	readonly sourceFreshnessMs?: number;
	readonly dependencyFreshnessMs?: number;
	readonly approvalOverdueMs?: number;
	readonly uncertainAgeMs?: number;
	readonly minBudgetAvailable?: number;
	readonly elapsedTargetMs?: number;
	readonly maxElapsedSampleGapMs?: number;
	readonly maxElapsedClockSkewMs?: number;
}

export interface ShortIdleHealthInput {
	readonly durationMs: number;
	readonly supervisor: {
		snapshot(): SupervisorSnapshot;
		measureIdle(durationMs: number): Promise<ShortIdleMeasurement>;
	};
	readonly readCounters: () =>
		| Promise<{
				readonly modelSpend: number;
				readonly unsolicitedNotices: number;
				readonly dbWrites?: number | null;
		  }>
		| {
				readonly modelSpend: number;
				readonly unsolicitedNotices: number;
				readonly dbWrites?: number | null;
		  };
}

export interface ElapsedIdleHealthInput {
	readonly samples: readonly ElapsedHealthSample[];
	readonly beforeControl: boolean;
	readonly afterControl: boolean;
	readonly targetDurationMs?: number;
}

export interface SafeRecoveryPlanItem {
	readonly dedupeKey: string;
	readonly condition: HealthCondition;
	readonly entityKey: string;
	readonly mandateId?: string;
	readonly recovery: SafeRecoveryAction;
}

export interface GuardedRecoveryInput {
	readonly finding: HealthFinding;
	readonly snapshot: OperationalHealthSnapshot;
	readonly verifyAuthority: () => Promise<boolean> | boolean;
	readonly reconcileReceipt?: () =>
		| Promise<"settled" | "cancelled" | "pending">
		| "settled"
		| "cancelled"
		| "pending";
	readonly executeLocalRecovery: () => Promise<void> | void;
}

export type GuardedRecoveryResult =
	| {
			readonly status: "executed";
			readonly code: RecoveryActionCode;
			readonly dedupeKey: string;
	  }
	| {
			readonly status: "refused";
			readonly code: RecoveryActionCode;
			readonly dedupeKey: string;
			readonly reason:
				| "expired_authority"
				| "requires_operator"
				| "restarts_exhausted"
				| "receipt_still_pending"
				| "missing_evidence";
	  };

export const HEALTH_WIRING_GUIDE = {
	supervisorEventHook:
		"Pass health.onSupervisorEvent (or composeSupervisorEvents) to createSupervisor({ onEvent }).",
	processSignalHook:
		"Call health.recordProcessSignal(mandateId, signal) from apps/worker/supervisor-process.ts on spawn, RPC reply, and exit.",
	postgresProbeHook:
		"Pass () => probePostgresHealth(...) from apps/worker/health-postgres.ts as input.probe to health.observe(...).",
	idleSeparation:
		"Run health.measureShortIdle(...) for bounded local short runs; leave elapsedIdle pending until an independent multi-clock elapsed run supplies samples.",
	forbidden:
		"Never attach timers, paid heartbeats, outbound alerts, schedules, or authority-bypassing readers to operational health.",
} as const;

export const DEFAULT_ELAPSED_DAY_MS = 86_400_000;

function boundedInt(name: string, value: number, min: number, max: number) {
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw RangeError(`${name} must be an integer between ${min} and ${max}`);
	}
	return value;
}

function sanitizeDetail(text: string | undefined, fallback: string) {
	if (!text) return fallback;
	const compact = text.replace(/\s+/g, " ").trim();
	if (!compact) return fallback;
	return compact.length > 160 ? `${compact.slice(0, 157)}...` : compact;
}

export function recoveryFor(
	condition: HealthCondition,
	context?: { restartsExhausted?: boolean },
): SafeRecoveryAction {
	switch (condition) {
		case "lost_worker":
			if (context?.restartsExhausted) {
				return {
					code: "park_and_require_operator_inspection",
					safeAutomatic: false,
					requiresOperator: true,
					maySpendTokens: false,
					maySendUnsolicitedNotice: false,
					mayBypassAuthority: false,
					summary:
						"Stop restarting after hitting the bounded restart ceiling; preserve checkpoints and require operator inspection.",
					preconditions: [
						"Confirm previous child process exited and cleanup completed",
						"Inspect root cause before resetting restart budget",
						"Reconcile any pending billing or effect receipts before resuming",
					],
				};
			}
			return {
				code: "bounded_respawn_after_lease_reconcile",
				safeAutomatic: true,
				requiresOperator: false,
				maySpendTokens: false,
				maySendUnsolicitedNotice: false,
				mayBypassAuthority: false,
				summary:
					"Wait for backoff and active lease expiry, reconcile pending receipts, then respawn a fresh worker within maxRestarts.",
				preconditions: [
					"Restart count strictly below maxRestarts",
					"Active lease expired or fenced",
					"Current authority still valid against host and DB clocks",
				],
			};
		case "disconnected_source":
			return {
				code: "pause_source_reads_and_reverify_grant",
				safeAutomatic: false,
				requiresOperator: true,
				maySpendTokens: false,
				maySendUnsolicitedNotice: false,
				mayBypassAuthority: false,
				summary:
					"Pause reads on the disconnected source without leaking credentials; keep unrelated sources operable and reverify grant before replaying missing versions.",
				preconditions: [
					"Zero reads using the disconnected or revoked source grant",
					"Re-establish source connection with fresh verified grant",
					"Replay missing versions through signed intake",
				],
			};
		case "expired_authority":
			return {
				code: "halt_work_and_request_fresh_grant",
				safeAutomatic: false,
				requiresOperator: true,
				maySpendTokens: false,
				maySendUnsolicitedNotice: false,
				mayBypassAuthority: false,
				summary:
					"Keep work parked in stale_authority, fence stale leases, withhold protected details, and require fresh explicit owner authorization.",
				preconditions: [
					"Never bypass or auto-renew expired authority",
					"Obtain fresh authenticated session or active link and new grant revision",
					"Re-admit execution against both host and database clocks",
				],
			};
		case "overdue_approval":
			return {
				code: "hold_blocked_work_until_explicit_decision",
				safeAutomatic: false,
				requiresOperator: true,
				maySpendTokens: false,
				maySendUnsolicitedNotice: false,
				mayBypassAuthority: false,
				summary:
					"Keep blocked work waiting without auto-approving, spending idle tokens, or sending unsolicited reminder notices until an explicit decision is recorded.",
				preconditions: [
					"Silence grants nothing; never auto-approve",
					"Do not emit unsolicited reminder notices",
					"Resume only after explicit owner decision or cancellation",
				],
			};
		case "uncertain_operation":
			return {
				code: "reconcile_receipt_before_retry",
				safeAutomatic: false,
				requiresOperator: true,
				maySpendTokens: false,
				maySendUnsolicitedNotice: false,
				mayBypassAuthority: false,
				summary:
					"Preserve reservation/hold, block blind retry, and consult an independent destination or billing receipt before settling or retrying.",
				preconditions: [
					"Never infer success from a message or lease timeout",
					"Consult independent receipt for the original operation key",
					"Settle or cancel hold before releasing blocked work",
				],
			};
		case "depleted_budget":
			return {
				code: "pause_autonomous_spend_and_allow_inspection",
				safeAutomatic: false,
				requiresOperator: true,
				maySpendTokens: false,
				maySendUnsolicitedNotice: false,
				mayBypassAuthority: false,
				summary:
					"Pause autonomous spend immediately while keeping local inspection, cancellation, and revocation operable without model tokens.",
				preconditions: [
					"Zero autonomous model or tool spend while budget is depleted",
					"Preserve checkpoints and keep cancellation/revocation working",
					"Resume only after owner raises ceiling or clears invalid usage without a notice burst",
				],
			};
	}
}

export function composeSupervisorEvents(
	...handlers: readonly (((event: SupervisorEvent) => void) | undefined)[]
): (event: SupervisorEvent) => void {
	const active = handlers.filter(
		(handler): handler is (event: SupervisorEvent) => void =>
			typeof handler === "function",
	);
	return (event) => {
		for (const handler of active) {
			try {
				handler(event);
			} catch {
				// Health/diagnostic observers must never disrupt supervisor execution.
			}
		}
	};
}

function pendingShortIdle(
	scope: OperationalHealthScope,
	observedAt: number,
	reason = "short_idle_not_measured",
): ShortHealthIdleReceipt {
	return {
		horizon: "short",
		scope,
		status: "pending",
		observedAt,
		durationMs: 0,
		supervisorIdle: null,
		modelSpendDelta: 0,
		unsolicitedNoticesDelta: 0,
		restartsDelta: 0,
		dbWritesDelta: null,
		evidenceState: "missing",
		missingProofs: [reason],
		failureReasons: [],
	};
}

function pendingElapsedIdle(
	scope: OperationalHealthScope,
	targetDurationMs: number,
	reason = "elapsed_24h_observation_not_executed",
): ElapsedHealthIdleReceipt {
	return {
		horizon: "elapsed",
		scope,
		status: "pending",
		targetDurationMs,
		elapsedMs: 0,
		sampleCount: 0,
		beforeControl: false,
		afterControl: false,
		activityDetected: false,
		gapDetected: true,
		maximumGapMs: 0,
		evidenceState: "missing",
		missingProofs: [reason],
		failureReasons: [],
	};
}

async function withBound<T>(
	run: () => Promise<T> | T,
	maxProbeMs: number,
): Promise<{ ok: true; value: T } | { ok: false; reason: string }> {
	let timer: ReturnType<typeof setTimeout> | null = null;
	try {
		const timeout = new Promise<never>((_, reject) => {
			timer = setTimeout(
				() => reject(Error(`Health probe timed out after ${maxProbeMs}ms`)),
				maxProbeMs,
			);
		});
		const value = await Promise.race([Promise.resolve().then(run), timeout]);
		return { ok: true, value };
	} catch (error) {
		return {
			ok: false,
			reason: sanitizeDetail(
				error instanceof Error ? error.message : String(error),
				"probe_failed",
			),
		};
	} finally {
		if (timer !== null) clearTimeout(timer);
	}
}

interface InternalFinding {
	dedupeKey: string;
	scope: OperationalHealthScope;
	scopeId: string;
	condition: HealthCondition;
	severity: "warning" | "critical";
	entityKey: string;
	mandateId?: string;
	goalId?: string;
	agentId?: string;
	evidenceState: EvidenceState;
	firstObservedAt: number;
	lastObservedAt: number;
	observations: number;
	ageMs: number | null;
	detail: string;
	recovery: SafeRecoveryAction;
}

interface CandidateFinding {
	condition: HealthCondition;
	severity: "warning" | "critical";
	entityKey: string;
	mandateId?: string;
	goalId?: string;
	agentId?: string;
	evidenceState: EvidenceState;
	ageMs: number | null;
	detail: string;
	recovery: SafeRecoveryAction;
}

export function createOperationalHealthObserver(
	options: OperationalHealthOptions,
) {
	const scope = options.scope;
	const clock = options.clock ?? (() => new Date());
	const maxRestarts = boundedInt(
		"maxRestarts",
		options.maxRestarts ?? 3,
		0,
		20,
	);
	const maxFindings = boundedInt(
		"maxFindings",
		options.maxFindings ?? 128,
		1,
		1024,
	);
	const maxTransitions = boundedInt(
		"maxTransitions",
		options.maxTransitions ?? 256,
		1,
		4096,
	);
	const maxEvents = boundedInt("maxEvents", options.maxEvents ?? 256, 1, 4096);
	const maxProbeMs = boundedInt(
		"maxProbeMs",
		options.maxProbeMs ?? 2_000,
		10,
		30_000,
	);
	const processFreshnessMs = boundedInt(
		"processFreshnessMs",
		options.processFreshnessMs ?? 30_000,
		50,
		86_400_000,
	);
	const sourceFreshnessMs = boundedInt(
		"sourceFreshnessMs",
		options.sourceFreshnessMs ?? 60_000,
		50,
		86_400_000,
	);
	const dependencyFreshnessMs = boundedInt(
		"dependencyFreshnessMs",
		options.dependencyFreshnessMs ?? 60_000,
		50,
		86_400_000,
	);
	const approvalOverdueMs = boundedInt(
		"approvalOverdueMs",
		options.approvalOverdueMs ?? 300_000,
		50,
		604_800_000,
	);
	const uncertainAgeMs = boundedInt(
		"uncertainAgeMs",
		options.uncertainAgeMs ?? 0,
		0,
		86_400_000,
	);
	const minBudgetAvailable = boundedInt(
		"minBudgetAvailable",
		options.minBudgetAvailable ?? 1,
		1,
		1_000_000,
	);
	const elapsedTargetMs = boundedInt(
		"elapsedTargetMs",
		options.elapsedTargetMs ?? DEFAULT_ELAPSED_DAY_MS,
		1_000,
		30 * DEFAULT_ELAPSED_DAY_MS,
	);
	const maxElapsedSampleGapMs = boundedInt(
		"maxElapsedSampleGapMs",
		options.maxElapsedSampleGapMs ?? 60_000,
		100,
		3_600_000,
	);
	const maxElapsedClockSkewMs = boundedInt(
		"maxElapsedClockSkewMs",
		options.maxElapsedClockSkewMs ?? 1_000,
		10,
		60_000,
	);

	const recentEvents: SupervisorEvent[] = [];
	const lastEventByMandate = new Map<string, SupervisorEvent>();
	const processSignals = new Map<string, ProcessSignalInput>();
	const activeFindings = new Map<string, InternalFinding>();
	const transitions: HealthStatusTransition[] = [];
	let dedupedObservations = 0;

	function pushTransition(entry: HealthStatusTransition) {
		transitions.push(entry);
		if (transitions.length > maxTransitions) {
			transitions.splice(0, transitions.length - maxTransitions);
		}
	}

	function onSupervisorEvent(event: SupervisorEvent) {
		recentEvents.push(event);
		if (recentEvents.length > maxEvents) {
			recentEvents.splice(0, recentEvents.length - maxEvents);
		}
		if (event.mandateId) {
			lastEventByMandate.set(event.mandateId, event);
			if (event.type === "backoff" && event.status === "child_lost") {
				const existing = processSignals.get(event.mandateId);
				processSignals.set(event.mandateId, {
					pid: existing?.pid ?? null,
					alive: false,
					lastSeenAt: event.at,
					phase: "exit",
				});
			} else if (
				event.type === "mandate_opened" ||
				event.type === "dispatch_done" ||
				event.type === "intake"
			) {
				const existing = processSignals.get(event.mandateId);
				processSignals.set(event.mandateId, {
					pid: existing?.pid ?? null,
					alive: true,
					lastSeenAt: event.at,
					phase:
						event.type === "mandate_opened"
							? "startup"
							: event.type === "intake"
								? "receive"
								: "idle",
				});
			}
		}
	}

	function recordProcessSignal(mandateId: string, signal: ProcessSignalInput) {
		if (!mandateId.trim()) throw Error("Invalid mandateId");
		processSignals.set(mandateId, { ...signal });
	}

	function classifyFreshness(
		timestamp: number | null,
		nowMs: number,
		boundMs: number,
	): { ageMs: number | null; freshness: FreshnessState } {
		if (timestamp === null || !Number.isFinite(timestamp)) {
			return { ageMs: null, freshness: "missing" };
		}
		const ageMs = Math.max(0, nowMs - timestamp);
		return {
			ageMs,
			freshness: ageMs > boundMs ? "stale" : "fresh",
		};
	}

	function evaluateElapsedIdle(
		input: ElapsedIdleHealthInput,
	): ElapsedHealthIdleReceipt {
		const target = boundedInt(
			"targetDurationMs",
			input.targetDurationMs ?? elapsedTargetMs,
			1_000,
			30 * DEFAULT_ELAPSED_DAY_MS,
		);
		const samples = input.samples;
		const missingProofs: string[] = [];
		const failureReasons: string[] = [];
		const first = samples[0];
		let gapDetected = !first || samples.length < 2;
		let activityDetected = false;
		let maximumGapMs = 0;
		let prior: ElapsedHealthSample | undefined;

		for (const sample of samples) {
			if (!sample || !first) {
				gapDetected = true;
				continue;
			}
			const counts: [string, number][] = [
				["modelCalls", sample.modelCalls],
				["modelSpend", sample.modelSpend],
				["effects", sample.effects],
				["unsolicitedNotices", sample.unsolicitedNotices],
				["holds", sample.holds],
				["unexpectedRestarts", sample.unexpectedRestarts],
			];
			for (const [label, count] of counts) {
				if (!Number.isSafeInteger(count) || count < 0) {
					gapDetected = true;
				} else if (count > 0) {
					activityDetected = true;
					const reason = `elapsed_idle_${label}_nonzero`;
					if (!failureReasons.includes(reason)) failureReasons.push(reason);
				}
			}
			if (
				sample.eligible !== true ||
				!sample.processId.trim() ||
				!sample.serverId.trim() ||
				sample.processId !== first.processId ||
				sample.serverId !== first.serverId
			) {
				gapDetected = true;
			}
			const clockDeltas: number[] = [];
			for (const key of ["wall", "mono", "database"] as const) {
				const value = sample[key];
				if (
					!Number.isFinite(value) ||
					value < 0 ||
					value > Number.MAX_SAFE_INTEGER
				) {
					gapDetected = true;
				}
				clockDeltas.push(value - first[key]);
				if (prior) {
					const step = value - prior[key];
					maximumGapMs = Math.max(maximumGapMs, step);
					if (!(step > 0 && step <= maxElapsedSampleGapMs)) {
						gapDetected = true;
					}
				}
			}
			if (
				Math.max(...clockDeltas) - Math.min(...clockDeltas) >
				maxElapsedClockSkewMs
			) {
				gapDetected = true;
			}
			prior = sample;
		}

		const elapsedMs =
			first && prior
				? Math.max(
						0,
						Math.min(
							prior.wall - first.wall,
							prior.mono - first.mono,
							prior.database - first.database,
						),
					)
				: 0;

		if (samples.length < 2) missingProofs.push("elapsed_samples_insufficient");
		if (elapsedMs < target) {
			missingProofs.push(
				`elapsed_duration_below_target:${elapsedMs}ms<${target}ms`,
			);
		}
		if (gapDetected) missingProofs.push("elapsed_clock_or_continuity_gap");
		if (!input.beforeControl)
			missingProofs.push("elapsed_before_control_missing");
		if (!input.afterControl)
			missingProofs.push("elapsed_after_control_missing");

		let status: ElapsedHealthIdleReceipt["status"];
		if (activityDetected) {
			status = "failed";
		} else if (
			input.beforeControl &&
			input.afterControl &&
			!gapDetected &&
			elapsedMs >= target
		) {
			status = "passed";
		} else {
			status = "pending";
		}

		const evidenceState: EvidenceState =
			samples.length === 0
				? "missing"
				: gapDetected || !input.beforeControl || !input.afterControl
					? "stale"
					: "present";

		return {
			horizon: "elapsed",
			scope,
			status,
			targetDurationMs: target,
			elapsedMs,
			sampleCount: samples.length,
			beforeControl: input.beforeControl,
			afterControl: input.afterControl,
			activityDetected,
			gapDetected,
			maximumGapMs,
			evidenceState,
			missingProofs,
			failureReasons,
		};
	}

	async function measureShortIdle(
		input: ShortIdleHealthInput,
	): Promise<ShortHealthIdleReceipt> {
		const durationMs = boundedInt("durationMs", input.durationMs, 50, 60_000);
		const beforeSnap = input.supervisor.snapshot();
		const beforeRestarts = Object.values(beforeSnap.mandates).reduce(
			(sum, m) => sum + m.restarts,
			0,
		);
		const beforeCounters = await input.readCounters();
		const supervisorIdle = await input.supervisor.measureIdle(durationMs);
		const afterSnap = input.supervisor.snapshot();
		const afterRestarts = Object.values(afterSnap.mandates).reduce(
			(sum, m) => sum + m.restarts,
			0,
		);
		const afterCounters = await input.readCounters();

		const modelSpendDelta =
			afterCounters.modelSpend - beforeCounters.modelSpend;
		const unsolicitedNoticesDelta =
			afterCounters.unsolicitedNotices - beforeCounters.unsolicitedNotices;
		const restartsDelta = afterRestarts - beforeRestarts;
		const dbWritesDelta =
			beforeCounters.dbWrites !== undefined &&
			beforeCounters.dbWrites !== null &&
			afterCounters.dbWrites !== undefined &&
			afterCounters.dbWrites !== null
				? afterCounters.dbWrites - beforeCounters.dbWrites
				: null;

		const failureReasons: string[] = [];
		const missingProofs: string[] = [];
		if (supervisorIdle.busyLoop) failureReasons.push("short_idle_busy_loop");
		if (supervisorIdle.cyclesDelta > 0)
			failureReasons.push("short_idle_cycles_nonzero");
		if (supervisorIdle.dispatchesDelta > 0)
			failureReasons.push("short_idle_dispatches_nonzero");
		if (modelSpendDelta > 0)
			failureReasons.push("short_idle_model_spend_nonzero");
		if (unsolicitedNoticesDelta > 0)
			failureReasons.push("short_idle_unsolicited_notices_nonzero");
		if (restartsDelta > 0) failureReasons.push("short_idle_restarts_nonzero");
		if (dbWritesDelta !== null && dbWritesDelta > 0)
			failureReasons.push("short_idle_db_writes_nonzero");
		if (modelSpendDelta < 0 || unsolicitedNoticesDelta < 0 || restartsDelta < 0)
			missingProofs.push("short_idle_counter_regression");

		const status: ShortHealthIdleReceipt["status"] =
			failureReasons.length > 0
				? "failed"
				: missingProofs.length > 0
					? "pending"
					: "passed";

		return {
			horizon: "short",
			scope,
			status,
			observedAt: clock().getTime(),
			durationMs,
			supervisorIdle,
			modelSpendDelta,
			unsolicitedNoticesDelta,
			restartsDelta,
			dbWritesDelta,
			evidenceState: missingProofs.length > 0 ? "missing" : "present",
			missingProofs,
			failureReasons,
		};
	}

	function conditionKey(
		scopeId: string,
		condition: HealthCondition,
		entityKey: string,
	) {
		return `${scope}:${scopeId}:${condition}:${entityKey}`;
	}

	async function observe(
		input: OperationalHealthInput,
	): Promise<OperationalHealthSnapshot> {
		if (!input.scopeId.trim()) throw Error("Invalid scopeId");
		const nowMs = clock().getTime();
		const evidenceGaps: EvidenceGap[] = [];
		const pendingProofs: string[] = [];
		const blockedWork: BlockedWorkObservation[] = [];
		const candidates: CandidateFinding[] = [];
		const missingConditions = new Set<HealthCondition>();

		let supervisorSnap: SupervisorSnapshot | null = null;
		if (input.supervisor === null) {
			evidenceGaps.push({
				surface: "supervisor",
				entityKey: input.scopeId,
				state: "missing",
				ageMs: null,
				reason: "Supervisor snapshot missing",
			});
			pendingProofs.push("supervisor_snapshot_missing");
			missingConditions.add("lost_worker");
		} else {
			const snapResult = await withBound(
				() =>
					typeof input.supervisor === "function"
						? input.supervisor()
						: (input.supervisor as SupervisorSnapshot),
				maxProbeMs,
			);
			if (snapResult.ok) {
				supervisorSnap = snapResult.value;
			} else {
				evidenceGaps.push({
					surface: "supervisor",
					entityKey: input.scopeId,
					state: "missing",
					ageMs: null,
					reason: snapResult.reason,
				});
				pendingProofs.push("supervisor_snapshot_failed");
				missingConditions.add("lost_worker");
			}
		}

		let probeData: HealthProbeData | null = null;
		if (input.probe === undefined || input.probe === null) {
			evidenceGaps.push({
				surface: "dependency",
				entityKey: input.scopeId,
				state: "missing",
				ageMs: null,
				reason: "Operational probe omitted",
			});
			pendingProofs.push("operational_probe_missing");
			for (const condition of [
				"disconnected_source",
				"expired_authority",
				"overdue_approval",
				"uncertain_operation",
				"depleted_budget",
			] as const) {
				missingConditions.add(condition);
			}
		} else {
			const probeResult = await withBound(
				() =>
					typeof input.probe === "function"
						? input.probe()
						: (input.probe as HealthProbeData),
				maxProbeMs,
			);
			if (probeResult.ok) {
				probeData = probeResult.value;
			} else {
				evidenceGaps.push({
					surface: "dependency",
					entityKey: input.scopeId,
					state: "missing",
					ageMs: null,
					reason: probeResult.reason,
				});
				pendingProofs.push(`operational_probe_failed:${probeResult.reason}`);
				for (const condition of [
					"disconnected_source",
					"expired_authority",
					"overdue_approval",
					"uncertain_operation",
					"depleted_budget",
				] as const) {
					missingConditions.add(condition);
				}
			}
		}

		// 1. Process freshness & lost_worker detection
		const processes: ProcessFreshnessObservation[] = [];
		let boundedRestartsRespected = true;
		if (supervisorSnap) {
			for (const mandate of Object.values(supervisorSnap.mandates)) {
				const signal = processSignals.get(mandate.id);
				const lastEvent = lastEventByMandate.get(mandate.id);
				const lastSeenAt = signal?.lastSeenAt ?? lastEvent?.at ?? null;
				const { ageMs, freshness } = classifyFreshness(
					lastSeenAt,
					nowMs,
					processFreshnessMs,
				);
				const restartsOk = mandate.restarts <= maxRestarts;
				if (!restartsOk) boundedRestartsRespected = false;

				const effectiveFreshness: FreshnessState =
					mandate.state === "idle" &&
					mandate.spawns === 0 &&
					lastSeenAt === null &&
					signal === undefined
						? "fresh"
						: freshness;

				processes.push({
					mandateId: mandate.id,
					state: mandate.state,
					pid: signal?.pid ?? null,
					alive: signal?.alive ?? null,
					lastSeenAt,
					ageMs,
					freshness: effectiveFreshness,
					restarts: mandate.restarts,
					maxRestarts,
					boundedRestartsRespected: restartsOk,
					cleanupPending: mandate.cleanupPending,
					lastStatus: mandate.lastStatus,
				});

				if (effectiveFreshness === "stale") {
					evidenceGaps.push({
						surface: "process",
						entityKey: mandate.id,
						state: "stale",
						ageMs,
						reason: `Process signal stale (${ageMs}ms > ${processFreshnessMs}ms)`,
					});
				} else if (
					effectiveFreshness === "missing" &&
					(mandate.state === "running" || mandate.spawns > 0)
				) {
					evidenceGaps.push({
						surface: "process",
						entityKey: mandate.id,
						state: "missing",
						ageMs: null,
						reason: "Active worker process signal missing",
					});
					pendingProofs.push(`process_signal_missing:${mandate.id}`);
				}

				const isChildLost =
					(mandate.state === "backoff" &&
						mandate.lastStatus === "child_lost") ||
					(mandate.state === "exhausted" &&
						(mandate.lastStatus === "exhausted" ||
							mandate.lastStatus === "child_lost" ||
							mandate.restarts >= maxRestarts)) ||
					(signal?.alive === false &&
						mandate.state !== "stopped" &&
						mandate.state !== "cancelled") ||
					mandate.cleanupPending ||
					(mandate.state === "running" && effectiveFreshness === "stale");

				if (isChildLost) {
					const exhausted =
						mandate.state === "exhausted" || mandate.restarts >= maxRestarts;
					const detail = exhausted
						? `Worker ${mandate.id} lost and reached restart ceiling (${mandate.restarts}/${maxRestarts})`
						: mandate.cleanupPending
							? `Worker ${mandate.id} cleanup still pending after interruption`
							: `Worker ${mandate.id} lost (${mandate.lastStatus ?? "unresponsive"})`;
					const evidenceState: EvidenceState =
						effectiveFreshness === "stale" ? "stale" : "present";
					candidates.push({
						condition: "lost_worker",
						severity: exhausted ? "critical" : "warning",
						entityKey: mandate.id,
						mandateId: mandate.id,
						evidenceState,
						ageMs,
						detail,
						recovery: recoveryFor("lost_worker", {
							restartsExhausted: exhausted,
						}),
					});
					blockedWork.push({
						entityKey: mandate.id,
						mandateId: mandate.id,
						condition: "lost_worker",
						sinceAt: lastSeenAt,
						ageMs,
						evidenceState,
						detail,
					});
				}

				if (mandate.state === "stale_authority") {
					const detail = `Mandate ${mandate.id} parked in stale_authority (${mandate.lastStatus ?? "denied"})`;
					candidates.push({
						condition: "expired_authority",
						severity: "critical",
						entityKey: mandate.id,
						mandateId: mandate.id,
						evidenceState: "present",
						ageMs,
						detail,
						recovery: recoveryFor("expired_authority"),
					});
					blockedWork.push({
						entityKey: mandate.id,
						mandateId: mandate.id,
						condition: "expired_authority",
						sinceAt: lastSeenAt,
						ageMs,
						evidenceState: "present",
						detail,
					});
				}

				if (mandate.state === "uncertain") {
					const detail = `Mandate ${mandate.id} parked with uncertain operation (${mandate.lastStatus ?? "uncertain"})`;
					candidates.push({
						condition: "uncertain_operation",
						severity: "critical",
						entityKey: mandate.id,
						mandateId: mandate.id,
						evidenceState: "present",
						ageMs,
						detail,
						recovery: recoveryFor("uncertain_operation"),
					});
					blockedWork.push({
						entityKey: mandate.id,
						mandateId: mandate.id,
						condition: "uncertain_operation",
						sinceAt: lastSeenAt,
						ageMs,
						evidenceState: "present",
						detail,
					});
				}
			}
		}

		// 2. Source freshness & disconnected_source detection
		const sources: SourceFreshnessObservation[] = [];
		if (probeData) {
			if (
				probeData.sources === null ||
				probeData.sources === undefined ||
				probeData.requiredEvidencePresent?.sources === false
			) {
				evidenceGaps.push({
					surface: "source",
					entityKey: input.scopeId,
					state: "missing",
					ageMs: null,
					reason: "Source freshness evidence missing",
				});
				pendingProofs.push("source_evidence_missing");
				missingConditions.add("disconnected_source");
			} else {
				for (const source of probeData.sources) {
					const { ageMs, freshness } = classifyFreshness(
						source.lastCheckedAt,
						nowMs,
						sourceFreshnessMs,
					);
					sources.push({
						sourceId: source.sourceId,
						mandateId: source.mandateId,
						agentId: source.agentId,
						connected: source.connected,
						grantActive: source.grantActive,
						subscriptionActive: source.subscriptionActive,
						lastCheckedAt: source.lastCheckedAt,
						ageMs,
						freshness,
						gapCount: source.gapCount ?? 0,
						detail: source.detail
							? sanitizeDetail(source.detail, "")
							: undefined,
					});

					if (source.connected === null || source.grantActive === null) {
						evidenceGaps.push({
							surface: "source",
							entityKey: source.sourceId,
							state: "missing",
							ageMs,
							reason: `Source ${source.sourceId} connectivity or grant state missing`,
						});
						pendingProofs.push(`source_state_missing:${source.sourceId}`);
						missingConditions.add("disconnected_source");
					} else if (
						source.connected === false ||
						source.grantActive === false
					) {
						const detail = sanitizeDetail(
							source.detail,
							source.grantActive === false
								? `Source ${source.sourceId} grant inactive or revoked`
								: `Source ${source.sourceId} disconnected`,
						);
						candidates.push({
							condition: "disconnected_source",
							severity: "critical",
							entityKey: source.sourceId,
							mandateId: source.mandateId,
							agentId: source.agentId,
							evidenceState: freshness === "stale" ? "stale" : "present",
							ageMs,
							detail,
							recovery: recoveryFor("disconnected_source"),
						});
						if (source.subscriptionActive) {
							blockedWork.push({
								entityKey: source.sourceId,
								mandateId: source.mandateId,
								agentId: source.agentId,
								condition: "disconnected_source",
								sinceAt: source.lastCheckedAt,
								ageMs,
								evidenceState: freshness === "stale" ? "stale" : "present",
								detail,
							});
						}
					} else if (freshness === "stale") {
						evidenceGaps.push({
							surface: "source",
							entityKey: source.sourceId,
							state: "stale",
							ageMs,
							reason: `Source ${source.sourceId} freshness stale (${ageMs}ms > ${sourceFreshnessMs}ms)`,
						});
						if (source.subscriptionActive && (source.gapCount ?? 0) > 0) {
							const detail = `Source ${source.sourceId} stale with ${source.gapCount} missing change gap(s)`;
							candidates.push({
								condition: "disconnected_source",
								severity: "warning",
								entityKey: source.sourceId,
								mandateId: source.mandateId,
								agentId: source.agentId,
								evidenceState: "stale",
								ageMs,
								detail,
								recovery: recoveryFor("disconnected_source"),
							});
						}
					} else if (freshness === "missing" && source.subscriptionActive) {
						evidenceGaps.push({
							surface: "source",
							entityKey: source.sourceId,
							state: "missing",
							ageMs: null,
							reason: `Source ${source.sourceId} last check timestamp missing`,
						});
						pendingProofs.push(`source_freshness_missing:${source.sourceId}`);
					}
				}
			}

			// 3. Dependency status
			if (
				probeData.dependencies === null ||
				probeData.dependencies === undefined ||
				probeData.requiredEvidencePresent?.dependencies === false
			) {
				evidenceGaps.push({
					surface: "dependency",
					entityKey: input.scopeId,
					state: "missing",
					ageMs: null,
					reason: "Dependency status evidence missing",
				});
				pendingProofs.push("dependency_evidence_missing");
			} else {
				for (const dep of probeData.dependencies) {
					const { ageMs, freshness } = classifyFreshness(
						dep.observedAt,
						nowMs,
						dependencyFreshnessMs,
					);
					const effectiveStatus: DependencyStatus =
						dep.status === "ok" && freshness === "stale"
							? "stale"
							: dep.status === "ok" && freshness === "missing"
								? "missing"
								: dep.status;
					if (effectiveStatus === "stale") {
						evidenceGaps.push({
							surface: "dependency",
							entityKey: dep.name,
							state: "stale",
							ageMs,
							reason: `Dependency ${dep.name} observation stale (${ageMs}ms > ${dependencyFreshnessMs}ms)`,
						});
					} else if (effectiveStatus === "missing") {
						evidenceGaps.push({
							surface: "dependency",
							entityKey: dep.name,
							state: "missing",
							ageMs: null,
							reason: `Dependency ${dep.name} status missing`,
						});
						pendingProofs.push(`dependency_missing:${dep.name}`);
					}
				}
			}

			// 4. Authority status & expired_authority detection
			if (
				probeData.authorities === null ||
				probeData.authorities === undefined ||
				probeData.requiredEvidencePresent?.authority === false
			) {
				evidenceGaps.push({
					surface: "authority",
					entityKey: input.scopeId,
					state: "missing",
					ageMs: null,
					reason: "Authority evidence missing",
				});
				pendingProofs.push("authority_evidence_missing");
				missingConditions.add("expired_authority");
			} else {
				for (const auth of probeData.authorities) {
					const { ageMs, freshness } = classifyFreshness(
						auth.observedAt,
						nowMs,
						dependencyFreshnessMs,
					);
					const expiredByClock =
						auth.expiresAt !== undefined &&
						auth.expiresAt !== null &&
						auth.expiresAt <= nowMs;
					if (auth.valid === null) {
						evidenceGaps.push({
							surface: "authority",
							entityKey: auth.entityKey,
							state: "missing",
							ageMs,
							reason: "Authority verification result missing",
						});
						pendingProofs.push(`authority_missing:${auth.entityKey}`);
						missingConditions.add("expired_authority");
					} else if (auth.valid === false || expiredByClock) {
						const detail = sanitizeDetail(
							auth.reason,
							expiredByClock
								? `Authority ${auth.entityKey} expired at ${auth.expiresAt}`
								: `Authority ${auth.entityKey} invalid or revoked`,
						);
						candidates.push({
							condition: "expired_authority",
							severity: "critical",
							entityKey: auth.entityKey,
							mandateId: auth.mandateId,
							goalId: auth.goalId,
							agentId: auth.agentId,
							evidenceState: freshness === "stale" ? "stale" : "present",
							ageMs,
							detail,
							recovery: recoveryFor("expired_authority"),
						});
						blockedWork.push({
							entityKey: auth.entityKey,
							mandateId: auth.mandateId,
							goalId: auth.goalId,
							agentId: auth.agentId,
							condition: "expired_authority",
							sinceAt: auth.expiresAt ?? auth.observedAt,
							ageMs,
							evidenceState: freshness === "stale" ? "stale" : "present",
							detail,
						});
					} else if (freshness === "stale") {
						evidenceGaps.push({
							surface: "authority",
							entityKey: auth.entityKey,
							state: "stale",
							ageMs,
							reason: `Authority check for ${auth.entityKey} stale (${ageMs}ms > ${dependencyFreshnessMs}ms)`,
						});
					}
				}
			}

			// 5. Overdue approval detection
			if (
				probeData.approvals === null ||
				probeData.approvals === undefined ||
				probeData.requiredEvidencePresent?.approvals === false
			) {
				evidenceGaps.push({
					surface: "approval",
					entityKey: input.scopeId,
					state: "missing",
					ageMs: null,
					reason: "Approval queue evidence missing",
				});
				pendingProofs.push("approval_evidence_missing");
				missingConditions.add("overdue_approval");
			} else {
				for (const approval of probeData.approvals) {
					if (!approval.pending) continue;
					if (approval.requestedAt === null) {
						evidenceGaps.push({
							surface: "approval",
							entityKey: approval.entityKey,
							state: "missing",
							ageMs: null,
							reason: `Pending approval ${approval.entityKey} missing requestedAt timestamp`,
						});
						pendingProofs.push(
							`approval_timestamp_missing:${approval.entityKey}`,
						);
						missingConditions.add("overdue_approval");
						continue;
					}
					const ageMs = Math.max(0, nowMs - approval.requestedAt);
					const expired =
						approval.expiresAt !== undefined &&
						approval.expiresAt !== null &&
						approval.expiresAt <= nowMs;
					if (ageMs > approvalOverdueMs || expired) {
						const detail = sanitizeDetail(
							approval.detail,
							expired
								? `Pending approval ${approval.entityKey} passed expiry window`
								: `Pending approval ${approval.entityKey} overdue (${ageMs}ms > ${approvalOverdueMs}ms)`,
						);
						candidates.push({
							condition: "overdue_approval",
							severity: expired ? "critical" : "warning",
							entityKey: approval.entityKey,
							mandateId: approval.mandateId,
							goalId: approval.goalId,
							agentId: approval.agentId,
							evidenceState: "present",
							ageMs,
							detail,
							recovery: recoveryFor("overdue_approval"),
						});
						blockedWork.push({
							entityKey: approval.entityKey,
							mandateId: approval.mandateId,
							goalId: approval.goalId,
							agentId: approval.agentId,
							condition: "overdue_approval",
							sinceAt: approval.requestedAt,
							ageMs,
							evidenceState: "present",
							detail,
						});
					}
				}
			}

			// 6. Uncertain operation detection
			if (
				probeData.uncertainOperations === null ||
				probeData.uncertainOperations === undefined ||
				probeData.requiredEvidencePresent?.uncertainOperations === false
			) {
				evidenceGaps.push({
					surface: "uncertain_operation",
					entityKey: input.scopeId,
					state: "missing",
					ageMs: null,
					reason: "Uncertain operation evidence missing",
				});
				pendingProofs.push("uncertain_operation_evidence_missing");
				missingConditions.add("uncertain_operation");
			} else {
				for (const op of probeData.uncertainOperations) {
					const ageMs =
						op.observedAt !== null ? Math.max(0, nowMs - op.observedAt) : null;
					if (
						op.state === "pending" ||
						op.state === "invalid" ||
						(op.state === "started" &&
							(ageMs === null || ageMs >= uncertainAgeMs))
					) {
						const detail = sanitizeDetail(
							op.detail,
							`Operation ${op.operationId} in ${op.state} state${op.resource ? ` (${op.resource})` : ""}`,
						);
						candidates.push({
							condition: "uncertain_operation",
							severity: "critical",
							entityKey: op.operationId,
							mandateId: op.mandateId,
							goalId: op.goalId,
							agentId: op.agentId,
							evidenceState: op.observedAt === null ? "missing" : "present",
							ageMs,
							detail,
							recovery: recoveryFor("uncertain_operation"),
						});
						blockedWork.push({
							entityKey: op.operationId,
							mandateId: op.mandateId,
							goalId: op.goalId,
							agentId: op.agentId,
							condition: "uncertain_operation",
							sinceAt: op.observedAt,
							ageMs,
							evidenceState: op.observedAt === null ? "missing" : "present",
							detail,
						});
					}
				}
			}

			// 7. Depleted budget detection
			if (
				probeData.budgets === null ||
				probeData.budgets === undefined ||
				probeData.requiredEvidencePresent?.budgets === false
			) {
				evidenceGaps.push({
					surface: "budget",
					entityKey: input.scopeId,
					state: "missing",
					ageMs: null,
					reason: "Budget balance evidence missing",
				});
				pendingProofs.push("budget_evidence_missing");
				missingConditions.add("depleted_budget");
			} else {
				for (const budget of probeData.budgets) {
					const { ageMs, freshness } = classifyFreshness(
						budget.observedAt,
						nowMs,
						dependencyFreshnessMs,
					);
					if (
						budget.available < minBudgetAvailable ||
						budget.invalidUsage === true
					) {
						const detail = budget.invalidUsage
							? `Budget ${budget.entityKey} (${budget.resource}) blocked by invalid usage pending reconciliation`
							: `Budget ${budget.entityKey} (${budget.resource}) depleted (${budget.available} available of ${budget.ceiling})`;
						candidates.push({
							condition: "depleted_budget",
							severity: "critical",
							entityKey: `${budget.entityKey}:${budget.resource}`,
							goalId: budget.goalId,
							agentId: budget.agentId,
							evidenceState: freshness === "stale" ? "stale" : "present",
							ageMs,
							detail,
							recovery: recoveryFor("depleted_budget"),
						});
						blockedWork.push({
							entityKey: `${budget.entityKey}:${budget.resource}`,
							goalId: budget.goalId,
							agentId: budget.agentId,
							condition: "depleted_budget",
							sinceAt: budget.observedAt,
							ageMs,
							evidenceState: freshness === "stale" ? "stale" : "present",
							detail,
						});
					} else if (freshness === "stale") {
						evidenceGaps.push({
							surface: "budget",
							entityKey: `${budget.entityKey}:${budget.resource}`,
							state: "stale",
							ageMs,
							reason: `Budget observation stale (${ageMs}ms > ${dependencyFreshnessMs}ms)`,
						});
					}
				}
			}
		}

		// Dependencies projection
		const dependencies: DependencyObservation[] = [];
		if (probeData?.dependencies) {
			for (const dep of probeData.dependencies) {
				const { ageMs, freshness } = classifyFreshness(
					dep.observedAt,
					nowMs,
					dependencyFreshnessMs,
				);
				const status: DependencyStatus =
					dep.status === "ok" && freshness === "stale"
						? "stale"
						: dep.status === "ok" && freshness === "missing"
							? "missing"
							: dep.status;
				dependencies.push({
					name: dep.name,
					kind: dep.kind,
					status,
					observedAt: dep.observedAt,
					ageMs,
					freshness,
					detail: dep.detail ? sanitizeDetail(dep.detail, "") : undefined,
				});
			}
		}

		// Deduplicated local status reconciliation
		const seenKeys = new Set<string>();
		const orderedCandidates = candidates.slice(0, maxFindings);
		for (const candidate of orderedCandidates) {
			const dedupeKey = conditionKey(
				input.scopeId,
				candidate.condition,
				candidate.entityKey,
			);
			if (seenKeys.has(dedupeKey)) {
				dedupedObservations++;
				continue;
			}
			seenKeys.add(dedupeKey);
			const existing = activeFindings.get(dedupeKey);
			if (!existing) {
				if (activeFindings.size >= maxFindings) {
					const oldestKey = activeFindings.keys().next().value;
					if (oldestKey !== undefined) activeFindings.delete(oldestKey);
				}
				const created: InternalFinding = {
					dedupeKey,
					scope,
					scopeId: input.scopeId,
					condition: candidate.condition,
					severity: candidate.severity,
					entityKey: candidate.entityKey,
					mandateId: candidate.mandateId,
					goalId: candidate.goalId,
					agentId: candidate.agentId,
					evidenceState: candidate.evidenceState,
					firstObservedAt: nowMs,
					lastObservedAt: nowMs,
					observations: 1,
					ageMs: candidate.ageMs,
					detail: candidate.detail,
					recovery: candidate.recovery,
				};
				activeFindings.set(dedupeKey, created);
				pushTransition({
					dedupeKey,
					scope,
					condition: created.condition,
					entityKey: created.entityKey,
					transition: "opened",
					at: nowMs,
					severity: created.severity,
					recoveryCode: created.recovery.code,
				});
			} else {
				const changed =
					existing.severity !== candidate.severity ||
					existing.recovery.code !== candidate.recovery.code ||
					existing.evidenceState !== candidate.evidenceState;
				existing.lastObservedAt = nowMs;
				existing.observations++;
				existing.ageMs = candidate.ageMs;
				existing.detail = candidate.detail;
				existing.severity = candidate.severity;
				existing.evidenceState = candidate.evidenceState;
				existing.recovery = candidate.recovery;
				dedupedObservations++;
				if (changed) {
					pushTransition({
						dedupeKey,
						scope,
						condition: existing.condition,
						entityKey: existing.entityKey,
						transition: "updated",
						at: nowMs,
						severity: existing.severity,
						recoveryCode: existing.recovery.code,
					});
				}
			}
		}

		// Resolve findings ONLY when evidence for their condition is present (never resolve on missing evidence!).
		for (const [key, existing] of [...activeFindings.entries()]) {
			if (existing.scopeId !== input.scopeId) continue;
			if (seenKeys.has(key)) continue;
			if (missingConditions.has(existing.condition)) {
				existing.evidenceState = "missing";
				continue;
			}
			activeFindings.delete(key);
			pushTransition({
				dedupeKey: existing.dedupeKey,
				scope,
				condition: existing.condition,
				entityKey: existing.entityKey,
				transition: "resolved",
				at: nowMs,
				severity: existing.severity,
				recoveryCode: existing.recovery.code,
			});
		}

		const scopedActive = [...activeFindings.values()]
			.filter((finding) => finding.scopeId === input.scopeId)
			.map((finding) => ({ ...finding }));

		const shortIdle =
			input.shortIdle ??
			pendingShortIdle(scope, nowMs, "short_idle_not_measured");
		const elapsedIdle =
			input.elapsedIdle ??
			pendingElapsedIdle(
				scope,
				elapsedTargetMs,
				"elapsed_24h_observation_not_executed",
			);

		if (shortIdle.status === "pending") {
			for (const proof of shortIdle.missingProofs) {
				if (!pendingProofs.includes(proof)) pendingProofs.push(proof);
			}
		}
		if (elapsedIdle.status === "pending") {
			for (const proof of elapsedIdle.missingProofs) {
				if (!pendingProofs.includes(proof)) pendingProofs.push(proof);
			}
		}

		const hasMissingEvidence = evidenceGaps.some(
			(gap) => gap.state === "missing",
		);
		const hasStaleEvidence = evidenceGaps.some((gap) => gap.state === "stale");
		const evidenceState: EvidenceState = hasMissingEvidence
			? "missing"
			: hasStaleEvidence
				? "stale"
				: "present";

		const hasCritical = scopedActive.some((f) => f.severity === "critical");
		const hasAnyFinding = scopedActive.length > 0;
		const hasUnavailableDep = dependencies.some(
			(d) => d.status === "unavailable",
		);
		const hasDegradedDep = dependencies.some((d) => d.status === "degraded");
		const anyRunning = processes.some((p) => p.state === "running");

		let overallStatus: OverallHealthStatus;
		if (
			hasCritical ||
			hasUnavailableDep ||
			!boundedRestartsRespected ||
			shortIdle.status === "failed" ||
			elapsedIdle.status === "failed"
		) {
			overallStatus = "unhealthy";
		} else if (hasAnyFinding || hasDegradedDep || hasStaleEvidence) {
			overallStatus = "degraded";
		} else if (hasMissingEvidence) {
			overallStatus = "incomplete";
		} else if (anyRunning) {
			overallStatus = "healthy_active";
		} else {
			overallStatus = "healthy_idle";
		}

		const zeroIdleModelSpend =
			probeData?.idleModelSpend !== undefined &&
			probeData.idleModelSpend !== null
				? probeData.idleModelSpend === 0
				: shortIdle.status === "passed"
					? shortIdle.modelSpendDelta === 0
					: shortIdle.status === "failed" && shortIdle.modelSpendDelta > 0
						? false
						: null;

		const noUnsolicitedNotices =
			probeData?.unsolicitedNotices !== undefined &&
			probeData.unsolicitedNotices !== null
				? probeData.unsolicitedNotices === 0
				: shortIdle.status === "passed"
					? shortIdle.unsolicitedNoticesDelta === 0
					: shortIdle.status === "failed" &&
							shortIdle.unsolicitedNoticesDelta > 0
						? false
						: null;

		const expiredAccessBlocked = scopedActive.some(
			(f) => f.condition === "expired_authority",
		)
			? probeData?.protectedDetailsWithheld !== false
			: true;

		return {
			scope,
			scopeId: input.scopeId,
			observedAt: nowMs,
			overallStatus,
			evidenceState,
			supervisorStatus: supervisorSnap ? supervisorSnap.status : "missing",
			processes,
			sources,
			dependencies,
			blockedWork,
			activeFindings: scopedActive,
			recentTransitions: transitions.map((t) => ({ ...t })),
			evidenceGaps,
			pendingProofs,
			invariants: {
				zeroIdleModelSpend,
				noUnsolicitedNotices,
				boundedRestartsRespected,
				deduplicatedLocalStatus: true,
				expiredAccessBlocked,
				noPaidHeartbeatOrSchedule: true,
			},
			shortIdle,
			elapsedIdle,
		};
	}

	function planRecovery(
		snapshot: OperationalHealthSnapshot,
	): readonly SafeRecoveryPlanItem[] {
		return snapshot.activeFindings.map((finding) => ({
			dedupeKey: finding.dedupeKey,
			condition: finding.condition,
			entityKey: finding.entityKey,
			mandateId: finding.mandateId,
			recovery: finding.recovery,
		}));
	}

	async function executeGuardedRecovery(
		input: GuardedRecoveryInput,
	): Promise<GuardedRecoveryResult> {
		const { finding, snapshot } = input;
		if (finding.evidenceState === "missing") {
			return {
				status: "refused",
				code: finding.recovery.code,
				dedupeKey: finding.dedupeKey,
				reason: "missing_evidence",
			};
		}

		// Never bypass expired authority under any condition.
		let authorized = false;
		try {
			authorized = (await input.verifyAuthority()) === true;
		} catch (error) {
			if (error instanceof ExecutionDenied) {
				authorized = false;
			} else {
				authorized = false;
			}
		}
		if (!authorized || finding.condition === "expired_authority") {
			return {
				status: "refused",
				code: finding.recovery.code,
				dedupeKey: finding.dedupeKey,
				reason: "expired_authority",
			};
		}

		if (
			finding.condition === "lost_worker" &&
			finding.recovery.code === "park_and_require_operator_inspection"
		) {
			return {
				status: "refused",
				code: finding.recovery.code,
				dedupeKey: finding.dedupeKey,
				reason: "restarts_exhausted",
			};
		}

		if (finding.condition === "uncertain_operation") {
			const receipt = input.reconcileReceipt
				? await input.reconcileReceipt()
				: "pending";
			if (receipt === "pending") {
				return {
					status: "refused",
					code: finding.recovery.code,
					dedupeKey: finding.dedupeKey,
					reason: "receipt_still_pending",
				};
			}
		}

		if (!finding.recovery.safeAutomatic) {
			return {
				status: "refused",
				code: finding.recovery.code,
				dedupeKey: finding.dedupeKey,
				reason: "requires_operator",
			};
		}

		if (finding.mandateId) {
			const proc = snapshot.processes.find(
				(p) => p.mandateId === finding.mandateId,
			);
			if (proc && proc.restarts >= proc.maxRestarts) {
				return {
					status: "refused",
					code: "park_and_require_operator_inspection",
					dedupeKey: finding.dedupeKey,
					reason: "restarts_exhausted",
				};
			}
		}

		await input.executeLocalRecovery();
		return {
			status: "executed",
			code: finding.recovery.code,
			dedupeKey: finding.dedupeKey,
		};
	}

	function statusLedger() {
		return {
			active: [...activeFindings.values()].map((f) => ({ ...f })),
			transitions: transitions.map((t) => ({ ...t })),
			dedupedObservations,
		};
	}

	return {
		onSupervisorEvent,
		recordProcessSignal,
		observe,
		measureShortIdle,
		evaluateElapsedIdle,
		planRecovery,
		executeGuardedRecovery,
		statusLedger,
	};
}
