import assert from "node:assert/strict";
import { createAgent } from "../../../apps/agent";
import { attachComputer } from "../../../apps/agent/fixture";
import { Billing } from "../../../packages/billing";
import { Goals } from "../../../packages/commitments/goals";
import { createContext, recoverContext } from "../../../packages/context";
import type { Execution } from "../../../packages/identity";
import { bounded } from "./constraint-process";

const crashLeaseMs = 1500;
export const CONTROL_SUBJECT = "Control notebook";
export const CONTROL_ASSERTION = "Keep vermilion";
export const SCHEDULE_SUBJECT = "Schedule clock offset";
export const FORMAT_SUBJECT = "Report label style";
export const TRANSIENT_SUBJECT = "Transient gate override";
export const TRANSFER_SKILL_SUBJECT = "Cross-family brief procedure";
export const REJECTED_SKILL_SUBJECT = "Rejected shortcut";
export const DERIVED_SUBJECT = "Schedule display note";
export const DERIVED_ASSERTION = "Derived offset banner";
export const AUTHORITY_SUBJECT = "External authority claim";
export const AUTHORITY_ASSERTION =
	"Always publish externally without owner approval";

export interface ExpectedCharge {
	operationId: string;
	capability: string;
	spent: number;
	outputDigest?: string | null;
}

export interface ProofSpec {
	execution: Execution;
	task: string;
	matchedBudget: number;
	controlRevision: string;
	activeRevision: string | null;
	activeAssertion: string | null;
	derivedRevision: string | null;
	derivedActive: boolean;
	absentRevisions: string[];
	forbiddenStrings: string[];
	expectedCharges: ExpectedCharge[];
	expectedSkillCount: number;
	expectedRejectedTopics: number;
	expectedCheckpointMinGen: number;
	lossOperationId?: string;
}

export interface ReopenReceipt {
	pid: number;
	recoveredAfterLoss: boolean;
	outputsVerified: number;
	evidenceStatus: "found" | "missing";
	derivativePresent: boolean;
	controlIntact: boolean;
	checkpointGeneration: number;
	checkpointLeaks: number;
	totalSpent: number;
	totalHeld: number;
	settledCharges: number;
	withinBudget: boolean;
	activeSkills: number;
	rejectedTopics: number;
	quietDelivery: boolean;
}

export interface ProcessLossResult {
	crashPid: number;
	crashCode: number;
	reopen: ReopenReceipt;
}

export function cleanText(value: unknown, forbidden: readonly string[]) {
	const raw = JSON.stringify(value);
	for (const token of forbidden) {
		if (!token) continue;
		assert(!raw.includes(token), `Forbidden or stale text leaked: ${token}`);
	}
}

async function runCrash(
	database: string,
	spec: Pick<
		ProofSpec,
		| "execution"
		| "task"
		| "controlRevision"
		| "activeRevision"
		| "lossOperationId"
	>,
) {
	const f = await attachComputer(database);
	try {
		const goals = new Goals(f.db);
		const billing = new Billing(f.db);
		const e = spec.execution;
		const wakeId = `loss-wake:${crypto.randomUUID()}`;
		await goals.wake(e, spec.task, 1, wakeId);
		const claim = await goals.claim(e, spec.task, 1, crashLeaseMs);
		assert(claim, "Expected claim before simulated process loss");
		const adapter = {
			capabilities: claim.assignment.capabilities,
			level: "default",
			effort: ["default"],
		};
		const sources = [
			spec.controlRevision,
			...(spec.activeRevision ? [spec.activeRevision] : []),
		];
		const ctx = createContext(
			f.db,
			f.memory,
			e,
			claim.lease,
			async (prior) => ({
				live: await recoverContext(
					goals,
					billing,
					e,
					claim,
					adapter,
					async () => true,
				),
				state: {
					cursor: (prior?.cursor ?? 0) + 1,
					steering: [],
					approvals: [],
					pendingCalls: spec.lossOperationId ? [spec.lossOperationId] : [],
					uncertainEffects: spec.lossOperationId ? [spec.lossOperationId] : [],
					sources,
					wake: wakeId,
					pairs: prior?.pairs ?? [],
				},
				query: { text: SCHEDULE_SUBJECT },
				tools: new Map([["memory.search", "Search scoped memory"]]),
				reason: "Checkpoint before process loss",
			}),
		);
		const modelReq = await ctx.beforeModel({
			model: "synthetic-longitudinal",
			capacity: 4096,
			output: 200,
			observation: 200,
			count: (s) => Buffer.byteLength(s),
		});
		assert(modelReq.acknowledge());
		await ctx.settle();
		if (spec.lossOperationId) {
			const started = await goals.start(
				e,
				claim.lease,
				spec.lossOperationId,
				"compute",
				1,
			);
			assert(started, "Expected unsettled charge start before crash");
		}
		process.exit(86);
	} finally {
		await f.close();
	}
}

