import type { Execution } from "../../identity";
import {
	type AuthorityChecker,
	type BudgetSnapshot,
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
	type ProofOutcome,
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
	corruptIntentStoreForTest,
	createSqliteIntentStore,
	INTENT_DB_FILENAME,
	INTENT_GENESIS_HASH,
	replayIntentEnvelopes,
	replayIntentLog,
	type SqliteIntentStoreOptions,
	type StoreWritePhase,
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
	expectedOutcome: ProofOutcome,
	expectedActualCost: unknown,
	expectedReceiptId: string | undefined,
	verifier?: ProofVerifier,
): proof is OperationProof {
	if (!proof || typeof proof !== "object") return false;
	const candidate = proof as Partial<OperationProof>;
	if (
		candidate.authoritative !== true ||
		candidate.outcome !== expectedOutcome ||
		typeof candidate.actualCost !== "number" ||
		!Number.isFinite(candidate.actualCost) ||
		candidate.actualCost !== expectedActualCost ||
		candidate.grantRevision !== intent.grantRevision ||
		candidate.mandateRevision !== intent.mandateRevision ||
		candidate.policyRevision !== intent.policyRevision ||
		candidate.operationId !== operationId ||
		candidate.destination !== intent.destination ||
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
	if (!verifier?.verifyCommitted) return false;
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
		candidate.grantRevision !== intent.grantRevision ||
		candidate.mandateRevision !== intent.mandateRevision ||
		candidate.policyRevision !== intent.policyRevision ||
		candidate.operationId !== operationId ||
		candidate.destination !== intent.destination ||
		candidate.scopeKey !== scopeKey ||
		!isNonEmptyString(candidate.proofDigest)
	) {
		return false;
	}
	if (!verifier?.verifyNotCommitted) return false;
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

	async function safeRecordUnknownHold(input: {
		readonly scope: OperationScope;
		readonly scopeKey: string;
		readonly operationId: string;
		readonly attemptId: string;
		readonly workerId: string;
		readonly reservationId: string;
		readonly source: "dispatch" | "lookup";
		readonly reason: UnknownHoldEvent["reason"];
		readonly reportedCost?: number | null;
		readonly freezeAccount?: boolean;
	}): Promise<ReplayedOperationState | null> {
		try {
			const state = await options.store.recordUnknownHold({
				scope: input.scope,
				operationId: input.operationId,
				attemptId: input.attemptId,
				workerId: input.workerId,
				reservationId: input.reservationId,
				source: input.source,
				reason: input.reason,
				reportedCost: input.reportedCost ?? null,
				freezeAccount: input.freezeAccount === true,
			});
			emitTrace(
				"unknown_hold",
				input.scopeKey,
				input.operationId,
				input.reason,
			);
			return state;
		} catch {
			emitTrace(
				"storage_failed",
				input.scopeKey,
				input.operationId,
				input.reason,
			);
			return null;
		}
	}

	function evaluateExisting(
		scopeKey: string,
		operationId: string,
		conflict: boolean,
		existing: ReplayedOperationState,
	): DispatchResult {
		if (conflict) {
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
			!isNonEmptyString(input.mandateRevision) ||
			!isNonEmptyString(input.policyRevision) ||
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

		// Atomic durable admission: scoped reuse check + budget reservation +
		// append-only intent event commit together in one local transaction.
		const attemptId = crypto.randomUUID();
		let admission: Awaited<
			ReturnType<IntentBrokerOptions["store"]["admitIntent"]>
		>;
		try {
			admission = await options.store.admitIntent({
				scope: input.scope,
				operationId: input.operationId,
				attemptId,
				workerId: input.workerId,
				executionId: execution.executionId,
				grantRevision: execution.grantRevision,
				mandateRevision: input.mandateRevision,
				policyRevision: input.policyRevision,
				agentRevision: execution.agentRevision ?? null,
				operation: input.operation,
				destination: input.destination,
				requestDigest: input.requestDigest,
				maximumCost: input.maximumCost,
				expiresAt: input.expiresAt,
			});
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

		if (admission.kind === "cross_scope_conflict") {
			emitTrace(
				"dispatch_denied",
				scopeKey,
				input.operationId,
				"scope_conflict",
			);
			return {
				status: "conflict",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason: "scope_conflict",
				state: null,
			};
		}

		if (admission.kind === "existing") {
			return evaluateExisting(
				scopeKey,
				input.operationId,
				admission.conflict,
				admission.existing,
			);
		}

		if (admission.kind === "budget_denied") {
			const reason =
				admission.reason === "frozen"
					? "budget_frozen"
					: admission.reason === "invalid_amount"
						? "budget_invalid"
						: "budget_denied";
			emitTrace("dispatch_denied", scopeKey, input.operationId, reason);
			return {
				status: "denied",
				scopeKey,
				operationId: input.operationId,
				invoked: false,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: null,
				reason,
				state: null,
			};
		}

		const { reservationId } = admission;
		const intentEvent = admission.envelope.event as IntentRecordedEvent;
		emitTrace(
			"intent_recorded",
			scopeKey,
			input.operationId,
			"intent_recorded",
		);

		try {
			// Final authority and cancellation guard strictly before adapter invocation.
			const preInvokeAuth = input.signal?.aborted
				? ({ ok: false, reason: "cancelled" } as const)
				: await checkAuthority(
						options.identity,
						execution,
						input.expiresAt,
						now,
					);
			if (!preInvokeAuth.ok) {
				const abortReason =
					preInvokeAuth.reason === "cancelled"
						? "cancelled"
						: preInvokeAuth.reason === "authority_expired"
							? "authority_expired"
							: "authority_revoked";
				try {
					const abortedState = await options.store.abortBeforeInvoke({
						scope: input.scope,
						operationId: input.operationId,
						attemptId,
						workerId: input.workerId,
						reservationId,
						reason: abortReason,
					});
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
						invoked: false,
						holdRetained: true,
						externalReceiptId: null,
						actualCost: null,
						reason: "result_persistence_failed",
						state: null,
					};
				}
			}

			// Re-verify durable intent and active dispatch lease immediately before invocation.
			let activeCheck: Awaited<
				ReturnType<IntentBrokerOptions["store"]["verifyDispatchActive"]>
			>;
			try {
				activeCheck = await options.store.verifyDispatchActive({
					scope: input.scope,
					operationId: input.operationId,
					attemptId,
					reservationId,
				});
			} catch (error) {
				const code =
					error instanceof IntentStoreError
						? error.code
						: "storage_unavailable";
				emitTrace("storage_failed", scopeKey, input.operationId, code);
				return {
					status: "storage_failed",
					scopeKey,
					operationId: input.operationId,
					invoked: false,
					holdRetained: true,
					externalReceiptId: null,
					actualCost: null,
					reason: code,
					state: null,
				};
			}
			if (!activeCheck.active) {
				if (activeCheck.reason === "already_settled" && activeCheck.state) {
					return {
						status: "already_settled",
						scopeKey,
						operationId: input.operationId,
						invoked: false,
						holdRetained: false,
						externalReceiptId: activeCheck.state.externalReceiptId,
						actualCost: activeCheck.state.actualCost,
						reason: activeCheck.state.status,
						state: activeCheck.state,
					};
				}
				return {
					status: "denied",
					scopeKey,
					operationId: input.operationId,
					invoked: false,
					holdRetained: activeCheck.state?.holdRetained ?? false,
					externalReceiptId: activeCheck.state?.externalReceiptId ?? null,
					actualCost: activeCheck.state?.actualCost ?? null,
					reason: activeCheck.reason,
					state: activeCheck.state,
				};
			}

			// Invoke external adapter. Any uncertain outcome from here requires reconciliation.
			const localController = new AbortController();
			const invokeSignal = input.signal
				? AbortSignal.any([input.signal, localController.signal])
				: localController.signal;

			let outcome: Awaited<ReturnType<DispatchInput["adapter"]["invoke"]>>;
			try {
				outcome = await input.adapter.invoke({
					scope: input.scope,
					scopeKey,
					grantRevision: execution.grantRevision,
					mandateRevision: input.mandateRevision,
					policyRevision: input.policyRevision,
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
				const state = await safeRecordUnknownHold({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					source: "dispatch",
					reason: holdReason,
				});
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

			if (invokeSignal.aborted) {
				const state = await safeRecordUnknownHold({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					source: "dispatch",
					reason: "cancelled_during_dispatch",
				});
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
				const state = await safeRecordUnknownHold({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					source: "dispatch",
					reason: holdReason,
				});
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

			// Guard nullish, non-object, or unrecognized runtime adapter outcomes fail-closed.
			if (!outcome || typeof outcome !== "object") {
				const state = await safeRecordUnknownHold({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					source: "dispatch",
					reason: "adapter_ambiguous",
				});
				return {
					status: "unknown_hold",
					scopeKey,
					operationId: input.operationId,
					invoked: true,
					holdRetained: true,
					externalReceiptId: null,
					actualCost: null,
					reason: "adapter_ambiguous",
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
				const state = await safeRecordUnknownHold({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					source: "dispatch",
					reason: holdReason,
				});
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

			if (outcome.status !== "completed" && outcome.status !== "failed") {
				const state = await safeRecordUnknownHold({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					source: "dispatch",
					reason: "adapter_ambiguous",
				});
				return {
					status: "unknown_hold",
					scopeKey,
					operationId: input.operationId,
					invoked: true,
					holdRetained: true,
					externalReceiptId: null,
					actualCost: null,
					reason: "adapter_ambiguous",
					state,
				};
			}

			const resolution: ProofOutcome = outcome.status;

			// Verify authoritative proof BEFORE checking usage bounds so unproved
			// adapter failures or forged proofs never freeze workspace budgets.
			if (
				!isValidCommittedProof(
					outcome.proof,
					intentEvent,
					scopeKey,
					input.operationId,
					resolution,
					outcome.actualCost,
					outcome.externalReceiptId,
					options.proofVerifier,
				)
			) {
				const state = await safeRecordUnknownHold({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					source: "dispatch",
					reason: "invalid_proof",
				});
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

			if (!isValidUsage(outcome.actualCost, input.maximumCost)) {
				const reportedCost =
					typeof outcome.actualCost === "number" &&
					Number.isFinite(outcome.actualCost)
						? outcome.actualCost
						: null;
				const state = await safeRecordUnknownHold({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					source: "dispatch",
					reason: "invalid_usage",
					reportedCost,
					freezeAccount: true,
				});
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

			const actualCost = outcome.actualCost;
			const proof = outcome.proof;

			// Coherent settlement: debit budget, release unused hold, and append settled record atomically.
			try {
				const settled = await options.store.settleOperation({
					scope: input.scope,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					resolution,
					source: "dispatch",
					externalReceiptId: proof.externalReceiptId,
					proofDigest: proof.proofDigest,
					actualCost,
					reason: outcome.reason ?? null,
				});
				if (settled.kind === "already_settled") {
					return {
						status: "already_settled",
						scopeKey,
						operationId: input.operationId,
						invoked: true,
						holdRetained: false,
						externalReceiptId: settled.state.externalReceiptId,
						actualCost: settled.state.actualCost,
						reason: settled.state.status,
						state: settled.state,
					};
				}
				emitTrace("settled", scopeKey, input.operationId, resolution);
				return {
					status: resolution === "completed" ? "completed" : "settled_failed",
					scopeKey,
					operationId: input.operationId,
					invoked: true,
					holdRetained: false,
					externalReceiptId: settled.state.externalReceiptId,
					actualCost: settled.state.actualCost,
					reason: outcome.reason ?? null,
					state: settled.state,
				};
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
		} finally {
			try {
				await options.store.releaseDispatchLease({
					scope: input.scope,
					operationId: input.operationId,
					attemptId,
				});
			} catch {
				// Best-effort cleanup; expired/dead-PID leases are reclaimed on reconcile.
			}
		}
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

		let claimed: Awaited<
			ReturnType<IntentBrokerOptions["store"]["claimReconciliation"]>
		>;
		try {
			claimed = await options.store.claimReconciliation(
				input.scope,
				input.operationId,
			);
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

		if (claimed.kind === "not_found") {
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

		if (claimed.kind === "already_settled") {
			return {
				status: "already_settled",
				scopeKey,
				operationId: input.operationId,
				holdRetained: false,
				externalReceiptId: claimed.state.externalReceiptId,
				actualCost: claimed.state.actualCost,
				reason: claimed.state.status,
				state: claimed.state,
			};
		}

		if (claimed.kind === "no_dispatch") {
			return {
				status: "no_dispatch",
				scopeKey,
				operationId: input.operationId,
				holdRetained: false,
				externalReceiptId: null,
				actualCost: 0,
				reason: claimed.state.holdReason ?? claimed.state.status,
				state: claimed.state,
			};
		}

		if (claimed.kind === "in_flight") {
			return {
				status: "in_flight",
				scopeKey,
				operationId: input.operationId,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "dispatch_in_flight",
				state: claimed.state,
			};
		}

		const state = claimed.state;
		if (!state.intent || !state.attemptId || !state.reservationId) {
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
				scope: input.scope,
				scopeKey,
				grantRevision: intent.grantRevision,
				mandateRevision: intent.mandateRevision,
				policyRevision: intent.policyRevision,
				operationId: input.operationId,
				operation: state.operation,
				destination: state.destination,
				requestDigest: state.requestDigest,
				signal: lookupSignal,
			});
		} catch {
			const updated = await safeRecordUnknownHold({
				scope: input.scope,
				scopeKey,
				operationId: input.operationId,
				attemptId,
				workerId: input.workerId,
				reservationId,
				source: "lookup",
				reason: "lookup_error",
			});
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

		if (lookupResult === null) {
			const updated = await safeRecordUnknownHold({
				scope: input.scope,
				scopeKey,
				operationId: input.operationId,
				attemptId,
				workerId: input.workerId,
				reservationId,
				source: "lookup",
				reason: "missing_proof",
			});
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

		if (typeof lookupResult !== "object" || lookupResult.status === "unknown") {
			const updated = await safeRecordUnknownHold({
				scope: input.scope,
				scopeKey,
				operationId: input.operationId,
				attemptId,
				workerId: input.workerId,
				reservationId,
				source: "lookup",
				reason: "lookup_unknown",
			});
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "lookup_unknown",
				state: updated,
			};
		}

		if (lookupResult.status === "not_committed") {
			// Verify NotCommittedProof BEFORE evaluating usage so forged/missing
			// proofs never freeze the workspace budget account.
			if (
				!isValidNotCommittedProof(
					lookupResult.proof,
					intent,
					scopeKey,
					input.operationId,
					options.proofVerifier,
				)
			) {
				const updated = await safeRecordUnknownHold({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					source: "lookup",
					reason: "missing_proof",
				});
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

			const rawAbsentCost: unknown = lookupResult.actualCost;
			if (rawAbsentCost !== 0) {
				const reportedCost =
					typeof rawAbsentCost === "number" && Number.isFinite(rawAbsentCost)
						? rawAbsentCost
						: null;
				const updated = await safeRecordUnknownHold({
					scope: input.scope,
					scopeKey,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					source: "lookup",
					reason: "invalid_usage",
					reportedCost,
					freezeAccount: true,
				});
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

			try {
				const settled = await options.store.settleOperation({
					scope: input.scope,
					operationId: input.operationId,
					attemptId,
					workerId: input.workerId,
					reservationId,
					resolution: "not_committed",
					source: "lookup",
					externalReceiptId: null,
					proofDigest: lookupResult.proof.proofDigest,
					actualCost: 0,
					reason: "confirmed_not_committed",
				});
				if (settled.kind === "already_settled") {
					return {
						status: "already_settled",
						scopeKey,
						operationId: input.operationId,
						holdRetained: false,
						externalReceiptId: settled.state.externalReceiptId,
						actualCost: settled.state.actualCost,
						reason: settled.state.status,
						state: settled.state,
					};
				}
				emitTrace("settled", scopeKey, input.operationId, "not_committed");
				return {
					status: "settled_not_committed",
					scopeKey,
					operationId: input.operationId,
					holdRetained: false,
					externalReceiptId: null,
					actualCost: 0,
					reason: "confirmed_not_committed",
					state: settled.state,
				};
			} catch {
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
		}

		if (
			lookupResult.status !== "committed" &&
			lookupResult.status !== "failed"
		) {
			const updated = await safeRecordUnknownHold({
				scope: input.scope,
				scopeKey,
				operationId: input.operationId,
				attemptId,
				workerId: input.workerId,
				reservationId,
				source: "lookup",
				reason: "lookup_unknown",
			});
			return {
				status: "unknown_hold",
				scopeKey,
				operationId: input.operationId,
				holdRetained: true,
				externalReceiptId: null,
				actualCost: null,
				reason: "lookup_unknown",
				state: updated,
			};
		}

		const resolution: ProofOutcome =
			lookupResult.status === "committed" ? "completed" : "failed";

		// Verify authoritative proof BEFORE checking usage bounds so forged/missing
		// lookup proofs never freeze workspace budgets.
		if (
			!isValidCommittedProof(
				lookupResult.proof,
				intent,
				scopeKey,
				input.operationId,
				resolution,
				lookupResult.actualCost,
				undefined,
				options.proofVerifier,
			)
		) {
			const updated = await safeRecordUnknownHold({
				scope: input.scope,
				scopeKey,
				operationId: input.operationId,
				attemptId,
				workerId: input.workerId,
				reservationId,
				source: "lookup",
				reason: "missing_proof",
			});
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

		if (!isValidUsage(lookupResult.actualCost, state.maximumCost)) {
			const reportedCost =
				typeof lookupResult.actualCost === "number" &&
				Number.isFinite(lookupResult.actualCost)
					? lookupResult.actualCost
					: null;
			const updated = await safeRecordUnknownHold({
				scope: input.scope,
				scopeKey,
				operationId: input.operationId,
				attemptId,
				workerId: input.workerId,
				reservationId,
				source: "lookup",
				reason: "invalid_usage",
				reportedCost,
				freezeAccount: true,
			});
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

		const actualCost = lookupResult.actualCost;
		const proof = lookupResult.proof;
		const settleReason =
			lookupResult.status === "failed" ? lookupResult.reason : null;

		try {
			const settled = await options.store.settleOperation({
				scope: input.scope,
				operationId: input.operationId,
				attemptId,
				workerId: input.workerId,
				reservationId,
				resolution,
				source: "lookup",
				externalReceiptId: proof.externalReceiptId,
				proofDigest: proof.proofDigest,
				actualCost,
				reason: settleReason,
			});
			if (settled.kind === "already_settled") {
				return {
					status: "already_settled",
					scopeKey,
					operationId: input.operationId,
					holdRetained: false,
					externalReceiptId: settled.state.externalReceiptId,
					actualCost: settled.state.actualCost,
					reason: settled.state.status,
					state: settled.state,
				};
			}
			emitTrace("settled", scopeKey, input.operationId, resolution);
			return {
				status:
					resolution === "completed" ? "settled_completed" : "settled_failed",
				scopeKey,
				operationId: input.operationId,
				holdRetained: false,
				externalReceiptId: proof.externalReceiptId,
				actualCost,
				reason: settleReason,
				state: settled.state,
			};
		} catch {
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

	async function budgetSnapshot(
		personId: string,
		workspaceId: string,
	): Promise<BudgetSnapshot | null> {
		return options.store.budgetSnapshot(personId, workspaceId);
	}

	return {
		dispatch,
		reconcile,
		reconcilePending,
		inspect,
		replay,
		budgetSnapshot,
	};
}
