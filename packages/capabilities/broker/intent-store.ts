import { createHash } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import {
	type ClaimIntentInput,
	type ClaimIntentResult,
	type IntentEvent,
	type IntentRecordEnvelope,
	type IntentStore,
	IntentStoreError,
	isNonEmptyString,
	type OperationScope,
	type ReplayedOperationState,
	type ReplaySummary,
	scopeKeyFor,
	validateScope,
} from "./intent-types";

export const INTENT_LOG_FILENAME = "intents.ndjson";
export const INTENT_LOCK_FILENAME = "intents.lock";
export const INTENT_GENESIS_HASH = "genesis";

export interface FileIntentStoreOptions {
	readonly dir: string;
	readonly logFilename?: string;
	readonly lockFilename?: string;
	readonly lockTimeoutMs?: number;
	readonly now?: () => number;
	readonly onBeforeWrite?: (
		phase: "claim_intent" | "append",
		event: IntentEvent,
		scopeKey: string,
		operationId: string,
	) => void | Promise<void>;
	readonly onAfterWrite?: (
		phase: "claim_intent" | "append",
		envelope: IntentRecordEnvelope,
	) => void | Promise<void>;
}

interface LockInfo {
	readonly pid: number;
	readonly lockId: string;
	readonly acquiredAt: number;
}

function computeRecordHash(
	record: Omit<IntentRecordEnvelope, "recordHash">,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify({
				version: record.version,
				seq: record.seq,
				prevHash: record.prevHash,
				recordedAt: record.recordedAt,
				scopeKey: record.scopeKey,
				scope: record.scope,
				operationId: record.operationId,
				event: record.event,
			}),
		)
		.digest("hex");
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		return code === "EPERM";
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateEnvelopeShape(raw: unknown): IntentRecordEnvelope {
	if (!isRecordObject(raw)) {
		throw new IntentStoreError(
			"corrupted_log",
			"Intent log entry must be a JSON object",
		);
	}
	if (raw.version !== 1) {
		throw new IntentStoreError(
			"corrupted_log",
			`Unsupported intent record version: ${String(raw.version)}`,
		);
	}
	if (
		!Number.isSafeInteger(raw.seq) ||
		(raw.seq as number) < 1 ||
		!isNonEmptyString(raw.prevHash) ||
		!isNonEmptyString(raw.recordHash) ||
		!Number.isSafeInteger(raw.recordedAt) ||
		!isNonEmptyString(raw.scopeKey) ||
		!isNonEmptyString(raw.operationId) ||
		!isRecordObject(raw.scope) ||
		!isRecordObject(raw.event) ||
		!isNonEmptyString(raw.event.kind)
	) {
		throw new IntentStoreError(
			"corrupted_log",
			"Malformed intent record envelope fields",
		);
	}
	const scope = raw.scope as unknown as OperationScope;
	if (!validateScope(scope)) {
		throw new IntentStoreError(
			"corrupted_log",
			"Invalid operation scope in intent record",
		);
	}
	if (raw.scopeKey !== scopeKeyFor(scope)) {
		throw new IntentStoreError(
			"corrupted_log",
			"Scope key mismatch in intent record",
		);
	}
	return raw as unknown as IntentRecordEnvelope;
}

// Identity survives changes to the executor, source and mandate. The
// narrower scope still gates access to the stored state and later events.
function durableKey(scope: OperationScope, operationId: string) {
	return JSON.stringify([scope.personId, scope.workspaceId, operationId]);
}