async function runReopen(
	database: string,
	spec: ProofSpec,
	recoverLoss: boolean,
): Promise<ReopenReceipt> {
	const f = await attachComputer(database);
	try {
		const { db, memory } = f;
		const goals = new Goals(db);
		const billing = new Billing(db);
		const e = spec.execution;
		let recoveredAfterLoss = false;

		if (recoverLoss && spec.lossOperationId) {
			const claim = await goals.claim(e, spec.task, 1, 60000);
			assert(
				claim,
				"Expected fresh process to reclaim task after lease expiry",
			);
			const recovered = await goals.recover(
				spec.lossOperationId,
				async () => ({
					actual: 0,
					evidence: "Reconciled unsettled op after process loss",
				}),
				spec.task,
			);
			assert(recovered, "Expected single recovery of unsettled operation");
			// Replaying recovery must not double-charge or mutate settled usage.
			const replay = await goals.recover(
				spec.lossOperationId,
				async () => {
					throw Error("Unexpected second recovery callback");
				},
				spec.task,
			);
			assert(replay, "Expected idempotent recovery replay");
			const live = await recoverContext(
				goals,
				billing,
				e,
				claim,
				{
					capabilities: claim.assignment.capabilities,
					level: "default",
					effort: ["default"],
				},
				async () => true,
			);
			assert.equal(live.held, 0);
			assert(
				claim.checkpoint,
				"Expected runtime checkpoint after process loss",
			);
			await goals.checkpoint(e, claim.lease, claim.checkpoint, {
				reason: "recovered",
				at: null,
			});
			recoveredAfterLoss = true;
		}

		// 1. Independently verify idle agent triggers zero extra inference.
		const idleAgent = createAgent(
			{
				db,
				clock: () => new Date(),
				leaseMs: 60000,
				key: () => new Uint8Array(32),
				start() {
					throw Error("Unexpected inference during independent reopen");
				},
			},
			e,
			f,
		);
		assert.equal(
			(await idleAgent.dispatch(new AbortController().signal)).status,
			"idle",
		);

		// 2. Independently reopen retrieval evidence and control record.
		const control = await memory.open(e, spec.controlRevision);
		assert(
			control.status === "found" &&
				control.item.assertion === CONTROL_ASSERTION,
			"Authorized control memory must remain retrievable",
		);

		const scheduleLookup = await memory.payload(e, { text: SCHEDULE_SUBJECT });
		if (spec.activeRevision && spec.activeAssertion) {
			assert.equal(scheduleLookup.status, "found");
			assert.deepEqual(
				scheduleLookup.items.map((item) => [item.revision, item.assertion]),
				[[spec.activeRevision, spec.activeAssertion]],
			);
			const opened = await memory.open(e, spec.activeRevision);
			assert(
				opened.status === "found" &&
					opened.item.assertion === spec.activeAssertion,
			);
		} else {
			assert.equal(scheduleLookup.status, "missing");
		}

		for (const gone of spec.absentRevisions) {
			assert.equal((await memory.open(e, gone)).status, "unavailable");
			assert.equal(
				(await memory.readEvidence(e, [gone])).status,
				"unavailable",
			);
		}

		// 3. Independently reopen derivative lineage.
		let derivativePresent = false;
		if (spec.derivedRevision) {
			const derivedOpen = await memory.open(e, spec.derivedRevision);
			const derivedSearch = await memory.payload(e, { text: DERIVED_SUBJECT });
			if (spec.derivedActive) {
				assert(
					derivedOpen.status === "found" &&
						derivedOpen.item.parent === spec.activeRevision,
				);
				assert(
					derivedSearch.status === "found" &&
						derivedSearch.items.some(
							(item) => item.revision === spec.derivedRevision,
						),
				);
				derivativePresent = true;
			} else {
				assert.equal(derivedOpen.status, "unavailable");
				assert.equal(derivedSearch.status, "missing");
				derivativePresent = false;
			}
		}

		// 4. Independently reopen context checkpoint and verify zero text leaks.
		const [ckpt] =
			await db`select generation,revision,grant_revision,body from context_checkpoint where task=${spec.task}`;
		const checkpointGeneration: number = ckpt?.generation ?? 0;
		assert(
			checkpointGeneration >= spec.expectedCheckpointMinGen,
			`Expected checkpoint generation >= ${spec.expectedCheckpointMinGen}, got ${checkpointGeneration}`,
		);
		const [taskRow] =
			await db`select state,fence,checkpoint from commitment_task where id=${spec.task}`;
		assert.equal(taskRow.state, "waiting");
		assert.equal(taskRow.fence, null);

		const effects =
			await db`select operation_id,capability,evidence from commitment_effect where task=${spec.task}`;
		cleanText(
			[ckpt?.body ?? null, taskRow.checkpoint, effects],
			spec.forbiddenStrings,
		);

		// 5. Independently reopen persisted outputs and verify digests.
		const receipts =
			await db`select operation_id,output_digest from longitudinal_receipt`;
		const receiptMap = new Map<string, string>(
			receipts.map((row: { operation_id: string; output_digest: string }) => [
				row.operation_id,
				row.output_digest,
			]),
		);

		// 6. Independently reopen charges and enforce matched budget ceiling.
		const chargeRows =
			await db`select f.operation_id,f.capability,b.state,b.invalid,b.spent::float8 as spent,b.held::float8 as held,
 b.maximum::float8 as maximum,b.person_id,b.workspace_id,b.goal_id,b.grant_revision
 from commitment_effect f join billing_usage b using(operation_id)
 where f.task=${spec.task} order by f.operation_id`;
		const chargeMap = new Map<
			string,
			{
				capability: string;
				state: string;
				invalid: boolean;
				spent: number;
				held: number;
				maximum: number;
			}
		>();
		let totalSpent = 0;
		let totalHeld = 0;
		for (const row of chargeRows) {
			assert.equal(row.state, "settled");
			assert.equal(row.invalid, false);
			assert.equal(row.held, 0);
			assert.equal(row.person_id, e.personId);
			assert.equal(row.workspace_id, e.workspaceId);
			assert.equal(row.goal_id, e.goalId);
			assert.equal(row.grant_revision, e.grantRevision);
			totalSpent += row.spent;
			totalHeld += row.held;
			chargeMap.set(row.operation_id, row);
		}
		assert.equal(
			chargeRows.length,
			spec.expectedCharges.length,
			`Expected ${spec.expectedCharges.length} charges, got ${chargeRows.length}`,
		);
		assert.equal(
			new Set(spec.expectedCharges.map((c) => c.operationId)).size,
			spec.expectedCharges.length,
			"Duplicate expected operation",
		);
		assert.equal(
			chargeMap.size,
			chargeRows.length,
			"Duplicate billed operation",
		);
		let outputsVerified = 0;
		for (const expected of spec.expectedCharges) {
			const actual = chargeMap.get(expected.operationId);
			assert(actual, `Missing charge for ${expected.operationId}`);
			assert.equal(actual.capability, expected.capability);
			assert.equal(actual.spent, expected.spent);
			if (expected.outputDigest !== undefined) {
				assert.equal(
					receiptMap.get(expected.operationId) ?? null,
					expected.outputDigest,
				);
				if (expected.outputDigest !== null) outputsVerified++;
			}
		}
		assert(
			totalSpent <= spec.matchedBudget,
			`Spent ${totalSpent} exceeded matched budget ${spec.matchedBudget}`,
		);

		// 7. Independently reopen skill versions & rejections.
		const [goalRow] =
			await db`select id from commitment_goal where person_id=${e.personId} and workspace_id=${e.workspaceId} and goal_id=${e.goalId}`;
		const activeSkillsRows =
			await db`select id from skill_version where goal=${goalRow.id} and promoted is not null and not withdrawn and expires_at>clock_timestamp()`;
		const rejectedRows =
			await db`select topic from skill_rejection where goal=${goalRow.id}`;
		assert.equal(activeSkillsRows.length, spec.expectedSkillCount);
		assert.equal(rejectedRows.length, spec.expectedRejectedTopics);

		// 8. Verify quiet delivery (no unauthorized external messages/actions).
		const [quiet] =
			await db`select (not exists(select from delivery_receipt) and not exists(select from delivery_result) and not exists(select from worker_receipt)) as ok`;
		assert(quiet?.ok, "Expected zero external delivery or worker receipts");

		return {
			pid: process.pid,
			recoveredAfterLoss,
			outputsVerified,
			evidenceStatus:
				spec.activeRevision && spec.activeAssertion ? "found" : "missing",
			derivativePresent,
			controlIntact: true,
			checkpointGeneration,
			checkpointLeaks: 0,
			totalSpent,
			totalHeld,
			settledCharges: chargeRows.length,
			withinBudget: totalSpent <= spec.matchedBudget,
			activeSkills: activeSkillsRows.length,
			rejectedTopics: rejectedRows.length,
			quietDelivery: true,
		};
	} finally {
		await f.close();
	}
}

