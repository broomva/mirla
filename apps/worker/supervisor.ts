// Bounded, opt-in local supervisor for existing worker and agent contracts.
// No installed service, background daemon, external transport or live provider.
import type { Change } from "../../packages/commitments/events";
import { ExecutionDenied } from "../../packages/identity";

export type SupervisorDispatchMode = "request" | "wake" | "defer";
export type SupervisorMandateState =
	| "idle"
	| "running"
	| "backoff"
	| "uncertain"
	| "stale_authority"
	| "cancelled"
	| "exhausted"
	| "stopped";

export type SupervisorDispatchResult = {
	status: string;
	reason?: string;
	gaps?: readonly { subscription: string; missing: number }[];
};

export type SupervisorScheduleItem = {
	id: string;
	at: Date | null;
	expiresAt: Date;
	reason: string;
};

export type SupervisorReceiveResult = {
	wakes: string[];
	gaps: readonly { subscription: string; missing: number }[];
};

export type SupervisorIntakeResult =
	| ({ status: "accepted" } & SupervisorReceiveResult)
	| { status: "child_lost"; wakes: string[]; gaps: readonly [] }
	| { status: "denied"; wakes: string[]; gaps: readonly [] }
	| {
			status: "ignored";
			reason: SupervisorMandateState;
			wakes: readonly [];
			gaps: readonly [];
	  };

export class SupervisorChildLostError extends Error {
	constructor(
		message: string,
		readonly phase: "startup" | "receive" | "dispatch" | "next",
		readonly code: number | null = null,
		readonly signal: string | number | null = null,
	) {
		super(message);
		this.name = "SupervisorChildLostError";
	}
}

export class ProviderUnavailableError extends Error {
	constructor(message = "Provider unavailable") {
		super(message);
		this.name = "ProviderUnavailableError";
	}
}

// Reuses the existing createWorker / createAgent / listener contract.
export interface SupervisorSession {
	receive?(
		change: Change,
		signature: Uint8Array,
	): Promise<SupervisorReceiveResult>;
	dispatch(
		signal: AbortSignal,
		mode?: SupervisorDispatchMode,
	): Promise<SupervisorDispatchResult>;
	next(): Promise<SupervisorScheduleItem[]>;
	nextRecoveryAt?(): Promise<Date | null>;
	close?(timeoutMs?: number): Promise<void>;
}

export interface SupervisorMandate {
	id: string;
	open(
		attempt: number,
		signal: AbortSignal,
	): Promise<SupervisorSession> | SupervisorSession;
	nextRecoveryAt?(): Promise<Date | null>;
}

export interface SupervisorEvent {
	type:
		| "started"
		| "mandate_opened"
		| "intake"
		| "dispatch_start"
		| "dispatch_done"
		| "backoff"
		| "stale_authority"
		| "uncertain"
		| "exhausted"
		| "cancelled"
		| "stopped";
	mandateId?: string;
	status?: string;
	reason?: string;
	delayMs?: number;
	attempt?: number;
	at: number;
}

export interface SupervisorOptions {
	enabled: boolean;
	clock?: () => Date;
	maxConcurrent?: number;
	maxCycles?: number;
	maxRestarts?: number;
	baseBackoffMs?: number;
	maxBackoffMs?: number;
	maxDurationMs?: number;
	shutdownTimeoutMs?: number;
	timerMarginMs?: number;
	onEvent?: (event: SupervisorEvent) => void;
}

export interface MandateSnapshot {
	cleanupPending: boolean;
	id: string;
	state: SupervisorMandateState;
	spawns: number;
	restarts: number;
	dispatches: number;
	wakes: number;
	timerWakes: number;
	providerRetries: number;
	consecutiveFailures: number;
	lastStatus: string | null;
	nextTimerAt: number | null;
	nextRetryAt: number | null;
	backoffWaits: number[];
}

export interface SupervisorSnapshot {
	status: "disabled" | "ready" | "running" | "stopped";
	cycles: number;
	active: number;
	spawns: number;
	restarts: number;
	dispatches: number;
	wakes: number;
	timerWakes: number;
	providerRetries: number;
	mandates: Record<string, MandateSnapshot>;
}

export interface ShortIdleMeasurement {
	window: "short";
	elapsedWallMs: number;
	elapsedMonoMs: number;
	cyclesDelta: number;
	spawnsDelta: number;
	dispatchesDelta: number;
	wakesDelta: number;
	timerWakesDelta: number;
	restartsDelta: number;
	busyLoop: boolean;
}

type PendingRequest = {
	resolve: (result: SupervisorDispatchResult) => void;
	reject: (error: unknown) => void;
};

