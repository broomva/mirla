import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type AbortBeforeInvokeInput,
	type AbortBeforeInvokeResult,
	type AdmitIntentInput,
	type AdmitIntentResult,
	accountKeyFor,
	type BudgetEntry,
	type BudgetSnapshot,
	type ClaimReconciliationResult,
	type ConfigureBudgetInput,
	durableKeyFor,
	type IntentEvent,
	type IntentRecordEnvelope,
	type IntentRecordedEvent,
	type IntentStore,
	IntentStoreError,
	isNonEmptyString,
	type OperationScope,
	type RecordUnknownHoldInput,
	type RecordUnknownHoldResult,
	type ReplayedOperationState,
	type ReplaySummary,
	type SettledEvent,
	type SettleOperationInput,
	type SettleOperationResult,
	scopeKeyFor,
	type VerifyDispatchActiveInput,
	type VerifyDispatchActiveResult,
	validateScope,
} from "./intent-types";

export const INTENT_DB_FILENAME = "intents.sqlite";
export const INTENT_GENESIS_HASH = "genesis";

const LINE_FEED = String.fromCharCode(10);

export type StoreWritePhase =
	| "configure_budget"
	| "admit_intent"
	| "abort_before_invoke"
	| "unknown_hold"
	| "settle_operation";

export interface SqliteIntentStoreOptions {
	readonly dir: string;
	readonly dbFilename?: string;
	readonly lockTimeoutMs?: number;
	readonly now?: () => number;
	readonly onBeforeCommit?: (
		phase: StoreWritePhase,
		envelope: IntentRecordEnvelope,
	) => void;
	readonly onAfterCommit?: (
		phase: StoreWritePhase,
		envelope: IntentRecordEnvelope,
	) => void;
}

interface EventRow {
	readonly seq: number;
	readonly version: number;
	readonly prev_hash: string;
	readonly record_hash: string;
	readonly recorded_at: number;
	readonly durable_key: string;
	readonly scope_key: string;
	readonly scope_json: string;
	readonly operation_id: string;
	readonly event_kind: string;
	readonly event_json: string;
}

interface BudgetAccountRow {
	readonly account_key: string;
	readonly person_id: string;
	readonly workspace_id: string;
	readonly ceiling: number;
	readonly spent: number;
	readonly held: number;
	readonly released: number;
	readonly frozen: number;
	readonly invalid_reports: number;
	readonly unfrozen_reports: number;
}

interface ActiveDispatchRow {
	readonly durable_key: string;
	readonly scope_key: string;
	readonly operation_id: string;
	readonly attempt_id: string;
	readonly worker_id: string;
	readonly holder_pid: number;
	readonly lease_expires_at: number;
}

interface BudgetReservationRow {
	readonly durable_key: string;
	readonly account_key: string;
	readonly reservation_id: string;
	readonly scope_key: string;
	readonly operation_id: string;
	readonly maximum_cost: number;
	readonly state: BudgetEntry["state"];
	readonly actual_cost: number | null;
	readonly released_cost: number;
	readonly external_receipt_id: string | null;
	readonly reason: string | null;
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

function isValidSettlementResolution(
	value: unknown,
): value is SettledEvent["resolution"] {
	return (
		value === "completed" || value === "failed" || value === "not_committed"
	);
}

function budgetAccountScope(
	personId: string,
	workspaceId: string,
): OperationScope {
	return Object.freeze({
		personId,
		workspaceId,
		goalId: "$account",
		agentId: null,
		sourceId: "$budget",
	});
}

function applyEnvelope(
	operations: Map<string, ReplayedOperationState>,
	envelope: IntentRecordEnvelope,
): void {
	const { event } = envelope;

	if (event.kind === "budget_configured") {
		if (
			!isNonEmptyString(event.personId) ||
			!isNonEmptyString(event.workspaceId) ||
			event.personId !== envelope.scope.personId ||
			event.workspaceId !== envelope.scope.workspaceId ||
			!Number.isSafeInteger(event.ceiling) ||
			event.ceiling < 0 ||
			typeof event.unfreeze !== "boolean" ||
			!Number.isSafeInteger(event.unfrozenReports) ||
			event.unfrozenReports < 0
		) {
			throw new IntentStoreError(
				"corrupted_log",
				`Invalid budget_configured record at sequence ${envelope.seq}`,
			);
		}
		return;
	}

	const key = durableKeyFor(envelope.scope, envelope.operationId);
	const current = operations.get(key);
	if (current && current.scopeKey !== envelope.scopeKey) {
		throw new IntentStoreError(
			"conflict",
			"Operation belongs to a different mandate",
		);
	}

	switch (event.kind) {
		case "denied_before_dispatch": {
			if (current) {
				throw new IntentStoreError(
					"corrupted_log",
					`Unexpected denied_before_dispatch after ${current.status} for ${envelope.operationId}`,
				);
			}
			if (
				!isNonEmptyString(event.grantRevision) ||
				!isNonEmptyString(event.mandateRevision) ||
				!isNonEmptyString(event.policyRevision)
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Missing revision bindings on denied_before_dispatch for ${envelope.operationId}`,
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
				mandateRevision: event.mandateRevision,
				policyRevision: event.policyRevision,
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
			if (
				!isNonEmptyString(event.grantRevision) ||
				!isNonEmptyString(event.mandateRevision) ||
				!isNonEmptyString(event.policyRevision) ||
				!isNonEmptyString(event.reservationId) ||
				!isNonEmptyString(event.attemptId) ||
				!Number.isSafeInteger(event.maximumCost) ||
				event.maximumCost < 0
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Invalid intent fields for ${envelope.operationId}`,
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
				mandateRevision: event.mandateRevision,
				policyRevision: event.policyRevision,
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
				current.attemptId !== event.attemptId ||
				current.reservationId !== event.reservationId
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
					current.status !== "unknown_hold") ||
				current.reservationId !== event.reservationId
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
					current.status !== "unknown_hold") ||
				current.reservationId !== event.reservationId
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Invalid settled transition for ${envelope.operationId}`,
				);
			}
			if (!isValidSettlementResolution(event.resolution)) {
				throw new IntentStoreError(
					"corrupted_log",
					`Unrecognized settlement resolution for ${envelope.operationId}`,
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
				event.resolution === "not_committed" &&
				(event.actualCost !== 0 || event.externalReceiptId !== null)
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`not_committed settlement must carry actualCost=0 and externalReceiptId=null for ${envelope.operationId}`,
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
			if (
				event.resolution === "failed" &&
				event.externalReceiptId !== null &&
				!isNonEmptyString(event.externalReceiptId)
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Failed settlement has malformed externalReceiptId for ${envelope.operationId}`,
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

export function replayIntentEnvelopes(
	envelopes: readonly IntentRecordEnvelope[],
): ReplaySummary {
	const operations = new Map<string, ReplayedOperationState>();
	let expectedSeq = 1;
	let expectedPrevHash = INTENT_GENESIS_HASH;

	for (const raw of envelopes) {
		const envelope = validateEnvelopeShape(raw);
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

export function replayIntentLog(raw: string): ReplaySummary {
	if (raw.length === 0) {
		return replayIntentEnvelopes([]);
	}
	if (!raw.endsWith(LINE_FEED)) {
		throw new IntentStoreError(
			"corrupted_log",
			"Intent log has a truncated trailing record without newline",
		);
	}
	const lines = raw.slice(0, -1).split(LINE_FEED);
	const envelopes: IntentRecordEnvelope[] = [];
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] ?? "";
		if (!line.trim()) {
			throw new IntentStoreError(
				"corrupted_log",
				`Unexpected empty line at sequence ${index + 1}`,
			);
		}
		try {
			envelopes.push(JSON.parse(line) as IntentRecordEnvelope);
		} catch (error) {
			throw new IntentStoreError(
				"corrupted_log",
				`Invalid JSON at sequence ${index + 1}`,
				error,
			);
		}
	}
	return replayIntentEnvelopes(envelopes);
}

function classifySqliteError(
	error: unknown,
	fallbackMessage: string,
): IntentStoreError {
	if (error instanceof IntentStoreError) return error;
	const message = error instanceof Error ? error.message : String(error);
	const lower = message.toLowerCase();
	if (
		lower.includes("not a database") ||
		lower.includes("malformed") ||
		lower.includes("corrupt") ||
		lower.includes("file is encrypted")
	) {
		return new IntentStoreError(
			"corrupted_log",
			`${fallbackMessage}: ${message}`,
			error,
		);
	}
	if (lower.includes("busy") || lower.includes("locked")) {
		return new IntentStoreError(
			"lock_timeout",
			`${fallbackMessage}: ${message}`,
			error,
		);
	}
	return new IntentStoreError(
		"storage_unavailable",
		`${fallbackMessage}: ${message}`,
		error,
	);
}

function isSqliteBusyError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	const lower = message.toLowerCase();
	return lower.includes("busy") || lower.includes("locked");
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException)?.code === "EPERM";
	}
}

