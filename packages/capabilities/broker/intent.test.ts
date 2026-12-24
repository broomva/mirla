import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AdapterOutcome,
	type AuthoritativeLookupResult,
	corruptIntentStoreForTest,
	createIntentBroker,
	createSqliteIntentStore,
	durableKeyFor,
	INTENT_DB_FILENAME,
	IntentStoreError,
	type IntentTraceEvent,
	type OperationScope,
	operationScopeFromExecution,
	replayIntentLog,
	type SettledEvent,
	scopeKeyFor,
	validateScope,
} from "./intent";
import type { IntentChildCommand } from "./intent-child";
import {
	createIntentFixture,
	createSyntheticExecution,
	reopenIntentFixture,
} from "./intent-fixture";

const CHILD_SCRIPT = join(import.meta.dir, "intent-child.ts");

async function runChild(command: IntentChildCommand) {
	const proc = Bun.spawn(
		[process.execPath, "--no-env-file", CHILD_SCRIPT, JSON.stringify(command)],
		{
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [exitCode, stdout, stderr] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return {
		exitCode,
		stdout,
		stderr,
		parsed: stdout.trim() ? JSON.parse(stdout) : null,
	};
}

test("PA-15/16: recheck authority and budget before dispatch and enforce scoped ID reuse across mandate, policy, grant, and agent revisions", async () => {
	const fixture = await createIntentFixture({
		ceiling: 120,
		defaultActualCost: 35,
	});
	try {
		const req = fixture.createRequest({
			operationId: "op-auth-budget",
			mandateRevision: "mandate-rev-1",
			policyRevision: "policy-rev-1",
			maximumCost: 100,
		});

		// Authority revoked before dispatch prevents invocation and preserves budget.
		fixture.authority.revoke();
		const revoked = await fixture.broker.dispatch({
			...req,
			adapter: fixture.destination.createAdapter(),
		});
		expect(revoked.status).toBe("denied");
		expect(revoked.reason).toBe("authority_denied");
		expect(revoked.invoked).toBe(false);
		expect(fixture.destination.snapshot().invocationAttempts).toBe(0);
		expect(await fixture.budgetSnapshot()).toMatchObject({
			spent: 0,
			held: 0,
			available: 120,
		});

		// Restore authority, then test scope/execution mismatch.
		fixture.authority.restore();
		for (const field of [
			"personId",
			"workspaceId",
			"goalId",
			"agentId",
			"sourceId",
		] as const) {
			const mismatched = await fixture.broker.dispatch({
				...req,
				execution: createSyntheticExecution(fixture.scope, {
					[field]: `other-${field}`,
				}),
				adapter: fixture.destination.createAdapter(),
			});
			expect(mismatched.status).toBe("denied");
			expect(mismatched.reason).toBe("scope_mismatch");
			expect(mismatched.invoked).toBe(false);
		}
		expect(fixture.destination.snapshot().invocationAttempts).toBe(0);

		// Budget ceiling exceeded denies atomically without writing any intent.
		const overBudget = await fixture.broker.dispatch({
			...fixture.createRequest({
				operationId: "op-over-budget",
				maximumCost: 121,
			}),
			adapter: fixture.destination.createAdapter(),
		});
		expect(overBudget.status).toBe("denied");
		expect(overBudget.reason).toBe("budget_denied");
		expect(overBudget.invoked).toBe(false);
		expect(
			await fixture.broker.inspect(fixture.scope, "op-over-budget"),
		).toBeNull();
		expect((await fixture.broker.replay()).operations.size).toBe(0);
		expect((await fixture.broker.replay()).totalRecords).toBe(1);
		expect(fixture.destination.snapshot().invocationAttempts).toBe(0);

		// Authorized dispatch within ceiling commits once and settles coherently.
		const completed = await fixture.broker.dispatch({
			...req,
			adapter: fixture.destination.createAdapter({ actualCost: 35 }),
		});
		expect(completed.status).toBe("completed");
		expect(completed.invoked).toBe(true);
		expect(completed.holdRetained).toBe(false);
		expect(completed.actualCost).toBe(35);
		expect(completed.externalReceiptId).toBeTruthy();
		expect(
			fixture.destination.submissionCount(fixture.scope, req.operationId),
		).toBe(1);
		expect(await fixture.budgetSnapshot()).toMatchObject({
			spent: 35,
			held: 0,
			released: 65,
			available: 85,
		});

		// Lowering budget ceiling below spent + held is rejected.
		await expect(fixture.configureBudget(34)).rejects.toThrow(IntentStoreError);

		// Reusing the same operationId in the same workspace under another actor, goal, or source conflicts.
		for (const patch of [
			{ agentId: "agent-synthetic-2" },
			{ goalId: "goal-synthetic-2" },
			{ sourceId: "source-synthetic-2" },
		]) {
			const otherScope = { ...fixture.scope, ...patch };
			const crossScope = await fixture.broker.dispatch({
				...fixture.createRequest({
					scope: otherScope,
					operationId: req.operationId,
					maximumCost: 50,
				}),
				adapter: fixture.destination.createAdapter({ actualCost: 20 }),
			});
			expect(crossScope.status).toBe("conflict");
			expect(crossScope.reason).toBe("scope_conflict");
			expect(crossScope.state).toBeNull();
			expect(crossScope.invoked).toBe(false);
			expect(
				await fixture.broker.inspect(otherScope, req.operationId),
			).toBeNull();
			expect(
				fixture.destination.submissionCount(otherScope, req.operationId),
			).toBe(0);
		}

		// Reusing the same operationId with a changed grant, mandate, policy, or agent revision conflicts.
		for (const override of [
			{
				execution: createSyntheticExecution(fixture.scope, {
					grantRevision: "grant-rev-2",
				}),
			},
			{ mandateRevision: "mandate-rev-2" },
			{ policyRevision: "policy-rev-2" },
			{
				execution: createSyntheticExecution(fixture.scope, {
					agentRevision: "agent-rev-2",
				}),
			},
			{ destination: "documents/other-destination" },
			{ maximumCost: 90 },
		]) {
			const revisionConflict = await fixture.broker.dispatch({
				...req,
				...override,
				adapter: fixture.destination.createAdapter(),
			});
			expect(revisionConflict.status).toBe("conflict");
			expect(revisionConflict.reason).toBe("payload_mismatch");
			expect(revisionConflict.invoked).toBe(false);
		}
		expect(
			fixture.destination.submissionCount(fixture.scope, req.operationId),
		).toBe(1);
		expect(await fixture.budgetSnapshot()).toMatchObject({
			spent: 35,
			held: 0,
			available: 85,
		});

		// Another workspace has its own isolated namespace and budget account.
		const otherWorkspaceScope = {
			...fixture.scope,
			workspaceId: "workspace-synthetic-2",
		};
		await fixture.configureBudget(100, {
			personId: otherWorkspaceScope.personId,
			workspaceId: otherWorkspaceScope.workspaceId,
		});
		const isolated = await fixture.broker.dispatch({
			...fixture.createRequest({
				scope: otherWorkspaceScope,
				operationId: req.operationId,
				maximumCost: 50,
			}),
			adapter: fixture.destination.createAdapter({ actualCost: 20 }),
		});
		expect(isolated.status).toBe("completed");
		expect(isolated.scopeKey).not.toBe(completed.scopeKey);
		expect(
			fixture.destination.submissionCount(otherWorkspaceScope, req.operationId),
		).toBe(1);

		// Exported NDJSON log replays deterministically and matches store coherence.
		const rawLog = await fixture.store.exportNdjson();
		const replayed = replayIntentLog(rawLog);
		expect(replayed.totalRecords).toBe(6);
		expect(replayed.operations.size).toBe(2);
		expect(replayed.settled).toHaveLength(2);
		expect(replayed.pendingReconciliation).toHaveLength(0);
		await fixture.store.verifyCoherence();
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: process loss before atomic admission commit rolls back both budget hold and intent cleanly", async () => {
	const fixture = await createIntentFixture({
		ceiling: 200,
		defaultActualCost: 45,
	});
	const operationId = "op-loss-before-admission";
	try {
		const crashRun = await runChild({
			mode: "dispatch",
			dir: fixture.dir,
			operationId,
			workerId: "worker-crash-admit",
			faultMode: "crash_before_admission_commit",
			maximumCost: 100,
		});
		expect(crashRun.exitCode).toBe(86);
		expect(crashRun.stderr).toContain(
			"SIMULATED_PROCESS_LOSS:before_admission_commit",
		);

		const reopened = reopenIntentFixture(fixture.dir, {
			tracing: {
				enabled: false,
				emit() {
					throw new Error("Tracing must remain disabled");
				},
			},
		});
		try {
			await reopened.store.verifyCoherence();
			expect(
				await reopened.broker.inspect(reopened.scope, operationId),
			).toBeNull();
			expect((await reopened.broker.replay()).operations.size).toBe(0);
			expect((await reopened.broker.replay()).totalRecords).toBe(1);
			expect(await reopened.budgetSnapshot()).toMatchObject({
				spent: 0,
				held: 0,
				released: 0,
				available: 200,
			});
			expect(reopened.destination.snapshot().invocationAttempts).toBe(0);
			expect(reopened.destination.totalSubmissions()).toBe(0);
		} finally {
			reopened.cleanup();
		}
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: process loss before commit reconciles to zero submissions on reopen with tracing disabled", async () => {
	const fixture = await createIntentFixture({
		ceiling: 200,
		defaultActualCost: 45,
	});
	const operationId = "op-loss-before-commit";
	try {
		const crashRun = await runChild({
			mode: "dispatch",
			dir: fixture.dir,
			operationId,
			workerId: "worker-crash-1",
			faultMode: "crash_before_commit",
			maximumCost: 100,
		});
		expect(crashRun.exitCode).toBe(86);
		expect(crashRun.stderr).toContain("SIMULATED_PROCESS_LOSS:before_commit");

		const reopened = reopenIntentFixture(fixture.dir, {
			lookupMode: "authoritative",
			tracing: {
				enabled: false,
				emit() {
					throw new Error("Tracing must remain disabled");
				},
			},
		});
		try {
			await reopened.store.verifyCoherence();
			const beforeReconcile = await reopened.broker.inspect(
				reopened.scope,
				operationId,
			);
			expect(beforeReconcile?.status).toBe("intent_recorded");
			expect(beforeReconcile?.requiresReconciliation).toBe(true);
			expect(beforeReconcile?.holdRetained).toBe(true);
			expect(await reopened.budgetSnapshot()).toMatchObject({
				spent: 0,
				held: 100,
				available: 100,
			});
			expect(
				reopened.destination.submissionCount(reopened.scope, operationId),
			).toBe(0);

			// Blind retry is blocked until authoritative lookup reconciles the intent.
			const blindRetry = await reopened.broker.dispatch({
				...reopened.createRequest({ operationId, workerId: "worker-retry" }),
				adapter: reopened.destination.createAdapter(),
			});
			expect(blindRetry.status).toBe("duplicate_blocked");
			expect(blindRetry.invoked).toBe(false);
			expect(blindRetry.holdRetained).toBe(true);
			expect(
				reopened.destination.submissionCount(reopened.scope, operationId),
			).toBe(0);

			// Reconcile via authoritative lookup in a fresh child process with tracing disabled.
			const reconcileRun = await runChild({
				mode: "reconcile",
				dir: fixture.dir,
				operationId,
				workerId: "reconciler-1",
				lookupMode: "authoritative",
			});
			expect(reconcileRun.exitCode).toBe(0);
			expect(reconcileRun.parsed.result.status).toBe("settled_not_committed");
			expect(reconcileRun.parsed.result.holdRetained).toBe(false);
			expect(reconcileRun.parsed.result.actualCost).toBe(0);
			expect(reconcileRun.parsed.budget).toMatchObject({
				spent: 0,
				held: 0,
				released: 100,
				available: 200,
			});
			expect(reopened.destination.totalSubmissions()).toBe(0);
			await reopened.store.verifyCoherence();
		} finally {
			reopened.cleanup();
		}
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: process loss after commit reconciles to single submission and single coherent charge with tracing disabled", async () => {
	const fixture = await createIntentFixture({
		ceiling: 200,
		defaultActualCost: 42,
	});
	const operationId = "op-loss-after-commit";
	try {
		const crashRun = await runChild({
			mode: "dispatch",
			dir: fixture.dir,
			operationId,
			workerId: "worker-crash-2",
			faultMode: "crash_after_commit",
			maximumCost: 100,
			actualCost: 42,
		});
		expect(crashRun.exitCode).toBe(86);
		expect(crashRun.stderr).toContain("SIMULATED_PROCESS_LOSS:after_commit");

		const reopened = reopenIntentFixture(fixture.dir, {
			lookupMode: "authoritative",
			tracing: { enabled: false },
		});
		try {
			await reopened.store.verifyCoherence();
			expect(
				reopened.destination.submissionCount(reopened.scope, operationId),
			).toBe(1);
			const pending = await reopened.broker.inspect(
				reopened.scope,
				operationId,
			);
			expect(pending?.status).toBe("intent_recorded");
			expect(pending?.holdRetained).toBe(true);
			expect(await reopened.budgetSnapshot()).toMatchObject({
				spent: 0,
				held: 100,
				available: 100,
			});

			const blocked = await reopened.broker.dispatch({
				...reopened.createRequest({ operationId, workerId: "worker-retry" }),
				adapter: reopened.destination.createAdapter({ actualCost: 42 }),
			});
			expect(blocked.status).toBe("duplicate_blocked");
			expect(blocked.invoked).toBe(false);
			expect(
				reopened.destination.submissionCount(reopened.scope, operationId),
			).toBe(1);

			const reconciled = await reopened.broker.reconcile({
				scope: reopened.scope,
				operationId,
				workerId: "reconciler-2",
			});
			expect(reconciled.status).toBe("settled_completed");
			expect(reconciled.holdRetained).toBe(false);
			expect(reconciled.actualCost).toBe(42);
			expect(reconciled.externalReceiptId).toBeTruthy();
			expect(await reopened.budgetSnapshot()).toMatchObject({
				spent: 42,
				held: 0,
				released: 58,
				available: 158,
			});

			const afterRestart = reopenIntentFixture(fixture.dir, {
				tracing: { enabled: false },
			});
			try {
				await afterRestart.store.verifyCoherence();
				const secondReconcile = await afterRestart.broker.reconcile({
					scope: afterRestart.scope,
					operationId,
					workerId: "reconciler-3",
				});
				expect(secondReconcile.status).toBe("already_settled");
				expect(secondReconcile.externalReceiptId).toBe(
					reconciled.externalReceiptId,
				);

				const replayDispatch = await afterRestart.broker.dispatch({
					...afterRestart.createRequest({
						operationId,
						workerId: "worker-late",
					}),
					adapter: afterRestart.destination.createAdapter(),
				});
				expect(replayDispatch.status).toBe("already_settled");
				expect(replayDispatch.invoked).toBe(false);
				expect(afterRestart.destination.totalSubmissions()).toBe(1);
				expect((await afterRestart.budgetSnapshot()).spent).toBe(42);
			} finally {
				afterRestart.cleanup();
			}
		} finally {
			reopened.cleanup();
		}
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: fake acceptance, forged or revision-mismatched proof, and missing verifier never produce false success", async () => {
	const fixture = await createIntentFixture({
		ceiling: 400,
		defaultActualCost: 30,
	});
	try {
		// Direct fake acceptance (accepted_unverified without authoritative commit proof).
		const directOp = "op-fake-acceptance-direct";
		const directResult = await fixture.broker.dispatch({
			...fixture.createRequest({ operationId: directOp, maximumCost: 80 }),
			adapter: fixture.destination.createAdapter({
				faultMode: "fake_acceptance_direct",
			}),
		});
		expect(directResult.status).toBe("unknown_hold");
		expect(directResult.reason).toBe("unverified_acceptance");
		expect(directResult.holdRetained).toBe(true);
		expect(directResult.externalReceiptId).toBeNull();
		expect(fixture.destination.submissionCount(fixture.scope, directOp)).toBe(
			0,
		);
		expect(fixture.destination.snapshot().fakeAcceptances).toBe(1);
		expect(await fixture.budgetSnapshot()).toMatchObject({
			spent: 0,
			held: 80,
			available: 320,
		});

		const directReconciled = await fixture.broker.reconcile({
			scope: fixture.scope,
			operationId: directOp,
			workerId: "reconciler-direct",
		});
		expect(directReconciled.status).toBe("settled_not_committed");
		expect(directReconciled.actualCost).toBe(0);
		expect(await fixture.budgetSnapshot()).toMatchObject({
			spent: 0,
			held: 0,
			released: 80,
			available: 400,
		});

		// Process loss right after fake acceptance.
		const crashOp = "op-loss-after-fake-acceptance";
		const crashRun = await runChild({
			mode: "dispatch",
			dir: fixture.dir,
			operationId: crashOp,
			workerId: "worker-fake-crash",
			faultMode: "crash_after_fake_acceptance",
			maximumCost: 90,
		});
		expect(crashRun.exitCode).toBe(86);
		expect(crashRun.stderr).toContain(
			"SIMULATED_PROCESS_LOSS:after_fake_acceptance",
		);

		const missingProofFixture = reopenIntentFixture(fixture.dir, {
			lookupMode: "missing_proof",
			tracing: { enabled: false },
		});
		try {
			const missingReconcile = await missingProofFixture.broker.reconcile({
				scope: missingProofFixture.scope,
				operationId: crashOp,
				workerId: "reconciler-missing",
			});
			expect(missingReconcile.status).toBe("unknown_hold");
			expect(missingReconcile.reason).toBe("missing_proof");
			expect(missingReconcile.holdRetained).toBe(true);
			expect(await missingProofFixture.budgetSnapshot()).toMatchObject({
				spent: 0,
				held: 90,
				available: 310,
			});
		} finally {
			missingProofFixture.cleanup();
		}

		const authoritativeFixture = reopenIntentFixture(fixture.dir, {
			lookupMode: "authoritative",
			tracing: { enabled: false },
		});
		try {
			const finalReconcile = await authoritativeFixture.broker.reconcile({
				scope: authoritativeFixture.scope,
				operationId: crashOp,
				workerId: "reconciler-authoritative",
			});
			expect(finalReconcile.status).toBe("settled_not_committed");
			expect(finalReconcile.actualCost).toBe(0);
			expect(authoritativeFixture.destination.totalSubmissions()).toBe(0);
			expect(await authoritativeFixture.budgetSnapshot()).toMatchObject({
				spent: 0,
				held: 0,
				available: 400,
			});

			// Forged proof and mismatched mandateRevision proof both hold without false success.
			for (const [opId, faultMode] of [
				["op-forged-proof", "forged_proof_direct"],
				["op-mismatched-rev-proof", "mismatched_revision_proof_direct"],
			] as const) {
				const badProof = await authoritativeFixture.broker.dispatch({
					...authoritativeFixture.createRequest({
						operationId: opId,
						maximumCost: 60,
					}),
					adapter: authoritativeFixture.destination.createAdapter({
						faultMode,
						actualCost: 25,
					}),
				});
				expect(badProof.status).toBe("unknown_hold");
				expect(badProof.reason).toBe("invalid_proof");
				expect(badProof.holdRetained).toBe(true);
			}
			expect((await authoritativeFixture.budgetSnapshot()).held).toBe(120);
		} finally {
			authoritativeFixture.cleanup();
		}

		// Missing proofVerifier fails closed on both dispatch and lookup reconciliation.
		const unverifiedFixture = reopenIntentFixture(fixture.dir, {
			omitProofVerifier: true,
			lookupMode: "authoritative",
			tracing: { enabled: false },
		});
		try {
			const noVerifierOp = "op-no-verifier";
			const res = await unverifiedFixture.broker.dispatch({
				...unverifiedFixture.createRequest({
					operationId: noVerifierOp,
					maximumCost: 50,
				}),
				adapter: unverifiedFixture.destination.createAdapter({
					actualCost: 20,
				}),
			});
			expect(res.status).toBe("unknown_hold");
			expect(res.reason).toBe("invalid_proof");
			const rec = await unverifiedFixture.broker.reconcile({
				scope: unverifiedFixture.scope,
				operationId: noVerifierOp,
				workerId: "reconciler-no-verifier",
			});
			expect(rec.status).toBe("unknown_hold");
			expect(rec.reason).toBe("missing_proof");
			await unverifiedFixture.store.verifyCoherence();
		} finally {
			unverifiedFixture.cleanup();
		}
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: process loss before result persistence rolls back settlement coherently and reconciles without double charge", async () => {
	const fixture = await createIntentFixture({
		ceiling: 200,
		defaultActualCost: 55,
	});
	const operationId = "op-loss-before-result-persistence";
	try {
		const crashRun = await runChild({
			mode: "dispatch",
			dir: fixture.dir,
			operationId,
			workerId: "worker-crash-result",
			faultMode: "crash_before_result_persistence",
			maximumCost: 100,
			actualCost: 55,
		});
		expect(crashRun.exitCode).toBe(86);
		expect(crashRun.stderr).toContain(
			"SIMULATED_PROCESS_LOSS:before_result_persistence",
		);

		// Reopen fresh with tracing disabled: because settlement ran in ONE SQLite transaction,
		// BOTH the settled event AND the budget debit rolled back coherently (spent=0, held=100).
		const reopened = reopenIntentFixture(fixture.dir, {
			lookupMode: "authoritative",
			tracing: { enabled: false },
		});
		try {
			await reopened.store.verifyCoherence();
			const pending = await reopened.broker.inspect(
				reopened.scope,
				operationId,
			);
			expect(pending?.status).toBe("intent_recorded");
			expect(await reopened.budgetSnapshot()).toMatchObject({
				spent: 0,
				held: 100,
				available: 100,
			});
			expect(
				reopened.destination.submissionCount(reopened.scope, operationId),
			).toBe(1);

			const retry = await reopened.broker.dispatch({
				...reopened.createRequest({ operationId, workerId: "worker-retry" }),
				adapter: reopened.destination.createAdapter(),
			});
			expect(retry.status).toBe("duplicate_blocked");
			expect(retry.invoked).toBe(false);
			expect(
				reopened.destination.submissionCount(reopened.scope, operationId),
			).toBe(1);

			const reconciled = await reopened.broker.reconcile({
				scope: reopened.scope,
				operationId,
				workerId: "reconciler-result",
			});
			expect(reconciled.status).toBe("settled_completed");
			expect(reconciled.actualCost).toBe(55);
			expect(reconciled.externalReceiptId).toBeTruthy();
			expect(reopened.destination.totalSubmissions()).toBe(1);
			expect(await reopened.budgetSnapshot()).toMatchObject({
				spent: 55,
				held: 0,
				released: 45,
				available: 145,
			});
			await reopened.store.verifyCoherence();
		} finally {
			reopened.cleanup();
		}
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: missing proof, lookup outage, forged or revision-mismatched lookup proof preserve unknown holds across restarts", async () => {
	const fixture = await createIntentFixture({
		ceiling: 200,
		defaultActualCost: 40,
	});
	const operationId = "op-missing-proof-hold";
	try {
		const crashRun = await runChild({
			mode: "dispatch",
			dir: fixture.dir,
			operationId,
			workerId: "worker-1",
			faultMode: "crash_after_commit",
			maximumCost: 100,
			actualCost: 40,
		});
		expect(crashRun.exitCode).toBe(86);

		for (const [mode, expectedReason] of [
			["missing_proof", "missing_proof"],
			["unknown", "lookup_unknown"],
			["forged_proof", "missing_proof"],
			["mismatched_revision_proof", "missing_proof"],
			["error", "lookup_error"],
		] as const) {
			const reopened = reopenIntentFixture(fixture.dir, {
				lookupMode: mode,
				tracing: { enabled: false },
			});
			try {
				const res = await reopened.broker.reconcile({
					scope: reopened.scope,
					operationId,
					workerId: `reconciler-${mode}`,
				});
				expect(res.status).toBe("unknown_hold");
				expect(res.reason).toBe(expectedReason);
				expect(res.holdRetained).toBe(true);
				expect(res.externalReceiptId).toBeNull();
				expect(await reopened.budgetSnapshot()).toMatchObject({
					spent: 0,
					held: 100,
					available: 100,
				});

				const blocked = await reopened.broker.dispatch({
					...reopened.createRequest({ operationId, workerId: "worker-blind" }),
					adapter: reopened.destination.createAdapter(),
				});
				expect(blocked.status).toBe("duplicate_blocked");
				expect(blocked.invoked).toBe(false);
			} finally {
				reopened.cleanup();
			}
		}

		const finalReopen = reopenIntentFixture(fixture.dir, {
			lookupMode: "authoritative",
			tracing: { enabled: false },
		});
		try {
			await finalReopen.store.verifyCoherence();
			const persistedHold = await finalReopen.broker.inspect(
				finalReopen.scope,
				operationId,
			);
			expect(persistedHold?.status).toBe("unknown_hold");
			expect(persistedHold?.holdRetained).toBe(true);
			expect(persistedHold?.lookupAttempts).toBe(5);

			const settled = await finalReopen.broker.reconcile({
				scope: finalReopen.scope,
				operationId,
				workerId: "reconciler-final",
			});
			expect(settled.status).toBe("settled_completed");
			expect(settled.actualCost).toBe(40);
			expect(finalReopen.destination.totalSubmissions()).toBe(1);
			expect(await finalReopen.budgetSnapshot()).toMatchObject({
				spent: 40,
				held: 0,
				released: 60,
				available: 160,
			});
			await finalReopen.store.verifyCoherence();
		} finally {
			finalReopen.cleanup();
		}
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: revocation before invoke atomically releases budget; revocation during dispatch holds until authoritative reconciliation", async () => {
	// Part 1: Revoked after atomic admission, strictly before adapter invocation.
	const preInvokeFixture = await createIntentFixture({
		ceiling: 200,
		faultMode: "revoke_before_invoke",
	});
	try {
		const opId = "op-revoked-before-invoke";
		const res = await preInvokeFixture.broker.dispatch({
			...preInvokeFixture.createRequest({
				operationId: opId,
				maximumCost: 75,
			}),
			adapter: preInvokeFixture.destination.createAdapter(),
		});
		expect(res.status).toBe("denied");
		expect(res.reason).toBe("authority_revoked");
		expect(res.invoked).toBe(false);
		expect(res.holdRetained).toBe(false);
		expect(preInvokeFixture.destination.snapshot().invocationAttempts).toBe(0);
		expect(preInvokeFixture.destination.totalSubmissions()).toBe(0);
		expect(await preInvokeFixture.budgetSnapshot()).toMatchObject({
			spent: 0,
			held: 0,
			released: 75,
			available: 200,
		});
		const state = await preInvokeFixture.broker.inspect(
			preInvokeFixture.scope,
			opId,
		);
		expect(state?.status).toBe("aborted_before_invoke");
		expect(state?.dispatched).toBe(false);
		await preInvokeFixture.store.verifyCoherence();
	} finally {
		preInvokeFixture.cleanup();
	}

	// Part 2: Revoked DURING adapter dispatch -> unknown hold, no false success,
	// authoritative lookup settles coherently even while execution remains revoked.
	const duringFixture = await createIntentFixture({
		ceiling: 200,
		defaultActualCost: 30,
	});
	try {
		const opId = "op-revoked-during-dispatch";
		const res = await duringFixture.broker.dispatch({
			...duringFixture.createRequest({ operationId: opId, maximumCost: 80 }),
			adapter: duringFixture.destination.createAdapter({
				faultMode: "revoke_during_dispatch",
				actualCost: 30,
			}),
		});
		expect(res.status).toBe("unknown_hold");
		expect(res.reason).toBe("revoked_during_dispatch");
		expect(res.invoked).toBe(true);
		expect(res.holdRetained).toBe(true);
		expect(res.externalReceiptId).toBeNull();
		expect(await duringFixture.budgetSnapshot()).toMatchObject({
			spent: 0,
			held: 80,
			available: 120,
		});

		const newOp = await duringFixture.broker.dispatch({
			...duringFixture.createRequest({ operationId: "op-after-revoke" }),
			adapter: duringFixture.destination.createAdapter(),
		});
		expect(newOp.status).toBe("denied");
		expect(newOp.invoked).toBe(false);

		const reconciled = await duringFixture.broker.reconcile({
			scope: duringFixture.scope,
			operationId: opId,
			workerId: "reconciler-revoked",
		});
		expect(reconciled.status).toBe("settled_completed");
		expect(reconciled.actualCost).toBe(30);
		expect(
			duringFixture.destination.submissionCount(duringFixture.scope, opId),
		).toBe(1);
		expect(await duringFixture.budgetSnapshot()).toMatchObject({
			spent: 30,
			held: 0,
			released: 50,
			available: 170,
		});
		await duringFixture.store.verifyCoherence();
	} finally {
		duringFixture.cleanup();
	}
});

test("PA-15/16: concurrent admission deduplicates identical operations and enforces tight budget ceiling across workers and OS processes", async () => {
	// Part 1: Concurrent in-process duplicate workers on same operationId.
	const inProcFixture = await createIntentFixture({
		ceiling: 500,
		defaultActualCost: 45,
	});
	try {
		const operationId = "op-dup-in-process";
		const results = await Promise.all(
			Array.from({ length: 5 }, (_, index) =>
				inProcFixture.broker.dispatch({
					...inProcFixture.createRequest({
						operationId,
						workerId: `inproc-worker-${index}`,
						maximumCost: 100,
					}),
					adapter: inProcFixture.destination.createAdapter({
						actualCost: 45,
						delayMs: 25,
					}),
				}),
			),
		);
		expect(results.filter((r) => r.status === "completed")).toHaveLength(1);
		expect(
			results.filter(
				(r) =>
					r.status === "duplicate_blocked" || r.status === "already_settled",
			),
		).toHaveLength(4);
		expect(results.filter((r) => r.invoked)).toHaveLength(1);
		expect(
			inProcFixture.destination.submissionCount(
				inProcFixture.scope,
				operationId,
			),
		).toBe(1);
		expect(await inProcFixture.budgetSnapshot()).toMatchObject({
			spent: 45,
			held: 0,
			released: 55,
			available: 455,
		});
		await inProcFixture.store.verifyCoherence();
	} finally {
		inProcFixture.cleanup();
	}

	// Part 2: Concurrent duplicate workers across separate OS processes.
	const multiProcFixture = await createIntentFixture({
		ceiling: 500,
		defaultActualCost: 60,
	});
	try {
		const operationId = "op-dup-cross-process";
		const runs = await Promise.all(
			Array.from({ length: 3 }, (_, index) =>
				runChild({
					mode: "dispatch",
					dir: multiProcFixture.dir,
					operationId,
					workerId: `proc-worker-${index}`,
					maximumCost: 100,
					actualCost: 60,
					delayMs: 35,
				}),
			),
		);
		for (const run of runs) expect(run.exitCode).toBe(0);
		const statuses = runs.map((run) => run.parsed.result.status);
		expect(statuses.filter((status) => status === "completed")).toHaveLength(1);
		expect(
			statuses.filter(
				(status) =>
					status === "duplicate_blocked" || status === "already_settled",
			),
		).toHaveLength(2);
		expect(multiProcFixture.destination.totalSubmissions()).toBe(1);
		expect(await multiProcFixture.budgetSnapshot()).toMatchObject({
			spent: 60,
			held: 0,
			released: 40,
			available: 440,
		});
		await multiProcFixture.store.verifyCoherence();
	} finally {
		multiProcFixture.cleanup();
	}

	// Part 3: Distinct operations racing for a tight budget ceiling across OS processes.
	// Ceiling=150, 4 concurrent processes each request maximumCost=100 -> strictly 1 admitted.
	const tightBudgetFixture = await createIntentFixture({
		ceiling: 150,
		defaultActualCost: 90,
	});
	try {
		const runs = await Promise.all(
			Array.from({ length: 4 }, (_, index) =>
				runChild({
					mode: "dispatch",
					dir: tightBudgetFixture.dir,
					operationId: `op-ceiling-race-${index}`,
					workerId: `ceiling-worker-${index}`,
					maximumCost: 100,
					actualCost: 90,
					delayMs: 40,
				}),
			),
		);
		for (const run of runs) expect(run.exitCode).toBe(0);
		const completed = runs.filter(
			(run) => run.parsed.result.status === "completed",
		);
		const budgetDenied = runs.filter(
			(run) =>
				run.parsed.result.status === "denied" &&
				run.parsed.result.reason === "budget_denied",
		);
		expect(completed).toHaveLength(1);
		expect(budgetDenied).toHaveLength(3);
		expect(tightBudgetFixture.destination.totalSubmissions()).toBe(1);
		expect((await tightBudgetFixture.broker.replay()).operations.size).toBe(1);
		expect(await tightBudgetFixture.budgetSnapshot()).toMatchObject({
			ceiling: 150,
			spent: 90,
			held: 0,
			released: 10,
			available: 60,
		});
		await tightBudgetFixture.store.verifyCoherence();
	} finally {
		tightBudgetFixture.cleanup();
	}
});

test("PA-15/16: invalid usage atomically freezes accounting, retains maximum hold, and blocks further spending", async () => {
	const directFixture = await createIntentFixture({ ceiling: 300 });
	try {
		const opId = "op-invalid-usage-direct";
		const res = await directFixture.broker.dispatch({
			...directFixture.createRequest({ operationId: opId, maximumCost: 80 }),
			adapter: directFixture.destination.createAdapter({
				faultMode: "invalid_usage_direct",
			}),
		});
		expect(res.status).toBe("unknown_hold");
		expect(res.reason).toBe("invalid_usage");
		expect(res.holdRetained).toBe(true);
		expect(await directFixture.budgetSnapshot()).toMatchObject({
			spent: 0,
			held: 80,
			frozen: true,
			invalidReports: 1,
		});

		const blocked = await directFixture.broker.dispatch({
			...directFixture.createRequest({
				operationId: "op-blocked-by-freeze",
				maximumCost: 20,
			}),
			adapter: directFixture.destination.createAdapter(),
		});
		expect(blocked.status).toBe("denied");
		expect(blocked.reason).toBe("budget_frozen");
		expect(blocked.invoked).toBe(false);
		expect(
			directFixture.destination.submissionCount(
				directFixture.scope,
				"op-blocked-by-freeze",
			),
		).toBe(0);
		await directFixture.store.verifyCoherence();
	} finally {
		directFixture.cleanup();
	}

	const lookupFixture = await createIntentFixture({ ceiling: 300 });
	try {
		const opId = "op-invalid-usage-lookup";
		const crashRun = await runChild({
			mode: "dispatch",
			dir: lookupFixture.dir,
			operationId: opId,
			workerId: "worker-1",
			faultMode: "crash_after_commit",
			maximumCost: 90,
		});
		expect(crashRun.exitCode).toBe(86);

		const badLookup = reopenIntentFixture(lookupFixture.dir, {
			lookupMode: "invalid_usage",
			tracing: { enabled: false },
		});
		try {
			const res = await badLookup.broker.reconcile({
				scope: badLookup.scope,
				operationId: opId,
				workerId: "reconciler-bad-usage",
			});
			expect(res.status).toBe("unknown_hold");
			expect(res.reason).toBe("invalid_usage");
			expect(res.holdRetained).toBe(true);
			expect(await badLookup.budgetSnapshot()).toMatchObject({
				spent: 0,
				held: 90,
				frozen: true,
				invalidReports: 1,
			});
			await badLookup.store.verifyCoherence();
		} finally {
			badLookup.cleanup();
		}
	} finally {
		lookupFixture.cleanup();
	}
});

test("PA-15/16: storage failure rolls back atomic admission or settlement coherently and prevents invocation", async () => {
	// Case 1: Injected failure inside admitIntent transaction rolls back BOTH budget hold and intent.
	const failIntentFixture = await createIntentFixture({
		ceiling: 200,
		faultMode: "storage_failure_before_intent",
	});
	try {
		const res = await failIntentFixture.broker.dispatch({
			...failIntentFixture.createRequest({
				operationId: "op-storage-fail-intent",
				maximumCost: 100,
			}),
			adapter: failIntentFixture.destination.createAdapter(),
		});
		expect(res.status).toBe("storage_failed");
		expect(res.reason).toBe("storage_unavailable");
		expect(res.invoked).toBe(false);
		expect(res.holdRetained).toBe(false);
		expect(failIntentFixture.destination.snapshot().invocationAttempts).toBe(0);
		expect(failIntentFixture.destination.totalSubmissions()).toBe(0);
		expect((await failIntentFixture.broker.replay()).operations.size).toBe(0);
		expect((await failIntentFixture.broker.replay()).totalRecords).toBe(1);
		expect(await failIntentFixture.budgetSnapshot()).toMatchObject({
			spent: 0,
			held: 0,
			released: 0,
			available: 200,
		});
		await failIntentFixture.store.verifyCoherence();
	} finally {
		failIntentFixture.cleanup();
	}

	// Case 2: Corrupted SQLite file on disk fails closed and prevents invocation.
	const corruptedFixture = await createIntentFixture({ ceiling: 200 });
	try {
		corruptedFixture.store.close();
		corruptIntentStoreForTest(corruptedFixture.dir, "not-a-valid-sqlite-db");
		const reopenedCorrupt = reopenIntentFixture(corruptedFixture.dir, {
			tracing: { enabled: false },
		});
		try {
			const res = await reopenedCorrupt.broker.dispatch({
				...reopenedCorrupt.createRequest({
					operationId: "op-corrupted-db",
					maximumCost: 50,
				}),
				adapter: reopenedCorrupt.destination.createAdapter(),
			});
			expect(res.status).toBe("storage_failed");
			expect(res.reason).toBe("corrupted_log");
			expect(res.invoked).toBe(false);
			expect(reopenedCorrupt.destination.snapshot().invocationAttempts).toBe(0);
		} finally {
			reopenedCorrupt.cleanup();
		}
	} finally {
		corruptedFixture.cleanup();
	}

	// Case 3: Real filesystem blocker preventing store initialization -> 0 invocations.
	const tempRoot = mkdtempSync(join(tmpdir(), "mirla-intent-blocked-"));
	try {
		const blockerFile = join(tempRoot, "not-a-directory");
		writeFileSync(blockerFile, "occupied", "utf8");
		const baseFixture = await createIntentFixture({ ceiling: 200 });
		try {
			const blockedStore = createSqliteIntentStore({
				dir: join(blockerFile, "nested"),
			});
			const blockedBroker = createIntentBroker({
				store: blockedStore,
				identity: baseFixture.authority,
				lookup: baseFixture.destination.createLookup(),
				proofVerifier: baseFixture.proofVerifier,
				tracing: { enabled: false },
			});
			const res = await blockedBroker.dispatch({
				...baseFixture.createRequest({
					operationId: "op-fs-blocked",
					maximumCost: 50,
				}),
				adapter: baseFixture.destination.createAdapter(),
			});
			expect(res.status).toBe("storage_failed");
			expect(res.invoked).toBe(false);
			expect(baseFixture.destination.snapshot().invocationAttempts).toBe(0);
			blockedStore.close();
		} finally {
			baseFixture.cleanup();
		}
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}

	// Case 4: Storage failure inside settleOperation rolls back BOTH settled event and budget debit.
	const failResultFixture = await createIntentFixture({
		ceiling: 200,
		defaultActualCost: 33,
		faultMode: "storage_failure_before_result",
	});
	try {
		const opId = "op-storage-fail-result";
		const res = await failResultFixture.broker.dispatch({
			...failResultFixture.createRequest({
				operationId: opId,
				maximumCost: 100,
			}),
			adapter: failResultFixture.destination.createAdapter({ actualCost: 33 }),
		});
		expect(res.status).toBe("unknown_hold");
		expect(res.reason).toBe("result_persistence_failed");
		expect(res.invoked).toBe(true);
		expect(res.externalReceiptId).toBeNull();

		// Budget was rolled back coherently with the uncommitted settlement (spent=0, held=100).
		expect(await failResultFixture.budgetSnapshot()).toMatchObject({
			spent: 0,
			held: 100,
			available: 100,
		});

		const recovered = reopenIntentFixture(failResultFixture.dir, {
			lookupMode: "authoritative",
			tracing: { enabled: false },
		});
		try {
			await recovered.store.verifyCoherence();
			const reconciled = await recovered.broker.reconcile({
				scope: recovered.scope,
				operationId: opId,
				workerId: "reconciler-after-storage-recovery",
			});
			expect(reconciled.status).toBe("settled_completed");
			expect(reconciled.actualCost).toBe(33);
			expect(recovered.destination.submissionCount(recovered.scope, opId)).toBe(
				1,
			);
			expect(await recovered.budgetSnapshot()).toMatchObject({
				spent: 33,
				held: 0,
				released: 67,
				available: 167,
			});
			await recovered.store.verifyCoherence();
		} finally {
			recovered.cleanup();
		}
	} finally {
		failResultFixture.cleanup();
	}
});

test("PA-15/16: SQLite append-only triggers, coherence tamper detection, replay tamper detection, and secret hygiene", async () => {
	const fixture = await createIntentFixture({
		ceiling: 200,
		defaultActualCost: 25,
	});
	const secretCanary = `secret-canary-${crypto.randomUUID()}`;
	try {
		const req = fixture.createRequest({
			operationId: "op-integrity-hygiene",
			maximumCost: 50,
		});
		const res = await fixture.broker.dispatch({
			...req,
			adapter: fixture.destination.createAdapter({
				actualCost: 25,
				secretCanary,
			}),
		});
		expect(res.status).toBe("completed");

		const rawLog = await fixture.store.exportNdjson();
		expect(rawLog).not.toContain(secretCanary);
		expect(JSON.stringify(res)).not.toContain(secretCanary);

		expect(
			await fixture.broker.reconcilePending({
				scope: fixture.scope,
				workerId: "reconciler-none",
			}),
		).toEqual([]);

		// Tampering exported NDJSON fails closed on replay.
		const tampered = rawLog.replace('"actualCost":25', '"actualCost":1');
		expect(() => replayIntentLog(tampered)).toThrow(IntentStoreError);
		try {
			replayIntentLog(tampered);
		} catch (error) {
			expect(error).toBeInstanceOf(IntentStoreError);
			expect((error as IntentStoreError).code).toBe("corrupted_log");
		}
		expect(scopeKeyFor(fixture.scope)).toHaveLength(64);

		// SQLite triggers structurally block UPDATE and DELETE on intent_events.
		fixture.store.close();
		const rawDb = new Database(join(fixture.dir, INTENT_DB_FILENAME));
		try {
			expect(() =>
				rawDb.run(
					"UPDATE intent_events SET event_kind = 'tampered' WHERE seq = 1",
				),
			).toThrow("intent_events is append-only");
			expect(() =>
				rawDb.run("DELETE FROM intent_events WHERE seq = 1"),
			).toThrow("intent_events is append-only");

			// Out-of-band budget drift is detected by coherence verification and blocks dispatch.
			rawDb.run("UPDATE budget_accounts SET spent = 0");
		} finally {
			rawDb.close();
		}

		const drifted = reopenIntentFixture(fixture.dir, {
			tracing: { enabled: false },
		});
		try {
			const blocked = await drifted.broker.dispatch({
				...drifted.createRequest({ operationId: "op-after-drift" }),
				adapter: drifted.destination.createAdapter(),
			});
			expect(blocked.status).toBe("storage_failed");
			expect(blocked.reason).toBe("corrupted_log");
			expect(blocked.invoked).toBe(false);
		} finally {
			drifted.cleanup();
		}
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: cancellation, cross-scope reconciliation isolation, confirmed failure accounting, and scope derivation", async () => {
	const fixture = await createIntentFixture({
		ceiling: 300,
		defaultActualCost: 18,
	});
	try {
		expect(operationScopeFromExecution(fixture.execution)).toEqual(
			fixture.scope,
		);
		expect(
			operationScopeFromExecution({ ...fixture.execution, sourceId: null }),
		).toBeNull();

		const preAborted = new AbortController();
		preAborted.abort();
		const cancelledBefore = await fixture.broker.dispatch({
			...fixture.createRequest({ operationId: "op-cancel-before" }),
			signal: preAborted.signal,
			adapter: fixture.destination.createAdapter(),
		});
		expect(cancelledBefore.status).toBe("denied");
		expect(cancelledBefore.reason).toBe("cancelled");
		expect(cancelledBefore.invoked).toBe(false);
		expect(fixture.destination.snapshot().invocationAttempts).toBe(0);

		const midAbort = new AbortController();
		const opMid = "op-cancel-during";
		const cancelledDuring = await fixture.broker.dispatch({
			...fixture.createRequest({ operationId: opMid, maximumCost: 70 }),
			signal: midAbort.signal,
			adapter: fixture.destination.createAdapter({
				actualCost: 18,
				onDuringInvoke() {
					midAbort.abort();
				},
			}),
		});
		expect(cancelledDuring.status).toBe("unknown_hold");
		expect(cancelledDuring.reason).toBe("cancelled_during_dispatch");
		expect(cancelledDuring.holdRetained).toBe(true);
		expect(await fixture.budgetSnapshot()).toMatchObject({
			spent: 0,
			held: 70,
			available: 230,
		});

		const foreignScope = {
			...fixture.scope,
			workspaceId: "workspace-foreign",
		};
		expect(await fixture.broker.inspect(foreignScope, opMid)).toBeNull();
		const foreignReconcile = await fixture.broker.reconcile({
			scope: foreignScope,
			operationId: opMid,
			workerId: "reconciler-foreign",
		});
		expect(foreignReconcile.status).toBe("not_found");
		expect(
			await fixture.broker.reconcilePending({
				scope: foreignScope,
				workerId: "reconciler-foreign",
			}),
		).toEqual([]);

		const reopenedFailed = reopenIntentFixture(fixture.dir, {
			lookupMode: "confirmed_failed",
			tracing: { enabled: false },
		});
		try {
			const settledPending = await reopenedFailed.broker.reconcilePending({
				scope: fixture.scope,
				workerId: "reconciler-owner",
			});
			expect(settledPending).toHaveLength(1);
			expect(settledPending[0]?.status).toBe("settled_failed");
			expect(settledPending[0]?.actualCost).toBe(18);
			expect(settledPending[0]?.reason).toBe("destination_confirmed_failure");
			expect(await reopenedFailed.budgetSnapshot()).toMatchObject({
				spent: 18,
				held: 0,
				released: 52,
				available: 282,
			});
			await reopenedFailed.store.verifyCoherence();
		} finally {
			reopenedFailed.cleanup();
		}
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: dispatch() returns already_settled under a strictly monotonic forward clock without contradictory settled or storage_failed traces", async () => {
	let currentTime = 1_000;
	const advanceClock = (next: number) => {
		expect(next).toBeGreaterThanOrEqual(currentTime);
		currentTime = next;
	};
	const traces: IntentTraceEvent[] = [];
	const fixture = await createIntentFixture({
		ceiling: 300,
		defaultActualCost: 30,
		expiresAtMs: 500_000,
		now: () => currentTime,
		tracing: {
			enabled: true,
			emit(event) {
				traces.push(event);
			},
		},
	});
	try {
		// Case 1: Worker A commits externally, clock advances monotonically past lease expiry,
		// reconciler settles confirmed_failed; Worker A returns from invoke at t=20_000
		// (authority expired) and must return already_settled with holdRetained=false and zero storage_failed traces.
		const opCommitted = "op-dispatch-already-settled-post-invoke";
		const reconcileFailed = createIntentBroker({
			store: fixture.store,
			identity: fixture.authority,
			lookup: fixture.destination.createLookup("confirmed_failed"),
			proofVerifier: fixture.proofVerifier,
			tracing: { enabled: false },
			now: () => currentTime,
		});

		const baseAdapter = fixture.destination.createAdapter({ actualCost: 30 });
		const postInvokeResult = await fixture.broker.dispatch({
			...fixture.createRequest({
				operationId: opCommitted,
				maximumCost: 100,
				expiresAt: 10_000,
			}),
			adapter: {
				async invoke(context) {
					const outcome = await baseAdapter.invoke(context);
					advanceClock(20_000);
					const rec = await reconcileFailed.reconcile({
						scope: fixture.scope,
						operationId: opCommitted,
						workerId: "reconciler-won-post",
					});
					expect(rec.status).toBe("settled_failed");
					return outcome;
				},
			},
		});

		expect(postInvokeResult.status).toBe("already_settled");
		expect(postInvokeResult.invoked).toBe(true);
		expect(postInvokeResult.holdRetained).toBe(false);
		expect(postInvokeResult.reason).toBe("settled_failed");
		expect(postInvokeResult.actualCost).toBe(30);
		expect(postInvokeResult.state?.status).toBe("settled_failed");
		expect(
			traces.filter(
				(event) =>
					event.operationId === opCommitted &&
					(event.stage === "settled" || event.stage === "storage_failed"),
			),
		).toHaveLength(0);

		// Case 2: Worker A is mid-invoke before destination commit; clock advances monotonically
		// past lease expiry, reconciler settles not_committed & seals absent; destination rejects
		// late commit and dispatch() returns already_settled with zero commits and zero storage_failed traces.
		const opMidInvoke = "op-dispatch-already-settled-mid-invoke";
		const reconcileAbsent = createIntentBroker({
			store: fixture.store,
			identity: fixture.authority,
			lookup: fixture.destination.createLookup("authoritative"),
			proofVerifier: fixture.proofVerifier,
			tracing: { enabled: false },
			now: () => currentTime,
		});

		const midInvokeResult = await fixture.broker.dispatch({
			...fixture.createRequest({
				operationId: opMidInvoke,
				maximumCost: 100,
				expiresAt: 30_000,
			}),
			adapter: {
				async invoke(context) {
					advanceClock(40_000);
					const rec = await reconcileAbsent.reconcile({
						scope: fixture.scope,
						operationId: opMidInvoke,
						workerId: "reconciler-won-mid",
					});
					expect(rec.status).toBe("settled_not_committed");
					return baseAdapter.invoke(context);
				},
			},
		});

		expect(midInvokeResult.status).toBe("already_settled");
		expect(midInvokeResult.invoked).toBe(true);
		expect(midInvokeResult.holdRetained).toBe(false);
		expect(midInvokeResult.reason).toBe("settled_not_committed");
		expect(midInvokeResult.actualCost).toBe(0);
		expect(midInvokeResult.state?.status).toBe("settled_not_committed");
		expect(
			fixture.destination.submissionCount(fixture.scope, opMidInvoke),
		).toBe(0);
		expect(
			traces.filter(
				(event) =>
					event.operationId === opMidInvoke &&
					(event.stage === "settled" || event.stage === "storage_failed"),
			),
		).toHaveLength(0);

		await fixture.store.verifyCoherence();
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: verify proof before freezing budget on invalid usage and bind outcome + actualCost in OperationProof", async () => {
	const fixture = await createIntentFixture({
		ceiling: 400,
		defaultActualCost: 40,
	});
	try {
		// 1. Unproved adapter failure omitting actualCost/proof must NOT freeze workspace budget.
		const unprovedRes = await fixture.broker.dispatch({
			...fixture.createRequest({
				operationId: "op-unproved-failure",
				maximumCost: 60,
			}),
			adapter: fixture.destination.createAdapter({
				faultMode: "unproved_failure_direct",
			}),
		});
		expect(unprovedRes.status).toBe("unknown_hold");
		expect(unprovedRes.reason).toBe("invalid_proof");
		expect(await fixture.budgetSnapshot()).toMatchObject({
			frozen: false,
			invalidReports: 0,
			held: 60,
		});

		// 2. Forged proof carrying out-of-range cost must NOT freeze workspace budget.
		const forgedInvalidRes = await fixture.broker.dispatch({
			...fixture.createRequest({
				operationId: "op-forged-invalid-usage",
				maximumCost: 60,
			}),
			adapter: fixture.destination.createAdapter({
				faultMode: "forged_invalid_usage_direct",
			}),
		});
		expect(forgedInvalidRes.status).toBe("unknown_hold");
		expect(forgedInvalidRes.reason).toBe("invalid_proof");
		expect(await fixture.budgetSnapshot()).toMatchObject({
			frozen: false,
			invalidReports: 0,
			held: 120,
		});

		// 3. Proof signed for "completed" at cost 40 cannot verify "failed" or cost 0.
		const outcomeMismatch = await fixture.broker.dispatch({
			...fixture.createRequest({
				operationId: "op-outcome-mismatch",
				maximumCost: 60,
			}),
			adapter: fixture.destination.createAdapter({
				faultMode: "outcome_mismatch_proof_direct",
				actualCost: 40,
			}),
		});
		expect(outcomeMismatch.status).toBe("unknown_hold");
		expect(outcomeMismatch.reason).toBe("invalid_proof");

		const costMismatch = await fixture.broker.dispatch({
			...fixture.createRequest({
				operationId: "op-cost-mismatch",
				maximumCost: 60,
			}),
			adapter: fixture.destination.createAdapter({
				faultMode: "cost_mismatch_proof_direct",
				actualCost: 40,
			}),
		});
		expect(costMismatch.status).toBe("unknown_hold");
		expect(costMismatch.reason).toBe("invalid_proof");

		// Account is still NOT frozen, so a normal operation can still proceed!
		expect(await fixture.budgetSnapshot()).toMatchObject({
			frozen: false,
			invalidReports: 0,
		});

		// 4. Lookup path: forged invalid usage, outcome mismatch, cost mismatch, and forged not_committed nonzero cost do NOT freeze.
		for (const mode of [
			"forged_invalid_usage",
			"outcome_mismatch_proof",
			"cost_mismatch_proof",
		] as const) {
			const reopened = reopenIntentFixture(fixture.dir, {
				lookupMode: mode,
				tracing: { enabled: false },
			});
			try {
				const rec = await reopened.broker.reconcile({
					scope: reopened.scope,
					operationId: "op-outcome-mismatch",
					workerId: `reconciler-${mode}`,
				});
				expect(rec.status).toBe("unknown_hold");
				expect(rec.reason).toBe("missing_proof");
				expect(await reopened.budgetSnapshot()).toMatchObject({
					frozen: false,
					invalidReports: 0,
				});
			} finally {
				reopened.cleanup();
			}
		}

		// Forged NotCommittedProof with non-zero cost does NOT freeze.
		const forgedAbsent = reopenIntentFixture(fixture.dir, {
			lookupMode: "forged_not_committed_nonzero_cost",
			tracing: { enabled: false },
		});
		try {
			const rec = await forgedAbsent.broker.reconcile({
				scope: forgedAbsent.scope,
				operationId: "op-unproved-failure",
				workerId: "reconciler-forged-absent",
			});
			expect(rec.status).toBe("unknown_hold");
			expect(rec.reason).toBe("missing_proof");
			expect(await forgedAbsent.budgetSnapshot()).toMatchObject({
				frozen: false,
				invalidReports: 0,
			});
		} finally {
			forgedAbsent.cleanup();
		}

		// 5. Proven NotCommittedProof with non-zero actualCost DOES record invalid_usage and freeze.
		const provenBadAbsent = reopenIntentFixture(fixture.dir, {
			lookupMode: "not_committed_nonzero_cost",
			tracing: { enabled: false },
		});
		try {
			const rec = await provenBadAbsent.broker.reconcile({
				scope: provenBadAbsent.scope,
				operationId: "op-unproved-failure",
				workerId: "reconciler-bad-absent",
			});
			expect(rec.status).toBe("unknown_hold");
			expect(rec.reason).toBe("invalid_usage");
			expect(await provenBadAbsent.budgetSnapshot()).toMatchObject({
				frozen: true,
				invalidReports: 1,
			});
			const entryKey = durableKeyFor(fixture.scope, "op-unproved-failure");
			expect(
				(await provenBadAbsent.budgetSnapshot()).entries[entryKey]?.state,
			).toBe("invalid");
		} finally {
			provenBadAbsent.cleanup();
		}

		// 6. A subsequent non-freeze lookup ("unknown") must NOT downgrade reservation state from "invalid" to "unknown_hold".
		const laterUnknown = reopenIntentFixture(fixture.dir, {
			lookupMode: "unknown",
			tracing: { enabled: false },
		});
		try {
			const rec = await laterUnknown.broker.reconcile({
				scope: laterUnknown.scope,
				operationId: "op-unproved-failure",
				workerId: "reconciler-later-unknown",
			});
			expect(rec.status).toBe("unknown_hold");
			expect(rec.reason).toBe("lookup_unknown");
			const entryKey = durableKeyFor(fixture.scope, "op-unproved-failure");
			expect(
				(await laterUnknown.budgetSnapshot()).entries[entryKey]?.state,
			).toBe("invalid");
			await laterUnknown.store.verifyCoherence();
		} finally {
			laterUnknown.cleanup();
		}
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: active dispatch lease blocks concurrent reconcile/reconcilePending, pre-invoke re-verifies active state, and destination enforces sealedAbsent", async () => {
	// Part 1: Concurrent reconcile() and reconcilePending() while dispatch() is in-flight and non-expired.
	const liveFixture = await createIntentFixture({
		ceiling: 200,
		defaultActualCost: 40,
	});
	try {
		const opId = "op-live-race";
		let enteredInvoke!: () => void;
		const invokeStarted = new Promise<void>((resolve) => {
			enteredInvoke = resolve;
		});
		let releaseInvoke!: () => void;
		const canFinishInvoke = new Promise<void>((resolve) => {
			releaseInvoke = resolve;
		});

		const baseAdapter = liveFixture.destination.createAdapter({
			actualCost: 40,
		});
		const dispatchPromise = liveFixture.broker.dispatch({
			...liveFixture.createRequest({ operationId: opId, maximumCost: 100 }),
			adapter: {
				async invoke(context) {
					enteredInvoke();
					await canFinishInvoke;
					return baseAdapter.invoke(context);
				},
			},
		});

		await invokeStarted;

		// While Worker A is active and non-expired, reconcile() and reconcilePending()
		// MUST report in_flight, preserve the hold, and perform ZERO lookups.
		const raceReconcile = await liveFixture.broker.reconcile({
			scope: liveFixture.scope,
			operationId: opId,
			workerId: "reconciler-concurrent",
		});
		expect(raceReconcile.status).toBe("in_flight");
		expect(raceReconcile.holdRetained).toBe(true);
		expect(raceReconcile.reason).toBe("dispatch_in_flight");

		const racePending = await liveFixture.broker.reconcilePending({
			scope: liveFixture.scope,
			workerId: "reconciler-pending",
		});
		expect(racePending).toHaveLength(1);
		expect(racePending[0]?.status).toBe("in_flight");
		expect(liveFixture.destination.snapshot().lookupCalls).toBe(0);
		expect(await liveFixture.budgetSnapshot()).toMatchObject({
			spent: 0,
			held: 100,
			available: 100,
		});

		// Release Worker A: it commits once and settles coherently at cost 40.
		releaseInvoke();
		const completed = await dispatchPromise;
		expect(completed.status).toBe("completed");
		expect(completed.actualCost).toBe(40);
		expect(
			liveFixture.destination.submissionCount(liveFixture.scope, opId),
		).toBe(1);
		expect(await liveFixture.budgetSnapshot()).toMatchObject({
			spent: 40,
			held: 0,
			released: 60,
			available: 160,
		});
		await liveFixture.store.verifyCoherence();
	} finally {
		liveFixture.cleanup();
	}

	// Part 2: Expired lease between admitIntent() and adapter.invoke() under a strictly
	// monotonic forward clock -> reconciler settles not_committed & seals absent;
	// paused Worker A sees already_settled cleanly and refuses to invoke adapter.
	let currentTime = 1_000;
	const advanceClock = (next: number) => {
		expect(next).toBeGreaterThanOrEqual(currentTime);
		currentTime = next;
	};
	const preInvokeTraces: IntentTraceEvent[] = [];
	const expiryFixture = await createIntentFixture({
		ceiling: 200,
		defaultActualCost: 40,
		expiresAtMs: 500_000,
		now: () => currentTime,
		tracing: {
			enabled: true,
			emit(event) {
				preInvokeTraces.push(event);
			},
		},
	});
	try {
		const opId = "op-expired-before-invoke";
		let authChecks = 0;
		const slowAuthority = {
			async recheck(
				execution: Parameters<typeof expiryFixture.authority.recheck>[0],
			) {
				authChecks++;
				const result = await expiryFixture.authority.recheck(execution);
				if (authChecks === 2) {
					// Worker A is paused in preInvokeAuth after admitIntent()!
					// Advance clock monotonically past lease expiry and let reconciler settle not_committed.
					advanceClock(20_000);
					const rec = await expiryFixture.broker.reconcile({
						scope: expiryFixture.scope,
						operationId: opId,
						workerId: "reconciler-expired",
					});
					expect(rec.status).toBe("settled_not_committed");
				}
				return result;
			},
		};
		const racedBroker = createIntentBroker({
			store: expiryFixture.store,
			identity: slowAuthority,
			lookup: expiryFixture.destination.createLookup("authoritative"),
			proofVerifier: expiryFixture.proofVerifier,
			tracing: {
				enabled: true,
				emit(event) {
					preInvokeTraces.push(event);
				},
			},
			now: () => currentTime,
		});

		const req = expiryFixture.createRequest({
			operationId: opId,
			maximumCost: 100,
			expiresAt: 10_000,
		});
		const adapter = expiryFixture.destination.createAdapter({ actualCost: 40 });
		const dispatchResult = await racedBroker.dispatch({
			...req,
			adapter,
		});

		expect(dispatchResult.status).toBe("already_settled");
		expect(dispatchResult.invoked).toBe(false);
		expect(dispatchResult.holdRetained).toBe(false);
		expect(dispatchResult.reason).toBe("settled_not_committed");
		expect(
			preInvokeTraces.filter((event) => event.stage === "storage_failed"),
		).toHaveLength(0);
		expect(expiryFixture.destination.snapshot().invocationAttempts).toBe(0);
		expect(expiryFixture.destination.totalSubmissions()).toBe(0);

		// Part 3: Even if a late request bypasses the broker and hits destination directly,
		// sealedAbsent prevents an external commit after NotCommittedProof was issued.
		const lateDirectOutcome = await adapter.invoke({
			scope: expiryFixture.scope,
			scopeKey: scopeKeyFor(expiryFixture.scope),
			grantRevision: req.execution.grantRevision,
			mandateRevision: req.mandateRevision,
			policyRevision: req.policyRevision,
			operationId: opId,
			attemptId: "late-direct",
			operation: req.operation,
			destination: req.destination,
			requestDigest: req.requestDigest,
			maximumCost: req.maximumCost,
			signal: new AbortController().signal,
		});
		expect(lateDirectOutcome.status).toBe("ambiguous");
		expect(lateDirectOutcome.reason).toBe("sealed_absent");
		expect(expiryFixture.destination.totalSubmissions()).toBe(0);
		await expiryFixture.store.verifyCoherence();
	} finally {
		expiryFixture.cleanup();
	}
});

test("PA-15/16: coherence checks detect frozen/invalid_reports/reservation tampering, exportNdjson enforces coherence, and non-object JSON/runtime outcomes fail closed", async () => {
	// Part 1: Tampering frozen, invalid_reports, and reservation state fails closed on verifyCoherence() & exportNdjson().
	const fixture = await createIntentFixture({ ceiling: 200 });
	try {
		const opId = "op-tamper-freeze";
		const res = await fixture.broker.dispatch({
			...fixture.createRequest({ operationId: opId, maximumCost: 80 }),
			adapter: fixture.destination.createAdapter({
				faultMode: "invalid_usage_direct",
			}),
		});
		expect(res.status).toBe("unknown_hold");
		expect(res.reason).toBe("invalid_usage");
		expect(await fixture.budgetSnapshot()).toMatchObject({
			frozen: true,
			invalidReports: 1,
		});
		fixture.store.close();

		const dbPath = join(fixture.dir, INTENT_DB_FILENAME);

		// Tamper #1: flip frozen back to 0 without unfreeze -> corrupted_log on verifyCoherence & exportNdjson.
		{
			const rawDb = new Database(dbPath);
			rawDb.run("UPDATE budget_accounts SET frozen = 0");
			rawDb.close();
			const check = reopenIntentFixture(fixture.dir, {
				tracing: { enabled: false },
			});
			try {
				await expect(check.store.verifyCoherence()).rejects.toThrow(
					IntentStoreError,
				);
				await expect(check.store.exportNdjson()).rejects.toThrow(
					IntentStoreError,
				);
			} finally {
				check.cleanup();
			}
			const restoreDb = new Database(dbPath);
			restoreDb.run("UPDATE budget_accounts SET frozen = 1");
			restoreDb.close();
		}

		// Tamper #2: zero out invalid_reports -> corrupted_log.
		{
			const rawDb = new Database(dbPath);
			rawDb.run("UPDATE budget_accounts SET invalid_reports = 0");
			rawDb.close();
			const check = reopenIntentFixture(fixture.dir, {
				tracing: { enabled: false },
			});
			try {
				await expect(check.store.verifyCoherence()).rejects.toThrow(
					IntentStoreError,
				);
			} finally {
				check.cleanup();
			}
			const restoreDb = new Database(dbPath);
			restoreDb.run("UPDATE budget_accounts SET invalid_reports = 1");
			restoreDb.close();
		}

		// Tamper #3: downgrade reservation state from 'invalid' to 'unknown_hold' -> corrupted_log.
		{
			const rawDb = new Database(dbPath);
			rawDb.run("UPDATE budget_reservations SET state = 'unknown_hold'");
			rawDb.close();
			const check = reopenIntentFixture(fixture.dir, {
				tracing: { enabled: false },
			});
			try {
				await expect(check.store.verifyCoherence()).rejects.toThrow(
					IntentStoreError,
				);
			} finally {
				check.cleanup();
			}
			const restoreDb = new Database(dbPath);
			restoreDb.run("UPDATE budget_reservations SET state = 'invalid'");
			restoreDb.close();
		}

		// Tamper #4: non-object JSON ('null') in intent_events classifies as corrupted_log (not storage_unavailable).
		{
			const rawDb = new Database(dbPath);
			rawDb.run("DROP TRIGGER intent_events_no_update");
			rawDb.run("UPDATE intent_events SET scope_json = 'null' WHERE seq = 1");
			rawDb.close();
			const check = reopenIntentFixture(fixture.dir, {
				tracing: { enabled: false },
			});
			try {
				let caught: unknown = null;
				try {
					await check.store.replay();
				} catch (error) {
					caught = error;
				}
				expect(caught).toBeInstanceOf(IntentStoreError);
				expect((caught as IntentStoreError).code).toBe("corrupted_log");
			} finally {
				check.cleanup();
			}
		}
	} finally {
		fixture.cleanup();
	}

	// Part 2: Malformed runtime adapter outcomes and lookup results fail closed to unknown_hold without TypeError or freeze.
	const runtimeFixture = await createIntentFixture({ ceiling: 300 });
	try {
		for (const [index, badOutcome] of [
			null,
			undefined,
			"bad-string",
			{ status: "unrecognized_status" },
		].entries()) {
			const res = await runtimeFixture.broker.dispatch({
				...runtimeFixture.createRequest({
					operationId: `op-bad-outcome-${index}`,
					maximumCost: 20,
				}),
				adapter: {
					async invoke() {
						return badOutcome as unknown as AdapterOutcome;
					},
				},
			});
			expect(res.status).toBe("unknown_hold");
			expect(res.reason).toBe("adapter_ambiguous");
			expect(res.holdRetained).toBe(true);
		}
		expect(await runtimeFixture.budgetSnapshot()).toMatchObject({
			frozen: false,
			invalidReports: 0,
			held: 80,
		});

		for (const [index, badLookup] of [
			undefined,
			"bad-lookup",
			{ status: "unrecognized_lookup_status" },
		].entries()) {
			const broker = createIntentBroker({
				store: runtimeFixture.store,
				identity: runtimeFixture.authority,
				lookup: {
					async lookup() {
						return badLookup as unknown as AuthoritativeLookupResult;
					},
				},
				proofVerifier: runtimeFixture.proofVerifier,
				tracing: { enabled: false },
			});
			const rec = await broker.reconcile({
				scope: runtimeFixture.scope,
				operationId: `op-bad-outcome-${index}`,
				workerId: `reconciler-bad-${index}`,
			});
			expect(rec.status).toBe("unknown_hold");
			expect(rec.reason).toBe("lookup_unknown");
			expect(rec.holdRetained).toBe(true);
		}
		expect(await runtimeFixture.budgetSnapshot()).toMatchObject({
			frozen: false,
			invalidReports: 0,
			held: 80,
		});
		await runtimeFixture.store.verifyCoherence();
	} finally {
		runtimeFixture.cleanup();
	}
});

test("PA-15/16: two-column budget unfreeze and ceiling SQLite tampers fail coherence and exportNdjson while logged unfreeze passes", async () => {
	const fixture = await createIntentFixture({ ceiling: 200 });
	try {
		const res = await fixture.broker.dispatch({
			...fixture.createRequest({
				operationId: "op-two-col-tamper",
				maximumCost: 80,
			}),
			adapter: fixture.destination.createAdapter({
				faultMode: "invalid_usage_direct",
			}),
		});
		expect(res.status).toBe("unknown_hold");
		expect(res.reason).toBe("invalid_usage");
		expect(await fixture.budgetSnapshot()).toMatchObject({
			ceiling: 200,
			frozen: true,
			invalidReports: 1,
		});
		fixture.store.close();

		const dbPath = join(fixture.dir, INTENT_DB_FILENAME);

		// Two-column tamper: set frozen=0 AND unfrozen_reports=invalid_reports without append-only budget_configured event.
		{
			const rawDb = new Database(dbPath);
			rawDb.run(
				"UPDATE budget_accounts SET frozen = 0, unfrozen_reports = invalid_reports",
			);
			rawDb.close();
			const check = reopenIntentFixture(fixture.dir, {
				tracing: { enabled: false },
			});
			try {
				await expect(check.store.verifyCoherence()).rejects.toThrow(
					IntentStoreError,
				);
				await expect(check.store.exportNdjson()).rejects.toThrow(
					IntentStoreError,
				);
			} finally {
				check.cleanup();
			}
			const restoreDb = new Database(dbPath);
			restoreDb.run(
				"UPDATE budget_accounts SET frozen = 1, unfrozen_reports = 0",
			);
			restoreDb.close();
		}

		// Ceiling tamper: inflate ceiling in SQLite without an append-only budget_configured event.
		{
			const rawDb = new Database(dbPath);
			rawDb.run("UPDATE budget_accounts SET ceiling = 99999");
			rawDb.close();
			const check = reopenIntentFixture(fixture.dir, {
				tracing: { enabled: false },
			});
			try {
				await expect(check.store.verifyCoherence()).rejects.toThrow(
					IntentStoreError,
				);
				await expect(check.store.exportNdjson()).rejects.toThrow(
					IntentStoreError,
				);
			} finally {
				check.cleanup();
			}
			const restoreDb = new Database(dbPath);
			restoreDb.run("UPDATE budget_accounts SET ceiling = 200");
			restoreDb.close();
		}

		// Legitimate configureBudget({ unfreeze: true }) appends budget_configured and passes coherence + exportNdjson.
		const legit = reopenIntentFixture(fixture.dir, {
			tracing: { enabled: false },
		});
		try {
			const updated = await legit.configureBudget(250, { unfreeze: true });
			expect(updated).toMatchObject({
				ceiling: 250,
				frozen: false,
				invalidReports: 1,
			});
			await legit.store.verifyCoherence();
			const exported = await legit.store.exportNdjson();
			const summary = replayIntentLog(exported);
			expect(summary.totalRecords).toBeGreaterThanOrEqual(4);
		} finally {
			legit.cleanup();
		}
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: store-boundary settlement resolution/not_committed invariants and nullish runtime scope guards fail closed", async () => {
	// Part 1: Nullish / non-object runtime scopes fail closed cleanly without raw TypeError.
	for (const badScope of [null, undefined, "scope", 42, []]) {
		expect(validateScope(badScope as unknown as OperationScope)).toBe(false);
		expect(
			operationScopeFromExecution(
				badScope as unknown as Parameters<
					typeof operationScopeFromExecution
				>[0],
			),
		).toBeNull();
	}

	const fixture = await createIntentFixture({ ceiling: 200 });
	try {
		const req = fixture.createRequest({ operationId: "op-null-scope" });
		const badDispatch = await fixture.broker.dispatch({
			...req,
			scope: null as unknown as OperationScope,
			adapter: fixture.destination.createAdapter(),
		});
		expect(badDispatch.status).toBe("denied");
		expect(badDispatch.reason).toBe("invalid_input");
		expect(badDispatch.invoked).toBe(false);

		const badReconcile = await fixture.broker.reconcile({
			scope: null as unknown as OperationScope,
			operationId: "op-null-scope",
			workerId: "w-1",
		});
		expect(badReconcile.status).toBe("not_found");
		expect(badReconcile.reason).toBe("invalid_input");

		expect(
			await fixture.store.get(
				null as unknown as OperationScope,
				"op-null-scope",
			),
		).toBeNull();

		await expect(
			fixture.store.admitIntent({
				scope: null as unknown as OperationScope,
				operationId: "op-null-scope",
				attemptId: "att-1",
				workerId: "w-1",
				executionId: "exec-1",
				grantRevision: "g-1",
				mandateRevision: "m-1",
				policyRevision: "p-1",
				agentRevision: "a-1",
				operation: "connector.read",
				destination: "docs/x",
				requestDigest: "digest-1",
				maximumCost: 50,
				expiresAt: Date.now() + 60_000,
			}),
		).rejects.toThrow(IntentStoreError);

		// Part 2: settleOperation() rejects unrecognized resolution strings and
		// rejects not_committed carrying non-zero actualCost or non-null externalReceiptId.
		const opId = "op-store-boundary-settle";
		const admitted = await fixture.store.admitIntent({
			scope: fixture.scope,
			operationId: opId,
			attemptId: "att-boundary",
			workerId: "worker-boundary",
			executionId: fixture.execution.executionId,
			grantRevision: fixture.execution.grantRevision,
			mandateRevision: "mandate-rev-1",
			policyRevision: "policy-rev-1",
			agentRevision: fixture.execution.agentRevision ?? null,
			operation: "connector.read",
			destination: "docs/boundary",
			requestDigest: "digest-boundary",
			maximumCost: 80,
			expiresAt: Date.now() + 60_000,
		});
		expect(admitted.kind).toBe("admitted");
		if (admitted.kind !== "admitted") throw new Error("Expected admission");

		await expect(
			fixture.store.settleOperation({
				scope: fixture.scope,
				operationId: opId,
				attemptId: "att-boundary",
				workerId: "worker-boundary",
				reservationId: admitted.reservationId,
				resolution: "bogus_resolution" as unknown as SettledEvent["resolution"],
				source: "dispatch",
				externalReceiptId: "ext-1",
				proofDigest: "proof-1",
				actualCost: 10,
				reason: null,
			}),
		).rejects.toThrow(IntentStoreError);

		await expect(
			fixture.store.settleOperation({
				scope: fixture.scope,
				operationId: opId,
				attemptId: "att-boundary",
				workerId: "worker-boundary",
				reservationId: admitted.reservationId,
				resolution: "not_committed",
				source: "dispatch",
				externalReceiptId: null,
				proofDigest: "proof-1",
				actualCost: 10,
				reason: null,
			}),
		).rejects.toThrow(IntentStoreError);

		await expect(
			fixture.store.settleOperation({
				scope: fixture.scope,
				operationId: opId,
				attemptId: "att-boundary",
				workerId: "worker-boundary",
				reservationId: admitted.reservationId,
				resolution: "not_committed",
				source: "dispatch",
				externalReceiptId: "ext-unexpected",
				proofDigest: "proof-1",
				actualCost: 0,
				reason: null,
			}),
		).rejects.toThrow(IntentStoreError);

		// Part 3: replayIntentLog() rejects forged settled envelopes with unrecognized
		// resolution or not_committed carrying non-zero cost / non-null externalReceiptId.
		const validNdjson = await fixture.store.exportNdjson();
		const validLines = validNdjson.trim().split("\n");
		const lastEnv = JSON.parse(validLines[validLines.length - 1] ?? "{}") as {
			seq: number;
			recordHash: string;
		};

		const makeSignedSettled = (event: Record<string, unknown>) => {
			const base = {
				version: 1,
				seq: lastEnv.seq + 1,
				prevHash: lastEnv.recordHash,
				recordedAt: Date.now(),
				scopeKey: scopeKeyFor(fixture.scope),
				scope: fixture.scope,
				operationId: opId,
				event,
			};
			const recordHash = createHash("sha256")
				.update(JSON.stringify(base))
				.digest("hex");
			return `${validNdjson}${JSON.stringify({ ...base, recordHash })}\n`;
		};

		for (const badEvent of [
			{
				kind: "settled",
				attemptId: "att-boundary",
				workerId: "w",
				reservationId: admitted.reservationId,
				resolution: "bogus_resolution",
				source: "dispatch",
				externalReceiptId: "ext-1",
				proofDigest: "proof-1",
				actualCost: 0,
				releasedCost: 80,
				reason: null,
			},
			{
				kind: "settled",
				attemptId: "att-boundary",
				workerId: "w",
				reservationId: admitted.reservationId,
				resolution: "not_committed",
				source: "lookup",
				externalReceiptId: null,
				proofDigest: "proof-1",
				actualCost: 15,
				releasedCost: 65,
				reason: null,
			},
			{
				kind: "settled",
				attemptId: "att-boundary",
				workerId: "w",
				reservationId: admitted.reservationId,
				resolution: "not_committed",
				source: "lookup",
				externalReceiptId: "ext-should-be-null",
				proofDigest: "proof-1",
				actualCost: 0,
				releasedCost: 80,
				reason: null,
			},
		]) {
			let caught: unknown = null;
			try {
				replayIntentLog(makeSignedSettled(badEvent));
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(IntentStoreError);
			expect((caught as IntentStoreError).code).toBe("corrupted_log");
		}

		await fixture.store.verifyCoherence();
	} finally {
		fixture.cleanup();
	}
});