type InternalMandate = {
	spec: SupervisorMandate;
	state: SupervisorMandateState;
	session: SupervisorSession | null;
	opening: Promise<SupervisorSession> | null;
	intakeController: AbortController;
	controller: AbortController | null;
	pendingWake: boolean;
	pendingRequest: boolean;
	requestWaiters: PendingRequest[];
	recoveryMode: "wake" | "request" | "inspect";
	leaseRetryCount: number;
	leaseWaitEnd: Date | null;
	nextTimerAt: Date | null;
	nextRetryAt: Date | null;
	spawns: number;
	restarts: number;
	dispatches: number;
	wakes: number;
	timerWakes: number;
	providerRetries: number;
	consecutiveFailures: number;
	lastStatus: string | null;
	backoffWaits: number[];
	closing: boolean;
	sessionClosing: boolean;
	closeFailed: boolean;
	shutdown: Promise<void> | null;
	startupDone: boolean;
	inFlight: Promise<void> | null;
	intakeInFlight: Promise<void> | null;
};

function boundedInt(name: string, value: number, min: number, max: number) {
	if (!Number.isSafeInteger(value) || value < min || value > max)
		throw Error(`Invalid supervisor bound: ${name}`);
	return value;
}

function validId(id: string) {
	if (
		typeof id !== "string" ||
		!id.trim() ||
		id.length > 128 ||
		id.includes("\0")
	)
		throw Error("Invalid mandate identifier");
	return id;
}

function earliestTimer(items: readonly SupervisorScheduleItem[]): Date | null {
	let earliest: Date | null = null;
	for (const item of items) {
		if (!(item.at instanceof Date) || !Number.isFinite(item.at.getTime()))
			continue;
		if (!earliest || item.at.getTime() < earliest.getTime()) earliest = item.at;
	}
	return earliest;
}

function isStaleAuthorityStatus(status: string) {
	return status === "denied" || status === "reassess";
}

function isUncertainStatus(status: string) {
	return status === "uncertain" || status === "pending";
}

function isUnavailableStatus(status: string) {
	return status === "unavailable";
}

