import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	corruptIntentLogForTest,
	createFileIntentStore,
	createIntentBroker,
	INTENT_LOG_FILENAME,
	IntentStoreError,
	operationScopeFromExecution,
	replayIntentLog,
	scopeKeyFor,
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

test("PA-15/16: recheck authority and budget before dispatch and enforce scope isolation", async () => {
	const fixture = createIntentFixture({ ceiling: 120, defaultActualCost: 35 });
	try {
		const req = fixture.createRequest({
			operationId: "op-auth-budget",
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
		expect(fixture.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 0,
			available: 120,
		});

		// Restore authority, then test scope/execution mismatch (cross-agent / cross-source).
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

		// Budget ceiling exceeded prevents invocation and writes no intent.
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
		expect(fixture.destination.snapshot().invocationAttempts).toBe(0);

		// Authorized dispatch within ceiling commits once and settles actual cost.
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
		expect(fixture.budget.snapshot()).toMatchObject({
			spent: 35,
			held: 0,
			released: 65,
			available: 85,
		});

		const changedRevision = await fixture.broker.dispatch({
			...req,
			execution: { ...req.execution, grantRevision: "grant-rev-2" },
			adapter: fixture.destination.createAdapter(),
		});
		expect(changedRevision.invoked).toBe(false);
		expect(changedRevision.status).toBe("conflict");
		// A new actor or goal cannot mint a second operation under the same owner.
		for (const change of [
			{ agentId: "agent-synthetic-2" },
			{ goalId: "goal-2" },
			{ sourceId: "source-2" },
		]) {
			const scope = { ...fixture.scope, ...change };
			const changed = fixture.createRequest({
				scope,
				operationId: req.operationId,
				maximumCost: 50,
			});
			const result = await fixture.broker.dispatch({
				...changed,
				adapter: fixture.destination.createAdapter({ actualCost: 20 }),
			});
			expect(result.status).toBe("conflict");
			expect(result.invoked).toBe(false);
			expect(result.state).toBeNull();
			expect(await fixture.broker.inspect(scope, req.operationId)).toBeNull();
			expect(fixture.destination.submissionCount(scope, req.operationId)).toBe(
				0,
			);
		}
		// A different workspace has an independent operation namespace.
		const otherScope = {
			...fixture.scope,
			workspaceId: "workspace-synthetic-2",
		};
		const otherReq = fixture.createRequest({
			scope: otherScope,
			operationId: req.operationId,
			maximumCost: 50,
		});
		const isolated = await fixture.broker.dispatch({
			...otherReq,
			adapter: fixture.destination.createAdapter({ actualCost: 20 }),
		});
		expect(isolated.status).toBe("completed");
		expect(isolated.scopeKey).not.toBe(completed.scopeKey);
		expect(
			fixture.destination.submissionCount(otherScope, req.operationId),
		).toBe(1);

		// Payload mismatch on an already-recorded operationId is rejected as conflict.
		const conflicting = await fixture.broker.dispatch({
			...req,
			destination: "documents/other-destination",
			adapter: fixture.destination.createAdapter(),
		});
		expect(conflicting.status).toBe("conflict");
		expect(conflicting.invoked).toBe(false);
		expect(
			fixture.destination.submissionCount(fixture.scope, req.operationId),
		).toBe(1);

		// Replay from raw append-only NDJSON log matches broker state deterministically.
		const rawLog = readFileSync(join(fixture.dir, INTENT_LOG_FILENAME), "utf8");
		const replayed = replayIntentLog(rawLog);
		expect(replayed.totalRecords).toBe(4);
		expect(replayed.settled).toHaveLength(2);
		expect(replayed.pendingReconciliation).toHaveLength(0);
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: process loss before commit reconciles to zero submissions on reopen with tracing disabled", async () => {
	const fixture = createIntentFixture({ ceiling: 200, defaultActualCost: 45 });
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

		// Reopen fresh with tracing explicitly disabled.
		const reopened = reopenIntentFixture(fixture.dir, {
			lookupMode: "authoritative",
			tracing: {
				enabled: false,
				emit() {
					throw new Error("Tracing must remain disabled");
				},
			},
		});
		const beforeReconcile = await reopened.broker.inspect(
			reopened.scope,
			operationId,
		);
		expect(beforeReconcile?.status).toBe("intent_recorded");
		expect(beforeReconcile?.requiresReconciliation).toBe(true);
		expect(beforeReconcile?.holdRetained).toBe(true);
		expect(reopened.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 100,
			available: 100,
		});
		expect(
			reopened.destination.submissionCount(reopened.scope, operationId),
		).toBe(0);

		// Blind retry must be blocked before authoritative lookup settles the intent.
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
		expect(
			reopened.destination.submissionCount(reopened.scope, operationId),
		).toBe(0);
		expect(reopened.destination.totalSubmissions()).toBe(0);
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: process loss after commit reconciles to single submission and single charge with tracing disabled", async () => {
	const fixture = createIntentFixture({ ceiling: 200, defaultActualCost: 42 });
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

		// Reopen with tracing disabled: destination has 1 commit, intent still pending.
		const reopened = reopenIntentFixture(fixture.dir, {
			lookupMode: "authoritative",
			tracing: { enabled: false },
		});
		expect(
			reopened.destination.submissionCount(reopened.scope, operationId),
		).toBe(1);
		const pending = await reopened.broker.inspect(reopened.scope, operationId);
		expect(pending?.status).toBe("intent_recorded");
		expect(pending?.holdRetained).toBe(true);
		expect(reopened.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 100,
			available: 100,
		});

		// Blind retry must NOT produce a second submission.
		const blocked = await reopened.broker.dispatch({
			...reopened.createRequest({ operationId, workerId: "worker-retry" }),
			adapter: reopened.destination.createAdapter({ actualCost: 42 }),
		});
		expect(blocked.status).toBe("duplicate_blocked");
		expect(blocked.invoked).toBe(false);
		expect(
			reopened.destination.submissionCount(reopened.scope, operationId),
		).toBe(1);

		// Authoritative lookup reconciles once without resubmitting.
		const reconciled = await reopened.broker.reconcile({
			scope: reopened.scope,
			operationId,
			workerId: "reconciler-2",
		});
		expect(reconciled.status).toBe("settled_completed");
		expect(reconciled.holdRetained).toBe(false);
		expect(reconciled.actualCost).toBe(42);
		expect(reconciled.externalReceiptId).toBeTruthy();
		expect(
			reopened.destination.submissionCount(reopened.scope, operationId),
		).toBe(1);
		expect(reopened.budget.snapshot()).toMatchObject({
			spent: 42,
			held: 0,
			released: 58,
			available: 158,
		});

		// Reopening again after settlement stays idempotent with zero additional submissions or charges.
		const afterRestart = reopenIntentFixture(fixture.dir, {
			tracing: { enabled: false },
		});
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
			...afterRestart.createRequest({ operationId, workerId: "worker-late" }),
			adapter: afterRestart.destination.createAdapter(),
		});
		expect(replayDispatch.status).toBe("already_settled");
		expect(replayDispatch.invoked).toBe(false);
		expect(afterRestart.destination.totalSubmissions()).toBe(1);
		expect(afterRestart.budget.snapshot().spent).toBe(42);
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: fake acceptance and process loss after fake acceptance never produce false success", async () => {
	const fixture = createIntentFixture({ ceiling: 300, defaultActualCost: 30 });
	try {
		// Case 1: Direct fake acceptance (accepted_unverified without authoritative commit proof).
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
		expect(fixture.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 80,
			available: 220,
		});

		// Authoritative lookup confirms absence (not committed) with zero false success.
		const directReconciled = await fixture.broker.reconcile({
			scope: fixture.scope,
			operationId: directOp,
			workerId: "reconciler-direct",
		});
		expect(directReconciled.status).toBe("settled_not_committed");
		expect(directReconciled.actualCost).toBe(0);
		expect(fixture.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 0,
			released: 80,
			available: 300,
		});

		// Case 2: Process loss right after fake acceptance.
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

		// Reopen with missing proof first: unknown hold MUST be preserved, no false success.
		const missingProofFixture = reopenIntentFixture(fixture.dir, {
			lookupMode: "missing_proof",
			tracing: { enabled: false },
		});
		const missingReconcile = await missingProofFixture.broker.reconcile({
			scope: missingProofFixture.scope,
			operationId: crashOp,
			workerId: "reconciler-missing",
		});
		expect(missingReconcile.status).toBe("unknown_hold");
		expect(missingReconcile.reason).toBe("missing_proof");
		expect(missingReconcile.holdRetained).toBe(true);
		expect(missingProofFixture.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 90,
			available: 210,
		});

		// Reopen again with authoritative lookup: settles honestly as not_committed, 0 submissions.
		const authoritativeFixture = reopenIntentFixture(fixture.dir, {
			lookupMode: "authoritative",
			tracing: { enabled: false },
		});
		const finalReconcile = await authoritativeFixture.broker.reconcile({
			scope: authoritativeFixture.scope,
			operationId: crashOp,
			workerId: "reconciler-authoritative",
		});
		expect(finalReconcile.status).toBe("settled_not_committed");
		expect(finalReconcile.actualCost).toBe(0);
		expect(authoritativeFixture.destination.totalSubmissions()).toBe(0);
		expect(authoritativeFixture.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 0,
			available: 300,
		});

		// Case 3: Direct forged proof is rejected and placed on unknown hold.
		const forgedOp = "op-forged-proof";
		const forgedResult = await authoritativeFixture.broker.dispatch({
			...authoritativeFixture.createRequest({
				operationId: forgedOp,
				maximumCost: 60,
			}),
			adapter: authoritativeFixture.destination.createAdapter({
				faultMode: "forged_proof_direct",
				actualCost: 25,
			}),
		});
		expect(forgedResult.status).toBe("unknown_hold");
		expect(forgedResult.reason).toBe("invalid_proof");
		expect(forgedResult.holdRetained).toBe(true);
		expect(authoritativeFixture.budget.snapshot().held).toBe(60);
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: process loss before result persistence reconciles idempotently without double charge or stale lock stall", async () => {
	const fixture = createIntentFixture({ ceiling: 200, defaultActualCost: 55 });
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

		// Reopen fresh with tracing disabled: stale lock must be reclaimed, intent is open,
		// budget was already settled once, and authoritative lookup must finalize without double charge.
		const reopened = reopenIntentFixture(fixture.dir, {
			lookupMode: "authoritative",
			tracing: { enabled: false },
		});
		const pending = await reopened.broker.inspect(reopened.scope, operationId);
		expect(pending?.status).toBe("intent_recorded");
		expect(
			reopened.destination.submissionCount(reopened.scope, operationId),
		).toBe(1);

		// Blind retry must be blocked.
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
		expect(reopened.budget.snapshot()).toMatchObject({
			spent: 55,
			held: 0,
			released: 45,
			available: 145,
		});
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: missing proof, lookup outage, and forged lookup proof preserve unknown holds across restarts", async () => {
	const fixture = createIntentFixture({ ceiling: 200, defaultActualCost: 40 });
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

		// Cycle through missing_proof, unknown, forged_proof, and lookup error across separate reopens.
		for (const [mode, expectedReason] of [
			["missing_proof", "missing_proof"],
			["unknown", "lookup_unknown"],
			["forged_proof", "missing_proof"],
			["error", "lookup_error"],
		] as const) {
			const reopened = reopenIntentFixture(fixture.dir, {
				lookupMode: mode,
				tracing: { enabled: false },
			});
			const res = await reopened.broker.reconcile({
				scope: reopened.scope,
				operationId,
				workerId: `reconciler-${mode}`,
			});
			expect(res.status).toBe("unknown_hold");
			expect(res.reason).toBe(expectedReason);
			expect(res.holdRetained).toBe(true);
			expect(res.externalReceiptId).toBeNull();
			expect(reopened.budget.snapshot()).toMatchObject({
				spent: 0,
				held: 100,
				available: 100,
			});

			// Blind retry stays blocked throughout unknown hold.
			const blocked = await reopened.broker.dispatch({
				...reopened.createRequest({ operationId, workerId: "worker-blind" }),
				adapter: reopened.destination.createAdapter(),
			});
			expect(blocked.status).toBe("duplicate_blocked");
			expect(blocked.invoked).toBe(false);
		}

		// Verify hold and lookup attempt count survived restart cleanly.
		const finalReopen = reopenIntentFixture(fixture.dir, {
			lookupMode: "authoritative",
			tracing: { enabled: false },
		});
		const persistedHold = await finalReopen.broker.inspect(
			finalReopen.scope,
			operationId,
		);
		expect(persistedHold?.status).toBe("unknown_hold");
		expect(persistedHold?.holdRetained).toBe(true);
		expect(persistedHold?.lookupAttempts).toBe(4);

		// Once authoritative proof arrives, reconcile settles once with single submission.
		const settled = await finalReopen.broker.reconcile({
			scope: finalReopen.scope,
			operationId,
			workerId: "reconciler-final",
		});
		expect(settled.status).toBe("settled_completed");
		expect(settled.actualCost).toBe(40);
		expect(finalReopen.destination.totalSubmissions()).toBe(1);
		expect(finalReopen.budget.snapshot()).toMatchObject({
			spent: 40,
			held: 0,
			released: 60,
			available: 160,
		});
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: revocation before invoke prevents submission; revocation during dispatch holds until authoritative reconciliation", async () => {
	// Part 1: Revoked after intent claim, strictly before adapter invocation.
	const preInvokeFixture = createIntentFixture({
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
		expect(preInvokeFixture.budget.snapshot()).toMatchObject({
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
	} finally {
		preInvokeFixture.cleanup();
	}

	// Part 2: Revoked DURING adapter dispatch -> unknown hold, no false success,
	// authoritative lookup settles accounting even while execution remains revoked.
	const duringFixture = createIntentFixture({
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
		expect(duringFixture.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 80,
			available: 120,
		});

		// Any new dispatch under the revoked authority is denied with 0 invocations.
		const newOp = await duringFixture.broker.dispatch({
			...duringFixture.createRequest({ operationId: "op-after-revoke" }),
			adapter: duringFixture.destination.createAdapter(),
		});
		expect(newOp.status).toBe("denied");
		expect(newOp.invoked).toBe(false);

		// Reconciliation settles the already-dispatched charge accurately without new submission.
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
		expect(duringFixture.budget.snapshot()).toMatchObject({
			spent: 30,
			held: 0,
			released: 50,
			available: 170,
		});
	} finally {
		duringFixture.cleanup();
	}
});

test("PA-15/16: duplicate workers in-process and across OS processes produce strictly one submission and one charge", async () => {
	// Part 1: Concurrent in-process duplicate workers.
	const inProcFixture = createIntentFixture({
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
						delayMs: 30,
					}),
				}),
			),
		);
		const completed = results.filter((r) => r.status === "completed");
		const blocked = results.filter(
			(r) => r.status === "duplicate_blocked" || r.status === "already_settled",
		);
		expect(completed).toHaveLength(1);
		expect(blocked).toHaveLength(4);
		expect(results.filter((r) => r.invoked)).toHaveLength(1);
		expect(
			inProcFixture.destination.submissionCount(
				inProcFixture.scope,
				operationId,
			),
		).toBe(1);
		expect(inProcFixture.budget.snapshot()).toMatchObject({
			spent: 45,
			held: 0,
			released: 55,
			available: 455,
		});
	} finally {
		inProcFixture.cleanup();
	}

	// Part 2: Concurrent duplicate workers across separate OS processes.
	const multiProcFixture = createIntentFixture({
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
					delayMs: 40,
				}),
			),
		);
		for (const run of runs) {
			expect(run.exitCode).toBe(0);
		}
		const statuses = runs.map((run) => run.parsed.result.status);
		expect(statuses.filter((status) => status === "completed")).toHaveLength(1);
		expect(
			statuses.filter(
				(status) =>
					status === "duplicate_blocked" || status === "already_settled",
			),
		).toHaveLength(2);
		expect(
			multiProcFixture.destination.submissionCount(
				multiProcFixture.scope,
				operationId,
			),
		).toBe(1);
		expect(multiProcFixture.destination.totalSubmissions()).toBe(1);
		expect(multiProcFixture.budget.snapshot()).toMatchObject({
			spent: 60,
			held: 0,
			released: 40,
			available: 440,
		});
	} finally {
		multiProcFixture.cleanup();
	}
});

