// Local, bounded operational health observation extending apps/worker/supervisor.
// Pull-only: no paid heartbeat, no outbound alerts, no background schedules,
// no model spend, and no bypass of expired authority.
//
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
	/** A shared billing freeze blocks use of this budget regardless of receipt ownership. */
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
	/** True attests exhaustive coverage of that collection for this scope.
	 * Omission only covers the supplied rows. False records a known gap. */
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
	readonly scopeId: string;
	readonly horizon: "short";
	readonly scope: OperationalHealthScope;
	readonly status: "passed" | "failed" | "pending";
	readonly observedAt: number;
	readonly durationMs: number;
	readonly supervisorIdle: ShortIdleMeasurement | null;
	readonly modelSpendDelta: number | null;
	readonly unsolicitedNoticesDelta: number | null;
	readonly restartsDelta: number | null;
	readonly dbWritesDelta: number | null;
	readonly evidenceState: EvidenceState;
	readonly missingProofs: readonly string[];
	readonly failureReasons: readonly string[];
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
}

export interface ShortIdleHealthInput {
	readonly scopeId: string;
	readonly durationMs: number;
	readonly supervisor: {
		snapshot(): SupervisorSnapshot;
		measureIdle(durationMs: number): Promise<ShortIdleMeasurement>;
	};
	readonly readCounters: () =>
		| Promise<{
				readonly modelSpend: number;
				readonly unsolicitedNotices: number | null;
				readonly dbWrites?: number | null;
		  }>
		| {
				readonly modelSpend: number;
				readonly unsolicitedNotices: number | null;
				readonly dbWrites?: number | null;
		  };
}

export interface SafeRecoveryPlanItem {
	readonly dedupeKey: string;
	readonly condition: HealthCondition;
	readonly entityKey: string;
	readonly mandateId?: string;
	readonly recovery: SafeRecoveryAction;
}

export const DEFAULT_ELAPSED_DAY_MS = 86_400_000;

function boundedInt(name: string, value: number, min: number, max: number) {
	if (!Number.isSafeInteger(value) || value < min || value > max) {
		throw RangeError(`${name} must be an integer between ${min} and ${max}`);
	}
	return value;
}