function applyEnvelope(
	operations: Map<string, ReplayedOperationState>,
	envelope: IntentRecordEnvelope,
): void {
	const key = durableKey(envelope.scope, envelope.operationId);
	const current = operations.get(key);
	if (current && current.scopeKey !== envelope.scopeKey)
		throw new IntentStoreError(
			"conflict",
			"Operation belongs to a different mandate",
		);
	const { event } = envelope;

	switch (event.kind) {
		case "denied_before_dispatch": {
			if (current) {
				throw new IntentStoreError(
					"corrupted_log",
					`Unexpected denied_before_dispatch after ${current.status} for ${envelope.operationId}`,
				);
			}
			operations.set(key, {
				status: "denied_before_dispatch",
				scope: envelope.scope,
				scopeKey: envelope.scopeKey,
				operationId: envelope.operationId,
				operation: event.operation,
				destination: event.destination,
				requestDigest: event.requestDigest,
				maximumCost: event.maximumCost,
				expiresAt: null,
				reservationId: null,
				attemptId: null,
				workerId: event.workerId,
				executionId: event.executionId,
				grantRevision: event.grantRevision,
				agentRevision: event.agentRevision,
				intent: null,
				dispatched: false,
				requiresReconciliation: false,
				holdRetained: false,
				settled: false,
				externalReceiptId: null,
				proofDigest: null,
				actualCost: 0,
				releasedCost: 0,
				holdReason: event.reason,
				lookupAttempts: 0,
				firstSeq: envelope.seq,
				lastSeq: envelope.seq,
				recordCount: 1,
			});
			return;
		}
		case "intent": {
			if (current) {
				throw new IntentStoreError(
					"corrupted_log",
					`Duplicate intent record after ${current.status} for ${envelope.operationId}`,
				);
			}
			operations.set(key, {
				status: "intent_recorded",
				scope: envelope.scope,
				scopeKey: envelope.scopeKey,
				operationId: envelope.operationId,
				operation: event.operation,
				destination: event.destination,
				requestDigest: event.requestDigest,
				maximumCost: event.maximumCost,
				expiresAt: event.expiresAt,
				reservationId: event.reservationId,
				attemptId: event.attemptId,
				workerId: event.workerId,
				executionId: event.executionId,
				grantRevision: event.grantRevision,
				agentRevision: event.agentRevision,
				intent: event,
				dispatched: true,
				requiresReconciliation: true,
				holdRetained: true,
				settled: false,
				externalReceiptId: null,
				proofDigest: null,
				actualCost: null,
				releasedCost: null,
				holdReason: "awaiting_result",
				lookupAttempts: 0,
				firstSeq: envelope.seq,
				lastSeq: envelope.seq,
				recordCount: 1,
			});
			return;
		}
		case "aborted_before_invoke": {
			if (
				current?.status !== "intent_recorded" ||
				current.attemptId !== event.attemptId
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Invalid aborted_before_invoke transition for ${envelope.operationId}`,
				);
			}
			operations.set(key, {
				...current,
				status: "aborted_before_invoke",
				dispatched: false,
				requiresReconciliation: false,
				holdRetained: false,
				settled: false,
				actualCost: 0,
				releasedCost: current.maximumCost,
				holdReason: event.reason,
				lastSeq: envelope.seq,
				recordCount: current.recordCount + 1,
			});
			return;
		}
		case "unknown_hold": {
			if (
				!current ||
				(current.status !== "intent_recorded" &&
					current.status !== "unknown_hold")
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Invalid unknown_hold transition for ${envelope.operationId}`,
				);
			}
			operations.set(key, {
				...current,
				status: "unknown_hold",
				dispatched: true,
				requiresReconciliation: true,
				holdRetained: true,
				settled: false,
				holdReason: event.reason,
				lookupAttempts:
					current.lookupAttempts + (event.source === "lookup" ? 1 : 0),
				lastSeq: envelope.seq,
				recordCount: current.recordCount + 1,
			});
			return;
		}
		case "settled": {
			if (
				!current ||
				(current.status !== "intent_recorded" &&
					current.status !== "unknown_hold")
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Invalid settled transition for ${envelope.operationId}`,
				);
			}
			if (
				!Number.isSafeInteger(event.actualCost) ||
				event.actualCost < 0 ||
				event.actualCost > current.maximumCost ||
				event.releasedCost !== current.maximumCost - event.actualCost ||
				!isNonEmptyString(event.proofDigest)
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Invalid settled accounting or proof for ${envelope.operationId}`,
				);
			}
			if (
				event.resolution === "completed" &&
				!isNonEmptyString(event.externalReceiptId)
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Completed settlement missing externalReceiptId for ${envelope.operationId}`,
				);
			}
			const status =
				event.resolution === "completed"
					? "settled_completed"
					: event.resolution === "not_committed"
						? "settled_not_committed"
						: "settled_failed";
			operations.set(key, {
				...current,
				status,
				dispatched: true,
				requiresReconciliation: false,
				holdRetained: false,
				settled: true,
				externalReceiptId: event.externalReceiptId,
				proofDigest: event.proofDigest,
				actualCost: event.actualCost,
				releasedCost: event.releasedCost,
				holdReason: event.reason,
				lookupAttempts:
					current.lookupAttempts + (event.source === "lookup" ? 1 : 0),
				lastSeq: envelope.seq,
				recordCount: current.recordCount + 1,
			});
			return;
		}
		default: {
			throw new IntentStoreError(
				"corrupted_log",
				`Unknown intent event kind for ${envelope.operationId}`,
			);
		}
	}
}

export function replayIntentLog(raw: string): ReplaySummary {
	const operations = new Map<string, ReplayedOperationState>();
	if (raw.length === 0) {
		return {
			totalRecords: 0,
			lastSeq: 0,
			lastHash: INTENT_GENESIS_HASH,
			operations,
			pendingReconciliation: [],
			unknownHolds: [],
			settled: [],
		};
	}
	if (!raw.endsWith("\n")) {
		throw new IntentStoreError(
			"corrupted_log",
			"Intent log has a truncated trailing record without newline",
		);
	}
	const lines = raw.slice(0, -1).split("\n");
	let expectedSeq = 1;
	let expectedPrevHash = INTENT_GENESIS_HASH;

	for (const line of lines) {
		if (!line.trim()) {
			throw new IntentStoreError(
				"corrupted_log",
				`Unexpected empty line at sequence ${expectedSeq}`,
			);
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch (error) {
			throw new IntentStoreError(
				"corrupted_log",
				`Invalid JSON at sequence ${expectedSeq}`,
				error,
			);
		}
		const envelope = validateEnvelopeShape(parsed);
		if (envelope.seq !== expectedSeq) {
			throw new IntentStoreError(
				"corrupted_log",
				`Expected sequence ${expectedSeq}, found ${envelope.seq}`,
			);
		}
		if (envelope.prevHash !== expectedPrevHash) {
			throw new IntentStoreError(
				"corrupted_log",
				`Hash chain mismatch at sequence ${envelope.seq}`,
			);
		}
		const expectedHash = computeRecordHash({
			version: envelope.version,
			seq: envelope.seq,
			prevHash: envelope.prevHash,
			recordedAt: envelope.recordedAt,
			scopeKey: envelope.scopeKey,
			scope: envelope.scope,
			operationId: envelope.operationId,
			event: envelope.event,
		});
		if (envelope.recordHash !== expectedHash) {
			throw new IntentStoreError(
				"corrupted_log",
				`Record digest mismatch at sequence ${envelope.seq}`,
			);
		}
		applyEnvelope(operations, envelope);
		expectedSeq++;
		expectedPrevHash = envelope.recordHash;
	}

	const pendingReconciliation: ReplayedOperationState[] = [];
	const unknownHolds: ReplayedOperationState[] = [];
	const settled: ReplayedOperationState[] = [];
	for (const state of operations.values()) {
		if (state.requiresReconciliation) pendingReconciliation.push(state);
		if (state.status === "unknown_hold") unknownHolds.push(state);
		if (state.settled) settled.push(state);
	}

	return {
		totalRecords: expectedSeq - 1,
		lastSeq: expectedSeq - 1,
		lastHash: expectedPrevHash,
		operations,
		pendingReconciliation,
		unknownHolds,
		settled,
	};
}

export function createFileIntentStore(
	options: FileIntentStoreOptions,
): IntentStore {
	const logPath = join(options.dir, options.logFilename ?? INTENT_LOG_FILENAME);
	const lockPath = join(
		options.dir,
		options.lockFilename ?? INTENT_LOCK_FILENAME,
	);
	const lockTimeoutMs = options.lockTimeoutMs ?? 5000;
	const now = options.now ?? Date.now;
	let queue: Promise<void> = Promise.resolve();

	function ensureDirectory(): void {
		try {
			mkdirSync(options.dir, { recursive: true, mode: 0o700 });
		} catch (error) {
			throw new IntentStoreError(
				"storage_unavailable",
				"Failed to initialize intent store directory",
				error,
			);
		}
	}

	async function acquireFileLock(): Promise<string> {
		ensureDirectory();
		const lockId = crypto.randomUUID();
		const deadline = Date.now() + lockTimeoutMs;
		for (;;) {
			try {
				const fd = openSync(lockPath, "wx", 0o600);
				try {
					const payload: LockInfo = {
						pid: process.pid,
						lockId,
						acquiredAt: Date.now(),
					};
					writeSync(fd, JSON.stringify(payload), null, "utf8");
					fsyncSync(fd);
				} finally {
					closeSync(fd);
				}
				return lockId;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException)?.code;
				if (code !== "EEXIST") {
					throw new IntentStoreError(
						"storage_unavailable",
						"Failed to acquire intent store lock",
						error,
					);
				}
				try {
					const raw = readFileSync(lockPath, "utf8");
					const info = JSON.parse(raw) as Partial<LockInfo>;
					if (typeof info.pid === "number" && !isProcessAlive(info.pid)) {
						const reclaimed = `${lockPath}.reclaim.${crypto.randomUUID()}`;
						try {
							renameSync(lockPath, reclaimed);
							unlinkSync(reclaimed);
							continue;
						} catch {
							// Another worker reclaimed or released the lock first.
						}
					}
				} catch {
					// Lock file may be mid-write or already released.
				}
				if (Date.now() >= deadline) {
					throw new IntentStoreError(
						"lock_timeout",
						"Timed out waiting for intent store lock",
					);
				}
				await sleep(5 + Math.floor(Math.random() * 10));
			}
		}
	}

	function releaseFileLock(lockId: string): void {
		try {
			const raw = readFileSync(lockPath, "utf8");
			const info = JSON.parse(raw) as Partial<LockInfo>;
			if (info.lockId === lockId) {
				unlinkSync(lockPath);
			}
		} catch {
			// Lock already removed or unreadable during cleanup.
		}
	}

	async function withExclusiveLock<T>(fn: () => Promise<T>): Promise<T> {
		const previous = queue;
		let releaseQueue!: () => void;
		queue = new Promise<void>((resolve) => {
			releaseQueue = resolve;
		});
		await previous;
		try {
			const lockId = await acquireFileLock();
			try {
				return await fn();
			} finally {
				releaseFileLock(lockId);
			}
		} finally {
			releaseQueue();
		}
	}

	function readReplayUnlocked(): ReplaySummary {
		if (!existsSync(logPath)) {
			return replayIntentLog("");
		}
		let raw: string;
		try {
			raw = readFileSync(logPath, "utf8");
		} catch (error) {
			throw new IntentStoreError(
				"storage_unavailable",
				"Failed to read intent log",
				error,
			);
		}
		return replayIntentLog(raw);
	}

	function appendEnvelopeUnlocked(
		summary: ReplaySummary,
		scope: OperationScope,
		scopeKey: string,
		operationId: string,
		event: IntentEvent,
	): IntentRecordEnvelope {
		const base: Omit<IntentRecordEnvelope, "recordHash"> = {
			version: 1,
			seq: summary.lastSeq + 1,
			prevHash: summary.lastHash,
			recordedAt: now(),
			scopeKey,
			scope: Object.freeze({ ...scope }),
			operationId,
			event,
		};
		const envelope: IntentRecordEnvelope = Object.freeze({
			...base,
			recordHash: computeRecordHash(base),
		});
		const serialized = `${JSON.stringify(envelope)}\n`;
		let fd: number | undefined;
		try {
			fd = openSync(logPath, "a", 0o600);
			writeSync(fd, serialized, null, "utf8");
			fsyncSync(fd);
		} catch (error) {
			throw new IntentStoreError(
				"storage_unavailable",
				"Failed to durably append intent record",
				error,
			);
		} finally {
			if (fd !== undefined) {
				try {
					closeSync(fd);
				} catch {
					// Ignore close error after write failure.
				}
			}
		}
		return envelope;
	}

	async function replay(): Promise<ReplaySummary> {
		return withExclusiveLock(async () => readReplayUnlocked());
	}

	async function get(
		scope: OperationScope,
		operationId: string,
	): Promise<ReplayedOperationState | null> {
		if (!validateScope(scope) || !isNonEmptyString(operationId)) return null;
		const scopeKey = scopeKeyFor(scope);
		const summary = await replay();
		const state = summary.operations.get(durableKey(scope, operationId));
		return state?.scopeKey === scopeKey ? state : null;
	}

	async function claimIntent(
		input: ClaimIntentInput,
	): Promise<ClaimIntentResult> {
		if (!validateScope(input.scope) || !isNonEmptyString(input.operationId)) {
			throw new IntentStoreError(
				"invalid_record",
				"Invalid scope or operationId for intent claim",
			);
		}
		const scopeKey = scopeKeyFor(input.scope);
		return withExclusiveLock(async () => {
			const summary = readReplayUnlocked();
			const existing = summary.operations.get(
				durableKey(input.scope, input.operationId),
			);
			if (existing) {
				if (existing.scopeKey !== scopeKey)
					throw new IntentStoreError(
						"conflict",
						"Operation belongs to a different mandate",
					);
				const samePayload =
					existing.grantRevision === input.event.grantRevision &&
					existing.agentRevision === input.event.agentRevision &&
					existing.operation === input.event.operation &&
					existing.destination === input.event.destination &&
					existing.requestDigest === input.event.requestDigest &&
					existing.maximumCost === input.event.maximumCost;
				return {
					claimed: false,
					conflict: !samePayload,
					existing,
				} as const;
			}
			if (options.onBeforeWrite) {
				await options.onBeforeWrite(
					"claim_intent",
					input.event,
					scopeKey,
					input.operationId,
				);
			}
			const envelope = appendEnvelopeUnlocked(
				summary,
				input.scope,
				scopeKey,
				input.operationId,
				input.event,
			);
			if (options.onAfterWrite) {
				await options.onAfterWrite("claim_intent", envelope);
			}
			return { claimed: true, envelope } as const;
		});
	}

	async function append(input: {
		readonly scope: OperationScope;
		readonly operationId: string;
		readonly event: Exclude<IntentEvent, { readonly kind: "intent" }>;
	}): Promise<IntentRecordEnvelope> {
		if (!validateScope(input.scope) || !isNonEmptyString(input.operationId)) {
			throw new IntentStoreError(
				"invalid_record",
				"Invalid scope or operationId for append",
			);
		}
		const scopeKey = scopeKeyFor(input.scope);
		return withExclusiveLock(async () => {
			const summary = readReplayUnlocked();
			const key = durableKey(input.scope, input.operationId);
			const existing = summary.operations.get(key);
			// Dry-run state machine transition before touching disk.
			const preview = new Map<string, ReplayedOperationState>();
			if (existing) preview.set(key, existing);
			const candidateBase: Omit<IntentRecordEnvelope, "recordHash"> = {
				version: 1,
				seq: summary.lastSeq + 1,
				prevHash: summary.lastHash,
				recordedAt: now(),
				scopeKey,
				scope: input.scope,
				operationId: input.operationId,
				event: input.event,
			};
			try {
				applyEnvelope(preview, {
					...candidateBase,
					recordHash: computeRecordHash(candidateBase),
				});
			} catch (error) {
				throw new IntentStoreError(
					"conflict",
					`Rejected illegal state transition ${input.event.kind} for ${input.operationId}`,
					error,
				);
			}
			if (options.onBeforeWrite) {
				await options.onBeforeWrite(
					"append",
					input.event,
					scopeKey,
					input.operationId,
				);
			}
			const envelope = appendEnvelopeUnlocked(
				summary,
				input.scope,
				scopeKey,
				input.operationId,
				input.event,
			);
			if (options.onAfterWrite) {
				await options.onAfterWrite("append", envelope);
			}
			return envelope;
		});
	}

	return { replay, get, claimIntent, append };
}

export function corruptIntentLogForTest(
	dir: string,
	content: string,
	logFilename = INTENT_LOG_FILENAME,
): void {
	writeFileSync(join(dir, logFilename), content, "utf8");
}