test("PA-15/16: invalid usage freezes accounting, retains maximum hold, and blocks further spending", async () => {
	// Direct invalid usage (> maximumCost).
	const directFixture = createIntentFixture({ ceiling: 300 });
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
		expect(directFixture.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 80,
			frozen: true,
			invalidReports: 1,
		});

		// Subsequent operation is denied while budget is frozen, with 0 invocations.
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
	} finally {
		directFixture.cleanup();
	}

	// Lookup invalid usage (negative cost).
	const lookupFixture = createIntentFixture({ ceiling: 300 });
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
		const res = await badLookup.broker.reconcile({
			scope: badLookup.scope,
			operationId: opId,
			workerId: "reconciler-bad-usage",
		});
		expect(res.status).toBe("unknown_hold");
		expect(res.reason).toBe("invalid_usage");
		expect(res.holdRetained).toBe(true);
		expect(badLookup.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 90,
			frozen: true,
			invalidReports: 1,
		});
	} finally {
		lookupFixture.cleanup();
	}
});

test("PA-15/16: storage failure before intent prevents invocation and releases budget; storage failure before result prevents false success", async () => {
	// Case 1: Injected write failure before intent commit -> 0 invocations, budget released.
	const failIntentFixture = createIntentFixture({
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
		expect(failIntentFixture.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 0,
			released: 100,
			available: 200,
		});
	} finally {
		failIntentFixture.cleanup();
	}

	// Case 2: Corrupted/truncated durable log on disk prevents invocation (fail closed).
	const corruptedFixture = createIntentFixture({ ceiling: 200 });
	try {
		corruptIntentLogForTest(corruptedFixture.dir, '{"version":1,"seq":1');
		const res = await corruptedFixture.broker.dispatch({
			...corruptedFixture.createRequest({
				operationId: "op-corrupted-log",
				maximumCost: 50,
			}),
			adapter: corruptedFixture.destination.createAdapter(),
		});
		expect(res.status).toBe("storage_failed");
		expect(res.reason).toBe("corrupted_log");
		expect(res.invoked).toBe(false);
		expect(corruptedFixture.destination.snapshot().invocationAttempts).toBe(0);
		expect(corruptedFixture.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 0,
			available: 200,
		});
	} finally {
		corruptedFixture.cleanup();
	}

	// Case 3: Real filesystem blocker preventing store initialization -> 0 invocations.
	const tempRoot = mkdtempSync(join(tmpdir(), "mirla-intent-blocked-"));
	try {
		const blockerFile = join(tempRoot, "not-a-directory");
		writeFileSync(blockerFile, "occupied", "utf8");
		const baseFixture = createIntentFixture({ ceiling: 200 });
		try {
			const blockedStore = createFileIntentStore({
				dir: join(blockerFile, "nested"),
			});
			const blockedBroker = createIntentBroker({
				store: blockedStore,
				identity: baseFixture.authority,
				budget: baseFixture.budget,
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
			expect(baseFixture.budget.snapshot().held).toBe(0);
		} finally {
			baseFixture.cleanup();
		}
	} finally {
		rmSync(tempRoot, { recursive: true, force: true });
	}

	// Case 4: Storage failure before result persistence -> no false success, reconciles cleanly on reopen.
	const failResultFixture = createIntentFixture({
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

		// Reopen with working storage and tracing disabled: reconciles once, single commit, single charge.
		const recovered = reopenIntentFixture(failResultFixture.dir, {
			lookupMode: "authoritative",
			tracing: { enabled: false },
		});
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
		expect(recovered.budget.snapshot()).toMatchObject({
			spent: 33,
			held: 0,
			released: 67,
			available: 167,
		});
	} finally {
		failResultFixture.cleanup();
	}
});

test("PA-15/16: replay detects hash tampering and persisted records exclude synthetic secrets", async () => {
	const fixture = createIntentFixture({ ceiling: 200, defaultActualCost: 25 });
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

		const rawLog = readFileSync(join(fixture.dir, INTENT_LOG_FILENAME), "utf8");
		expect(rawLog).not.toContain(secretCanary);
		expect(JSON.stringify(res)).not.toContain(secretCanary);

		// Verify replayPending returns empty once settled, and tampered log fails closed.
		expect(
			await fixture.broker.reconcilePending({
				scope: fixture.scope,
				workerId: "reconciler-none",
			}),
		).toEqual([]);

		const tampered = rawLog.replace('"actualCost":25', '"actualCost":1');
		expect(() => replayIntentLog(tampered)).toThrow(IntentStoreError);
		try {
			replayIntentLog(tampered);
		} catch (error) {
			expect(error).toBeInstanceOf(IntentStoreError);
			expect((error as IntentStoreError).code).toBe("corrupted_log");
		}
		expect(scopeKeyFor(fixture.scope)).toHaveLength(64);
	} finally {
		fixture.cleanup();
	}
});

test("PA-15/16: cancellation, cross-scope reconciliation isolation, confirmed failure accounting, and scope derivation", async () => {
	const fixture = createIntentFixture({ ceiling: 300, defaultActualCost: 18 });
	try {
		// Derive scope safely from execution; missing sourceId yields null.
		expect(operationScopeFromExecution(fixture.execution)).toEqual(
			fixture.scope,
		);
		expect(
			operationScopeFromExecution({ ...fixture.execution, sourceId: null }),
		).toBeNull();

		// Pre-aborted signal denies before dispatch with zero invocations.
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

		// Cancellation during dispatch holds as uncertain and prevents false success.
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
		expect(fixture.budget.snapshot()).toMatchObject({
			spent: 0,
			held: 70,
			available: 230,
		});

		// A different scope cannot inspect or reconcile the pending operation.
		const foreignScope = { ...fixture.scope, workspaceId: "workspace-foreign" };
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

		// Reopen with confirmed_failed lookup: settles partial measured cost without false success.
		const reopenedFailed = reopenIntentFixture(fixture.dir, {
			lookupMode: "confirmed_failed",
			tracing: { enabled: false },
		});
		const settledPending = await reopenedFailed.broker.reconcilePending({
			scope: fixture.scope,
			workerId: "reconciler-owner",
		});
		expect(settledPending).toHaveLength(1);
		expect(settledPending[0]?.status).toBe("settled_failed");
		expect(settledPending[0]?.actualCost).toBe(18);
		expect(settledPending[0]?.reason).toBe("destination_confirmed_failure");
		expect(reopenedFailed.budget.snapshot()).toMatchObject({
			spent: 18,
			held: 0,
			released: 52,
			available: 282,
		});
	} finally {
		fixture.cleanup();
	}
});
