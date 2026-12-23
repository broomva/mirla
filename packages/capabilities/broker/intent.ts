import type { Execution } from "../../identity";
import {
	type AuthorityChecker,
	type DispatchInput,
	type DispatchResult,
	executionMatchesScope,
	type IntentBroker,
	type IntentBrokerOptions,
	type IntentRecordedEvent,
	IntentStoreError,
	type IntentTraceEvent,
	isNonEmptyString,
	type NotCommittedProof,
	type OperationProof,
	type OperationScope,
	type ProofVerifier,
	type ReconcileInput,
	type ReconcileResult,
	type ReplayedOperationState,
	type ReplaySummary,
	scopeKeyFor,
	type UnknownHoldEvent,
	validateScope,
} from "./intent-types";

export {
	corruptIntentLogForTest,
	createFileIntentStore,
	type FileIntentStoreOptions,
	INTENT_GENESIS_HASH,
	INTENT_LOCK_FILENAME,
	INTENT_LOG_FILENAME,
	replayIntentLog,
} from "./intent-store";
export * from "./intent-types";

function isValidUsage(value: unknown, maximumCost: number): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value >= 0 &&
		value <= maximumCost
	);
}

function isValidCommittedProof(
	proof: unknown,
	intent: IntentRecordedEvent,
	scopeKey: string,
	operationId: string,
	expectedReceiptId: string | undefined,
	verifier?: ProofVerifier,
): proof is OperationProof {
	if (!proof || typeof proof !== "object") return false;
	const candidate = proof as Partial<OperationProof>;
	if (
		candidate.authoritative !== true ||
		candidate.operationId !== operationId ||
		candidate.destination !== intent.destination ||
		candidate.grantRevision !== intent.grantRevision ||
		candidate.scopeKey !== scopeKey ||
		candidate.requestDigest !== intent.requestDigest ||
		!isNonEmptyString(candidate.externalReceiptId) ||
		!isNonEmptyString(candidate.proofDigest)
	) {
		return false;
	}
	if (
		expectedReceiptId !== undefined &&
		candidate.externalReceiptId !== expectedReceiptId
	) {
		return false;
	}
	if (verifier?.verifyCommitted) {
		try {
			return (
				verifier.verifyCommitted(
					candidate as OperationProof,
					intent,
					scopeKey,
					operationId,
				) === true
			);
		} catch {
			return false;
		}
	}
	return false;
}

function isValidNotCommittedProof(
	proof: unknown,
	intent: IntentRecordedEvent,
	scopeKey: string,
	operationId: string,
	verifier?: ProofVerifier,
): proof is NotCommittedProof {
	if (!proof || typeof proof !== "object") return false;
	const candidate = proof as Partial<NotCommittedProof>;
	if (
		candidate.authoritative !== true ||
		candidate.sealedAbsent !== true ||
		candidate.operationId !== operationId ||
		candidate.destination !== intent.destination ||
		candidate.grantRevision !== intent.grantRevision ||
		candidate.scopeKey !== scopeKey ||
		!isNonEmptyString(candidate.proofDigest)
	) {
		return false;
	}
	if (verifier?.verifyNotCommitted) {
		try {
			return (
				verifier.verifyNotCommitted(
					candidate as NotCommittedProof,
					intent,
					scopeKey,
					operationId,
				) === true
			);
		} catch {
			return false;
		}
	}
	return false;
}

async function checkAuthority(
	identity: AuthorityChecker,
	execution: Execution,
	expiresAt: number,
	now: () => number,
): Promise<
	| { readonly ok: true }
	| {
			readonly ok: false;
			readonly reason: "authority_expired" | "authority_denied";
	  }