function parseEventRow(row: EventRow): IntentRecordEnvelope {
	let rawScope: unknown;
	let rawEvent: unknown;
	try {
		rawScope = JSON.parse(row.scope_json);
		rawEvent = JSON.parse(row.event_json);
	} catch (error) {
		throw new IntentStoreError(
			"corrupted_log",
			`Malformed JSON in intent_events seq ${row.seq}`,
			error,
		);
	}
	if (!isRecordObject(rawScope) || !isRecordObject(rawEvent)) {
		throw new IntentStoreError(
			"corrupted_log",
			`Expected JSON objects in intent_events seq ${row.seq}`,
		);
	}
	const scope = rawScope as unknown as OperationScope;
	if (!validateScope(scope)) {
		throw new IntentStoreError(
			"corrupted_log",
			`Invalid operation scope in intent_events seq ${row.seq}`,
		);
	}
	if (!isNonEmptyString(rawEvent.kind)) {
		throw new IntentStoreError(
			"corrupted_log",
			`Missing event kind in intent_events seq ${row.seq}`,
		);
	}
	const event = rawEvent as unknown as IntentEvent;
	if (row.event_kind !== event.kind) {
		throw new IntentStoreError(
			"corrupted_log",
			`Event kind column mismatch at seq ${row.seq}`,
		);
	}
	if (row.durable_key !== durableKeyFor(scope, row.operation_id)) {
		throw new IntentStoreError(
			"corrupted_log",
			`Durable key column mismatch at seq ${row.seq}`,
		);
	}
	return {
		version: row.version as 1,
		seq: row.seq,
		prevHash: row.prev_hash,
		recordHash: row.record_hash,
		recordedAt: row.recorded_at,
		scopeKey: row.scope_key,
		scope,
		operationId: row.operation_id,
		event,
	};
}

function sameAdmissionRequest(
	existing: ReplayedOperationState,
	input: AdmitIntentInput,
): boolean {
	return (
		existing.grantRevision === input.grantRevision &&
		existing.mandateRevision === input.mandateRevision &&
		existing.policyRevision === input.policyRevision &&
		existing.agentRevision === input.agentRevision &&
		existing.operation === input.operation &&
		existing.destination === input.destination &&
		existing.requestDigest === input.requestDigest &&
		existing.maximumCost === input.maximumCost
	);
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS budget_accounts (
	account_key TEXT PRIMARY KEY,
	person_id TEXT NOT NULL,
	workspace_id TEXT NOT NULL,
	ceiling INTEGER NOT NULL CHECK (ceiling >= 0),
	spent INTEGER NOT NULL DEFAULT 0 CHECK (spent >= 0),
	held INTEGER NOT NULL DEFAULT 0 CHECK (held >= 0),
	released INTEGER NOT NULL DEFAULT 0 CHECK (released >= 0),
	frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1)),
	invalid_reports INTEGER NOT NULL DEFAULT 0 CHECK (invalid_reports >= 0),
	unfrozen_reports INTEGER NOT NULL DEFAULT 0 CHECK (unfrozen_reports >= 0),
	CHECK (spent + held <= ceiling),
	CHECK (unfrozen_reports <= invalid_reports)
);

CREATE TABLE IF NOT EXISTS budget_reservations (
	durable_key TEXT PRIMARY KEY,
	account_key TEXT NOT NULL REFERENCES budget_accounts(account_key),
	reservation_id TEXT NOT NULL UNIQUE,
	scope_key TEXT NOT NULL,
	operation_id TEXT NOT NULL,
	maximum_cost INTEGER NOT NULL CHECK (maximum_cost >= 0),
	state TEXT NOT NULL CHECK (state IN ('reserved', 'unknown_hold', 'settled', 'released', 'invalid')),
	actual_cost INTEGER,
	released_cost INTEGER NOT NULL DEFAULT 0 CHECK (released_cost >= 0),
	external_receipt_id TEXT,
	reason TEXT
);

