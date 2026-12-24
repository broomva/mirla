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
	createSqliteIntentStore,
	type SqliteIntentStoreOptions,
} from "./intent-store";
import {
	type AdapterOutcome,
	type AuthoritativeLookup,
	type AuthoritativeLookupResult,
	type AuthorityChecker,
	type BudgetSnapshot,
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
	type ProofOutcome,
	type ProofVerifier,
	type RevisionBinding,
	scopeKeyFor,
} from "./intent-types";

export type IntentFaultMode =
	| "none"
	| "crash_before_admission_commit"
	| "crash_before_commit"
	| "crash_after_commit"
	| "crash_after_fake_acceptance"
	| "crash_before_result_persistence"
	| "fake_acceptance_direct"
	| "forged_proof_direct"
	| "mismatched_revision_proof_direct"
	| "outcome_mismatch_proof_direct"
	| "cost_mismatch_proof_direct"
	| "unproved_failure_direct"
	| "forged_invalid_usage_direct"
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
	| "mismatched_revision_proof"
	| "outcome_mismatch_proof"
	| "cost_mismatch_proof"
	| "invalid_usage"
	| "forged_invalid_usage"
	| "not_committed_nonzero_cost"
	| "forged_not_committed_nonzero_cost"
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

export interface DestinationCommittedRecord extends RevisionBinding {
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
	input: RevisionBinding & {
		readonly outcome: ProofOutcome;
		readonly actualCost: number;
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
				input.outcome,
				input.actualCost,
				input.scopeKey,
				input.grantRevision,
				input.mandateRevision,
				input.policyRevision,
				input.operationId,
				input.destination,
				input.requestDigest,
				input.externalReceiptId,
			]),
		)
		.digest("hex");
	return Object.freeze({
		authoritative: true,
		outcome: input.outcome,
		actualCost: input.actualCost,
		grantRevision: input.grantRevision,
		mandateRevision: input.mandateRevision,
		policyRevision: input.policyRevision,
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
	input: RevisionBinding & {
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
				input.mandateRevision,
				input.policyRevision,
				input.operationId,
				input.destination,
			]),
		)
		.digest("hex");
	return Object.freeze({
		authoritative: true,
		sealedAbsent: true,
		grantRevision: input.grantRevision,
		mandateRevision: input.mandateRevision,
		policyRevision: input.policyRevision,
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
	readonly destination: SyntheticDestination;
	readonly proofVerifier: ProofVerifier;
	readonly store: IntentStore;
	readonly broker: IntentBroker;
	budgetSnapshot(
		personId?: string,
		workspaceId?: string,
	): Promise<BudgetSnapshot>;
	configureBudget(
		ceiling: number,
		options?: {
			readonly personId?: string;
			readonly workspaceId?: string;
			readonly unfreeze?: boolean;
		},
	): Promise<BudgetSnapshot>;
	createRequest(overrides?: {
		readonly operationId?: string;
		readonly workerId?: string;
		readonly mandateRevision?: string;
		readonly policyRevision?: string;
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
		readonly mandateRevision: string;
		readonly policyRevision: string;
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
	readonly storeOptions?: Partial<SqliteIntentStoreOptions>;
	readonly omitProofVerifier?: boolean;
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
		readonly storeOptions?: Partial<SqliteIntentStoreOptions>;
		readonly omitProofVerifier?: boolean;
	},
): IntentFixture {
	const metaPath = join(dir, "fixture-meta.json");
	const authPath = join(dir, "authority.json");
	const authLock = join(dir, "authority.lock");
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

	const proofVerifier: ProofVerifier = {
		verifyCommitted(proof, intent, scopeKey, operationId) {
			const expected = signCommittedProof(meta.proofSecret, {
				outcome: proof.outcome,
				actualCost: proof.actualCost,
				grantRevision: intent.grantRevision,
				mandateRevision: intent.mandateRevision,
				policyRevision: intent.policyRevision,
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
				mandateRevision: intent.mandateRevision,
				policyRevision: intent.policyRevision,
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

					if (faultMode === "unproved_failure_direct") {
						mutateJsonState<DestinationStateFile, void>(
							destPath,
							destLock,
							(state) => {
								state.invocationAttempts++;
							},
						);
						return {
							status: "failed",
							reason: "unproved_provider_503",
						};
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
						DestinationCommittedRecord | null
					>(destPath, destLock, (state) => {
						state.invocationAttempts++;
						// Enforce sealed absence: once destination issued an authoritative
						// NotCommittedProof, a late dispatch cannot commit externally.
						if (state.sealedAbsent[key]) {
							return null;
						}
						const existing = state.committed[key];
						if (existing) {
							existing.commitCount++;
							state.totalCommits++;
							return existing;
						}
						const record: DestinationCommittedRecord = {
							grantRevision: context.grantRevision,
							mandateRevision: context.mandateRevision,
							policyRevision: context.policyRevision,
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

					if (!committed) {
						return {
							status: "ambiguous",
							reason: "sealed_absent",
						};
					}

					if (faultMode === "crash_after_commit") {
						crash("after_commit");
					}

					const proof = signCommittedProof(meta.proofSecret, {
						outcome: "completed",
						actualCost: committed.actualCost,
						grantRevision: context.grantRevision,
						mandateRevision: context.mandateRevision,
						policyRevision: context.policyRevision,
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

					if (faultMode === "forged_invalid_usage_direct") {
						return {
							status: "completed",
							externalReceiptId: committed.externalReceiptId,
							actualCost: context.maximumCost + 50,
							proof: {
								...proof,
								actualCost: context.maximumCost + 50,
								proofDigest: "forged-invalid-usage-digest",
							},
						};
					}

					if (faultMode === "outcome_mismatch_proof_direct") {
						return {
							status: "failed",
							externalReceiptId: committed.externalReceiptId,
							actualCost: committed.actualCost,
							proof,
							reason: "spoofed_failure_with_completed_proof",
						};
					}

					if (faultMode === "cost_mismatch_proof_direct") {
						return {
							status: "completed",
							externalReceiptId: committed.externalReceiptId,
							actualCost: 0,
							proof,
						};
					}

					if (faultMode === "mismatched_revision_proof_direct") {
						const wrongProof = signCommittedProof(meta.proofSecret, {
							outcome: "completed",
							actualCost: committed.actualCost,
							grantRevision: context.grantRevision,
							mandateRevision: `${context.mandateRevision}-stale`,
							policyRevision: context.policyRevision,
							operationId: context.operationId,
							destination: context.destination,
							scopeKey: context.scopeKey,
							requestDigest: context.requestDigest,
							externalReceiptId: committed.externalReceiptId,
						});
						return {
							status: "completed",
							externalReceiptId: committed.externalReceiptId,
							actualCost: committed.actualCost,
							proof: wrongProof,
						};
					}

					if (faultMode === "invalid_usage_direct") {
						const invalidCost = context.maximumCost + 50;
						const invalidCostProof = signCommittedProof(meta.proofSecret, {
							outcome: "completed",
							actualCost: invalidCost,
							grantRevision: context.grantRevision,
							mandateRevision: context.mandateRevision,
							policyRevision: context.policyRevision,
							operationId: context.operationId,
							destination: context.destination,
							scopeKey: context.scopeKey,
							requestDigest: context.requestDigest,
							externalReceiptId: committed.externalReceiptId,
						});
						return {
							status: "completed",
							externalReceiptId: committed.externalReceiptId,
							actualCost: invalidCost,
							proof: invalidCostProof,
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
						if (
							!existing &&
							(mode === "authoritative" ||
								mode === "not_committed_nonzero_cost")
						) {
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
							mandateRevision: input.mandateRevision,
							policyRevision: input.policyRevision,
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
						if (mode === "not_committed_nonzero_cost") {
							return {
								status: "not_committed",
								actualCost: 10 as unknown as 0,
								proof,
							};
						}
						if (mode === "forged_not_committed_nonzero_cost") {
							return {
								status: "not_committed",
								actualCost: 10 as unknown as 0,
								proof: { ...proof, proofDigest: "forged-absent-nonzero" },
							};
						}
						if (mode === "mismatched_revision_proof") {
							return {
								status: "not_committed",
								actualCost: 0,
								proof: signNotCommittedProof(meta.proofSecret, {
									grantRevision: input.grantRevision,
									mandateRevision: input.mandateRevision,
									policyRevision: `${input.policyRevision}-other`,
									operationId: input.operationId,
									destination: input.destination,
									scopeKey: input.scopeKey,
								}),
							};
						}
						return {
							status: "not_committed",
							actualCost: 0,
							proof,
						};
					}

					const proof = signCommittedProof(meta.proofSecret, {
						outcome: "completed",
						actualCost: snapshot.actualCost,
						grantRevision: snapshot.grantRevision,
						mandateRevision: snapshot.mandateRevision,
						policyRevision: snapshot.policyRevision,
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
					if (mode === "forged_invalid_usage") {
						return {
							status: "committed",
							actualCost: -5,
							proof: {
								...proof,
								actualCost: -5,
								proofDigest: "forged-invalid-usage-digest",
							},
						};
					}
					if (mode === "outcome_mismatch_proof") {
						return {
							status: "failed",
							actualCost: snapshot.actualCost,
							proof,
							reason: "spoofed_failure_with_completed_proof",
						};
					}
					if (mode === "cost_mismatch_proof") {
						return {
							status: "committed",
							actualCost: 0,
							proof,
						};
					}
					if (mode === "mismatched_revision_proof") {
						return {
							status: "committed",
							actualCost: snapshot.actualCost,
							proof: signCommittedProof(meta.proofSecret, {
								outcome: "completed",
								actualCost: snapshot.actualCost,
								grantRevision: `${snapshot.grantRevision}-other`,
								mandateRevision: snapshot.mandateRevision,
								policyRevision: snapshot.policyRevision,
								operationId: input.operationId,
								destination: input.destination,
								scopeKey: input.scopeKey,
								requestDigest: input.requestDigest,
								externalReceiptId: snapshot.externalReceiptId,
							}),
						};
					}
					if (mode === "invalid_usage") {
						const invalidCost = -5;
						const invalidProof = signCommittedProof(meta.proofSecret, {
							outcome: "completed",
							actualCost: invalidCost,
							grantRevision: snapshot.grantRevision,
							mandateRevision: snapshot.mandateRevision,
							policyRevision: snapshot.policyRevision,
							operationId: input.operationId,
							destination: input.destination,
							scopeKey: input.scopeKey,
							requestDigest: input.requestDigest,
							externalReceiptId: snapshot.externalReceiptId,
						});
						return {
							status: "committed",
							actualCost: invalidCost,
							proof: invalidProof,
						};
					}
					if (mode === "confirmed_failed") {
						const failedProof = signCommittedProof(meta.proofSecret, {
							outcome: "failed",
							actualCost: snapshot.actualCost,
							grantRevision: snapshot.grantRevision,
							mandateRevision: snapshot.mandateRevision,
							policyRevision: snapshot.policyRevision,
							operationId: input.operationId,
							destination: input.destination,
							scopeKey: input.scopeKey,
							requestDigest: input.requestDigest,
							externalReceiptId: snapshot.externalReceiptId,
						});
						return {
							status: "failed",
							actualCost: snapshot.actualCost,
							proof: failedProof,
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

	const store = createSqliteIntentStore({
		dir,
		now,
		...options.storeOptions,
		onBeforeCommit(phase, envelope) {
			if (options.storeOptions?.onBeforeCommit) {
				options.storeOptions.onBeforeCommit(phase, envelope);
			}
			if (
				faultMode === "storage_failure_before_intent" &&
				phase === "admit_intent"
			) {
				throw new IntentStoreError(
					"storage_unavailable",
					"Injected storage failure inside atomic admission transaction",
				);
			}
			if (
				faultMode === "crash_before_admission_commit" &&
				phase === "admit_intent"
			) {
				crash("before_admission_commit");
			}
			if (
				faultMode === "storage_failure_before_result" &&
				phase === "settle_operation"
			) {
				throw new IntentStoreError(
					"storage_unavailable",
					"Injected storage failure inside settlement transaction",
				);
			}
			if (
				faultMode === "crash_before_result_persistence" &&
				phase === "settle_operation"
			) {
				crash("before_result_persistence");
			}
		},
		onAfterCommit(phase, envelope) {
			if (options.storeOptions?.onAfterCommit) {
				options.storeOptions.onAfterCommit(phase, envelope);
			}
			if (
				faultMode === "revoke_before_invoke" &&
				phase === "admit_intent" &&
				envelope.event.kind === "intent"
			) {
				authority.revoke();
			}
		},
	});

	const broker = createIntentBroker({
		store,
		identity: authority,
		lookup: destination.createLookup(options.lookupMode ?? "authoritative"),
		proofVerifier: options.omitProofVerifier ? undefined : proofVerifier,
		tracing: options.tracing ?? { enabled: false },
		now,
	});

	const scope = SYNTHETIC_DEFAULT_SCOPE;
	const execution = createSyntheticExecution(scope);

	async function budgetSnapshot(
		personId = scope.personId,
		workspaceId = scope.workspaceId,
	): Promise<BudgetSnapshot> {
		const snapshot = await store.budgetSnapshot(personId, workspaceId);
		if (!snapshot) {
			throw new Error(
				`Missing synthetic budget account ${personId}/${workspaceId}`,
			);
		}
		return snapshot;
	}

	async function configureBudget(
		ceiling: number,
		config: {
			readonly personId?: string;
			readonly workspaceId?: string;
			readonly unfreeze?: boolean;
		} = {},
	): Promise<BudgetSnapshot> {
		return store.configureBudget({
			personId: config.personId ?? scope.personId,
			workspaceId: config.workspaceId ?? scope.workspaceId,
			ceiling,
			unfreeze: config.unfreeze,
		});
	}

	function createRequest(
		overrides: {
			readonly operationId?: string;
			readonly workerId?: string;
			readonly mandateRevision?: string;
			readonly policyRevision?: string;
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
			mandateRevision: overrides.mandateRevision ?? "mandate-rev-1",
			policyRevision: overrides.policyRevision ?? "policy-rev-1",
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
		store.close();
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
		destination,
		proofVerifier,
		store,
		broker,
		budgetSnapshot,
		configureBudget,
		createRequest,
		cleanup,
	};
}

export async function createIntentFixture(
	options: CreateIntentFixtureOptions = {},
): Promise<IntentFixture> {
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

	const fixture = openFixtureComponents(dir, ownedTempDir, options);
	await fixture.configureBudget(options.ceiling ?? 500);
	return fixture;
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