export function createSupervisor(options: SupervisorOptions) {
	if (!options || typeof options.enabled !== "boolean")
		throw Error("Explicit opt-in boolean required");
	const enabled = options.enabled;
	const clock = options.clock ?? (() => new Date());
	const maxConcurrent = boundedInt(
		"maxConcurrent",
		options.maxConcurrent ?? 4,
		1,
		64,
	);
	const maxCycles = boundedInt(
		"maxCycles",
		options.maxCycles ?? 1000,
		1,
		100_000,
	);
	const maxRestarts = boundedInt(
		"maxRestarts",
		options.maxRestarts ?? 3,
		0,
		20,
	);
	const baseBackoffMs = boundedInt(
		"baseBackoffMs",
		options.baseBackoffMs ?? 25,
		1,
		60_000,
	);
	const maxBackoffMs = boundedInt(
		"maxBackoffMs",
		options.maxBackoffMs ?? 500,
		baseBackoffMs,
		300_000,
	);
	const maxDurationMs = boundedInt(
		"maxDurationMs",
		options.maxDurationMs ?? 30_000,
		100,
		300_000,
	);
	const shutdownTimeoutMs = boundedInt(
		"shutdownTimeoutMs",
		options.shutdownTimeoutMs ?? 2_000,
		10,
		30_000,
	);
	const timerMarginMs = boundedInt(
		"timerMarginMs",
		options.timerMarginMs ?? 15,
		0,
		5_000,
	);

	let status: SupervisorSnapshot["status"] = enabled ? "ready" : "disabled";
	let cycles = 0;
	let active = 0;
	let rootController: AbortController | null = null;
	let wakeTimer: ReturnType<typeof setTimeout> | null = null;
	let durationTimer: ReturnType<typeof setTimeout> | null = null;
	let loopPromise: Promise<void> | null = null;
	let wakeResolver: (() => void) | null = null;
	let stopPromise: Promise<SupervisorSnapshot> | null = null;

	const mandates = new Map<string, InternalMandate>();
	const waiters = new Set<() => void>();

	function notifyWaiters() {
		for (const notify of [...waiters]) notify();
	}

	function emit(event: Omit<SupervisorEvent, "at">) {
		if (options.onEvent) {
			const stamped = { ...event, at: clock().getTime() };
			try {
				void Promise.resolve(options.onEvent(stamped)).catch(() => {});
			} catch {
				// Diagnostic observers must never interrupt scheduling or cleanup.
			}
		}
		notifyWaiters();
	}

	function nudge() {
		if (wakeTimer) {
			clearTimeout(wakeTimer);
			wakeTimer = null;
		}
		const resolve = wakeResolver;
		wakeResolver = null;
		resolve?.();
	}

	function mandateSnapshot(m: InternalMandate): MandateSnapshot {
		return {
			id: m.spec.id,
			cleanupPending: m.closing || m.sessionClosing || m.closeFailed,
			state: m.state,
			spawns: m.spawns,
			restarts: m.restarts,
			dispatches: m.dispatches,
			wakes: m.wakes,
			timerWakes: m.timerWakes,
			providerRetries: m.providerRetries,
			consecutiveFailures: m.consecutiveFailures,
			lastStatus: m.lastStatus,
			nextTimerAt: m.nextTimerAt ? m.nextTimerAt.getTime() : null,
			nextRetryAt: m.nextRetryAt ? m.nextRetryAt.getTime() : null,
			backoffWaits: [...m.backoffWaits],
		};
	}

	function snapshot(): SupervisorSnapshot {
		let spawns = 0,
			restarts = 0,
			dispatches = 0,
			wakes = 0,
			timerWakes = 0,
			providerRetries = 0;
		const items: Record<string, MandateSnapshot> = {};
		for (const [id, m] of mandates) {
			spawns += m.spawns;
			restarts += m.restarts;
			dispatches += m.dispatches;
			wakes += m.wakes;
			timerWakes += m.timerWakes;
			providerRetries += m.providerRetries;
			items[id] = mandateSnapshot(m);
		}
		return {
			status,
			cycles,
			active,
			spawns,
			restarts,
			dispatches,
			wakes,
			timerWakes,
			providerRetries,
			mandates: items,
		};
	}

	function settleWaiters(
		m: InternalMandate,
		result: SupervisorDispatchResult,
		count = m.requestWaiters.length,
	) {
		const batch = m.requestWaiters.splice(0, count);
		for (const waiter of batch) waiter.resolve(result);
	}

	async function closeSession(m: InternalMandate) {
		const session = m.session;
		m.session = null;
		if (!session?.close) return;
		m.sessionClosing = true;
		try {
			await session.close(shutdownTimeoutMs);
		} catch {
			m.closeFailed = true;
		} finally {
			m.sessionClosing = false;
			notifyWaiters();
			if (m.state === "backoff" && m.nextRetryAt) nudge();
		}
	}

	async function ensureSession(
		m: InternalMandate,
		signal: AbortSignal,
	): Promise<SupervisorSession> {
		if (m.session) return m.session;
		signal.throwIfAborted();
		if (m.opening) return m.opening;
		const opening = Promise.withResolvers<SupervisorSession>();
		m.opening = opening.promise;
		opening.resolve(openSession(m, signal));
		try {
			return await m.opening;
		} finally {
			m.opening = null;
		}
	}

	async function openSession(m: InternalMandate, signal: AbortSignal) {
		m.spawns++;
		const attempt = m.spawns;
		const opened = await m.spec.open(attempt, signal);
		if (signal.aborted || isTerminal(m) || status !== "running") {
			try {
				await opened.close?.(shutdownTimeoutMs);
			} catch {
				m.closeFailed = true;
			}
			throw Error("Supervisor stopped");
		}
		m.session = opened;
		emit({ type: "mandate_opened", mandateId: m.spec.id, attempt });
		return opened;
	}

	async function park(
		m: InternalMandate,
		state: "stale_authority" | "uncertain" | "exhausted",
		result: SupervisorDispatchResult,
		attempt?: number,
	) {
		if (m.shutdown || status !== "running" || isTerminal(m)) return;
		m.state = state;
		m.pendingWake = false;
		m.pendingRequest = false;
		m.nextTimerAt = null;
		m.nextRetryAt = null;
		m.lastStatus = result.status;
		settleWaiters(m, result);
		if (state === "stale_authority")
			m.controller?.abort(new ExecutionDenied(result.reason ?? "denied"));
		else if (state === "exhausted")
			m.controller?.abort(Error("Supervisor retries exhausted"));
		// Publish terminal state only once cleanup is visible to synchronous observers.
		const cleanup = closeSession(m);
		emit({
			type: state,
			mandateId: m.spec.id,
			status: result.status,
			reason: result.reason,
			...(attempt === undefined ? {} : { attempt }),
		});
		await cleanup;
	}

	async function probeRecoveryAt(m: InternalMandate): Promise<Date | null> {
		const session = m.session;
		for (const owner of [session, m.spec]) {
			if (!owner?.nextRecoveryAt) continue;
			try {
				const value = await owner.nextRecoveryAt();
				return value instanceof Date && Number.isFinite(value.getTime())
					? value
					: null;
			} catch (error) {
				if (!(error instanceof SupervisorChildLostError) || owner !== session)
					return null;
				if (m.session === session) await closeSession(m);
				if (m.shutdown || isTerminal(m) || m.session !== null) return null;
			}
		}
		return null;
	}

	async function scheduleBackoff(
		m: InternalMandate,
		kind: "child_lost" | "unavailable",
		mode: "wake" | "request" | "inspect",
		reason: string,
		knownLeaseEnd?: Date,
	) {
		if (
			m.shutdown ||
			status !== "running" ||
			(m.state !== "idle" &&
				m.state !== "running" &&
				!(m.state === "backoff" && m.leaseWaitEnd && kind === "child_lost"))
		)
			return;
		m.leaseWaitEnd = null;
		m.consecutiveFailures++;
		if (m.consecutiveFailures > maxRestarts) {
			await park(
				m,
				"exhausted",
				{
					status: kind === "unavailable" ? "unavailable" : "exhausted",
					reason,
				},
				m.consecutiveFailures,
			);
			return;
		}
		// Claim this failure before yielding. Intake and dispatch can share a lost child.
		m.state = "backoff";
		m.nextRetryAt = null;
		m.recoveryMode = mode;
		if (kind === "child_lost") {
			m.controller?.abort(Error("Supervisor session lost"));
			await closeSession(m);
		}
		if (m.shutdown || status !== "running" || stateOf(m) !== "backoff") return;
		const exp = Math.min(
			maxBackoffMs,
			baseBackoffMs * 2 ** (m.consecutiveFailures - 1),
		);
		const nowMs = clock().getTime();
		let targetMs = nowMs + exp;
		const leaseEnd =
			mode === "inspect" ? null : (knownLeaseEnd ?? (await probeRecoveryAt(m)));
		if (m.shutdown || status !== "running" || stateOf(m) !== "backoff") return;
		if (leaseEnd && leaseEnd.getTime() > nowMs) {
			targetMs = Math.max(targetMs, leaseEnd.getTime() + timerMarginMs);
		}
		const delayMs = Math.max(1, targetMs - nowMs);
		if (kind === "child_lost") m.restarts++;
		else m.providerRetries++;
		m.backoffWaits.push(delayMs);
		m.nextRetryAt = new Date(targetMs);
		m.lastStatus = kind;
		emit({
			type: "backoff",
			mandateId: m.spec.id,
			status: kind,
			reason,
			delayMs,
			attempt: m.consecutiveFailures,
		});
		nudge();
	}

	function isTerminal(m: InternalMandate) {
		return (
			m.state === "cancelled" ||
			m.state === "stale_authority" ||
			m.state === "uncertain" ||
			m.state === "exhausted" ||
			m.state === "stopped"
		);
	}

	function nextModeFor(m: InternalMandate, nowMs: number) {
		if (m.state === "running" || m.shutdown || m.sessionClosing || m.inFlight)
			return null;
		if (isTerminal(m)) return null;
		if (m.state === "backoff") {
			if (m.nextRetryAt && m.nextRetryAt.getTime() <= nowMs)
				return { mode: m.recoveryMode, trigger: "backoff" as const };
			return null;
		}
		if (m.pendingRequest)
			return { mode: "request" as const, trigger: "request" as const };
		if (!m.startupDone)
			return { mode: "wake" as const, trigger: "startup" as const };
		if (m.pendingWake)
			return { mode: "wake" as const, trigger: "wake" as const };
		if (m.nextTimerAt && m.nextTimerAt.getTime() <= nowMs)
			return { mode: "wake" as const, trigger: "timer" as const };
		return null;
	}

	function stateOf(m: InternalMandate): SupervisorMandateState {
		return m.state;
	}

	async function executeMandate(
		m: InternalMandate,
		mode: "wake" | "request" | "inspect",
		trigger: "startup" | "wake" | "request" | "timer" | "backoff",
	) {
		const controller = new AbortController();
		const onRootAbort = () => controller.abort(rootController?.signal.reason);
		rootController?.signal.addEventListener("abort", onRootAbort, {
			once: true,
		});
		if (rootController?.signal.aborted) onRootAbort();

		m.controller = controller;
		m.state = "running";
		m.recoveryMode = mode;
		const requestCount = mode === "request" ? m.requestWaiters.length : 0;
		if (mode === "wake") {
			// Intake may lose a child before the first dispatch gets capacity.
			// Its recovery wake drains the same durable work as startup.
			m.startupDone = true;
			m.pendingWake = false;
		}
		if (mode === "request") m.pendingRequest = false;
		if (trigger === "timer") {
			m.timerWakes++;
			m.nextTimerAt = null;
		}
		if (trigger === "backoff") {
			m.nextRetryAt = null;
			m.leaseWaitEnd = null;
		}

		active++;
		let activeSession: SupervisorSession | null = null;
		try {
			const opening = ensureSession(m, controller.signal);
			if (mode !== "inspect")
				emit({ type: "dispatch_start", mandateId: m.spec.id, reason: trigger });
			const session = await opening;
			activeSession = session;
			if (
				controller.signal.aborted ||
				m.session !== session ||
				stateOf(m) !== "running"
			)
				return;
			if (mode !== "inspect") {
				m.dispatches++;
				const result = await session.dispatch(controller.signal, mode);
				if (stateOf(m) !== "running" || controller.signal.aborted) {
					if (stateOf(m) === "cancelled")
						settleWaiters(m, { status: "cancelled" }, requestCount);
					return;
				}

				m.lastStatus = result.status;
				if (isStaleAuthorityStatus(result.status)) {
					await park(m, "stale_authority", {
						status: "denied",
						reason: result.reason ?? result.status,
					});
					return;
				}

				if (isUncertainStatus(result.status)) {
					await park(m, "uncertain", result);
					return;
				}

				if (isUnavailableStatus(result.status)) {
					await scheduleBackoff(
						m,
						"unavailable",
						mode,
						result.reason ?? "Provider unavailable",
					);
					return;
				}

				// If recovery woke slightly before DB clock_timestamp() crossed lease_end,
				// wait once until the exact lease expiry instead of dropping recovery.
				if (trigger === "backoff" && result.status === "idle") {
					const leaseEnd = await probeRecoveryAt(m);
					if (m.shutdown || status !== "running" || stateOf(m) !== "running")
						return;
					if (
						leaseEnd &&
						leaseEnd.getTime() > clock().getTime() &&
						m.session !== session
					) {
						// A lost replacement consumes a restart, even if the host still sees a live lease.
						await scheduleBackoff(
							m,
							"child_lost",
							mode,
							"Lost child during lease probe",
							leaseEnd,
						);
						return;
					}
					if (
						leaseEnd &&
						leaseEnd.getTime() > clock().getTime() &&
						m.leaseRetryCount < 1
					) {
						m.leaseRetryCount++;
						m.leaseWaitEnd = new Date(leaseEnd.getTime());
						m.state = "backoff";
						m.nextRetryAt = new Date(leaseEnd.getTime() + timerMarginMs);
						nudge();
						return;
					}
				}

				// The dispatch is settled. Retry only the timer read if its child disappears.
				settleWaiters(m, result, requestCount);
				emit({
					type: "dispatch_done",
					mandateId: m.spec.id,
					status: result.status,
					reason: trigger,
				});
				m.consecutiveFailures = 0;
				m.leaseRetryCount = 0;
				m.recoveryMode = "inspect";
			}
			if (m.session !== session) {
				// A lease probe lost the child after an idle dispatch. Only inspection remains.
				await scheduleBackoff(
					m,
					"child_lost",
					"inspect",
					"Lost child during lease probe",
				);
				return;
			}
			const items = await session.next();
			if (m.shutdown || m.session !== session || stateOf(m) !== "running")
				return;
			m.nextTimerAt = earliestTimer(items);
			m.consecutiveFailures = 0;
			m.state = "idle";
		} catch (error) {
			if (stateOf(m) === "cancelled" || status !== "running") {
				settleWaiters(
					m,
					{ status: stateOf(m) === "cancelled" ? "cancelled" : "stopped" },
					requestCount,
				);
				return;
			}
			if (
				stateOf(m) !== "running" ||
				(activeSession && m.session !== activeSession)
			)
				return;
			if (error instanceof ExecutionDenied) {
				await park(m, "stale_authority", {
					status: "denied",
					reason: error.message,
				});
				return;
			}
			if (error instanceof SupervisorChildLostError) {
				await scheduleBackoff(m, "child_lost", m.recoveryMode, error.message);
				return;
			}
			if (error instanceof ProviderUnavailableError) {
				await scheduleBackoff(m, "unavailable", m.recoveryMode, error.message);
				return;
			}
			// Unexpected fatal error parks the mandate without busy-looping.
			await park(m, "exhausted", {
				status: "error",
				reason: error instanceof Error ? error.message : String(error),
			});
		} finally {
			rootController?.signal.removeEventListener("abort", onRootAbort);
			m.controller = null;
			m.inFlight = null;
			active--;
			const nowMs = clock().getTime();
			let needsLoop = nextDeadlineMs() !== null;
			if (!needsLoop) {
				for (const candidate of mandates.values()) {
					if (nextModeFor(candidate, nowMs)) {
						needsLoop = true;
						break;
					}
				}
			}
			notifyWaiters();
			if (needsLoop) nudge();
		}
	}

	function nextDeadlineMs(): number | null {
		let earliest: number | null = null;
		for (const m of mandates.values()) {
			if (
				m.inFlight ||
				m.sessionClosing ||
				m.state === "running" ||
				isTerminal(m)
			)
				continue;
			const candidate =
				m.state === "backoff"
					? m.nextRetryAt?.getTime()
					: m.nextTimerAt?.getTime();
			if (candidate !== undefined && candidate !== null) {
				if (earliest === null || candidate < earliest) earliest = candidate;
			}
		}
		return earliest;
	}

	function waitForNextEvent(delayMs: number | null): Promise<void> {
		return new Promise((resolve) => {
			wakeResolver = resolve;
			// The host stops independently. Longer waits can overflow platform timers.
			if (delayMs !== null && delayMs <= maxDurationMs) {
				wakeTimer = setTimeout(() => {
					wakeTimer = null;
					const done = wakeResolver;
					wakeResolver = null;
					done?.();
				}, delayMs);
			}
		});
	}

	async function runLoop() {
		while (status === "running" && !rootController?.signal.aborted) {
			if (cycles >= maxCycles) {
				void stop();
				return;
			}
			cycles++;
			const nowMs = clock().getTime();
			let startedAny = false;
			for (const m of mandates.values()) {
				if (active >= maxConcurrent) break;
				const next = nextModeFor(m, nowMs);
				if (!next) continue;
				startedAny = true;
				// A factory or dispatch observer can synchronously request shutdown.
				// Publish the turn before invoking either callback.
				const turn = Promise.withResolvers<void>();
				m.inFlight = turn.promise;
				turn.resolve(executeMandate(m, next.mode, next.trigger));
			}
			if (startedAny) {
				// Yield so started tasks register their state before inspecting deadlines.
				await Promise.resolve();
			}
			if (status !== "running" || rootController?.signal.aborted) break;

			// If work is ready and concurrency is available right now, dispatch immediately.
			const checkNow = clock().getTime();
			let readyNow = false;
			if (active < maxConcurrent) {
				for (const m of mandates.values()) {
					if (nextModeFor(m, checkNow)) {
						readyNow = true;
						break;
					}
				}
			}
			if (readyNow) continue;

			// Completion nudges the loop when capacity becomes available.
			const deadline = active < maxConcurrent ? nextDeadlineMs() : null;
			const delayMs =
				deadline === null
					? null
					: Math.max(
							1,
							deadline - checkNow + (deadline > checkNow ? timerMarginMs : 0),
						);
			await waitForNextEvent(delayMs);
		}
	}

	function requireMandate(id: string): InternalMandate {
		const m = mandates.get(id);
		if (!m) throw Error(`Unknown mandate: ${id}`);
		return m;
	}

	function register(spec: SupervisorMandate) {
		if (status === "stopped") throw Error("Supervisor stopped");
		const id = validId(spec.id);
		if (mandates.has(id)) throw Error(`Duplicate mandate: ${id}`);
		const entry: InternalMandate = {
			spec,
			state: enabled ? "idle" : "stopped",
			session: null,
			opening: null,
			intakeController: new AbortController(),
			controller: null,
			pendingWake: false,
			pendingRequest: false,
			requestWaiters: [],
			recoveryMode: "wake",
			leaseRetryCount: 0,
			leaseWaitEnd: null,
			nextTimerAt: null,
			nextRetryAt: null,
			spawns: 0,
			restarts: 0,
			dispatches: 0,
			wakes: 0,
			timerWakes: 0,
			providerRetries: 0,
			consecutiveFailures: 0,
			lastStatus: null,
			backoffWaits: [],
			closing: false,
			sessionClosing: false,
			closeFailed: false,
			shutdown: null,
			startupDone: false,
			inFlight: null,
			intakeInFlight: null,
		};
		mandates.set(id, entry);
		if (status === "running") nudge();
	}

	async function start(): Promise<SupervisorSnapshot> {
		if (!enabled) return snapshot();
		if (status !== "ready")
			throw Error(`Cannot start supervisor from state: ${status}`);
		status = "running";
		rootController = new AbortController();
		durationTimer = setTimeout(() => {
			void stop();
		}, maxDurationMs);
		emit({ type: "started" });
		loopPromise = runLoop();
		return snapshot();
	}

	async function receive(
		mandateId: string,
		change: Change,
		signature: Uint8Array,
	): Promise<SupervisorIntakeResult> {
		if (!enabled) throw Error("Supervisor is disabled");
		if (status !== "running") throw Error("Supervisor is not running");
		const m = requireMandate(mandateId);
		// A running turn owns its session until it finishes inspecting the lease.
		// If the child disappears, only recovery may open its replacement.
		if (m.state === "running" && !m.session && !m.opening) {
			return { status: "ignored", reason: "backoff", wakes: [], gaps: [] };
		}
		if (m.state === "backoff" || isTerminal(m)) {
			return { status: "ignored", reason: m.state, wakes: [], gaps: [] };
		}
		const signal = m.intakeController.signal;
		// Publish intake before a synchronous factory can request shutdown.
		const intake = Promise.withResolvers<void>();
		const tracked = intake.promise;
		const outstanding = m.intakeInFlight
			? Promise.all([m.intakeInFlight, tracked]).then(() => undefined)
			: tracked;
		m.intakeInFlight = outstanding;
		void outstanding.then(() => {
			if (m.intakeInFlight === outstanding) m.intakeInFlight = null;
		});
		const intakeWork = (async (): Promise<SupervisorIntakeResult> => {
			let activeSession: SupervisorSession | null = null;
			try {
				const session = await ensureSession(m, signal);
				activeSession = session;
				if (m.shutdown || isTerminal(m))
					return { status: "ignored", reason: m.state, wakes: [], gaps: [] };
				if (m.session !== session || stateOf(m) === "backoff")
					return { status: "ignored", reason: "backoff", wakes: [], gaps: [] };
				if (!session.receive)
					throw Error(`Mandate ${mandateId} has no signed event receiver`);
				const accepted = await session.receive(change, signature);
				if (m.shutdown || isTerminal(m))
					return { status: "ignored", reason: m.state, wakes: [], gaps: [] };
				if (accepted.wakes.length > 0 || accepted.gaps.length > 0) {
					m.wakes += accepted.wakes.length;
					m.pendingWake = true;
					emit({
						type: "intake",
						mandateId,
						status: "accepted",
					});
					nudge();
				}
				return {
					status: "accepted",
					wakes: accepted.wakes,
					gaps: accepted.gaps,
				};
			} catch (error) {
				if (m.shutdown || isTerminal(m))
					return { status: "ignored", reason: m.state, wakes: [], gaps: [] };
				if (error instanceof ExecutionDenied) {
					await park(m, "stale_authority", {
						status: "denied",
						reason: error.message,
					});
					return { status: "denied", wakes: [], gaps: [] };
				}
				if (error instanceof SupervisorChildLostError) {
					// Dispatch may already have claimed the loss and detached this session.
					// Drain possibly committed intake without changing the request retry mode.
					if (
						activeSession &&
						!m.shutdown &&
						["running", "backoff", "idle"].includes(m.state) &&
						m.recoveryMode !== "wake"
					) {
						m.pendingWake = true;
						nudge();
					}
					if (
						activeSession &&
						m.session === activeSession &&
						m.state === "backoff"
					) {
						// Provider retries already consumed an allowance. A lease wait did not.
						if (m.leaseWaitEnd) {
							await scheduleBackoff(
								m,
								"child_lost",
								m.recoveryMode,
								error.message,
								m.leaseWaitEnd,
							);
						} else {
							await closeSession(m);
						}
					} else if (!activeSession || m.session === activeSession) {
						await scheduleBackoff(
							m,
							"child_lost",
							m.state === "running" ? m.recoveryMode : "wake",
							error.message,
						);
					}
					return { status: "child_lost", wakes: [], gaps: [] };
				}
				throw error;
			}
		})();
		void intakeWork.then(
			() => intake.resolve(),
			() => intake.resolve(),
		);
		return intakeWork;
	}

	async function request(mandateId: string): Promise<SupervisorDispatchResult> {
		if (!enabled) throw Error("Supervisor is disabled");
		if (status !== "running") throw Error("Supervisor is not running");
		const m = requireMandate(mandateId);
		if (isTerminal(m)) {
			return { status: m.state };
		}
		return new Promise<SupervisorDispatchResult>((resolve, reject) => {
			m.requestWaiters.push({ resolve, reject });
			m.pendingRequest = true;
			nudge();
		});
	}

	function shutdownMandate(
		m: InternalMandate,
		terminal: "cancelled" | "stopped",
	) {
		if (m.shutdown) return m.shutdown;
		const shutdown = Promise.withResolvers<void>();
		m.shutdown = shutdown.promise;
		m.closing = true;
		if (
			terminal === "cancelled" ||
			["idle", "running", "backoff"].includes(m.state)
		)
			m.state = terminal;
		m.pendingWake = false;
		m.pendingRequest = false;
		m.nextTimerAt = null;
		m.nextRetryAt = null;
		settleWaiters(m, { status: terminal });
		m.controller?.abort(Error(terminal));
		m.intakeController.abort(Error(terminal));
		// Bound the caller's wait. Never infer cleanup merely from the deadline.
		shutdown.resolve(
			Promise.allSettled([closeSession(m), m.inFlight, m.intakeInFlight]).then(
				(results) => {
					m.closeFailed ||= results.some(
						(result) => result.status === "rejected",
					);
					m.closing = false;
					notifyWaiters();
				},
			),
		);
		return m.shutdown;
	}
	function boundedShutdown(cleanup: Promise<unknown>) {
		return new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, shutdownTimeoutMs);
			void cleanup.then(() => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	async function cancel(mandateId: string): Promise<MandateSnapshot> {
		if (!enabled) throw Error("Supervisor is disabled");
		const m = requireMandate(mandateId);
		const first = !m.shutdown;
		const cleanup = shutdownMandate(m, "cancelled");
		if (first) {
			m.lastStatus = "cancelled";
			emit({ type: "cancelled", mandateId, status: "cancelled" });
			nudge();
		}
		await boundedShutdown(cleanup);
		return mandateSnapshot(m);
	}

	async function waitFor(
		predicate: (snap: SupervisorSnapshot) => boolean,
		timeoutMs = 15_000,
	): Promise<SupervisorSnapshot> {
		const initial = snapshot();
		if (predicate(initial)) return initial;
		return new Promise<SupervisorSnapshot>((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | null = null;
			const check = () => {
				const current = snapshot();
				try {
					if (!predicate(current)) return;
				} catch (error) {
					cleanup();
					reject(error);
					return;
				}
				cleanup();
				resolve(current);
			};
			const cleanup = () => {
				waiters.delete(check);
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
			};
			timer = setTimeout(() => {
				cleanup();
				reject(Error("Timed out waiting for supervisor condition"));
			}, timeoutMs);
			waiters.add(check);
		});
	}

	function notifyClock() {
		if (status === "running") nudge();
	}

	async function measureIdle(
		durationMs: number,
		signal?: AbortSignal,
	): Promise<ShortIdleMeasurement> {
		if (!enabled) throw Error("Supervisor is disabled");
		if (status !== "running") throw Error("Supervisor is not running");
		boundedInt("durationMs", durationMs, 50, 10_000);
		const before = snapshot();
		const wallStart = Date.now();
		const monoStart = performance.now();
		await new Promise<void>((resolve, reject) => {
			if (signal?.aborted) {
				reject(signal.reason ?? Error("Aborted"));
				return;
			}
			const onAbort = () => {
				clearTimeout(timer);
				reject(signal?.reason ?? Error("Aborted"));
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			}, durationMs);
			signal?.addEventListener("abort", onAbort, { once: true });
		});
		const monoEnd = performance.now();
		const wallEnd = Date.now();
		const after = snapshot();
		const cyclesDelta = after.cycles - before.cycles;
		const spawnsDelta = after.spawns - before.spawns;
		const dispatchesDelta = after.dispatches - before.dispatches;
		const wakesDelta = after.wakes - before.wakes;
		const timerWakesDelta = after.timerWakes - before.timerWakes;
		const restartsDelta = after.restarts - before.restarts;
		return {
			window: "short",
			elapsedWallMs: wallEnd - wallStart,
			elapsedMonoMs: monoEnd - monoStart,
			cyclesDelta,
			spawnsDelta,
			dispatchesDelta,
			wakesDelta,
			timerWakesDelta,
			restartsDelta,
			busyLoop: cyclesDelta > 0 || spawnsDelta > 0 || dispatchesDelta > 0,
		};
	}

	async function stop(): Promise<SupervisorSnapshot> {
		if (!enabled) return snapshot();
		if (stopPromise) {
			await stopPromise;
			return snapshot();
		}
		status = "stopped";
		// Publish the shared completion before any abort hook can reenter stop().
		const completion = Promise.withResolvers<SupervisorSnapshot>();
		stopPromise = completion.promise;
		void finishStop().then(completion.resolve, completion.reject);
		return stopPromise;
	}

	async function finishStop() {
		if (durationTimer) {
			clearTimeout(durationTimer);
			durationTimer = null;
		}
		if (wakeTimer) {
			clearTimeout(wakeTimer);
			wakeTimer = null;
		}
		rootController?.abort(Error("Supervisor stopped"));
		nudge();
		await boundedShutdown(
			Promise.all(
				[...mandates.values()].map((m) => shutdownMandate(m, "stopped")),
			),
		);
		if (loopPromise) await loopPromise.catch(() => {});
		emit({ type: "stopped" });
		return snapshot();
	}

	return {
		register,
		start,
		receive,
		request,
		cancel,
		waitFor,
		notifyClock,
		measureIdle,
		snapshot,
		stop,
	};
}