CREATE TABLE IF NOT EXISTS active_dispatches (
	durable_key TEXT PRIMARY KEY,
	scope_key TEXT NOT NULL,
	operation_id TEXT NOT NULL,
	attempt_id TEXT NOT NULL,
	worker_id TEXT NOT NULL,
	holder_pid INTEGER NOT NULL,
	lease_expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS intent_events (
	seq INTEGER PRIMARY KEY CHECK (seq >= 1),
	version INTEGER NOT NULL CHECK (version = 1),
	prev_hash TEXT NOT NULL,
	record_hash TEXT NOT NULL UNIQUE,
	recorded_at INTEGER NOT NULL,
	durable_key TEXT NOT NULL,
	scope_key TEXT NOT NULL,
	scope_json TEXT NOT NULL,
	operation_id TEXT NOT NULL,
	event_kind TEXT NOT NULL,
	event_json TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_intent_events_durable_key
	ON intent_events (durable_key, seq);

CREATE TRIGGER IF NOT EXISTS intent_events_no_update
BEFORE UPDATE ON intent_events
BEGIN
	SELECT RAISE(ABORT, 'intent_events is append-only');
END;

CREATE TRIGGER IF NOT EXISTS intent_events_no_delete
BEFORE DELETE ON intent_events
BEGIN
	SELECT RAISE(ABORT, 'intent_events is append-only');
END;
`;

export function createSqliteIntentStore(
	options: SqliteIntentStoreOptions,
): IntentStore {
	const dbPath = join(options.dir, options.dbFilename ?? INTENT_DB_FILENAME);
	const lockTimeoutMs = options.lockTimeoutMs ?? 5000;
	const now = options.now ?? Date.now;
	let db: Database | null = null;
	let closed = false;
	let queue: Promise<void> = Promise.resolve();

	function ensureDb(): Database {
		if (closed) {
			throw new IntentStoreError(
				"storage_unavailable",
				"Intent store has been closed",
			);
		}
		if (db) return db;
		try {
			mkdirSync(options.dir, { recursive: true, mode: 0o700 });
		} catch (error) {
			throw new IntentStoreError(
				"storage_unavailable",
				"Failed to initialize intent store directory",
				error,
			);
		}
		let instance: Database | null = null;
		try {
			instance = new Database(dbPath, { create: true, strict: true });
			instance.run(`PRAGMA busy_timeout = ${lockTimeoutMs}`);
			instance.run("PRAGMA journal_mode = WAL");
			instance.run("PRAGMA synchronous = FULL");
			instance.run("PRAGMA foreign_keys = ON");
			instance.run(SCHEMA_SQL);
			db = instance;
			return instance;
		} catch (error) {
			if (instance) {
				try {
					instance.close();
				} catch {
					// Ignore close error after open failure.
				}
			}
			throw classifySqliteError(error, "Failed to open SQLite intent store");
		}
	}

	async function serialized<T>(fn: () => Promise<T>): Promise<T> {
		const previous = queue;
		let release!: () => void;
		queue = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			return await fn();
		} finally {
			release();
		}
	}

	async function withImmediateTx<T>(fn: (conn: Database) => T): Promise<T> {
		return serialized(async () => {
			const conn = ensureDb();
			const deadline = Date.now() + lockTimeoutMs;
			for (;;) {
				try {
					conn.run("BEGIN IMMEDIATE");
					break;
				} catch (error) {
					if (isSqliteBusyError(error) && Date.now() < deadline) {
						await sleep(5 + Math.floor(Math.random() * 10));
						continue;
					}
					throw classifySqliteError(error, "Failed to begin transaction");
				}
			}
			try {
				const result = fn(conn);
				conn.run("COMMIT");
				return result;
			} catch (error) {
				try {
					conn.run("ROLLBACK");
				} catch {
					// Ignore rollback failure when transaction already aborted.
				}
				throw classifySqliteError(error, "Transaction failed");
			}
		});
	}

	async function withReadTx<T>(fn: (conn: Database) => T): Promise<T> {
		return serialized(async () => {
			const conn = ensureDb();
			const deadline = Date.now() + lockTimeoutMs;
			for (;;) {
				try {
					conn.run("BEGIN DEFERRED");
					break;
				} catch (error) {
					if (isSqliteBusyError(error) && Date.now() < deadline) {
						await sleep(5 + Math.floor(Math.random() * 10));
						continue;
					}
					throw classifySqliteError(error, "Failed to begin read transaction");
				}
			}
			try {
				const result = fn(conn);
				conn.run("COMMIT");
				return result;
			} catch (error) {
				try {
					conn.run("ROLLBACK");
				} catch {
					// Ignore rollback error.
				}
				throw classifySqliteError(error, "Read transaction failed");
			}
		});
	}

	function readEnvelopesUnlocked(conn: Database): IntentRecordEnvelope[] {
		const rows = conn
			.query<EventRow, []>(
				`SELECT seq, version, prev_hash, record_hash, recorded_at, durable_key, scope_key, scope_json, operation_id, event_kind, event_json
				 FROM intent_events
				 ORDER BY seq ASC`,
			)
			.all();
		return rows.map(parseEventRow);
	}

	function verifyCoherenceUnlocked(conn: Database): ReplaySummary {
		const envelopes = readEnvelopesUnlocked(conn);
		const summary = replayIntentEnvelopes(envelopes);

		const expectedAccounts = new Map<
			string,
			{
				ceiling: number;
				invalidReports: number;
				unfrozenReports: number;
				frozen: number;
			}
		>();
		const invalidUsageOperations = new Set<string>();
		for (const envelope of envelopes) {
			if (envelope.event.kind === "budget_configured") {
				const aKey = accountKeyFor(
					envelope.event.personId,
					envelope.event.workspaceId,
				);
				const prev = expectedAccounts.get(aKey) ?? {
					ceiling: envelope.event.ceiling,
					invalidReports: 0,
					unfrozenReports: 0,
					frozen: 0,
				};
				const expectedUnfrozen = envelope.event.unfreeze
					? prev.invalidReports
					: prev.unfrozenReports;
				if (envelope.event.unfrozenReports !== expectedUnfrozen) {
					throw new IntentStoreError(
						"corrupted_log",
						`Inconsistent unfrozenReports in budget_configured at seq ${envelope.seq}`,
					);
				}
				const nextFrozen = envelope.event.unfreeze
					? 0
					: prev.invalidReports > expectedUnfrozen
						? 1
						: 0;
				expectedAccounts.set(aKey, {
					ceiling: envelope.event.ceiling,
					invalidReports: prev.invalidReports,
					unfrozenReports: expectedUnfrozen,
					frozen: nextFrozen,
				});
			} else if (
				envelope.event.kind === "unknown_hold" &&
				envelope.event.reason === "invalid_usage"
			) {
				const aKey = accountKeyFor(
					envelope.scope.personId,
					envelope.scope.workspaceId,
				);
				const prev = expectedAccounts.get(aKey);
				if (!prev) {
					throw new IntentStoreError(
						"corrupted_log",
						`invalid_usage event without configured budget account ${aKey}`,
					);
				}
				prev.invalidReports += 1;
				prev.frozen = 1;
				invalidUsageOperations.add(
					durableKeyFor(envelope.scope, envelope.operationId),
				);
			}
		}

		const accounts = conn
			.query<BudgetAccountRow, []>(
				`SELECT account_key, person_id, workspace_id, ceiling, spent, held, released, frozen, invalid_reports, unfrozen_reports
				 FROM budget_accounts`,
			)
			.all();
		const reservations = conn
			.query<BudgetReservationRow, []>(
				`SELECT durable_key, account_key, reservation_id, scope_key, operation_id, maximum_cost, state, actual_cost, released_cost, external_receipt_id, reason
				 FROM budget_reservations`,
			)
			.all();

		const reservationsByKey = new Map<string, BudgetReservationRow>();
		const totalsByAccount = new Map<
			string,
			{ spent: number; held: number; released: number }
		>();

		for (const res of reservations) {
			reservationsByKey.set(res.durable_key, res);
			const totals = totalsByAccount.get(res.account_key) ?? {
				spent: 0,
				held: 0,
				released: 0,
			};
			if (
				res.state === "reserved" ||
				res.state === "unknown_hold" ||
				res.state === "invalid"
			) {
				totals.held += res.maximum_cost;
			} else if (res.state === "settled") {
				totals.spent += res.actual_cost ?? 0;
				totals.released += res.released_cost;
			} else if (res.state === "released") {
				totals.released += res.released_cost;
			}
			totalsByAccount.set(res.account_key, totals);
		}

		// Every replayed intent must have an exact coherent reservation row.
		const expectedReservationKeys = new Set<string>();
		for (const [key, state] of summary.operations.entries()) {
			if (!state.intent || !state.reservationId) continue;
			expectedReservationKeys.add(key);
			const res = reservationsByKey.get(key);
			if (!res) {
				throw new IntentStoreError(
					"corrupted_log",
					`Missing budget reservation for intent ${state.operationId}`,
				);
			}
			const expectedAccountKey = accountKeyFor(
				state.scope.personId,
				state.scope.workspaceId,
			);
			if (
				res.account_key !== expectedAccountKey ||
				res.reservation_id !== state.reservationId ||
				res.scope_key !== state.scopeKey ||
				res.operation_id !== state.operationId ||
				res.maximum_cost !== state.maximumCost
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Budget reservation metadata drift for ${state.operationId}`,
				);
			}
			if (state.status === "intent_recorded" && res.state !== "reserved") {
				throw new IntentStoreError(
					"corrupted_log",
					`Reservation state drift for intent_recorded ${state.operationId}: ${res.state}`,
				);
			}
			if (state.status === "unknown_hold") {
				const expectedState = invalidUsageOperations.has(key)
					? "invalid"
					: "unknown_hold";
				if (res.state !== expectedState) {
					throw new IntentStoreError(
						"corrupted_log",
						`Reservation state drift for unknown_hold ${state.operationId}: expected ${expectedState}, found ${res.state}`,
					);
				}
			}
			if (
				state.status === "aborted_before_invoke" &&
				(res.state !== "released" ||
					res.actual_cost !== 0 ||
					res.released_cost !== state.maximumCost)
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Reservation state drift for aborted_before_invoke ${state.operationId}`,
				);
			}
			if (
				state.settled &&
				(res.state !== "settled" ||
					res.actual_cost !== state.actualCost ||
					res.released_cost !== state.releasedCost ||
					res.external_receipt_id !== state.externalReceiptId)
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Reservation state drift for settled ${state.operationId}`,
				);
			}
		}

		// No orphaned reservations without a durable intent event.
		for (const key of reservationsByKey.keys()) {
			if (!expectedReservationKeys.has(key)) {
				throw new IntentStoreError(
					"corrupted_log",
					`Orphaned budget reservation without durable intent: ${key}`,
				);
			}
		}

		// Account existence, ceiling, totals, invalid reports, unfrozen watermark,
		// and freeze status must match the append-only hash-chained log exactly.
		if (accounts.length !== expectedAccounts.size) {
			throw new IntentStoreError(
				"corrupted_log",
				"Budget accounts table diverged from append-only intent_events log",
			);
		}
		for (const account of accounts) {
			const expected = expectedAccounts.get(account.account_key);
			if (!expected) {
				throw new IntentStoreError(
					"corrupted_log",
					`Unanchored budget account ${account.account_key}`,
				);
			}
			const totals = totalsByAccount.get(account.account_key) ?? {
				spent: 0,
				held: 0,
				released: 0,
			};
			if (
				account.ceiling !== expected.ceiling ||
				account.spent !== totals.spent ||
				account.held !== totals.held ||
				account.released !== totals.released ||
				account.spent + account.held > account.ceiling ||
				account.invalid_reports !== expected.invalidReports ||
				account.unfrozen_reports !== expected.unfrozenReports ||
				account.frozen !== expected.frozen
			) {
				throw new IntentStoreError(
					"corrupted_log",
					`Budget account state diverged from durable intent log for ${account.account_key}`,
				);
			}
		}

		return summary;
	}

	function insertEnvelopeUnlocked(
		conn: Database,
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
		conn.run(
			`INSERT INTO intent_events (
				seq, version, prev_hash, record_hash, recorded_at,
				durable_key, scope_key, scope_json, operation_id, event_kind, event_json
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			[
				envelope.seq,
				envelope.version,
				envelope.prevHash,
				envelope.recordHash,
				envelope.recordedAt,
				durableKeyFor(scope, operationId),
				envelope.scopeKey,
				JSON.stringify(envelope.scope),
				envelope.operationId,
				envelope.event.kind,
				JSON.stringify(envelope.event),
			],
		);
		return envelope;
	}

	function readBudgetSnapshotUnlocked(
		conn: Database,
		personId: string,
		workspaceId: string,
	): BudgetSnapshot | null {
		const key = accountKeyFor(personId, workspaceId);
		const account = conn
			.query<BudgetAccountRow, [string]>(
				`SELECT account_key, person_id, workspace_id, ceiling, spent, held, released, frozen, invalid_reports, unfrozen_reports
				 FROM budget_accounts
				 WHERE account_key = ?`,
			)
			.get(key);
		if (!account) return null;
		const rows = conn
			.query<BudgetReservationRow, [string]>(
				`SELECT durable_key, account_key, reservation_id, scope_key, operation_id, maximum_cost, state, actual_cost, released_cost, external_receipt_id, reason
				 FROM budget_reservations
				 WHERE account_key = ?`,
			)
			.all(key);
		const entries: Record<string, BudgetEntry> = {};
		for (const row of rows) {
			entries[row.durable_key] = {
				reservationId: row.reservation_id,
				scopeKey: row.scope_key,
				operationId: row.operation_id,
				maximumCost: row.maximum_cost,
				state: row.state,
				actualCost: row.actual_cost,
				releasedCost: row.released_cost,
				externalReceiptId: row.external_receipt_id,
				reason: row.reason,
			};
		}
		return {
			personId: account.person_id,
			workspaceId: account.workspace_id,
			ceiling: account.ceiling,
			spent: account.spent,
			held: account.held,
			released: account.released,
			available: account.ceiling - account.spent - account.held,
			frozen: account.frozen === 1,
			invalidReports: account.invalid_reports,
			entries,
		};
	}

	async function configureBudget(
		input: ConfigureBudgetInput,
	): Promise<BudgetSnapshot> {
		if (
			!isNonEmptyString(input.personId) ||
			!isNonEmptyString(input.workspaceId) ||
			!Number.isSafeInteger(input.ceiling) ||
			input.ceiling < 0
		) {
			throw new IntentStoreError(
				"invalid_record",
				"Invalid budget account configuration",
			);
		}
		let committedEnvelope: IntentRecordEnvelope | null = null;
		const snapshot = await withImmediateTx((conn) => {
			const summary = verifyCoherenceUnlocked(conn);
			const key = accountKeyFor(input.personId, input.workspaceId);
			const existing = conn
				.query<BudgetAccountRow, [string]>(
					`SELECT account_key, person_id, workspace_id, ceiling, spent, held, released, frozen, invalid_reports, unfrozen_reports
					 FROM budget_accounts
					 WHERE account_key = ?`,
				)
				.get(key);
			const unfreeze = input.unfreeze === true;
			let nextUnfrozenReports = 0;
			if (!existing) {
				conn.run(
					`INSERT INTO budget_accounts (
						account_key, person_id, workspace_id, ceiling, spent, held, released, frozen, invalid_reports, unfrozen_reports
					) VALUES (?, ?, ?, ?, 0, 0, 0, 0, 0, 0)`,
					[key, input.personId, input.workspaceId, input.ceiling],
				);
			} else {
				if (input.ceiling < existing.spent + existing.held) {
					throw new IntentStoreError(
						"conflict",
						"Cannot lower budget ceiling below spent plus active holds",
					);
				}
				const nextFrozen = unfreeze ? 0 : existing.frozen;
				nextUnfrozenReports = unfreeze
					? existing.invalid_reports
					: existing.unfrozen_reports;
				conn.run(
					`UPDATE budget_accounts
					 SET ceiling = ?, frozen = ?, unfrozen_reports = ?
					 WHERE account_key = ?`,
					[input.ceiling, nextFrozen, nextUnfrozenReports, key],
				);
			}
			const scope = budgetAccountScope(input.personId, input.workspaceId);
			const envelope = insertEnvelopeUnlocked(
				conn,
				summary,
				scope,
				scopeKeyFor(scope),
				"$budget",
				{
					kind: "budget_configured",
					personId: input.personId,
					workspaceId: input.workspaceId,
					ceiling: input.ceiling,
					unfreeze,
					unfrozenReports: nextUnfrozenReports,
				},
			);
			if (options.onBeforeCommit) {
				options.onBeforeCommit("configure_budget", envelope);
			}
			verifyCoherenceUnlocked(conn);
			const nextSnapshot = readBudgetSnapshotUnlocked(
				conn,
				input.personId,
				input.workspaceId,
			);
			if (!nextSnapshot) {
				throw new IntentStoreError(
					"storage_unavailable",
					"Configured budget account missing",
				);
			}
			committedEnvelope = envelope;
			return nextSnapshot;
		});
		if (committedEnvelope && options.onAfterCommit) {
			options.onAfterCommit("configure_budget", committedEnvelope);
		}
		return snapshot;
	}

	async function budgetSnapshot(
		personId: string,
		workspaceId: string,
	): Promise<BudgetSnapshot | null> {
		if (!isNonEmptyString(personId) || !isNonEmptyString(workspaceId)) {
			return null;
		}
		return withReadTx((conn) => {
			verifyCoherenceUnlocked(conn);
			return readBudgetSnapshotUnlocked(conn, personId, workspaceId);
		});
	}

	async function replay(): Promise<ReplaySummary> {
		return withReadTx((conn) => verifyCoherenceUnlocked(conn));
	}

	async function verifyCoherence(): Promise<ReplaySummary> {
		return withReadTx((conn) => verifyCoherenceUnlocked(conn));
	}

	async function exportNdjson(): Promise<string> {
		return withReadTx((conn) => {
			verifyCoherenceUnlocked(conn);
			const envelopes = readEnvelopesUnlocked(conn);
			if (envelopes.length === 0) return "";
			return `${envelopes.map((env) => JSON.stringify(env)).join(LINE_FEED)}${LINE_FEED}`;
		});
	}

	async function get(
		scope: OperationScope,
		operationId: string,
	): Promise<ReplayedOperationState | null> {
		if (!validateScope(scope) || !isNonEmptyString(operationId)) return null;
		const scopeKey = scopeKeyFor(scope);
		const summary = await replay();
		const state = summary.operations.get(durableKeyFor(scope, operationId));
		return state?.scopeKey === scopeKey ? state : null;
	}

	async function admitIntent(
		input: AdmitIntentInput,
	): Promise<AdmitIntentResult> {
		if (
			!validateScope(input.scope) ||
			!isNonEmptyString(input.operationId) ||
			!isNonEmptyString(input.attemptId) ||
			!isNonEmptyString(input.workerId) ||
			!isNonEmptyString(input.executionId) ||
			!isNonEmptyString(input.grantRevision) ||
			!isNonEmptyString(input.mandateRevision) ||
			!isNonEmptyString(input.policyRevision) ||
			!isNonEmptyString(input.operation) ||
			!isNonEmptyString(input.destination) ||
			!isNonEmptyString(input.requestDigest) ||
			!Number.isSafeInteger(input.expiresAt)
		) {
			throw new IntentStoreError(
				"invalid_record",
				"Invalid admission input for intent store",
			);
		}
		if (!Number.isSafeInteger(input.maximumCost) || input.maximumCost < 0) {
			return { kind: "budget_denied", reason: "invalid_amount" };
		}

		const scopeKey = scopeKeyFor(input.scope);
		const dKey = durableKeyFor(input.scope, input.operationId);
		const aKey = accountKeyFor(input.scope.personId, input.scope.workspaceId);

		let committedEnvelope: IntentRecordEnvelope | null = null;
		const result = await withImmediateTx<AdmitIntentResult>((conn) => {
			const summary = verifyCoherenceUnlocked(conn);
			const existing = summary.operations.get(dKey);
			if (existing) {
				if (existing.scopeKey !== scopeKey) {
					return { kind: "cross_scope_conflict" };
				}
				return {
					kind: "existing",
					conflict: !sameAdmissionRequest(existing, input),
					existing,
				};
			}

			const account = conn
				.query<BudgetAccountRow, [string]>(
					`SELECT account_key, person_id, workspace_id, ceiling, spent, held, released, frozen, invalid_reports, unfrozen_reports
					 FROM budget_accounts
					 WHERE account_key = ?`,
				)
				.get(aKey);
			if (!account) {
				return { kind: "budget_denied", reason: "account_missing" };
			}
			if (account.frozen === 1) {
				return { kind: "budget_denied", reason: "frozen" };
			}
			if (account.spent + account.held + input.maximumCost > account.ceiling) {
				return { kind: "budget_denied", reason: "insufficient_budget" };
			}

			const reservationId = crypto.randomUUID();

			// Atomic write #1: reserve budget inside the same SQLite transaction.
			conn.run(
				`UPDATE budget_accounts
				 SET held = held + ?
				 WHERE account_key = ?`,
				[input.maximumCost, aKey],
			);
			conn.run(
				`INSERT INTO budget_reservations (
					durable_key, account_key, reservation_id, scope_key, operation_id,
					maximum_cost, state, actual_cost, released_cost, external_receipt_id, reason
				) VALUES (?, ?, ?, ?, ?, ?, 'reserved', NULL, 0, NULL, NULL)`,
				[
					dKey,
					aKey,
					reservationId,
					scopeKey,
					input.operationId,
					input.maximumCost,
				],
			);

			// Atomic write #2: record active dispatch lease so concurrent reconciliation
			// cannot prematurely release the hold while this worker is live.
			conn.run(
				`INSERT INTO active_dispatches (
					durable_key, scope_key, operation_id, attempt_id, worker_id, holder_pid, lease_expires_at
				) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				[
					dKey,
					scopeKey,
					input.operationId,
					input.attemptId,
					input.workerId,
					process.pid,
					input.expiresAt,
				],
			);

			// Atomic write #3: append immutable intent record in the same transaction.
			const intentEvent: IntentRecordedEvent = {
				kind: "intent",
				attemptId: input.attemptId,
				workerId: input.workerId,
				executionId: input.executionId,
				grantRevision: input.grantRevision,
				mandateRevision: input.mandateRevision,
				policyRevision: input.policyRevision,
				agentRevision: input.agentRevision,
				operation: input.operation,
				destination: input.destination,
				requestDigest: input.requestDigest,
				maximumCost: input.maximumCost,
				expiresAt: input.expiresAt,
				reservationId,
			};
			const envelope = insertEnvelopeUnlocked(
				conn,
				summary,
				input.scope,
				scopeKey,
				input.operationId,
				intentEvent,
			);

			if (options.onBeforeCommit) {
				options.onBeforeCommit("admit_intent", envelope);
			}

			const after = verifyCoherenceUnlocked(conn);
			const state = after.operations.get(dKey);
			if (!state) {
				throw new IntentStoreError(
					"storage_unavailable",
					"Admitted intent missing after insert",
				);
			}
			committedEnvelope = envelope;
			return {
				kind: "admitted",
				envelope,
				reservationId,
				state,
			};
		});

		if (committedEnvelope && options.onAfterCommit) {
			options.onAfterCommit("admit_intent", committedEnvelope);
		}
		return result;
	}

	async function verifyDispatchActive(
		input: VerifyDispatchActiveInput,
	): Promise<VerifyDispatchActiveResult> {
		if (!validateScope(input.scope) || !isNonEmptyString(input.operationId)) {
			return { active: false, reason: "not_active", state: null };
		}
		const scopeKey = scopeKeyFor(input.scope);
		const dKey = durableKeyFor(input.scope, input.operationId);
		return withReadTx<VerifyDispatchActiveResult>((conn) => {
			const summary = verifyCoherenceUnlocked(conn);
			const current = summary.operations.get(dKey);
			if (!current || current.scopeKey !== scopeKey) {
				return { active: false, reason: "not_active", state: null };
			}
			if (current.settled) {
				return { active: false, reason: "already_settled", state: current };
			}
			if (
				current.status !== "intent_recorded" ||
				current.attemptId !== input.attemptId ||
				current.reservationId !== input.reservationId
			) {
				return { active: false, reason: "not_active", state: current };
			}
			const lease = conn
				.query<ActiveDispatchRow, [string]>(
					`SELECT durable_key, scope_key, operation_id, attempt_id, worker_id, holder_pid, lease_expires_at
					 FROM active_dispatches
					 WHERE durable_key = ?`,
				)
				.get(dKey);
			if (!lease || lease.attempt_id !== input.attemptId) {
				return { active: false, reason: "lease_expired", state: current };
			}
			if (now() >= lease.lease_expires_at) {
				return { active: false, reason: "lease_expired", state: current };
			}
			return { active: true };
		});
	}

	async function claimReconciliation(
		scope: OperationScope,
		operationId: string,
	): Promise<ClaimReconciliationResult> {
		if (!validateScope(scope) || !isNonEmptyString(operationId)) {
			return { kind: "not_found" };
		}
		const scopeKey = scopeKeyFor(scope);
		const dKey = durableKeyFor(scope, operationId);
		return withImmediateTx<ClaimReconciliationResult>((conn) => {
			const summary = verifyCoherenceUnlocked(conn);
			const current = summary.operations.get(dKey);
			if (!current || current.scopeKey !== scopeKey) {
				return { kind: "not_found" };
			}
			if (current.settled) {
				return { kind: "already_settled", state: current };
			}
			if (
				!current.requiresReconciliation ||
				!current.intent ||
				!current.attemptId ||
				!current.reservationId
			) {
				return { kind: "no_dispatch", state: current };
			}
			const lease = conn
				.query<ActiveDispatchRow, [string]>(
					`SELECT durable_key, scope_key, operation_id, attempt_id, worker_id, holder_pid, lease_expires_at
					 FROM active_dispatches
					 WHERE durable_key = ?`,
				)
				.get(dKey);
			if (lease) {
				const liveLease =
					now() < lease.lease_expires_at && isPidAlive(lease.holder_pid);
				if (liveLease) {
					return { kind: "in_flight", state: current };
				}
				// Reclaim dead-process or expired lease so a paused worker cannot invoke.
				conn.run("DELETE FROM active_dispatches WHERE durable_key = ?", [dKey]);
			}
			return { kind: "ready", state: current };
		});
	}

	async function releaseDispatchLease(input: {
		readonly scope: OperationScope;
		readonly operationId: string;
		readonly attemptId: string;
	}): Promise<void> {
		if (!validateScope(input.scope) || !isNonEmptyString(input.operationId)) {
			return;
		}
		const dKey = durableKeyFor(input.scope, input.operationId);
		await withImmediateTx((conn) => {
			conn.run(
				"DELETE FROM active_dispatches WHERE durable_key = ? AND attempt_id = ?",
				[dKey, input.attemptId],
			);
		});
	}

	async function abortBeforeInvoke(
		input: AbortBeforeInvokeInput,
	): Promise<AbortBeforeInvokeResult> {
		if (!validateScope(input.scope) || !isNonEmptyString(input.operationId)) {
			throw new IntentStoreError(
				"invalid_record",
				"Invalid scope or operationId for abortBeforeInvoke",
			);
		}
		const scopeKey = scopeKeyFor(input.scope);
		const dKey = durableKeyFor(input.scope, input.operationId);
		const aKey = accountKeyFor(input.scope.personId, input.scope.workspaceId);

		let committedEnvelope: IntentRecordEnvelope | null = null;
		const result = await withImmediateTx<AbortBeforeInvokeResult>((conn) => {
			const summary = verifyCoherenceUnlocked(conn);
			const current = summary.operations.get(dKey);
			if (!current || current.scopeKey !== scopeKey) {
				throw new IntentStoreError(
					"conflict",
					`Cannot abort operation ${input.operationId} before invoke`,
				);
			}
			if (current.settled) {
				conn.run("DELETE FROM active_dispatches WHERE durable_key = ?", [dKey]);
				return { kind: "already_settled", state: current };
			}
			if (
				current.status !== "intent_recorded" ||
				current.attemptId !== input.attemptId ||
				current.reservationId !== input.reservationId
			) {
				throw new IntentStoreError(
					"conflict",
					`Cannot abort operation ${input.operationId} before invoke`,
				);
			}

			conn.run("DELETE FROM active_dispatches WHERE durable_key = ?", [dKey]);
			conn.run(
				`UPDATE budget_accounts
				 SET held = held - ?, released = released + ?
				 WHERE account_key = ?`,
				[current.maximumCost, current.maximumCost, aKey],
			);
			conn.run(
				`UPDATE budget_reservations
				 SET state = 'released', actual_cost = 0, released_cost = ?, reason = ?
				 WHERE durable_key = ? AND reservation_id = ?`,
				[current.maximumCost, input.reason, dKey, input.reservationId],
			);

			const envelope = insertEnvelopeUnlocked(
				conn,
				summary,
				input.scope,
				scopeKey,
				input.operationId,
				{
					kind: "aborted_before_invoke",
					attemptId: input.attemptId,
					workerId: input.workerId,
					reservationId: input.reservationId,
					reason: input.reason,
				},
			);

			if (options.onBeforeCommit) {
				options.onBeforeCommit("abort_before_invoke", envelope);
			}

			const after = verifyCoherenceUnlocked(conn);
			const updated = after.operations.get(dKey);
			if (!updated) {
				throw new IntentStoreError(
					"storage_unavailable",
					"Aborted intent missing after update",
				);
			}
			committedEnvelope = envelope;
			return { kind: "aborted", state: updated };
		});

		if (committedEnvelope && options.onAfterCommit) {
			options.onAfterCommit("abort_before_invoke", committedEnvelope);
		}
		return result;
	}

	async function recordUnknownHold(
		input: RecordUnknownHoldInput,
	): Promise<RecordUnknownHoldResult> {
		if (!validateScope(input.scope) || !isNonEmptyString(input.operationId)) {
			throw new IntentStoreError(
				"invalid_record",
				"Invalid scope or operationId for recordUnknownHold",
			);
		}
		const scopeKey = scopeKeyFor(input.scope);
		const dKey = durableKeyFor(input.scope, input.operationId);
		const aKey = accountKeyFor(input.scope.personId, input.scope.workspaceId);

		let committedEnvelope: IntentRecordEnvelope | null = null;
		const result = await withImmediateTx<RecordUnknownHoldResult>((conn) => {
			const summary = verifyCoherenceUnlocked(conn);
			const current = summary.operations.get(dKey);
			if (!current || current.scopeKey !== scopeKey) {
				throw new IntentStoreError(
					"conflict",
					`Cannot record unknown hold for operation ${input.operationId}`,
				);
			}
			if (current.settled) {
				conn.run("DELETE FROM active_dispatches WHERE durable_key = ?", [dKey]);
				return { kind: "already_settled", state: current };
			}
			if (
				(current.status !== "intent_recorded" &&
					current.status !== "unknown_hold") ||
				current.reservationId !== input.reservationId
			) {
				throw new IntentStoreError(
					"conflict",
					`Cannot record unknown hold for operation ${input.operationId}`,
				);
			}

			conn.run("DELETE FROM active_dispatches WHERE durable_key = ?", [dKey]);

			const freezeAccount = input.freezeAccount === true;
			if (freezeAccount) {
				conn.run(
					`UPDATE budget_accounts
					 SET frozen = 1, invalid_reports = invalid_reports + 1
					 WHERE account_key = ?`,
					[aKey],
				);
			}
			const existingRes = conn
				.query<{ state: BudgetEntry["state"] }, [string, string]>(
					`SELECT state
					 FROM budget_reservations
					 WHERE durable_key = ? AND reservation_id = ?`,
				)
				.get(dKey, input.reservationId);
			const nextResState =
				freezeAccount || existingRes?.state === "invalid"
					? "invalid"
					: "unknown_hold";
			conn.run(
				`UPDATE budget_reservations
				 SET state = ?, reason = ?
				 WHERE durable_key = ? AND reservation_id = ?`,
				[nextResState, input.reason, dKey, input.reservationId],
			);

			const envelope = insertEnvelopeUnlocked(
				conn,
				summary,
				input.scope,
				scopeKey,
				input.operationId,
				{
					kind: "unknown_hold",
					attemptId: input.attemptId,
					workerId: input.workerId,
					reservationId: input.reservationId,
					source: input.source,
					reason: input.reason,
					reportedCost: input.reportedCost ?? null,
				},
			);

			if (options.onBeforeCommit) {
				options.onBeforeCommit("unknown_hold", envelope);
			}

			const after = verifyCoherenceUnlocked(conn);
			const updated = after.operations.get(dKey);
			if (!updated) {
				throw new IntentStoreError(
					"storage_unavailable",
					"Unknown hold missing after update",
				);
			}
			committedEnvelope = envelope;
			return { kind: "held", state: updated };
		});

		if (committedEnvelope && options.onAfterCommit) {
			options.onAfterCommit("unknown_hold", committedEnvelope);
		}
		return result;
	}

	async function settleOperation(
		input: SettleOperationInput,
	): Promise<SettleOperationResult> {
		if (!validateScope(input.scope) || !isNonEmptyString(input.operationId)) {
			throw new IntentStoreError(
				"invalid_record",
				"Invalid scope or operationId for settleOperation",
			);
		}
		if (!isValidSettlementResolution(input.resolution)) {
			throw new IntentStoreError(
				"invalid_record",
				`Unrecognized settlement resolution for ${input.operationId}`,
			);
		}
		const scopeKey = scopeKeyFor(input.scope);
		const dKey = durableKeyFor(input.scope, input.operationId);
		const aKey = accountKeyFor(input.scope.personId, input.scope.workspaceId);

		let committedEnvelope: IntentRecordEnvelope | null = null;
		const result = await withImmediateTx<SettleOperationResult>((conn) => {
			const summary = verifyCoherenceUnlocked(conn);
			const current = summary.operations.get(dKey);
			if (!current || current.scopeKey !== scopeKey) {
				throw new IntentStoreError(
					"conflict",
					`Cannot settle missing or cross-scope operation ${input.operationId}`,
				);
			}
			if (current.settled) {
				conn.run("DELETE FROM active_dispatches WHERE durable_key = ?", [dKey]);
				return { kind: "already_settled", state: current };
			}
			if (
				(current.status !== "intent_recorded" &&
					current.status !== "unknown_hold") ||
				current.reservationId !== input.reservationId
			) {
				throw new IntentStoreError(
					"conflict",
					`Cannot settle operation ${input.operationId} in status ${current.status}`,
				);
			}
			if (input.source === "lookup" && input.resolution === "not_committed") {
				const lease = conn
					.query<ActiveDispatchRow, [string]>(
						`SELECT durable_key, scope_key, operation_id, attempt_id, worker_id, holder_pid, lease_expires_at
						 FROM active_dispatches
						 WHERE durable_key = ?`,
					)
					.get(dKey);
				if (
					lease &&
					now() < lease.lease_expires_at &&
					isPidAlive(lease.holder_pid)
				) {
					throw new IntentStoreError(
						"conflict",
						`Cannot settle active in-flight dispatch ${input.operationId} as not_committed`,
					);
				}
			}
			if (
				!Number.isSafeInteger(input.actualCost) ||
				input.actualCost < 0 ||
				input.actualCost > current.maximumCost ||
				!isNonEmptyString(input.proofDigest)
			) {
				throw new IntentStoreError(
					"invalid_record",
					`Invalid settlement amount or proof for ${input.operationId}`,
				);
			}
			if (
				input.resolution === "not_committed" &&
				(input.actualCost !== 0 || input.externalReceiptId !== null)
			) {
				throw new IntentStoreError(
					"invalid_record",
					`not_committed settlement must carry actualCost=0 and externalReceiptId=null for ${input.operationId}`,
				);
			}
			if (
				input.resolution === "completed" &&
				!isNonEmptyString(input.externalReceiptId)
			) {
				throw new IntentStoreError(
					"invalid_record",
					`Completed settlement missing externalReceiptId for ${input.operationId}`,
				);
			}
			if (
				input.resolution === "failed" &&
				input.externalReceiptId !== null &&
				!isNonEmptyString(input.externalReceiptId)
			) {
				throw new IntentStoreError(
					"invalid_record",
					`Failed settlement has malformed externalReceiptId for ${input.operationId}`,
				);
			}

			const releasedCost = current.maximumCost - input.actualCost;

			conn.run("DELETE FROM active_dispatches WHERE durable_key = ?", [dKey]);

			// Coherent settlement: update account, reservation, and append-only log in one transaction.
			conn.run(
				`UPDATE budget_accounts
				 SET held = held - ?, spent = spent + ?, released = released + ?
				 WHERE account_key = ?`,
				[current.maximumCost, input.actualCost, releasedCost, aKey],
			);
			conn.run(
				`UPDATE budget_reservations
				 SET state = 'settled', actual_cost = ?, released_cost = ?, external_receipt_id = ?, reason = ?
				 WHERE durable_key = ? AND reservation_id = ?`,
				[
					input.actualCost,
					releasedCost,
					input.externalReceiptId,
					input.reason ?? "settled",
					dKey,
					input.reservationId,
				],
			);

			const envelope = insertEnvelopeUnlocked(
				conn,
				summary,
				input.scope,
				scopeKey,
				input.operationId,
				{
					kind: "settled",
					attemptId: input.attemptId,
					workerId: input.workerId,
					reservationId: input.reservationId,
					resolution: input.resolution,
					source: input.source,
					externalReceiptId: input.externalReceiptId,
					proofDigest: input.proofDigest,
					actualCost: input.actualCost,
					releasedCost,
					reason: input.reason,
				},
			);

			if (options.onBeforeCommit) {
				options.onBeforeCommit("settle_operation", envelope);
			}

			const after = verifyCoherenceUnlocked(conn);
			const updated = after.operations.get(dKey);
			if (!updated) {
				throw new IntentStoreError(
					"storage_unavailable",
					"Settled operation missing after commit",
				);
			}
			committedEnvelope = envelope;
			return { kind: "settled", envelope, state: updated };
		});

		if (committedEnvelope && options.onAfterCommit) {
			options.onAfterCommit("settle_operation", committedEnvelope);
		}
		return result;
	}

	function close(): void {
		if (db && !closed) {
			try {
				db.close();
			} catch {
				// Ignore close errors during teardown.
			}
			db = null;
		}
		closed = true;
	}

	return {
		configureBudget,
		budgetSnapshot,
		replay,
		verifyCoherence,
		exportNdjson,
		get,
		admitIntent,
		verifyDispatchActive,
		claimReconciliation,
		releaseDispatchLease,
		abortBeforeInvoke,
		recordUnknownHold,
		settleOperation,
		close,
	};
}

export function corruptIntentStoreForTest(
	dir: string,
	content: string,
	dbFilename = INTENT_DB_FILENAME,
): void {
	writeFileSync(join(dir, dbFilename), content, "utf8");
}