> {
	const current = now();
	if (!Number.isSafeInteger(expiresAt) || expiresAt <= current) {
		return { ok: false, reason: "authority_expired" };
	}
	try {
		const authority = await identity.recheck(execution);
		if (
			authority?.work !== true ||
			authority.state !== "active" ||
			authority.paused !== false ||
			(authority.role !== "editor" && authority.role !== "owner") ||
			!(authority.expiresAt instanceof Date)
		) {
			return { ok: false, reason: "authority_denied" };
		}
		const authorityExpiry = Date.prototype.getTime.call(authority.expiresAt);
		const afterCheck = now();
		if (
			Number.isNaN(authorityExpiry) ||
			authorityExpiry < expiresAt ||
			authorityExpiry <= afterCheck ||
			expiresAt <= afterCheck
		) {
			return { ok: false, reason: "authority_expired" };
		}
		return { ok: true };
	} catch {
		return { ok: false, reason: "authority_denied" };
	}
}

export function createIntentBroker(options: IntentBrokerOptions): IntentBroker {
	const now = options.now ?? Date.now;
	const tracingEnabled = options.tracing?.enabled === true;

	function emitTrace(
		stage: IntentTraceEvent["stage"],
		scopeKey: string,
		operationId: string,
		status: string,
	): void {
		if (!tracingEnabled || !options.tracing?.emit) return;
		try {
			options.tracing.emit(
				Object.freeze({
					stage,
					scopeKey,
					operationId,
					status,
					recordedAt: now(),
				}),
			);
		} catch {
			// Diagnostics must never alter operation correctness or control flow.
		}
	}

	async function safeReleaseBudget(
		scope: OperationScope,
		scopeKey: string,
		operationId: string,
		reservationId: string,
		reason: string,
	): Promise<void> {
		try {
			await options.budget.release({
				scope,
				scopeKey,
				operationId,
				reservationId,
				reason,
			});
		} catch {
			// Release failure is non-fatal when dispatch has not occurred; ledger stays conservative.
		}
	}

	async function safeRetainUnknown(
		scope: OperationScope,
		scopeKey: string,
		operationId: string,
		reservationId: string,
		reason: string,
	): Promise<void> {
		try {
			await options.budget.retainUnknown({
				scope,
				scopeKey,
				operationId,
				reservationId,
				reason,
			});
		} catch {
			// Existing reservation remains held by default.
		}
	}

	async function safeAppendUnknownHold(
		scope: OperationScope,
		scopeKey: string,
		operationId: string,
		attemptId: string,
		workerId: string,
		reservationId: string,
		source: "dispatch" | "lookup",
		reason: UnknownHoldEvent["reason"],
		reportedCost: number | null = null,
	): Promise<ReplayedOperationState | null> {
		try {
			await options.store.append({
				scope,
				operationId,
				event: {
					kind: "unknown_hold",
					attemptId,
					workerId,
					reservationId,
					source,
					reason,
					reportedCost,
				},
			});
			emitTrace("unknown_hold", scopeKey, operationId, reason);
			return await options.store.get(scope, operationId);
		} catch {
			emitTrace("storage_failed", scopeKey, operationId, reason);
			return null;
		}
	}

	function evaluateExisting(
		scopeKey: string,
		operationId: string,
		input: DispatchInput,
		existing: ReplayedOperationState,
	): DispatchResult {
		const samePayload =
			existing.grantRevision === input.execution.grantRevision &&
			existing.agentRevision === (input.execution.agentRevision ?? null) &&
			existing.operation === input.operation &&
			existing.destination === input.destination &&
			existing.requestDigest === input.requestDigest &&
			existing.maximumCost === input.maximumCost;
		if (!samePayload) {
			return {
				status: "conflict",
				scopeKey,
				operationId,
				invoked: false,
				holdRetained: existing.holdRetained,
				externalReceiptId: existing.externalReceiptId,
				actualCost: existing.actualCost,
				reason: "payload_mismatch",
				state: existing,
			};
		}
		if (existing.settled) {
			return {
				status: "already_settled",
				scopeKey,
				operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: existing.externalReceiptId,
				actualCost: existing.actualCost,
				reason: existing.status,
				state: existing,
			};
		}
		if (existing.requiresReconciliation) {
			emitTrace(
				"duplicate_blocked",
				scopeKey,
				operationId,
				existing.holdReason ?? "pending_reconciliation",
			);
			return {
				status: "duplicate_blocked",
				scopeKey,
				operationId,
				invoked: false,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: existing.holdReason ?? "pending_reconciliation",
				state: existing,
			};
		}
		return {
			status: "denied",
			scopeKey,
			operationId,
			invoked: false,
			holdRetained: false,
			externalReceiptId: null,
			actualCost: 0,
			reason: existing.holdReason ?? existing.status,
			state: existing,
		};
	}

	async function dispatch(input: DispatchInput): Promise<DispatchResult> {
		if (
			!validateScope(input.scope) ||
			!isNonEmptyString(input.operationId) ||
			!isNonEmptyString(input.workerId) ||
			!isNonEmptyString(input.operation) ||
			!isNonEmptyString(input.destination) ||
			!isNonEmptyString(input.requestDigest) ||
			!Number.isSafeInteger(input.maximumCost) ||
			input.maximumCost < 0 ||
			!Number.isSafeInteger(input.expiresAt)
		) {
			const fallbackScope = validateScope(input.scope)
				? scopeKeyFor(input.scope)
				: "invalid";
			return {
				status: "denied",
				scopeKey: fallbackScope,
				operationId:
					typeof input.operationId === "string" ? input.operationId : "",
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: "invalid_input",
				state: null,
			};
		}

		const scopeKey = scopeKeyFor(input.scope);
		const execution = Object.freeze({ ...input.execution });

		if (!executionMatchesScope(execution, input.scope)) {
			emitTrace(
				"dispatch_denied",
				scopeKey,
				input.operationId,
				"scope_mismatch",
			);
			return {
				status: "denied",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: "scope_mismatch",
				state: null,
			};
		}

		if (input.signal?.aborted) {
			emitTrace("dispatch_denied", scopeKey, input.operationId, "cancelled");
			return {
				status: "denied",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: "cancelled",
				state: null,
			};
		}

		const initialAuth = await checkAuthority(
			options.identity,
			execution,
			input.expiresAt,
			now,
		);
		if (!initialAuth.ok) {
			emitTrace(
				"dispatch_denied",
				scopeKey,
				input.operationId,
				initialAuth.reason,
			);
			return {
				status: "denied",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: initialAuth.reason,
				state: null,
			};
		}

		let existing: ReplayedOperationState | null;
		try {
			existing = await options.store.get(input.scope, input.operationId);
		} catch (error) {
			const code =
				error instanceof IntentStoreError ? error.code : "storage_unavailable";
			emitTrace("storage_failed", scopeKey, input.operationId, code);
			return {
				status: "storage_failed",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: code,
				state: null,
			};
		}

		if (existing) {
			return evaluateExisting(scopeKey, input.operationId, input, existing);
		}

		let reserveResult: Awaited<
			ReturnType<IntentBrokerOptions["budget"]["reserve"]>
		>;
		try {
			reserveResult = await options.budget.reserve({
				scope: input.scope,
				scopeKey,
				execution,
				operationId: input.operationId,
				maximumCost: input.maximumCost,
			});
		} catch {
			emitTrace(
				"dispatch_denied",
				scopeKey,
				input.operationId,
				"budget_denied",
			);
			return {
				status: "denied",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: "budget_denied",
				state: null,
			};
		}

		if (!reserveResult.ok) {
			// A duplicate worker may have claimed the operation concurrently.
			try {
				const raced = await options.store.get(input.scope, input.operationId);
				if (raced) {
					return evaluateExisting(scopeKey, input.operationId, input, raced);
				}
			} catch {
				// Fall through to budget denial if store cannot be read.
			}
			const mappedReason =
				reserveResult.reason === "frozen"
					? "budget_frozen"
					: reserveResult.reason === "invalid_amount"
						? "budget_invalid"
						: "budget_denied";
			emitTrace("dispatch_denied", scopeKey, input.operationId, mappedReason);
			return {
				status: "denied",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: mappedReason,
				state: null,
			};
		}

		const { reservation } = reserveResult;

		if (input.signal?.aborted) {
			await safeReleaseBudget(
				input.scope,
				scopeKey,
				input.operationId,
				reservation.reservationId,
				"cancelled",
			);
			emitTrace("dispatch_denied", scopeKey, input.operationId, "cancelled");
			return {
				status: "denied",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: "cancelled",
				state: null,
			};
		}

		const preClaimAuth = await checkAuthority(
			options.identity,
			execution,
			input.expiresAt,
			now,
		);
		if (!preClaimAuth.ok) {
			await safeReleaseBudget(
				input.scope,
				scopeKey,
				input.operationId,
				reservation.reservationId,
				preClaimAuth.reason,
			);
			emitTrace(
				"dispatch_denied",
				scopeKey,
				input.operationId,
				preClaimAuth.reason,
			);
			return {
				status: "denied",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: preClaimAuth.reason,
				state: null,
			};
		}

		const attemptId = crypto.randomUUID();
		const intentEvent: IntentRecordedEvent = {
			kind: "intent",
			attemptId,
			workerId: input.workerId,
			executionId: execution.executionId,
			grantRevision: execution.grantRevision,
			agentRevision: execution.agentRevision ?? null,
			operation: input.operation,
			destination: input.destination,
			requestDigest: input.requestDigest,
			maximumCost: input.maximumCost,
			expiresAt: input.expiresAt,
			reservationId: reservation.reservationId,
		};

		let claim: Awaited<ReturnType<IntentBrokerOptions["store"]["claimIntent"]>>;
		try {
			claim = await options.store.claimIntent({
				scope: input.scope,
				operationId: input.operationId,
				event: intentEvent,
			});
		} catch (error) {
			await safeReleaseBudget(
				input.scope,
				scopeKey,
				input.operationId,
				reservation.reservationId,
				"storage_failed",
			);
			const code =
				error instanceof IntentStoreError ? error.code : "storage_unavailable";
			emitTrace("storage_failed", scopeKey, input.operationId, code);
			return {
				status: code === "conflict" ? "conflict" : "storage_failed",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: code,
				state: null,
			};
		}

		if (!claim.claimed) {
			await safeReleaseBudget(
				input.scope,
				scopeKey,
				input.operationId,
				reservation.reservationId,
				"duplicate_worker",
			);
			return evaluateExisting(
				scopeKey,
				input.operationId,
				input,
				claim.existing,
			);
		}

		emitTrace(
			"intent_recorded",
			scopeKey,
			input.operationId,
			"intent_recorded",
		);

		// Final authority and cancellation guard strictly before adapter invocation.
		const preInvokeAuth = input.signal?.aborted
			? ({ ok: false, reason: "cancelled" } as const)
			: await checkAuthority(options.identity, execution, input.expiresAt, now);
		if (!preInvokeAuth.ok) {
			const abortReason =
				preInvokeAuth.reason === "cancelled"
					? "cancelled"
					: preInvokeAuth.reason === "authority_expired"
						? "authority_expired"
						: "authority_revoked";
			let abortedState: ReplayedOperationState | null = null;
			try {
				await options.store.append({
					scope: input.scope,
					operationId: input.operationId,
					event: {
						kind: "aborted_before_invoke",
						attemptId,
						workerId: input.workerId,
						reservationId: reservation.reservationId,
						reason: abortReason,
					},
				});
				await safeReleaseBudget(
					input.scope,
					scopeKey,
					input.operationId,
					reservation.reservationId,
					abortReason,
				);
				abortedState = await options.store.get(input.scope, input.operationId);
			} catch {
				// If abort record failed to persist, keep reservation conservative until reconciled.
				await safeRetainUnknown(
					input.scope,
					scopeKey,
					input.operationId,
					reservation.reservationId,
					"result_persistence_failed",
				);
				return {
					status: "unknown_hold",
					scopeKey,
					operationId: input.operationId,
					invoked: false,
					holdRetained: true,
					externalReceiptId: null,
					actualCost: null,
					reason: "result_persistence_failed",
					state: null,
				};
			}
			emitTrace(
				"aborted_before_invoke",
				scopeKey,
				input.operationId,
				abortReason,
			);
			return {
				status: "denied",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: 0,
				reason: abortReason,
				state: abortedState,
			};
		}

		// Invoke external adapter. From here onward, any uncertain outcome requires reconciliation.
		const localController = new AbortController();
		const invokeSignal = input.signal
			? AbortSignal.any([input.signal, localController.signal])
			: localController.signal;

		let outcome: Awaited<ReturnType<DispatchInput["adapter"]["invoke"]>>;
		try {
			outcome = await input.adapter.invoke({
				grantRevision: execution.grantRevision,
				scope: input.scope,
				scopeKey,
				operationId: input.operationId,
				attemptId,
				operation: input.operation,
				destination: input.destination,
				requestDigest: input.requestDigest,
				maximumCost: input.maximumCost,
				signal: invokeSignal,
			});
		} catch {
			const holdReason = invokeSignal.aborted
				? "cancelled_during_dispatch"
				: "adapter_error";
			await safeRetainUnknown(
				input.scope,
				scopeKey,
				input.operationId,
				reservation.reservationId,
				holdReason,
			);
			const state = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservation.reservationId,
				"dispatch",
				holdReason,
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				invoked: true,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: holdReason,
				state,
			};
		}

		// Recheck cancellation and authority after invocation before accepting a direct result.
		if (invokeSignal.aborted) {
			await safeRetainUnknown(
				input.scope,
				scopeKey,
				input.operationId,
				reservation.reservationId,
				"cancelled_during_dispatch",
			);
			const state = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservation.reservationId,
				"dispatch",
				"cancelled_during_dispatch",
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				invoked: true,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "cancelled_during_dispatch",
				state,
			};
		}

		const postInvokeAuth = await checkAuthority(
			options.identity,
			execution,
			input.expiresAt,
			now,
		);
		if (!postInvokeAuth.ok) {
			const holdReason =
				postInvokeAuth.reason === "authority_expired"
					? "expired_during_dispatch"
					: "revoked_during_dispatch";
			await safeRetainUnknown(
				input.scope,
				scopeKey,
				input.operationId,
				reservation.reservationId,
				holdReason,
			);
			const state = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservation.reservationId,
				"dispatch",
				holdReason,
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				invoked: true,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: holdReason,
				state,
			};
		}

		if (
			outcome.status === "accepted_unverified" ||
			outcome.status === "ambiguous"
		) {
			const holdReason =
				outcome.status === "accepted_unverified"
					? "unverified_acceptance"
					: "adapter_ambiguous";
			await safeRetainUnknown(
				input.scope,
				scopeKey,
				input.operationId,
				reservation.reservationId,
				holdReason,
			);
			const state = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservation.reservationId,
				"dispatch",
				holdReason,
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				invoked: true,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: holdReason,
				state,
			};
		}

		if (!isValidUsage(outcome.actualCost, input.maximumCost)) {
			try {
				await options.budget.flagInvalidUsage({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					reservationId: reservation.reservationId,
					reportedCost: outcome.actualCost,
					reason: "invalid_usage",
				});
			} catch {
				await safeRetainUnknown(
					input.scope,
					scopeKey,
					input.operationId,
					reservation.reservationId,
					"invalid_usage",
				);
			}
			const reportedCost =
				typeof outcome.actualCost === "number" &&
				Number.isFinite(outcome.actualCost)
					? outcome.actualCost
					: null;
			const state = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservation.reservationId,
				"dispatch",
				"invalid_usage",
				reportedCost,
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				invoked: true,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "invalid_usage",
				state,
			};
		}

		if (
			!isValidCommittedProof(
				outcome.proof,
				intentEvent,
				scopeKey,
				input.operationId,
				outcome.externalReceiptId,
				options.proofVerifier,
			)
		) {
			await safeRetainUnknown(
				input.scope,
				scopeKey,
				input.operationId,
				reservation.reservationId,
				"invalid_proof",
			);
			const state = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservation.reservationId,
				"dispatch",
				"invalid_proof",
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				invoked: true,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "invalid_proof",
				state,
			};
		}

		const actualCost = outcome.actualCost;
		const proof = outcome.proof;
		const resolution = outcome.status === "completed" ? "completed" : "failed";

		try {
			await options.budget.settle({
				scope: input.scope,
				scopeKey,
				operationId: input.operationId,
				reservationId: reservation.reservationId,
				actualCost,
				externalReceiptId: proof.externalReceiptId,
			});
		} catch {
			await safeRetainUnknown(
				input.scope,
				scopeKey,
				input.operationId,
				reservation.reservationId,
				"settlement_failed",
			);
			const state = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservation.reservationId,
				"dispatch",
				"settlement_failed",
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				invoked: true,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "settlement_failed",
				state,
			};
		}

		try {
			await options.store.append({
				scope: input.scope,
				operationId: input.operationId,
				event: {
					kind: "settled",
					attemptId,
					workerId: input.workerId,
					reservationId: reservation.reservationId,
					resolution,
					source: "dispatch",
					externalReceiptId: proof.externalReceiptId,
					proofDigest: proof.proofDigest,
					actualCost,
					releasedCost: input.maximumCost - actualCost,
					reason: outcome.reason ?? null,
				},
			});
		} catch {
			emitTrace(
				"storage_failed",
				scopeKey,
				input.operationId,
				"result_persistence_failed",
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				invoked: true,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "result_persistence_failed",
				state: null,
			};
		}

		emitTrace("settled", scopeKey, input.operationId, resolution);
		const settledState = await options.store.get(
			input.scope,
			input.operationId,
		);
		return {
			status: resolution === "completed" ? "completed" : "settled_failed",
			scopeKey,
			operationId: input.operationId,
			invoked: true,
			holdRetained: false,
			externalReceiptId: proof.externalReceiptId,
			actualCost,
			reason: outcome.reason ?? null,
			state: settledState,
		};
	}

	async function reconcile(input: ReconcileInput): Promise<ReconcileResult> {
		if (
			!validateScope(input.scope) ||
			!isNonEmptyString(input.operationId) ||
			!isNonEmptyString(input.workerId)
		) {
			return {
				status: "not_found",
				scopeKey: validateScope(input.scope)
					? scopeKeyFor(input.scope)
					: "invalid",
				operationId:
					typeof input.operationId === "string" ? input.operationId : "",
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: "invalid_input",
				state: null,
			};
		}
		const scopeKey = scopeKeyFor(input.scope);

		let state: ReplayedOperationState | null;
		try {
			state = await options.store.get(input.scope, input.operationId);
		} catch (error) {
			const code =
				error instanceof IntentStoreError ? error.code : "storage_unavailable";
			emitTrace("storage_failed", scopeKey, input.operationId, code);
			return {
				status: "storage_failed",
				scopeKey,
				operationId: input.operationId,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: code,
				state: null,
			};
		}

		if (!state) {
			return {
				status: "not_found",
				scopeKey,
				operationId: input.operationId,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: "not_found",
				state: null,
			};
		}

		if (state.settled) {
			return {
				status: "already_settled",
				scopeKey,
				operationId: input.operationId,
				holdRetained: false,
				externalReceiptId: state.externalReceiptId,
				actualCost: state.actualCost,
				reason: state.status,
				state,
			};
		}

		if (
			!state.requiresReconciliation ||
			!state.intent ||
			!state.attemptId ||
			!state.reservationId
		) {
			return {
				status: "no_dispatch",
				scopeKey,
				operationId: input.operationId,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: 0,
				reason: state.holdReason ?? state.status,
				state,
			};
		}

		const intent = state.intent;
		const attemptId = state.attemptId;
		const reservationId = state.reservationId;
		const lookupSignal = input.signal ?? new AbortController().signal;

		let lookupResult: Awaited<
			ReturnType<IntentBrokerOptions["lookup"]["lookup"]>
		>;
		try {
			lookupResult = await options.lookup.lookup({
				grantRevision: state.grantRevision,
				scope: input.scope,
				scopeKey,
				operationId: input.operationId,
				operation: state.operation,
				destination: state.destination,
				requestDigest: state.requestDigest,
				signal: lookupSignal,
			});
		} catch {
			await safeRetainUnknown(
				input.scope,
				scopeKey,
				input.operationId,
				reservationId,
				"lookup_error",
			);
			const updated = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservationId,
				"lookup",
				"lookup_error",
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "lookup_error",
				state: updated,
			};
		}

		if (lookupResult === null || lookupResult.status === "unknown") {
			const holdReason =
				lookupResult === null ? "missing_proof" : "lookup_unknown";
			await safeRetainUnknown(
				input.scope,
				scopeKey,
				input.operationId,
				reservationId,
				holdReason,
			);
			const updated = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservationId,
				"lookup",
				holdReason,
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: holdReason,
				state: updated,
			};
		}

		if (lookupResult.status === "not_committed") {
			if (
				lookupResult.actualCost !== 0 ||
				!isValidNotCommittedProof(
					lookupResult.proof,
					intent,
					scopeKey,
					input.operationId,
					options.proofVerifier,
				)
			) {
				await safeRetainUnknown(
					input.scope,
					scopeKey,
					input.operationId,
					reservationId,
					"missing_proof",
				);
				const updated = await safeAppendUnknownHold(
					input.scope,
					scopeKey,
					input.operationId,
					attemptId,
					input.workerId,
					reservationId,
					"lookup",
					"missing_proof",
				);
				return {
					status: "unknown_hold",
					scopeKey,
					operationId: input.operationId,
					holdRetained: true,
					externalReceiptId: null,
					actualCost: null,
					reason: "missing_proof",
					state: updated,
				};
			}

			try {
				await options.budget.settle({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					reservationId,
					actualCost: 0,
					externalReceiptId: null,
				});
			} catch {
				await safeRetainUnknown(
					input.scope,
					scopeKey,
					input.operationId,
					reservationId,
					"settlement_failed",
				);
				const updated = await safeAppendUnknownHold(
					input.scope,
					scopeKey,
					input.operationId,
					attemptId,
					input.workerId,
					reservationId,
					"lookup",
					"settlement_failed",
				);
				return {
					status: "unknown_hold",
					scopeKey,
					operationId: input.operationId,
					holdRetained: true,
					externalReceiptId: null,
					actualCost: null,
					reason: "settlement_failed",
					state: updated,
				};
			}

			try {
				await options.store.append({
					scope: input.scope,
					operationId: input.operationId,
					event: {
						kind: "settled",
						attemptId,
						workerId: input.workerId,
						reservationId,
						resolution: "not_committed",
						source: "lookup",
						externalReceiptId: null,
						proofDigest: lookupResult.proof.proofDigest,
						actualCost: 0,
						releasedCost: state.maximumCost,
						reason: "confirmed_not_committed",
					},
				});
			} catch (error) {
				if (error instanceof IntentStoreError && error.code === "conflict") {
					const latest = await options.store.get(
						input.scope,
						input.operationId,
					);
					if (latest?.settled) {
						return {
							status: "already_settled",
							scopeKey,
							operationId: input.operationId,
							holdRetained: false,
							externalReceiptId: latest.externalReceiptId,
							actualCost: latest.actualCost,
							reason: latest.status,
							state: latest,
						};
					}
				}
				return {
					status: "storage_failed",
					scopeKey,
					operationId: input.operationId,
					holdRetained: true,
					externalReceiptId: null,
					actualCost: null,
					reason: "result_persistence_failed",
					state: null,
				};
			}

			emitTrace("settled", scopeKey, input.operationId, "not_committed");
			const settledState = await options.store.get(
				input.scope,
				input.operationId,
			);
			return {
				status: "settled_not_committed",
				scopeKey,
				operationId: input.operationId,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: 0,
				reason: "confirmed_not_committed",
				state: settledState,
			};
		}

		// status === "committed" | "failed"
		if (!isValidUsage(lookupResult.actualCost, state.maximumCost)) {
			try {
				await options.budget.flagInvalidUsage({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					reservationId,
					reportedCost: lookupResult.actualCost,
					reason: "invalid_usage",
				});
			} catch {
				await safeRetainUnknown(
					input.scope,
					scopeKey,
					input.operationId,
					reservationId,
					"invalid_usage",
				);
			}
			const reportedCost =
				typeof lookupResult.actualCost === "number" &&
				Number.isFinite(lookupResult.actualCost)
					? lookupResult.actualCost
					: null;
			const updated = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservationId,
				"lookup",
				"invalid_usage",
				reportedCost,
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "invalid_usage",
				state: updated,
			};
		}

		if (
			!isValidCommittedProof(
				lookupResult.proof,
				intent,
				scopeKey,
				input.operationId,
				undefined,
				options.proofVerifier,
			)
		) {
			await safeRetainUnknown(
				input.scope,
				scopeKey,
				input.operationId,
				reservationId,
				"missing_proof",
			);
			const updated = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservationId,
				"lookup",
				"missing_proof",
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "missing_proof",
				state: updated,
			};
		}

		const actualCost = lookupResult.actualCost;
		const proof = lookupResult.proof;
		const resolution =
			lookupResult.status === "committed" ? "completed" : "failed";
		const settleReason =
			lookupResult.status === "failed" ? lookupResult.reason : null;

		try {
			await options.budget.settle({
				scope: input.scope,
				scopeKey,
				operationId: input.operationId,
				reservationId,
				actualCost,
				externalReceiptId: proof.externalReceiptId,
			});
		} catch {
			await safeRetainUnknown(
				input.scope,
				scopeKey,
				input.operationId,
				reservationId,
				"settlement_failed",
			);
			const updated = await safeAppendUnknownHold(
				input.scope,
				scopeKey,
				input.operationId,
				attemptId,
				input.workerId,
				reservationId,
				"lookup",
				"settlement_failed",
			);
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "settlement_failed",
				state: updated,
			};
		}

		try {
			await options.store.append({
				scope: input.scope,
				operationId: input.operationId,
				event: {
					kind: "settled",
					attemptId,
					workerId: input.workerId,
					reservationId,
					resolution,
					source: "lookup",
					externalReceiptId: proof.externalReceiptId,
					proofDigest: proof.proofDigest,
					actualCost,
					releasedCost: state.maximumCost - actualCost,
					reason: settleReason,
				},
			});
		} catch (error) {
			if (error instanceof IntentStoreError && error.code === "conflict") {
				const latest = await options.store.get(input.scope, input.operationId);
				if (latest?.settled) {
					return {
						status: "already_settled",
						scopeKey,
						operationId: input.operationId,
						holdRetained: false,
						externalReceiptId: latest.externalReceiptId,
						actualCost: latest.actualCost,
						reason: latest.status,
						state: latest,
					};
				}
			}
			return {
				status: "storage_failed",
				scopeKey,
				operationId: input.operationId,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "result_persistence_failed",
				state: null,
			};
		}

		emitTrace("settled", scopeKey, input.operationId, resolution);
		const settledState = await options.store.get(
			input.scope,
			input.operationId,
		);
		return {
			status:
				resolution === "completed" ? "settled_completed" : "settled_failed",
			scopeKey,
			operationId: input.operationId,
			holdRetained: false,
			externalReceiptId: proof.externalReceiptId,
			actualCost,
			reason: settleReason,
			state: settledState,
		};
	}

	async function reconcilePending(input: {
		readonly scope: OperationScope;
		readonly workerId: string;
		readonly signal?: AbortSignal;
	}): Promise<readonly ReconcileResult[]> {
		if (!validateScope(input.scope)) return [];
		const targetScopeKey = scopeKeyFor(input.scope);
		const summary = await options.store.replay();
		const results: ReconcileResult[] = [];
		for (const pending of summary.pendingReconciliation) {
			if (pending.scopeKey !== targetScopeKey) continue;
			results.push(
				await reconcile({
					scope: input.scope,
					operationId: pending.operationId,
					workerId: input.workerId,
					signal: input.signal,
				}),
			);
		}
		return results;
	}

	async function inspect(
		scope: OperationScope,
		operationId: string,
	): Promise<ReplayedOperationState | null> {
		return options.store.get(scope, operationId);
	}

	async function replay(): Promise<ReplaySummary> {
		return options.store.replay();
	}

	return { dispatch, reconcile, reconcilePending, inspect, replay };
}
