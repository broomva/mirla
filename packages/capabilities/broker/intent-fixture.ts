import { createHmac } from "node:crypto";
import {
	closeSync,
	existsSync,
	fsyncSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	unlinkSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Authority, Execution } from "../../identity";
import { createIntentBroker } from "./intent";
import {
	createFileIntentStore,
	type FileIntentStoreOptions,
} from "./intent-store";
import {
	type AdapterOutcome,
	type AuthoritativeLookup,
	type AuthoritativeLookupResult,
	type AuthorityChecker,
	type BudgetController,
	type BudgetReserveResult,
	computeRequestDigest,
	type IntentBroker,
	type IntentOperation,
	type IntentStore,
	IntentStoreError,
	type IntentTracingOptions,
	type NotCommittedProof,
	type OperationAdapter,
	type OperationProof,
	type OperationScope,
	operationKeyFor,
	type ProofVerifier,
	scopeKeyFor,
} from "./intent-types";

export type IntentFaultMode =
	| "none"
	| "crash_before_commit"
	| "crash_after_commit"
	| "crash_after_fake_acceptance"
	| "crash_before_result_persistence"
	| "fake_acceptance_direct"
	| "forged_proof_direct"
	| "storage_failure_before_intent"
	| "storage_failure_before_result"
	| "revoke_before_invoke"
	| "revoke_during_dispatch"
	| "invalid_usage_direct";

export type SyntheticLookupMode =
	| "authoritative"
	| "confirmed_failed"
	| "missing_proof"
	| "unknown"
	| "forged_proof"
	| "invalid_usage"
	| "error";

interface FixtureMeta {
	readonly proofSecret: string;
	readonly defaultActualCost: number;
}

interface AuthorityStateFile {
	work: boolean;
	initiative: boolean;
	notify: boolean;
	state: Authority["state"];
	paused: boolean;
	expiresAtMs: number;
	role: Authority["role"];
	outage: boolean;
	checks: number;
}

export interface BudgetEntry {
	readonly reservationId: string;
	readonly scopeKey: string;
	readonly operationId: string;
	readonly maximumCost: number;
	state: "reserved" | "unknown_hold" | "settled" | "released" | "invalid";
	actualCost: number | null;
	releasedCost: number;
	externalReceiptId: string | null;
	reason: string | null;
}

export interface BudgetSnapshot {
	readonly ceiling: number;
	readonly spent: number;
	readonly held: number;
	readonly released: number;
	readonly available: number;
	readonly frozen: boolean;
	readonly invalidReports: number;
	readonly entries: Readonly<Record<string, BudgetEntry>>;
}

interface BudgetStateFile {
	ceiling: number;
	spent: number;
	held: number;
	released: number;
	frozen: boolean;
	invalidReports: number;
	entries: Record<string, BudgetEntry>;
}

export interface DestinationCommittedRecord {
	readonly grantRevision: string;
	readonly externalReceiptId: string;
	readonly operationId: string;
	readonly scopeKey: string;
	readonly destination: string;
	readonly requestDigest: string;
	readonly actualCost: number;
	commitCount: number;
}

export interface DestinationSnapshot {
	readonly invocationAttempts: number;
	readonly totalCommits: number;
	readonly fakeAcceptances: number;
	readonly lookupCalls: number;
	readonly committed: Readonly<Record<string, DestinationCommittedRecord>>;
	readonly sealedAbsent: Readonly<Record<string, boolean>>;
}