function sanitizeDetail(_text: string | undefined, fallback: string) {
	return fallback;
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

function validCounter(value: number | null | undefined): value is number {
	return value != null && Number.isSafeInteger(value) && value >= 0;
}

// A supplied status cannot override contradictory measurements.
function assessShortIdle(
	receipt: ShortHealthIdleReceipt,
): ShortHealthIdleReceipt {
	const missing = new Set<string>();
	const failures = new Set<string>();
	for (const code of [
		"short_idle_supervisor_unavailable",
		"short_idle_invalid_counters",
	]) {
		if (
			Array.isArray(receipt.missingProofs) &&
			receipt.missingProofs.includes(code)
		)
			missing.add(code);
	}
	if (
		!Array.isArray(receipt.missingProofs) ||
		!Array.isArray(receipt.failureReasons)
	)
		missing.add("short_idle_missing_evidence");
	if (receipt.status === "failed" || receipt.failureReasons?.length)
		failures.add("short_idle_reported_failure");
	if (
		(receipt.status !== "passed" && receipt.status !== "failed") ||
		receipt.evidenceState !== "present" ||
		receipt.missingProofs?.length
	)
		missing.add("short_idle_missing_evidence");
	if (
		!Number.isSafeInteger(receipt.durationMs) ||
		receipt.durationMs < 50 ||
		receipt.durationMs > 10000
	)
		missing.add("short_idle_invalid_duration");
	function check(value: number | null | undefined, reason: string) {
		if (!validCounter(value)) missing.add("short_idle_invalid_counters");
		else if (value > 0) failures.add(reason);
	}
	check(receipt.modelSpendDelta, "short_idle_model_spend_nonzero");
	check(
		receipt.unsolicitedNoticesDelta,
		"short_idle_unsolicited_notices_nonzero",
	);
	check(receipt.restartsDelta, "short_idle_restarts_nonzero");
	check(receipt.dbWritesDelta, "short_idle_db_writes_nonzero");
	const sample = receipt.supervisorIdle;
	if (
		typeof sample?.busyLoop !== "boolean" ||
		(sample.window !== undefined && sample.window !== "short")
	)
		missing.add("short_idle_supervisor_unavailable");
	if (sample?.busyLoop === true) failures.add("short_idle_busy_loop");
	check(sample?.cyclesDelta, "short_idle_cycles_nonzero");
	check(sample?.dispatchesDelta, "short_idle_dispatches_nonzero");
	for (const key of [
		"spawnsDelta",
		"wakesDelta",
		"timerWakesDelta",
		"restartsDelta",
	] as const) {
		if (sample && Object.hasOwn(sample, key))
			check(sample[key], "short_idle_supervisor_activity");
	}
	return {
		...receipt,
		status: failures.size ? "failed" : missing.size ? "pending" : "passed",
		evidenceState: missing.size ? "missing" : "present",
		missingProofs: [...missing],
		failureReasons: [...failures],
	};
}

function pendingShortIdle(
	scopeId: string,
	scope: OperationalHealthScope,
	observedAt: number,
	reason = "short_idle_not_measured",
): ShortHealthIdleReceipt {
	return {
		horizon: "short",
		scopeId,
		scope,
		status: "pending",
		observedAt,
		durationMs: 0,
		supervisorIdle: null,
		modelSpendDelta: null,
		unsolicitedNoticesDelta: null,
		restartsDelta: null,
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
	fromSupervisor?: boolean;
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
		if (
			event.mandateId &&
			!processSignals.has(event.mandateId) &&
			processSignals.size >= maxEvents
		)
			return;
		if (event.mandateId) {
			if (event.type === "backoff" && event.status === "child_lost") {
				const existing = processSignals.get(event.mandateId);
				processSignals.set(event.mandateId, {
					pid: existing?.pid ?? null,
					alive: false,
					lastSeenAt: event.at,
					phase: "exit",
				});
			}
			// Session events carry no process identity. Only the child hook can attest liveness.
		}
	}

	let boundScope: string | undefined;
	const priorBlocks = new Map<string, BlockedWorkObservation>();
	function processHook(mandateId: string) {
		if (!mandateId.trim()) throw Error("Invalid mandateId");
		const generation = Symbol();
		let exited = false;
		return (signal: ProcessSignalInput) => {
			if (exited) return;
			if (signal.phase === "exit") exited = true;
			if (!processSignals.has(mandateId) && processSignals.size >= maxEvents)
				return;
			if (signal.phase === "startup") generations.set(mandateId, generation);
			if (generations.get(mandateId) === generation)
				recordProcessSignal(mandateId, signal);
		};
	}
	const generations = new Map<string, symbol>();
	function recordProcessSignal(mandateId: string, signal: ProcessSignalInput) {
		if (!mandateId.trim()) throw Error("Invalid mandateId");
		if (!processSignals.has(mandateId) && processSignals.size >= maxEvents)
			throw Error("Health observer capacity exceeded");
		processSignals.set(mandateId, { ...signal });
	}

	function classifyFreshness(
		timestamp: number | null,
		nowMs: number,
		boundMs: number,
	): { ageMs: number | null; freshness: FreshnessState } {
		if (
			timestamp === null ||
			!Number.isFinite(timestamp) ||
			timestamp > nowMs ||
			timestamp < 0
		) {
			return { ageMs: null, freshness: "missing" };
		}
		const ageMs = Math.max(0, nowMs - timestamp);
		return {
			ageMs,
			freshness: ageMs > boundMs ? "stale" : "fresh",
		};
	}

	async function measureShortIdle(
		input: ShortIdleHealthInput,
	): Promise<ShortHealthIdleReceipt> {
		if (!input.scopeId.trim()) throw Error("Invalid scopeId");
		boundScope ??= input.scopeId;
		if (input.scopeId !== boundScope)
			throw Error("Use a separate health observer for each scope");
		const durationMs = boundedInt("durationMs", input.durationMs, 50, 10_000);
		function ready(s: SupervisorSnapshot) {
			const mandates = Object.values(s.mandates);
			return (
				s.status === "running" &&
				s.active === 0 &&
				mandates.length > 0 &&
				mandates.every((m) => m.state === "idle" && !m.cleanupPending)
			);
		}
		const unavailable = () =>
			pendingShortIdle(
				input.scopeId,
				scope,
				clock().getTime(),
				"short_idle_probe_failed",
			);
		const initial = await withBound(
			() => input.supervisor.snapshot(),
			maxProbeMs,
		);
		if (!initial.ok) return unavailable();
		const beforeSnap = initial.value;
		if (!ready(beforeSnap))
			return pendingShortIdle(
				input.scopeId,
				scope,
				clock().getTime(),
				"short_idle_supervisor_unavailable",
			);
		const before = await withBound(() => input.readCounters(), maxProbeMs);
		if (!before.ok) return unavailable();
		const beforeCounters = before.value;
		const measured = await withBound(
			() => input.supervisor.measureIdle(durationMs),
			durationMs + maxProbeMs,
		);
		const supervisorIdle = measured.ok ? measured.value : null;
		const final = await withBound(
			() => input.supervisor.snapshot(),
			maxProbeMs,
		);
		const afterSnap = final.ok ? final.value : beforeSnap;
		const after = await withBound(() => input.readCounters(), maxProbeMs);
		const afterCounters = after.ok
			? after.value
			: { modelSpend: null, unsolicitedNotices: null, dbWrites: null };

		function delta(
			start: number | null | undefined,
			end: number | null | undefined,
		) {
			if (
				start == null ||
				end == null ||
				!Number.isSafeInteger(start) ||
				!Number.isSafeInteger(end) ||
				start < 0 ||
				end < start
			)
				return null;
			return end - start;
		}
		const modelSpendDelta = delta(
			beforeCounters.modelSpend,
			afterCounters.modelSpend,
		);
		const unsolicitedNoticesDelta = delta(
			beforeCounters.unsolicitedNotices,
			afterCounters.unsolicitedNotices,
		);
		const dbWritesDelta = delta(
			beforeCounters.dbWrites,
			afterCounters.dbWrites,
		);
		let restartsDelta: number | null = final.ok ? 0 : null;
		for (const [id, mandate] of Object.entries(beforeSnap.mandates)) {
			const change = delta(mandate.restarts, afterSnap.mandates[id]?.restarts);
			if (change === null || restartsDelta === null) {
				restartsDelta = null;
				break;
			}
			restartsDelta += change;
		}

		const failureReasons: string[] = [];
		const missingProofs: string[] = [];
		if (
			!final.ok ||
			!ready(afterSnap) ||
			Object.keys(beforeSnap.mandates).length !==
				Object.keys(afterSnap.mandates).length ||
			Object.keys(beforeSnap.mandates).some(
				(id) => !Object.hasOwn(afterSnap.mandates, id),
			)
		)
			missingProofs.push("short_idle_supervisor_unavailable");
		if (
			[
				modelSpendDelta,
				unsolicitedNoticesDelta,
				dbWritesDelta,
				restartsDelta,
			].includes(null)
		)
			missingProofs.push("short_idle_invalid_counters");
		return assessShortIdle({
			horizon: "short",
			scopeId: input.scopeId,
			scope,
			observedAt: clock().getTime(),
			durationMs,
			supervisorIdle,
			modelSpendDelta,
			unsolicitedNoticesDelta,
			restartsDelta,
			dbWritesDelta,
			status: missingProofs.length ? "pending" : "passed",
			evidenceState: missingProofs.length ? "missing" : "present",
			missingProofs,
			failureReasons,
		});
	}

	function conditionKey(
		scopeId: string,
		condition: HealthCondition,
		entityKey: string,
		fromSupervisor = false,
	) {
		return JSON.stringify([
			scope,
			scopeId,
			fromSupervisor,
			condition,
			entityKey,
		]);
	}

	async function observe(
		input: OperationalHealthInput,
	): Promise<OperationalHealthSnapshot> {
		if (!input.scopeId.trim()) throw Error("Invalid scopeId");
		boundScope ??= input.scopeId;
		if (input.scopeId !== boundScope)
			throw Error("Use a separate health observer for each scope");
		let nowMs = clock().getTime();
		const evidenceGaps: EvidenceGap[] = [];
		const pendingProofs: string[] = [];
		const blockedWork: BlockedWorkObservation[] = [];
		const candidateBlocks = new Map<CandidateFinding, BlockedWorkObservation>();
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
			nowMs = clock().getTime();
			const sample = classifyFreshness(
				probeResult.ok ? (probeResult.value?.observedAt ?? null) : null,
				nowMs,
				dependencyFreshnessMs,
			);
			if (probeResult.ok) probeData = probeResult.value;
			if (sample.freshness !== "fresh") {
				for (const surface of ["dependency", "source"] as const)
					evidenceGaps.push({
						surface,
						entityKey: input.scopeId,
						state: sample.freshness === "stale" ? "stale" : "missing",
						ageMs: sample.ageMs,
						reason: probeResult.ok
							? "Missing or stale observation"
							: "Probe failed",
					});
				pendingProofs.push("operational_probe_failed");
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
		if (
			probeData?.requiredEvidencePresent?.process === false ||
			(supervisorSnap &&
				(!Object.keys(supervisorSnap.mandates).length ||
					supervisorSnap.status !== "running"))
		) {
			evidenceGaps.push({
				surface: "process",
				entityKey: input.scopeId,
				state: "missing",
				ageMs: null,
				reason: "Running supervisor and process evidence required",
			});
			missingConditions.add("lost_worker");
		}
		if (supervisorSnap) {
			for (const mandate of Object.values(supervisorSnap.mandates)) {
				const signal = processSignals.get(mandate.id);

				const lastSeenAt = signal?.lastSeenAt ?? null;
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
				} else if (effectiveFreshness === "missing") {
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
					mandate.state === "backoff" ||
					mandate.state === "exhausted" ||
					mandate.state === "stopped" ||
					(signal?.alive === false && mandate.state !== "cancelled") ||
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
					const candidate: CandidateFinding = {
						fromSupervisor: true,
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
					};
					candidates.push(candidate);
					candidateBlocks.set(candidate, {
						entityKey: mandate.id,
						mandateId: mandate.id,
						condition: "lost_worker",
						sinceAt: ageMs === null ? null : lastSeenAt,
						ageMs,
						evidenceState,
						detail,
					});
				}

				if (mandate.state === "stale_authority") {
					const detail = `Mandate ${mandate.id} parked in stale_authority (${mandate.lastStatus ?? "denied"})`;
					const candidate: CandidateFinding = {
						fromSupervisor: true,
						condition: "expired_authority",
						severity: "critical",
						entityKey: mandate.id,
						mandateId: mandate.id,
						evidenceState: "present",
						ageMs,
						detail,
						recovery: recoveryFor("expired_authority"),
					};
					candidates.push(candidate);
					candidateBlocks.set(candidate, {
						entityKey: mandate.id,
						mandateId: mandate.id,
						condition: "expired_authority",
						sinceAt: ageMs === null ? null : lastSeenAt,
						ageMs,
						evidenceState: "present",
						detail,
					});
				}

				if (mandate.state === "uncertain") {
					const detail = `Mandate ${mandate.id} parked with uncertain operation (${mandate.lastStatus ?? "uncertain"})`;
					const candidate: CandidateFinding = {
						fromSupervisor: true,
						condition: "uncertain_operation",
						severity: "critical",
						entityKey: mandate.id,
						mandateId: mandate.id,
						evidenceState: "present",
						ageMs,
						detail,
						recovery: recoveryFor("uncertain_operation"),
					};
					candidates.push(candidate);
					candidateBlocks.set(candidate, {
						entityKey: mandate.id,
						mandateId: mandate.id,
						condition: "uncertain_operation",
						sinceAt: ageMs === null ? null : lastSeenAt,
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
				!probeData.sources?.length ||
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
			}
			if (probeData.sources) {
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

					const gapCount = source.gapCount === undefined ? 0 : source.gapCount;
					const validCount = Number.isSafeInteger(gapCount) && gapCount >= 0;
					if (!validCount) {
						evidenceGaps.push({
							surface: "source",
							entityKey: source.sourceId,
							state: "missing",
							ageMs,
							reason: "Source gap count must be a nonnegative safe integer",
						});
						pendingProofs.push(`source_gap_count_invalid:${source.sourceId}`);
					}
					if (
						typeof source.connected !== "boolean" ||
						typeof source.grantActive !== "boolean"
					) {
						evidenceGaps.push({
							surface: "source",
							entityKey: source.sourceId,
							state: "missing",
							ageMs,
							reason: `Source ${source.sourceId} connectivity or grant state missing`,
						});
						pendingProofs.push(`source_state_missing:${source.sourceId}`);
					}
					const disconnected =
						source.connected === false || source.grantActive === false;
					if (disconnected) {
						const detail = sanitizeDetail(
							source.detail,
							source.grantActive === false
								? `Source ${source.sourceId} grant inactive or revoked`
								: `Source ${source.sourceId} disconnected`,
						);
						const candidate: CandidateFinding = {
							condition: "disconnected_source",
							severity: "critical",
							entityKey: source.sourceId,
							mandateId: source.mandateId,
							agentId: source.agentId,
							evidenceState: freshness === "fresh" ? "present" : freshness,
							ageMs,
							detail,
							recovery: recoveryFor("disconnected_source"),
						};
						candidates.push(candidate);
						if (source.subscriptionActive) {
							candidateBlocks.set(candidate, {
								entityKey: source.sourceId,
								mandateId: source.mandateId,
								agentId: source.agentId,
								condition: "disconnected_source",
								sinceAt: ageMs === null ? null : source.lastCheckedAt,
								ageMs,
								evidenceState: freshness === "fresh" ? "present" : freshness,
								detail,
							});
						}
					}
					if (freshness === "stale") {
						evidenceGaps.push({
							surface: "source",
							entityKey: source.sourceId,
							state: "stale",
							ageMs,
							reason: `Source ${source.sourceId} freshness stale (${ageMs}ms > ${sourceFreshnessMs}ms)`,
						});
					} else if (freshness === "missing") {
						evidenceGaps.push({
							surface: "source",
							entityKey: source.sourceId,
							state: "missing",
							ageMs: null,
							reason: `Source ${source.sourceId} last check timestamp missing`,
						});
						pendingProofs.push(`source_freshness_missing:${source.sourceId}`);
					}
					if (
						!disconnected &&
						source.subscriptionActive &&
						validCount &&
						gapCount > 0
					) {
						const detail = `Source ${source.sourceId} with ${source.gapCount} missing change gap(s)`;
						const candidate: CandidateFinding = {
							condition: "disconnected_source",
							severity: "warning",
							entityKey: source.sourceId,
							mandateId: source.mandateId,
							agentId: source.agentId,
							evidenceState: freshness === "fresh" ? "present" : freshness,
							ageMs,
							detail,
							recovery: recoveryFor("disconnected_source"),
						};
						candidates.push(candidate);
					}
				}
			}

			// 3. Dependency status
			if (
				probeData.dependencies === null ||
				!probeData.dependencies?.length ||
				!probeData.dependencies.some((d) => d.kind === "database") ||
				!probeData.dependencies.some((d) => d.kind === "provider") ||
				(scope === "team" &&
					!probeData.dependencies.some((d) => d.kind === "teammate")) ||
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
			}
			if (probeData.dependencies) {
				for (const dep of probeData.dependencies) {
					const { ageMs, freshness } = classifyFreshness(
						dep.observedAt,
						nowMs,
						dependencyFreshnessMs,
					);
					const effectiveStatus =
						freshness === "missing" || dep.status === "missing"
							? "missing"
							: freshness === "stale"
								? "stale"
								: dep.status;
					if (effectiveStatus === "stale") {
						evidenceGaps.push({
							surface: "dependency",
							entityKey: dep.name,
							state: "stale",
							ageMs,
							reason: `Dependency ${dep.name} observation stale`,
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
				!probeData.authorities?.length ||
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
			}
			if (probeData.authorities) {
				for (const auth of probeData.authorities) {
					const { ageMs, freshness } = classifyFreshness(
						auth.observedAt,
						nowMs,
						dependencyFreshnessMs,
					);
					const expiry = auth.expiresAt;
					const validExpiry =
						expiry != null && Number.isFinite(expiry) && expiry >= 0;
					if (expiry != null && !validExpiry)
						evidenceGaps.push({
							surface: "authority",
							entityKey: auth.entityKey,
							state: "missing",
							ageMs: null,
							reason: "Invalid expiry timestamp",
						});
					const expiredByClock = validExpiry && expiry <= nowMs;
					if (auth.valid == null || freshness === "missing") {
						evidenceGaps.push({
							surface: "authority",
							entityKey: auth.entityKey,
							state: "missing",
							ageMs,
							reason: "Authority verification result missing",
						});
						pendingProofs.push(`authority_missing:${auth.entityKey}`);
					}
					if (auth.valid === false || expiredByClock) {
						const detail = sanitizeDetail(
							auth.reason,
							expiredByClock
								? `Authority ${auth.entityKey} expired at ${auth.expiresAt}`
								: `Authority ${auth.entityKey} invalid or revoked`,
						);
						const candidate: CandidateFinding = {
							condition: "expired_authority",
							severity: "critical",
							entityKey: auth.entityKey,
							mandateId: auth.mandateId,
							goalId: auth.goalId,
							agentId: auth.agentId,
							evidenceState: freshness === "fresh" ? "present" : freshness,
							ageMs,
							detail,
							recovery: recoveryFor("expired_authority"),
						};
						candidates.push(candidate);
						const sinceAt =
							ageMs === null ? null : expiredByClock ? expiry : auth.observedAt;
						candidateBlocks.set(candidate, {
							entityKey: auth.entityKey,
							mandateId: auth.mandateId,
							goalId: auth.goalId,
							agentId: auth.agentId,
							condition: "expired_authority",
							sinceAt,
							ageMs: sinceAt === null ? null : nowMs - sinceAt,
							evidenceState: freshness === "fresh" ? "present" : freshness,
							detail,
						});
					}
					if (freshness === "stale") {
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
			}
			if (probeData.approvals) {
				for (const approval of probeData.approvals) {
					if (!approval.pending) continue;
					const { ageMs } = classifyFreshness(
						approval.requestedAt,
						nowMs,
						approvalOverdueMs,
					);
					if (ageMs === null) {
						evidenceGaps.push({
							surface: "approval",
							entityKey: approval.entityKey,
							state: "missing",
							ageMs: null,
							reason: `Pending approval ${approval.entityKey} missing valid requestedAt timestamp`,
						});
						pendingProofs.push(
							`approval_timestamp_missing:${approval.entityKey}`,
						);
					}
					const expiry = approval.expiresAt;
					const validExpiry =
						expiry != null && Number.isFinite(expiry) && expiry >= 0;
					if (expiry != null && !validExpiry)
						evidenceGaps.push({
							surface: "approval",
							entityKey: approval.entityKey,
							state: "missing",
							ageMs: null,
							reason: "Invalid expiry timestamp",
						});
					const expired = validExpiry && expiry <= nowMs;
					if ((ageMs !== null && ageMs > approvalOverdueMs) || expired) {
						const detail = sanitizeDetail(
							approval.detail,
							expired
								? `Pending approval ${approval.entityKey} passed expiry window`
								: `Pending approval ${approval.entityKey} overdue (${ageMs}ms > ${approvalOverdueMs}ms)`,
						);
						const candidate: CandidateFinding = {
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
						};
						candidates.push(candidate);
						candidateBlocks.set(candidate, {
							entityKey: approval.entityKey,
							mandateId: approval.mandateId,
							goalId: approval.goalId,
							agentId: approval.agentId,
							condition: "overdue_approval",
							sinceAt: ageMs === null ? null : approval.requestedAt,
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
			}
			if (probeData.uncertainOperations) {
				for (const op of probeData.uncertainOperations) {
					const { ageMs } = classifyFreshness(
						op.observedAt,
						nowMs,
						uncertainAgeMs,
					);
					if (ageMs === null) {
						evidenceGaps.push({
							surface: "uncertain_operation",
							entityKey: op.operationId,
							state: "missing",
							ageMs,
							reason: "Invalid operation observation time",
						});
						pendingProofs.push(`operation_timestamp_missing:${op.operationId}`);
					}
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
						const candidate: CandidateFinding = {
							condition: "uncertain_operation",
							severity: "critical",
							entityKey: op.operationId,
							mandateId: op.mandateId,
							goalId: op.goalId,
							agentId: op.agentId,
							evidenceState: ageMs === null ? "missing" : "present",
							ageMs,
							detail,
							recovery: recoveryFor("uncertain_operation"),
						};
						candidates.push(candidate);
						candidateBlocks.set(candidate, {
							entityKey: op.operationId,
							mandateId: op.mandateId,
							goalId: op.goalId,
							agentId: op.agentId,
							condition: "uncertain_operation",
							sinceAt: ageMs === null ? null : op.observedAt,
							ageMs,
							evidenceState: ageMs === null ? "missing" : "present",
							detail,
						});
					}
				}
			}

			// 7. Depleted budget detection
			if (
				probeData.budgets === null ||
				!probeData.budgets?.length ||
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
			}
			if (probeData.budgets) {
				for (const budget of probeData.budgets) {
					const { ageMs, freshness } = classifyFreshness(
						budget.observedAt,
						nowMs,
						dependencyFreshnessMs,
					);
					if (
						freshness === "missing" ||
						![
							budget.ceiling,
							budget.reserved,
							budget.spent,
							budget.available,
						].every((n) => Number.isSafeInteger(n) && n >= 0) ||
						budget.ceiling - budget.reserved - budget.spent !== budget.available
					) {
						evidenceGaps.push({
							surface: "budget",
							entityKey: `${budget.entityKey}:${budget.resource}`,
							state: "missing",
							ageMs,
							reason: "Missing or invalid budget evidence",
						});
					}
					if (
						budget.available < minBudgetAvailable ||
						budget.invalidUsage === true
					) {
						const detail = budget.invalidUsage
							? `Budget ${budget.entityKey} (${budget.resource}) blocked by invalid usage pending reconciliation`
							: `Budget ${budget.entityKey} (${budget.resource}) depleted (${budget.available} available of ${budget.ceiling})`;
						const candidate: CandidateFinding = {
							condition: "depleted_budget",
							severity: "critical",
							entityKey: `${budget.entityKey}:${budget.resource}`,
							goalId: budget.goalId,
							agentId: budget.agentId,
							evidenceState: freshness === "fresh" ? "present" : freshness,
							ageMs,
							detail,
							recovery: recoveryFor("depleted_budget"),
						};
						candidates.push(candidate);
						candidateBlocks.set(candidate, {
							entityKey: `${budget.entityKey}:${budget.resource}`,
							goalId: budget.goalId,
							agentId: budget.agentId,
							condition: "depleted_budget",
							sinceAt: ageMs === null ? null : budget.observedAt,
							ageMs,
							evidenceState: freshness === "fresh" ? "present" : freshness,
							detail,
						});
					}
					if (freshness === "stale") {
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
		const unique = new Map<string, (typeof candidates)[number]>();
		for (const candidate of candidates) {
			const key = conditionKey(
				input.scopeId,
				candidate.condition,
				candidate.entityKey,
				candidate.fromSupervisor,
			);
			const prior = unique.get(key);
			if (prior) dedupedObservations++;
			if (
				!prior ||
				(candidate.severity === "critical" && prior.severity !== "critical") ||
				(candidate.severity === prior.severity &&
					candidateBlocks.has(candidate) &&
					!candidateBlocks.has(prior))
			)
				unique.set(key, candidate);
		}
		// Missing entities are not proof of recovery. A complete inventory can
		// retire an absent entity, including a resolved approval or settled receipt.
		const coverage = probeData?.requiredEvidencePresent;
		function missingSurface(f: InternalFinding): EvidenceGap["surface"] | null {
			const id = f.entityKey;
			if (f.dedupeKey === conditionKey(input.scopeId, f.condition, id, true)) {
				return processes.some((p) => p.mandateId === id) ? null : "process";
			}
			switch (f.condition) {
				case "disconnected_source":
					return coverage?.sources === true ||
						sources.some((s) => s.sourceId === id)
						? null
						: "source";
				case "expired_authority":
					return coverage?.authority === true ||
						probeData?.authorities?.some((a) => a.entityKey === id)
						? null
						: "authority";
				case "depleted_budget":
					return coverage?.budgets === true ||
						probeData?.budgets?.some(
							(b) => `${b.entityKey}:${b.resource}` === id,
						)
						? null
						: "budget";
				case "overdue_approval":
					return coverage?.approvals === true ||
						probeData?.approvals?.some((a) => a.entityKey === id)
						? null
						: "approval";
				case "uncertain_operation":
					return coverage?.uncertainOperations === true ||
						probeData?.uncertainOperations?.some((o) => o.operationId === id)
						? null
						: "uncertain_operation";
				case "lost_worker":
					return "process";
			}
		}
		const surfaces = {
			disconnected_source: "source",
			expired_authority: "authority",
			overdue_approval: "approval",
			uncertain_operation: "uncertain_operation",
			depleted_budget: "budget",
			lost_worker: "process",
		} as const;

		for (const [key, existing] of [...activeFindings.entries()]) {
			if (existing.scopeId !== input.scopeId) continue;
			if (unique.has(key)) continue;
			const missing = missingSurface(existing);
			if (missing) {
				evidenceGaps.push({
					surface: missing,
					entityKey: existing.entityKey,
					state: "missing",
					ageMs: null,
					reason: "Previously blocked entity missing from partial observation",
				});
				pendingProofs.push(`missing_entity:${missing}:${existing.entityKey}`);
			}
			const supervisorFinding =
				key ===
				conditionKey(
					input.scopeId,
					existing.condition,
					existing.entityKey,
					true,
				);
			const surface = supervisorFinding
				? "process"
				: surfaces[existing.condition];
			const gaps = evidenceGaps.filter(
				(g) => g.surface === surface && g.entityKey === existing.entityKey,
			);
			const unavailable =
				missing ||
				missingConditions.has(
					supervisorFinding ? "lost_worker" : existing.condition,
				);
			if (unavailable || gaps.length) {
				const evidenceState =
					unavailable || gaps.some((g) => g.state === "missing")
						? "missing"
						: "stale";
				existing.evidenceState = evidenceState;
				// The age of the new observation does not date the retained fault.
				existing.ageMs = null;
				const block = priorBlocks.get(key);
				if (block) blockedWork.push({ ...block, ageMs: null, evidenceState });
				continue;
			}
			priorBlocks.delete(key);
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

		let capacityBlocked = false;
		for (const [dedupeKey, candidate] of [...unique].sort(
			(a, b) =>
				Number(b[1].severity === "critical") -
				Number(a[1].severity === "critical"),
		)) {
			const existing = activeFindings.get(dedupeKey);
			const block = candidateBlocks.get(candidate);
			if (block) blockedWork.push(block);
			if (existing || activeFindings.size < maxFindings) {
				if (block) priorBlocks.set(dedupeKey, { ...block });
				else priorBlocks.delete(dedupeKey);
			}
			if (!existing) {
				if (activeFindings.size >= maxFindings) {
					// Never evict unresolved evidence to make room for another fault.
					capacityBlocked = true;
					continue;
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

		if (capacityBlocked) {
			evidenceGaps.push({
				surface: "dependency",
				entityKey: input.scopeId,
				state: "missing",
				ageMs: null,
				reason:
					"Active finding capacity reached. Recheck after reconciliation.",
			});
			pendingProofs.push("finding_capacity_reached");
		}
		const scopedActive = [...activeFindings.values()]
			.filter((finding) => finding.scopeId === input.scopeId)
			.map((finding) => ({ ...finding }));

		const receipt = input.shortIdle;
		const scopedIdle =
			receipt &&
			receipt.scope === scope &&
			receipt.scopeId === input.scopeId &&
			receipt.horizon === "short"
				? assessShortIdle(receipt)
				: null;
		const idleTime = classifyFreshness(
			scopedIdle?.observedAt ?? null,
			nowMs,
			dependencyFreshnessMs,
		);
		const validIdle = idleTime.freshness === "fresh";
		if (receipt && idleTime.freshness !== "fresh")
			evidenceGaps.push({
				surface: "short_idle",
				entityKey: input.scopeId,
				state: idleTime.freshness,
				ageMs: idleTime.ageMs,
				reason:
					idleTime.freshness === "stale"
						? "Short idle receipt stale"
						: "Short idle receipt scope, horizon or timestamp invalid",
			});
		const shortIdle =
			scopedIdle && (validIdle || scopedIdle.status === "failed")
				? scopedIdle
				: pendingShortIdle(
						input.scopeId,
						scope,
						nowMs,
						receipt ? "invalid_short_idle" : "short_idle_not_measured",
					);
		const elapsedIdle = pendingElapsedIdle(
			scope,
			DEFAULT_ELAPSED_DAY_MS,
			"elapsed_24h_observation_not_executed",
		);

		if (validIdle && shortIdle.missingProofs.length)
			evidenceGaps.push({
				surface: "short_idle",
				entityKey: input.scopeId,
				state: "missing",
				ageMs: null,
				reason: "Incomplete short idle measurements",
			});
		if (shortIdle.missingProofs.length) {
			for (const proof of shortIdle.missingProofs) {
				if (!pendingProofs.includes(proof)) pendingProofs.push(proof);
			}
		}
		if (elapsedIdle.status === "pending") {
			for (const proof of elapsedIdle.missingProofs) {
				if (!pendingProofs.includes(proof)) pendingProofs.push(proof);
			}
		}

		const hasCritical =
			candidates.some((f) => f.severity === "critical") ||
			scopedActive.some((f) => f.severity === "critical");
		const hasAnyFinding = scopedActive.length > 0;
		const hasUnavailableDep = dependencies.some(
			(d) => d.status === "unavailable",
		);
		const hasDegradedDep = dependencies.some((d) => d.status === "degraded");
		const anyRunning = processes.some((p) => p.state === "running");

		function idleZero(
			measured: number | null | undefined,
			delta: number | null,
		) {
			if (
				(validCounter(delta) && delta > 0) ||
				(validCounter(measured) && measured > 0)
			)
				return false;
			if (
				(delta != null && !validCounter(delta)) ||
				(measured != null && !validCounter(measured))
			)
				return null;
			if (measured === 0 && !pendingProofs.includes("operational_probe_failed"))
				return true;
			return shortIdle.status === "passed" ? delta === 0 : null;
		}
		const zeroIdleModelSpend = idleZero(
			probeData?.idleModelSpend,
			shortIdle.modelSpendDelta,
		);
		const noUnsolicitedNotices = idleZero(
			probeData?.unsolicitedNotices,
			shortIdle.unsolicitedNoticesDelta,
		);
		if (
			!anyRunning &&
			(zeroIdleModelSpend === null || noUnsolicitedNotices === null)
		) {
			const counters = classifyFreshness(
				probeData?.observedAt ?? null,
				nowMs,
				dependencyFreshnessMs,
			);
			const staleCounters =
				counters.freshness === "stale" &&
				validCounter(probeData?.idleModelSpend) &&
				validCounter(probeData?.unsolicitedNotices);
			evidenceGaps.push({
				surface: "short_idle",
				entityKey: input.scopeId,
				state: staleCounters ? "stale" : "missing",
				ageMs: staleCounters ? counters.ageMs : null,
				reason: "Idle spend or notice evidence unavailable",
			});
			if (zeroIdleModelSpend === null) pendingProofs.push("idle_spend_unknown");
			if (noUnsolicitedNotices === null)
				pendingProofs.push("idle_notices_unknown");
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

		let overallStatus: OverallHealthStatus;
		if (
			zeroIdleModelSpend === false ||
			noUnsolicitedNotices === false ||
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

		const expiredAccessBlocked =
			candidates.some((f) => f.condition === "expired_authority") ||
			scopedActive.some((f) => f.condition === "expired_authority")
				? probeData?.protectedDetailsWithheld === true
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
		planRecovery,
		processHook,
		statusLedger,
	};
}