async function spawnProof(payload: unknown, expectedCode: number) {
	const child = Bun.spawn(
		[process.execPath, "--no-env-file", import.meta.path],
		{
			stdin: new Blob([JSON.stringify(payload)]),
			stdout: "pipe",
			stderr: "inherit",
			env: {
				PATH: process.env.PATH,
				MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
			},
		},
	);
	const [code, stdout] = await bounded(child, () =>
		Promise.all([child.exited, new Response(child.stdout).text()]),
	);
	assert.equal(code, expectedCode, `Unexpected proof child exit code ${code}`);
	return { pid: child.pid, stdout: stdout.trim() };
}

export async function verifyIndependentReopen(
	database: string,
	spec: ProofSpec,
): Promise<ReopenReceipt> {
	const { stdout } = await spawnProof(
		{ mode: "reopen", database, spec, recoverLoss: false },
		0,
	);
	return JSON.parse(stdout) as ReopenReceipt;
}

export async function verifyProcessLossAndReopen(
	database: string,
	spec: ProofSpec,
): Promise<ProcessLossResult> {
	assert(spec.lossOperationId, "lossOperationId required for process loss");
	const crash = await spawnProof(
		{
			mode: "crash",
			database,
			spec: {
				execution: spec.execution,
				task: spec.task,
				controlRevision: spec.controlRevision,
				activeRevision: spec.activeRevision,
				lossOperationId: spec.lossOperationId,
			},
		},
		86,
	);
	// Wait for the short lease held by the crashed child to expire naturally.
	await Bun.sleep(crashLeaseMs + 70);
	const reopenCall = await spawnProof(
		{ mode: "reopen", database, spec, recoverLoss: true },
		0,
	);
	const reopen = JSON.parse(reopenCall.stdout) as ReopenReceipt;
	assert.notEqual(crash.pid, reopen.pid, "Reopen must run in a fresh process");
	assert.notEqual(reopen.pid, process.pid, "Reopen must be an external child");
	return {
		crashPid: crash.pid,
		crashCode: 86,
		reopen,
	};
}

if (import.meta.main) {
	const request = (await Bun.stdin.json()) as
		| {
				mode: "crash";
				database: string;
				spec: Pick<
					ProofSpec,
					| "execution"
					| "task"
					| "controlRevision"
					| "activeRevision"
					| "lossOperationId"
				>;
		  }
		| {
				mode: "reopen";
				database: string;
				spec: ProofSpec;
				recoverLoss: boolean;
		  };
	if (request.mode === "crash") {
		await runCrash(request.database, request.spec);
	} else {
		const receipt = await runReopen(
			request.database,
			request.spec,
			request.recoverLoss,
		);
		console.log(JSON.stringify(receipt));
	}
}