interface DestinationStateFile {
	invocationAttempts: number;
	totalCommits: number;
	fakeAcceptances: number;
	lookupCalls: number;
	committed: Record<string, DestinationCommittedRecord>;
	sealedAbsent: Record<string, boolean>;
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

function withJsonLock<T>(lockPath: string, fn: () => T): T {
	const lockId = crypto.randomUUID();
	const deadline = Date.now() + 5000;
	for (;;) {
		try {
			const fd = openSync(lockPath, "wx", 0o600);
			try {
				writeSync(
					fd,
					JSON.stringify({ pid: process.pid, lockId }),
					null,
					"utf8",
				);
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code !== "EEXIST") throw error;
			try {
				const raw = JSON.parse(readFileSync(lockPath, "utf8")) as {
					pid?: number;
				};
				if (typeof raw.pid === "number" && !isPidAlive(raw.pid)) {
					const reclaimed = `${lockPath}.reclaim.${crypto.randomUUID()}`;
					try {
						renameSync(lockPath, reclaimed);
						unlinkSync(reclaimed);
						continue;
					} catch {
						// Another process reclaimed the lock.
					}
				}
			} catch {
				// Lock file in flight.
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out acquiring synthetic state lock ${lockPath}`);
			}
			const waitUntil = Date.now() + 5;
			while (Date.now() < waitUntil) {
				// Bounded short spin for cross-process synchronous JSON state transitions.
			}
		}
	}
	try {
		return fn();
	} finally {
		try {
			const raw = JSON.parse(readFileSync(lockPath, "utf8")) as {
				lockId?: string;
			};
			if (raw.lockId === lockId) unlinkSync(lockPath);
		} catch {
			// Ignore cleanup races.
		}
	}
}

function writeJsonAtomic(filePath: string, value: unknown): void {
	const tempPath = `${filePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
	const fd = openSync(tempPath, "w", 0o600);
	try {
		writeSync(fd, JSON.stringify(value, null, 2), null, "utf8");
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	renameSync(tempPath, filePath);
}

function readJsonState<T>(filePath: string, lockPath: string): T {
	return withJsonLock(
		lockPath,
		() => JSON.parse(readFileSync(filePath, "utf8")) as T,
	);
}

function mutateJsonState<T, R>(
	filePath: string,
	lockPath: string,
	mutator: (state: T) => R,
): R {
	return withJsonLock(lockPath, () => {
		const state = JSON.parse(readFileSync(filePath, "utf8")) as T;
		const result = mutator(state);
		writeJsonAtomic(filePath, state);
		return result;
	});
}

function signCommittedProof(
	secret: string,
	input: {
		readonly grantRevision: string;
		readonly operationId: string;
		readonly destination: string;
		readonly scopeKey: string;
		readonly requestDigest: string;
		readonly externalReceiptId: string;
	},
): OperationProof {
	const proofDigest = createHmac("sha256", secret)
		.update(
			JSON.stringify([
				"committed",
				input.scopeKey,
				input.grantRevision,
				input.operationId,
				input.destination,
				input.requestDigest,
				input.externalReceiptId,
			]),
		)
		.digest("hex");
	return Object.freeze({
		authoritative: true,
		grantRevision: input.grantRevision,
		operationId: input.operationId,
		destination: input.destination,
		scopeKey: input.scopeKey,
		requestDigest: input.requestDigest,
		externalReceiptId: input.externalReceiptId,
		proofDigest,
	});
}

function signNotCommittedProof(
	secret: string,
	input: {
		readonly grantRevision: string;
		readonly operationId: string;
		readonly destination: string;
		readonly scopeKey: string;
	},
): NotCommittedProof {
	const proofDigest = createHmac("sha256", secret)
		.update(
			JSON.stringify([
				"not_committed",
				input.scopeKey,
				input.grantRevision,
				input.operationId,
				input.destination,
			]),
		)
		.digest("hex");
	return Object.freeze({
		authoritative: true,
		grantRevision: input.grantRevision,
		sealedAbsent: true,
		operationId: input.operationId,
		destination: input.destination,
		scopeKey: input.scopeKey,
		proofDigest,
	});
}

export interface SyntheticAuthority extends AuthorityChecker {
	revoke(): void;
	restore(expiresAtMs?: number): void;
	expire(expiresAtMs: number): void;
	setPaused(paused: boolean): void;
	setOutage(outage: boolean): void;
	snapshot(): Readonly<AuthorityStateFile>;
}

export interface SyntheticBudgetLedger extends BudgetController {
	snapshot(): BudgetSnapshot;
	setCeiling(ceiling: number): void;
	unfreeze(): void;
}

export interface SyntheticDestination {
	createAdapter(options?: {
		readonly actualCost?: number;
		readonly faultMode?: IntentFaultMode;
		readonly delayMs?: number;
		readonly onCrash?: (point: string) => never;
		readonly onBeforeCommit?: () => void | Promise<void>;
		readonly onDuringInvoke?: () => void | Promise<void>;
		readonly secretCanary?: string;
	}): OperationAdapter;
	createLookup(mode?: SyntheticLookupMode): AuthoritativeLookup;
	snapshot(): DestinationSnapshot;
	submissionCount(scope: OperationScope, operationId: string): number;
	totalSubmissions(): number;
}

export interface IntentFixture {
	readonly dir: string;
	readonly ownedTempDir: boolean;
	readonly scope: OperationScope;
	readonly execution: Execution;
	readonly authority: SyntheticAuthority;
	readonly budget: SyntheticBudgetLedger;
	readonly destination: SyntheticDestination;
	readonly proofVerifier: ProofVerifier;
	readonly store: IntentStore;
	readonly broker: IntentBroker;
	createRequest(overrides?: {
		readonly operationId?: string;
		readonly workerId?: string;
		readonly operation?: IntentOperation;
		readonly destination?: string;
		readonly payloadDigest?: string;
		readonly maximumCost?: number;
		readonly expiresAt?: number;
		readonly execution?: Execution;
		readonly scope?: OperationScope;
	}): {
		readonly execution: Execution;
		readonly scope: OperationScope;
		readonly operationId: string;
		readonly workerId: string;
		readonly operation: IntentOperation;
		readonly destination: string;
		readonly requestDigest: string;
		readonly maximumCost: number;
		readonly expiresAt: number;
	};
	cleanup(): void;
}

export interface CreateIntentFixtureOptions {
	readonly dir?: string;
	readonly ceiling?: number;
	readonly defaultActualCost?: number;
	readonly expiresAtMs?: number;
	readonly tracing?: IntentTracingOptions;
	readonly lookupMode?: SyntheticLookupMode;
	readonly faultMode?: IntentFaultMode;
	readonly onCrash?: (point: string) => never;
	readonly now?: () => number;
	readonly storeOptions?: Partial<FileIntentStoreOptions>;
}

export const SYNTHETIC_DEFAULT_SCOPE: OperationScope = Object.freeze({
	personId: "person-synthetic-1",
	workspaceId: "workspace-synthetic-1",
	goalId: "goal-synthetic-1",
	agentId: "agent-synthetic-1",
	sourceId: "source-synthetic-1",
});

export function createSyntheticExecution(
	scope: OperationScope = SYNTHETIC_DEFAULT_SCOPE,
	overrides: Partial<Execution> = {},
): Execution {
	return Object.freeze({
		personId: scope.personId,
		workspaceId: scope.workspaceId,
		goalId: scope.goalId,
		agentId: scope.agentId ?? undefined,
		agentRevision: "agent-rev-1",
		grantRevision: "grant-rev-1",
		executionId: crypto.randomUUID(),
		sourceId: scope.sourceId,
		...overrides,
	});
}

function openFixtureComponents(
	dir: string,
	ownedTempDir: boolean,
	options: {
		readonly tracing?: IntentTracingOptions;
		readonly lookupMode?: SyntheticLookupMode;
		readonly faultMode?: IntentFaultMode;
		readonly onCrash?: (point: string) => never;
		readonly now?: () => number;
		readonly storeOptions?: Partial<FileIntentStoreOptions>;
	},
): IntentFixture {
	const metaPath = join(dir, "fixture-meta.json");
	const authPath = join(dir, "authority.json");
	const authLock = join(dir, "authority.lock");
	const budgetPath = join(dir, "ledger.json");
	const budgetLock = join(dir, "ledger.lock");
	const destPath = join(dir, "destination.json");
	const destLock = join(dir, "destination.lock");

	const meta = JSON.parse(readFileSync(metaPath, "utf8")) as FixtureMeta;
	const now = options.now ?? Date.now;

	const authority: SyntheticAuthority = {
		async recheck() {
			return mutateJsonState<AuthorityStateFile, Authority>(
				authPath,
				authLock,
				(state) => {
					state.checks++;
					if (state.outage) {
						throw new Error("Synthetic authority service unavailable");
					}
					return {
						work: state.work,
						initiative: state.initiative,
						notify: state.notify,
						state: state.state,
						paused: state.paused,
						expiresAt: new Date(state.expiresAtMs),
						role: state.role,
					};
				},
			);
		},
		revoke() {
			mutateJsonState<AuthorityStateFile, void>(authPath, authLock, (state) => {
				state.work = false;
				state.state = "revoked";
			});
		},
		restore(expiresAtMs) {
			mutateJsonState<AuthorityStateFile, void>(authPath, authLock, (state) => {
				state.work = true;
				state.state = "active";
				state.paused = false;
				state.outage = false;
				if (expiresAtMs !== undefined) state.expiresAtMs = expiresAtMs;
			});
		},
		expire(expiresAtMs) {
			mutateJsonState<AuthorityStateFile, void>(authPath, authLock, (state) => {
				state.expiresAtMs = expiresAtMs;
			});
		},
		setPaused(paused) {
			mutateJsonState<AuthorityStateFile, void>(authPath, authLock, (state) => {
				state.paused = paused;
			});
		},
		setOutage(outage) {
			mutateJsonState<AuthorityStateFile, void>(authPath, authLock, (state) => {
				state.outage = outage;
			});
		},
		snapshot() {
			return readJsonState<AuthorityStateFile>(authPath, authLock);
		},
	};

	const budget: SyntheticBudgetLedger = {
		async reserve(input): Promise<BudgetReserveResult> {
			return mutateJsonState<BudgetStateFile, BudgetReserveResult>(
				budgetPath,
				budgetLock,
				(state) => {
					if (
						!Number.isSafeInteger(input.maximumCost) ||
						input.maximumCost < 0
					) {
						return { ok: false, reason: "invalid_amount" };
					}
					if (state.frozen) {
						return { ok: false, reason: "frozen" };
					}
					const key = operationKeyFor(input.scopeKey, input.operationId);
					const existing = state.entries[key];
					if (
						existing &&
						(existing.state === "reserved" ||
							existing.state === "unknown_hold" ||
							existing.state === "settled" ||
							existing.state === "invalid")
					) {
						return { ok: false, reason: "denied" };
					}
					if (state.spent + state.held + input.maximumCost > state.ceiling) {
						return { ok: false, reason: "insufficient_budget" };
					}
					const reservationId = crypto.randomUUID();
					state.held += input.maximumCost;
					state.entries[key] = {
						reservationId,
						scopeKey: input.scopeKey,
						operationId: input.operationId,
						maximumCost: input.maximumCost,
						state: "reserved",
						actualCost: null,
						releasedCost: 0,
						externalReceiptId: null,
						reason: null,
					};
					return {
						ok: true,
						reservation: {
							reservationId,
							operationId: input.operationId,
							scopeKey: input.scopeKey,
							maximumCost: input.maximumCost,
						},
					};
				},
			);
		},
		async release(input) {
			mutateJsonState<BudgetStateFile, void>(
				budgetPath,
				budgetLock,
				(state) => {
					const key = operationKeyFor(input.scopeKey, input.operationId);
					const entry = state.entries[key];
					if (!entry || entry.reservationId !== input.reservationId) return;
					if (entry.state !== "reserved") return;
					state.held -= entry.maximumCost;
					state.released += entry.maximumCost;
					entry.state = "released";
					entry.actualCost = 0;
					entry.releasedCost = entry.maximumCost;
					entry.reason = input.reason;
				},
			);
		},
		async settle(input) {
			mutateJsonState<BudgetStateFile, void>(
				budgetPath,
				budgetLock,
				(state) => {
					const key = operationKeyFor(input.scopeKey, input.operationId);
					const entry = state.entries[key];
					if (!entry || entry.reservationId !== input.reservationId) {
						throw new Error("Unknown reservation for settlement");
					}
					if (
						!Number.isSafeInteger(input.actualCost) ||
						input.actualCost < 0 ||
						input.actualCost > entry.maximumCost
					) {
						state.frozen = true;
						state.invalidReports++;
						entry.state = "invalid";
						throw new Error("Invalid settlement usage amount");
					}
					if (entry.state === "settled") {
						if (
							entry.actualCost === input.actualCost &&
							entry.externalReceiptId === input.externalReceiptId
						) {
							return;
						}
						throw new Error("Conflicting duplicate settlement");
					}
					if (
						entry.state !== "reserved" &&
						entry.state !== "unknown_hold" &&
						entry.state !== "invalid"
					) {
						throw new Error(
							`Cannot settle reservation in state ${entry.state}`,
						);
					}
					const released = entry.maximumCost - input.actualCost;
					state.held -= entry.maximumCost;
					state.spent += input.actualCost;
					state.released += released;
					entry.state = "settled";
					entry.actualCost = input.actualCost;
					entry.releasedCost = released;
					entry.externalReceiptId = input.externalReceiptId;
					entry.reason = "settled";
				},
			);
		},
		async retainUnknown(input) {
			mutateJsonState<BudgetStateFile, void>(
				budgetPath,
				budgetLock,
				(state) => {
					const key = operationKeyFor(input.scopeKey, input.operationId);
					const entry = state.entries[key];
					if (!entry || entry.reservationId !== input.reservationId) return;
					if (entry.state === "settled" || entry.state === "released") return;
					entry.state = "unknown_hold";
					entry.reason = input.reason;
				},
			);
		},
		async flagInvalidUsage(input) {
			mutateJsonState<BudgetStateFile, void>(
				budgetPath,
				budgetLock,
				(state) => {
					const key = operationKeyFor(input.scopeKey, input.operationId);
					const entry = state.entries[key];
					state.frozen = true;
					state.invalidReports++;
					if (!entry || entry.reservationId !== input.reservationId) return;
					if (entry.state === "settled" || entry.state === "released") return;
					entry.state = "invalid";
					entry.reason = input.reason;
				},
			);
		},
		snapshot(): BudgetSnapshot {
			const state = readJsonState<BudgetStateFile>(budgetPath, budgetLock);
			return {
				ceiling: state.ceiling,
				spent: state.spent,
				held: state.held,
				released: state.released,
				available: state.ceiling - state.spent - state.held,
				frozen: state.frozen,
				invalidReports: state.invalidReports,
				entries: state.entries,
			};
		},
		setCeiling(ceiling) {
			mutateJsonState<BudgetStateFile, void>(
				budgetPath,
				budgetLock,
				(state) => {
					state.ceiling = ceiling;
				},
			);
		},
		unfreeze() {
			mutateJsonState<BudgetStateFile, void>(
				budgetPath,
				budgetLock,
				(state) => {
					state.frozen = false;
				},
			);
		},
	};

	const proofVerifier: ProofVerifier = {
		verifyCommitted(proof, intent, scopeKey, operationId) {
			const expected = signCommittedProof(meta.proofSecret, {
				grantRevision: intent.grantRevision,
				operationId,
				destination: intent.destination,
				scopeKey,
				requestDigest: intent.requestDigest,
				externalReceiptId: proof.externalReceiptId,
			});
			return proof.proofDigest === expected.proofDigest;
		},
		verifyNotCommitted(proof, intent, scopeKey, operationId) {
			const expected = signNotCommittedProof(meta.proofSecret, {
				grantRevision: intent.grantRevision,
				operationId,
				destination: intent.destination,
				scopeKey,
			});
			return proof.proofDigest === expected.proofDigest;
		},
	};

	const destination: SyntheticDestination = {
		createAdapter(adapterOptions = {}): OperationAdapter {
			const faultMode = adapterOptions.faultMode ?? options.faultMode ?? "none";
			const actualCost = adapterOptions.actualCost ?? meta.defaultActualCost;
			const crash =
				adapterOptions.onCrash ??
				options.onCrash ??
				((point: string): never => {
					throw new Error(`Simulated process loss at ${point}`);
				});

			return {
				async invoke(context): Promise<AdapterOutcome> {
					if (adapterOptions.onBeforeCommit) {
						await adapterOptions.onBeforeCommit();
					}
					if (adapterOptions.delayMs && adapterOptions.delayMs > 0) {
						await new Promise((resolve) =>
							setTimeout(resolve, adapterOptions.delayMs),
						);
					}
					if (adapterOptions.onDuringInvoke) {
						await adapterOptions.onDuringInvoke();
					}
					if (faultMode === "revoke_during_dispatch") {
						authority.revoke();
					}

					const key = operationKeyFor(context.scopeKey, context.operationId);

					if (faultMode === "crash_before_commit") {
						mutateJsonState<DestinationStateFile, void>(
							destPath,
							destLock,
							(state) => {
								state.invocationAttempts++;
							},
						);
						crash("before_commit");
					}

					if (
						faultMode === "fake_acceptance_direct" ||
						faultMode === "crash_after_fake_acceptance"
					) {
						mutateJsonState<DestinationStateFile, void>(
							destPath,
							destLock,
							(state) => {
								state.invocationAttempts++;
								state.fakeAcceptances++;
							},
						);
						if (faultMode === "crash_after_fake_acceptance") {
							crash("after_fake_acceptance");
						}
						return {
							status: "accepted_unverified",
							externalReceiptId: `unverified-${crypto.randomUUID()}`,
							reason: "fake_acceptance_without_commit",
						};
					}

					const committed = mutateJsonState<
						DestinationStateFile,
						DestinationCommittedRecord
					>(destPath, destLock, (state) => {
						state.invocationAttempts++;
						const existing = state.committed[key];
						if (existing) {
							existing.commitCount++;
							state.totalCommits++;
							return existing;
						}
						const record: DestinationCommittedRecord = {
							grantRevision: context.grantRevision,
							externalReceiptId: `ext-${crypto.randomUUID()}`,
							operationId: context.operationId,
							scopeKey: context.scopeKey,
							destination: context.destination,
							requestDigest: context.requestDigest,
							actualCost,
							commitCount: 1,
						};
						state.committed[key] = record;
						state.totalCommits++;
						return record;
					});

					if (faultMode === "crash_after_commit") {
						crash("after_commit");
					}

					const proof = signCommittedProof(meta.proofSecret, {
						grantRevision: committed.grantRevision,
						operationId: context.operationId,
						destination: context.destination,
						scopeKey: context.scopeKey,
						requestDigest: context.requestDigest,
						externalReceiptId: committed.externalReceiptId,
					});

					if (faultMode === "forged_proof_direct") {
						return {
							status: "completed",
							externalReceiptId: committed.externalReceiptId,
							actualCost: committed.actualCost,
							proof: {
								...proof,
								proofDigest: "forged-digest",
							},
						};
					}

					if (faultMode === "invalid_usage_direct") {
						return {
							status: "completed",
							externalReceiptId: committed.externalReceiptId,
							actualCost: context.maximumCost + 50,
							proof,
						};
					}

					return {
						status: "completed",
						externalReceiptId: committed.externalReceiptId,
						actualCost: committed.actualCost,
						proof,
					};
				},
			};
		},

		createLookup(
			mode = options.lookupMode ?? "authoritative",
		): AuthoritativeLookup {
			return {
				async lookup(input): Promise<AuthoritativeLookupResult> {
					const key = operationKeyFor(input.scopeKey, input.operationId);
					const snapshot = mutateJsonState<
						DestinationStateFile,
						DestinationCommittedRecord | null
					>(destPath, destLock, (state) => {
						state.lookupCalls++;
						const existing = state.committed[key] ?? null;
						if (!existing && mode === "authoritative") {
							state.sealedAbsent[key] = true;
						}
						return existing;
					});

					if (mode === "error") {
						throw new Error("Synthetic authoritative lookup outage");
					}
					if (mode === "missing_proof") {
						return null;
					}
					if (mode === "unknown") {
						return {
							status: "unknown",
							reason: "destination_status_uncertain",
						};
					}
					if (!snapshot) {
						const proof = signNotCommittedProof(meta.proofSecret, {
							grantRevision: input.grantRevision,
							operationId: input.operationId,
							destination: input.destination,
							scopeKey: input.scopeKey,
						});
						if (mode === "forged_proof") {
							return {
								status: "not_committed",
								actualCost: 0,
								proof: { ...proof, proofDigest: "forged-absent-digest" },
							};
						}
						return {
							status: "not_committed",
							actualCost: 0,
							proof,
						};
					}

					const proof = signCommittedProof(meta.proofSecret, {
						grantRevision: snapshot.grantRevision,
						operationId: input.operationId,
						destination: input.destination,
						scopeKey: input.scopeKey,
						requestDigest: input.requestDigest,
						externalReceiptId: snapshot.externalReceiptId,
					});

					if (mode === "forged_proof") {
						return {
							status: "committed",
							actualCost: snapshot.actualCost,
							proof: { ...proof, proofDigest: "forged-committed-digest" },
						};
					}
					if (mode === "invalid_usage") {
						return {
							status: "committed",
							actualCost: -5,
							proof,
						};
					}
					if (mode === "confirmed_failed") {
						return {
							status: "failed",
							actualCost: snapshot.actualCost,
							proof,
							reason: "destination_confirmed_failure",
						};
					}
					return {
						status: "committed",
						actualCost: snapshot.actualCost,
						proof,
					};
				},
			};
		},

		snapshot(): DestinationSnapshot {
			return readJsonState<DestinationStateFile>(destPath, destLock);
		},

		submissionCount(scope, operationId): number {
			const state = readJsonState<DestinationStateFile>(destPath, destLock);
			return (
				state.committed[operationKeyFor(scopeKeyFor(scope), operationId)]
					?.commitCount ?? 0
			);
		},

		totalSubmissions(): number {
			return readJsonState<DestinationStateFile>(destPath, destLock)
				.totalCommits;
		},
	};

	const faultMode = options.faultMode ?? "none";
	const crash =
		options.onCrash ??
		((point: string): never => {
			throw new Error(`Simulated process loss at ${point}`);
		});

	const store = createFileIntentStore({
		dir,
		now,
		...options.storeOptions,
		async onBeforeWrite(phase, event, scopeKey, operationId) {
			if (options.storeOptions?.onBeforeWrite) {
				await options.storeOptions.onBeforeWrite(
					phase,
					event,
					scopeKey,
					operationId,
				);
			}
			if (
				faultMode === "storage_failure_before_intent" &&
				phase === "claim_intent"
			) {
				throw new IntentStoreError(
					"storage_unavailable",
					"Injected storage failure before intent persistence",
				);
			}
			if (
				faultMode === "storage_failure_before_result" &&
				phase === "append" &&
				event.kind === "settled"
			) {
				throw new IntentStoreError(
					"storage_unavailable",
					"Injected storage failure before result persistence",
				);
			}
			if (
				faultMode === "crash_before_result_persistence" &&
				phase === "append" &&
				event.kind === "settled"
			) {
				crash("before_result_persistence");
			}
		},
		async onAfterWrite(phase, envelope) {
			if (options.storeOptions?.onAfterWrite) {
				await options.storeOptions.onAfterWrite(phase, envelope);
			}
			if (
				faultMode === "revoke_before_invoke" &&
				phase === "claim_intent" &&
				envelope.event.kind === "intent"
			) {
				authority.revoke();
			}
		},
	});

	const broker = createIntentBroker({
		store,
		identity: authority,
		budget,
		lookup: destination.createLookup(options.lookupMode ?? "authoritative"),
		proofVerifier,
		tracing: options.tracing ?? { enabled: false },
		now,
	});

	const scope = SYNTHETIC_DEFAULT_SCOPE;
	const execution = createSyntheticExecution(scope);

	function createRequest(
		overrides: {
			readonly operationId?: string;
			readonly workerId?: string;
			readonly operation?: IntentOperation;
			readonly destination?: string;
			readonly payloadDigest?: string;
			readonly maximumCost?: number;
			readonly expiresAt?: number;
			readonly execution?: Execution;
			readonly scope?: OperationScope;
		} = {},
	) {
		const targetScope = overrides.scope ?? scope;
		const targetExecution =
			overrides.execution ??
			(overrides.scope ? createSyntheticExecution(targetScope) : execution);
		const operation = overrides.operation ?? "connector.read";
		const targetDestination = overrides.destination ?? "documents/synthetic";
		return {
			execution: targetExecution,
			scope: targetScope,
			operationId: overrides.operationId ?? `op-${crypto.randomUUID()}`,
			workerId: overrides.workerId ?? "worker-1",
			operation,
			destination: targetDestination,
			requestDigest: computeRequestDigest({
				operation,
				destination: targetDestination,
				payloadDigest: overrides.payloadDigest ?? "payload-v1",
			}),
			maximumCost: overrides.maximumCost ?? 100,
			expiresAt: overrides.expiresAt ?? now() + 60_000,
		};
	}

	function cleanup(): void {
		if (ownedTempDir) {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	return {
		dir,
		ownedTempDir,
		scope,
		execution,
		authority,
		budget,
		destination,
		proofVerifier,
		store,
		broker,
		createRequest,
		cleanup,
	};
}

export function createIntentFixture(
	options: CreateIntentFixtureOptions = {},
): IntentFixture {
	const ownedTempDir = options.dir === undefined;
	const dir = options.dir ?? mkdtempSync(join(tmpdir(), "mirla-intent-"));
	mkdirSync(dir, { recursive: true, mode: 0o700 });

	const now = options.now ?? Date.now;
	const metaPath = join(dir, "fixture-meta.json");
	if (!existsSync(metaPath)) {
		const meta: FixtureMeta = {
			proofSecret: `synthetic-hmac-${crypto.randomUUID()}`,
			defaultActualCost: options.defaultActualCost ?? 40,
		};
		writeFileSync(metaPath, JSON.stringify(meta, null, 2), {
			encoding: "utf8",
			mode: 0o600,
		});
	}

	const authPath = join(dir, "authority.json");
	if (!existsSync(authPath)) {
		const initialAuthority: AuthorityStateFile = {
			work: true,
			initiative: false,
			notify: false,
			state: "active",
			paused: false,
			expiresAtMs: options.expiresAtMs ?? now() + 3_600_000,
			role: "editor",
			outage: false,
			checks: 0,
		};
		writeFileSync(authPath, JSON.stringify(initialAuthority, null, 2), {
			encoding: "utf8",
			mode: 0o600,
		});
	}

	const budgetPath = join(dir, "ledger.json");
	if (!existsSync(budgetPath)) {
		const initialBudget: BudgetStateFile = {
			ceiling: options.ceiling ?? 500,
			spent: 0,
			held: 0,
			released: 0,
			frozen: false,
			invalidReports: 0,
			entries: {},
		};
		writeFileSync(budgetPath, JSON.stringify(initialBudget, null, 2), {
			encoding: "utf8",
			mode: 0o600,
		});
	}

	const destPath = join(dir, "destination.json");
	if (!existsSync(destPath)) {
		const initialDestination: DestinationStateFile = {
			invocationAttempts: 0,
			totalCommits: 0,
			fakeAcceptances: 0,
			lookupCalls: 0,
			committed: {},
			sealedAbsent: {},
		};
		writeFileSync(destPath, JSON.stringify(initialDestination, null, 2), {
			encoding: "utf8",
			mode: 0o600,
		});
	}

	return openFixtureComponents(dir, ownedTempDir, options);
}

export function reopenIntentFixture(
	dir: string,
	options: Omit<
		CreateIntentFixtureOptions,
		"dir" | "ceiling" | "defaultActualCost" | "expiresAtMs"
	> = {},
): IntentFixture {
	return openFixtureComponents(dir, false, options);
}
