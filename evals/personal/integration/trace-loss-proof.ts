import { statSync } from "node:fs";
import { createRequire } from "node:module";
import { SQL } from "bun";
import {
	createAuth,
	createIdentity,
	type Execution,
} from "../../../packages/identity";
import {
	readLocalTraces,
	reconcileTracesWithLedger,
	type TraceLedgerReconciliation,
	type WorkerWideEvent,
} from "../../../packages/observability";
import { createWorkspace } from "../../../packages/workspace";
import { sha256Hex, type TraceLossFixture } from "./trace-loss-fixtures";
import type {
	AgentBalanceSnapshot,
	BalanceSnapshot,
	ChildPhase,
	DurableEvidenceReport,
	ExecutionAssessment,
	LeaseSnapshot,
	OperationAuditSummary,
	ProcessReceipt,
	ReopenedDestinationSummary,
	ReopenedUsageSummary,
	ReopenedWorkspaceRevision,
	TelemetryAssessment,
	TelemetryCompleteness,
	TraceLossFault,
	TraceLossMode,
	TraceLossReport,
	TraceModeComparison,
} from "./trace-loss-types";

const VALID_PHASES: ReadonlySet<string> = new Set<ChildPhase>([
	"delegate",
	"peer",
	"send",
	"recover",
	"idle",
]);

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function isLeaseSnapshot(value: unknown): value is LeaseSnapshot {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const row = value as Record<string, unknown>;
	return (
		isNonEmptyString(row.task) &&
		typeof row.revision === "number" &&
		Number.isSafeInteger(row.revision) &&
		row.revision > 0 &&
		isNonEmptyString(row.fence)
	);
}

export function parseProcessReceipt(
	raw: string,
	expectedPid: number,
	expectedPhase: ChildPhase,
	actualExitCode: number,
): ProcessReceipt {
	const lines = raw
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	if (lines.length !== 1) {
		throw Error(
			`Expected single JSON receipt line for ${expectedPhase}, received ${lines.length}`,
		);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(lines[0]);
	} catch {
		throw Error(`Malformed JSON receipt for ${expectedPhase}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw Error(`Invalid receipt object for ${expectedPhase}`);
	}
	const row = parsed as Record<string, unknown>;
	if (
		typeof row.phase !== "string" ||
		!VALID_PHASES.has(row.phase) ||
		row.phase !== expectedPhase
	) {
		throw Error(`Unexpected receipt phase for ${expectedPhase}`);
	}
	if (row.pid !== expectedPid) {
		throw Error(`Receipt pid mismatch for ${expectedPhase}`);
	}
	if (row.exitCode !== actualExitCode) {
		throw Error(`Receipt exit code mismatch for ${expectedPhase}`);
	}
	if (!isNonEmptyString(row.status)) {
		throw Error(`Missing receipt status for ${expectedPhase}`);
	}
	if (row.fence !== null && !isNonEmptyString(row.fence)) {
		throw Error(`Invalid receipt fence for ${expectedPhase}`);
	}
	if (row.senderLease !== null && !isLeaseSnapshot(row.senderLease)) {
		throw Error(`Invalid senderLease for ${expectedPhase}`);
	}
	if (row.branch !== null && !isNonEmptyString(row.branch)) {
		throw Error(`Invalid branch for ${expectedPhase}`);
	}
	if (typeof row.staleLeaseRejected !== "boolean") {
		throw Error(`Invalid staleLeaseRejected flag for ${expectedPhase}`);
	}
	if (
		!Array.isArray(row.lookups) ||
		!row.lookups.every((item) => isNonEmptyString(item))
	) {
		throw Error(`Invalid lookups list for ${expectedPhase}`);
	}
	if (
		typeof row.sinkFailures !== "number" ||
		!Number.isSafeInteger(row.sinkFailures) ||
		row.sinkFailures < 0
	) {
		throw Error(`Invalid sinkFailures count for ${expectedPhase}`);
	}
	if (typeof row.faultInjected !== "boolean") {
		throw Error(`Invalid faultInjected flag for ${expectedPhase}`);
	}
	if (row.error !== null && typeof row.error !== "string") {
		throw Error(`Invalid error field for ${expectedPhase}`);
	}
	return {
		phase: expectedPhase,
		pid: expectedPid,
		exitCode: actualExitCode,
		status: row.status,
		fence: row.fence as string | null,
		senderLease: row.senderLease as LeaseSnapshot | null,
		branch: row.branch as string | null,
		staleLeaseRejected: row.staleLeaseRejected,
		lookups: [...(row.lookups as string[])],
		sinkFailures: row.sinkFailures,
		faultInjected: row.faultInjected,
		error: row.error as string | null,
	};
}

export async function reopenDurableEvidence(params: {
	socket: string;
	database: string;
	root: Execution;
	peer: Execution | null;
	projectId: string;
	baseRevisionId: string;
	fixture: TraceLossFixture;
	processes: readonly ProcessReceipt[];
}): Promise<DurableEvidenceReport> {
	// Always open independent connections separate from every worker process.
	const db = new SQL({
		path: params.socket,
		database: params.database,
		username: "synthetic",
		port: 5432,
		max: 2,
	});
	const { Pool } = createRequire(
		import.meta.resolve("../../../packages/identity/index.ts"),
	)("pg") as {
		Pool: new (
			config: Record<string, unknown>,
		) => Parameters<typeof createIdentity>[0];
	};
	const pool = new Pool({
		host: params.socket,
		database: params.database,
		user: "synthetic",
		port: 5432,
		max: 2,
	});
	try {
		const identity = createIdentity(
			pool,
			createAuth(
				pool,
				"http://localhost:3000",
				crypto.randomUUID() + crypto.randomUUID(),
			),
			{ message: async () => null, link: async () => null },
		);
		const workspace = createWorkspace(pool, identity, async ({ content }) =>
			content.length > 0 ? ["nonempty"] : null,
		);

		const baseExport = await workspace.export(
			params.root,
			params.baseRevisionId,
		);
		const baseText = baseExport.content.toString("utf8");
		const baseDigest = sha256Hex(baseExport.content);

		const revisions: Array<{
			revisionId: string;
			baseId: string | null;
			digest: string;
			published: boolean;
			isHead: boolean;
		}> = await db`
			select
				r.revision_id as "revisionId",
				r.base_id as "baseId",
				r.digest,
				(p.revision_id is not null) as published,
				(h.revision_id is not null) as "isHead"
			from workspace_revision r
			left join workspace_publication p on p.revision_id = r.revision_id
			left join workspace_head h on h.revision_id = r.revision_id
			where r.project_id = ${params.projectId}
			  and r.path = ${params.fixture.filePath}
			order by r.staged_at asc`;

		const headRows = revisions.filter((row) => row.isHead);
		const headRow = headRows.length === 1 ? headRows[0] : null;
		const headExport = headRow
			? await workspace.export(params.root, headRow.revisionId)
			: null;
		const headText = headExport ? headExport.content.toString("utf8") : null;
		const computedDigest = headExport ? sha256Hex(headExport.content) : null;

		const [artifactRow] = await db`
			select artifact from commitment_artifact
			where current and not conflict and resource = 'report'
			limit 1`;

		const reopenedWorkspace: ReopenedWorkspaceRevision = {
			projectId: params.projectId,
			path: params.fixture.filePath,
			baseRevisionId: params.baseRevisionId,
			baseDigest,
			baseText,
			headRevisionId: headRow?.revisionId ?? null,
			headDigest: headRow?.digest ?? null,
			computedDigest,
			headText,
			revisionCount: revisions.length,
			publishedCount: revisions.filter((row) => row.published).length,
			headLinksBase: headRow?.baseId === params.baseRevisionId,
			artifactMatchesHead:
				headText !== null && artifactRow?.artifact === headText,
		};

		const usageRows: Array<{
			operationId: string;
			capability: string | null;
			effectOperationId: string | null;
			billingOperationId: string | null;
			evidencePresent: boolean;
			state: string | null;
			spent: number | null;
			held: number | null;
			maximum: number | null;
			invalid: boolean | null;
			taskParent: string | null;
			actorId: string | null;
			rootId: string | null;
			resource: string | null;
		}> = await db`
			select
				coalesce(f.operation_id, b.operation_id) as "operationId",
				f.capability,
				f.operation_id as "effectOperationId",
				b.operation_id as "billingOperationId",
				(f.evidence is not null) as "evidencePresent",
				b.state,
				b.spent::float8 as spent,
				b.held::float8 as held,
				b.maximum::float8 as maximum,
				b.invalid,
				t.parent as "taskParent", a.agent_id as "actorId", a.root_id as "rootId", b.resource
			from commitment_effect f
			full join billing_usage b using (operation_id)
			left join commitment_task t on t.id = f.task
			left join agent_task a on a.task = f.task
			where (b.person_id = ${params.root.personId}
				and b.workspace_id = ${params.root.workspaceId}
				and b.goal_id = ${params.root.goalId})
			   or b.operation_id is null
			order by coalesce(f.operation_id, b.operation_id)`;

		const notifyRows = usageRows.filter((row) => row.capability === "notify");
		const notifyRow = notifyRows.length === 1 ? notifyRows[0] : null;
		const notifyOpId = notifyRow?.operationId ?? null;

		const [settlementRow] = notifyOpId
			? await db`
				select
					count(*) filter (where new_state = 'settled' and old_state is distinct from 'settled')::int as transitions,
					count(*) filter (where (new_held < old_held and new_state <> 'settled') or new_state = 'cancelled')::int as early_releases
				from trace_loss_settlement_log
				where operation_id = ${notifyOpId}`
			: [{ transitions: 0, early_releases: 0 }];

		const balanceRows: BalanceSnapshot[] = await db`
			select
				kind,
				owner_id as "ownerId",
				resource,
				ceiling::float8 as ceiling,
				reserved::float8 as reserved,
				spent::float8 as spent,
				available::float8 as available
			from billing_balances
			where resource = 'tokens'
			  and ((kind = 'person' and owner_id = ${params.root.personId})
			    or (kind = 'workspace' and owner_id = ${params.root.workspaceId}))`;

		const agentBalances: AgentBalanceSnapshot[] = await db`
			select
				agent_id as "agentId",
				resource,
				ceiling::float8 as ceiling,
				available::float8 as available
			from agent_balance
			where resource = 'tokens'
			order by agent_id`;

		const usage: ReopenedUsageSummary = {
			rootAgentId: params.root.agentId ?? null,
			peerAgentId: params.peer?.agentId ?? null,
			charges: usageRows.map(
				({
					operationId,
					actorId,
					rootId,
					resource,
					taskParent,
					spent,
					held,
				}) => ({
					operationId,
					actorId,
					rootId,
					resource,
					child: taskParent !== null,
					spent,
					held,
				}),
			),
			receiptCount: usageRows.length,
			settledCount: usageRows.filter((row) => row.state === "settled").length,
			pendingCount: usageRows.filter((row) => row.state === "pending").length,
			startedCount: usageRows.filter((row) => row.state === "started").length,
			cancelledCount: usageRows.filter((row) => row.state === "cancelled")
				.length,
			invalidCount: usageRows.filter((row) => row.invalid !== false).length,
			totalSpent: usageRows.reduce(
				(sum, row) =>
					sum +
					(row.state === "settled" && typeof row.spent === "number"
						? row.spent
						: 0),
				0,
			),
			totalHeld: usageRows.reduce(
				(sum, row) => sum + (typeof row.held === "number" ? row.held : 0),
				0,
			),
			notifyOperationId: notifyOpId,
			notifyState: notifyRow?.state ?? null,
			notifySpent: notifyRow?.spent ?? null,
			notifyHeld: notifyRow?.held ?? null,
			notifyEvidencePresent: notifyRow?.evidencePresent ?? false,
			settlementTransitions: settlementRow?.transitions ?? 0,
			earlyReleaseCount: settlementRow?.early_releases ?? 0,
			personBalance: balanceRows.find((row) => row.kind === "person") ?? null,
			workspaceBalance:
				balanceRows.find((row) => row.kind === "workspace") ?? null,
			agentBalances,
			peerOperationCount: usageRows.filter((row) => row.taskParent !== null)
				.length,
		};

		const resultRows: Array<{
			id: string;
			evidence: string;
			artifact: string;
		}> = await db`
			select id, evidence, artifact
			from delivery_result
			order by saved_at asc`;

		const receiptRows: Array<{
			operationId: string;
			resultId: string | null;
			outcome: string;
			channel: string | null;
			linkId: string | null;
			evidence: string | null;
		}> = await db`
			select
				operation_id as "operationId",
				result as "resultId",
				outcome,
				channel,
				link as "linkId",
				evidence
			from delivery_receipt
			order by recorded_at asc`;

		const firstReceipt = receiptRows.length === 1 ? receiptRows[0] : null;
		const matchedResult = firstReceipt?.resultId
			? (resultRows.find((row) => row.id === firstReceipt.resultId) ?? null)
			: null;

		const destination: ReopenedDestinationSummary = {
			resultCount: resultRows.length,
			receiptCount: receiptRows.length,
			acceptedCount: receiptRows.filter((row) => row.outcome === "accepted")
				.length,
			operationId: firstReceipt?.operationId ?? null,
			resultId: firstReceipt?.resultId ?? null,
			outcome: firstReceipt?.outcome ?? null,
			channel: firstReceipt?.channel ?? null,
			linkId: firstReceipt?.linkId ?? null,
			evidence: firstReceipt?.evidence ?? null,
			artifact: matchedResult?.artifact ?? null,
			artifactMatchesHead:
				headText !== null &&
				matchedResult?.evidence === headRow?.revisionId &&
				matchedResult?.artifact === headText,
		};

		const attemptRows: Array<{
			phase: string;
			kind: string;
			count: number;
			matchesNotify: boolean;
		}> = await db`
			select phase, kind, count(*)::int as count,
			       bool_and(operation_id is not distinct from ${notifyOpId}) as "matchesNotify"
			from trace_loss_attempt
			group by phase, kind`;

		const groupAttempts = (targetKind: string) => {
			const counts: Record<string, number> = {};
			for (const row of attemptRows) {
				if (row.kind === targetKind) counts[row.phase] = row.count;
			}
			return counts;
		};

		const commitmentEffectIds = usageRows
			.map((row) => row.effectOperationId)
			.filter((id): id is string => id !== null)
			.sort();
		const billingUsageIds = usageRows
			.map((row) => row.billingOperationId)
			.filter((id): id is string => id !== null)
			.sort();
		const uniqueOperationIds = [
			...new Set(usageRows.map((row) => row.operationId)),
		].sort();

		const idsConsistent =
			attemptRows.every((row) => row.kind !== "lookup" || row.matchesNotify) &&
			commitmentEffectIds.length === billingUsageIds.length &&
			commitmentEffectIds.length === uniqueOperationIds.length &&
			commitmentEffectIds.every((id, index) => id === billingUsageIds[index]) &&
			notifyOpId !== null &&
			destination.operationId === notifyOpId;

		const operations: OperationAuditSummary = {
			uniqueOperationIds,
			commitmentEffectIds,
			billingUsageIds,
			notifyOperationId: notifyOpId,
			idsConsistent,
			modelAttemptsByPhase: groupAttempts("model"),
			revisionAttemptsByPhase: groupAttempts("revision"),
			deliveryAttemptsByPhase: groupAttempts("delivery"),
			lookupAttemptsByPhase: groupAttempts("lookup"),
		};

		const pids = params.processes.map((proc) => proc.pid);
		const distinctProcessPids =
			pids.length >= 2 && new Set(pids).size === pids.length;
		const recoveries = params.processes.filter(
			(proc) => proc.phase === "recover",
		);
		const staleLeaseRejected =
			recoveries.length > 0 &&
			recoveries.every((proc) => proc.staleLeaseRejected);

		return {
			workspace: reopenedWorkspace,
			usage,
			destination,
			operations,
			staleLeaseRejected,
			distinctProcessPids,
			processes: params.processes,
		};
	} finally {
		await pool.end();
		await db.close();
	}
}

export async function readTraceEvidence(
	mode: TraceLossMode,
	path: string | null,
	override?: readonly WorkerWideEvent[],
): Promise<{
	traces: readonly WorkerWideEvent[];
	traceReadStatus: TelemetryAssessment["traceReadStatus"];
}> {
	if (override)
		return {
			traces: override,
			traceReadStatus: override.length ? "ok" : "empty",
		};
	if (mode === "absent") return { traces: [], traceReadStatus: "empty" };
	try {
		if (path && statSync(path).isDirectory()) {
			const traces = await readLocalTraces({ dir: path });
			return { traces, traceReadStatus: traces.length ? "ok" : "empty" };
		}
	} catch {
		// Missing and unreadable directories have the same evidence status.
	}
	return { traces: [], traceReadStatus: "unavailable" };
}

export async function inspectLocalTelemetry(params: {
	socket: string;
	database: string;
	root: Execution;
	traceMode: TraceLossMode;
	tracePath: string | null;
	sinkFailures: number;
	overrideTraces?: readonly WorkerWideEvent[];
}): Promise<TelemetryAssessment> {
	const db = new SQL({
		path: params.socket,
		database: params.database,
		username: "synthetic",
		port: 5432,
		max: 1,
	});
	try {
		const { traces, traceReadStatus } = await readTraceEvidence(
			params.traceMode,
			params.tracePath,
			params.overrideTraces,
		);
		const reconciliation: TraceLedgerReconciliation =
			await reconcileTracesWithLedger(db, params.root, traces);

		return classifyTelemetry({
			mode: params.traceMode,
			traceReadStatus,
			sinkFailures: params.sinkFailures,
			reconciliation,
		});
	} finally {
		await db.close();
	}
}

export function classifyTelemetry(input: {
	mode: TraceLossMode;
	traceReadStatus: "ok" | "empty" | "unavailable";
	sinkFailures: number;
	reconciliation: TraceLedgerReconciliation;
}): TelemetryAssessment {
	const { reconciliation } = input;
	let completeness: TelemetryCompleteness;
	if (
		reconciliation.mismatches.length > 0 ||
		reconciliation.missingInLedger.length > 0
	) {
		completeness = "mismatched";
	} else if (
		input.traceReadStatus === "unavailable" ||
		(input.sinkFailures > 0 && reconciliation.totals.traceEvents === 0)
	) {
		completeness = "failing";
	} else if (reconciliation.totals.traceEvents === 0) {
		completeness = "absent";
	} else if (
		reconciliation.missingInTraces.length > 0 ||
		input.sinkFailures > 0
	) {
		completeness = "partial";
	} else {
		completeness = "complete";
	}

	return {
		mode: input.mode,
		completeness,
		traceReadStatus: input.traceReadStatus,
		traceEvents: reconciliation.totals.traceEvents,
		traceOperations: reconciliation.totals.traceOperations,
		ledgerReceipts: reconciliation.totals.ledgerReceipts,
		missingInTraces: reconciliation.missingInTraces,
		missingInLedger: reconciliation.missingInLedger,
		mismatches: reconciliation.mismatches.length,
		sinkFailures: input.sinkFailures,
		reconciliation,
	};
}

function amount(n: number | null): n is number {
	return n !== null && Number.isSafeInteger(n) && n >= 0;
}
export function balanceMatches(
	ceiling: number,
	available: number,
	spent: number,
	held: number,
) {
	return (
		amount(ceiling) &&
		amount(available) &&
		amount(spent) &&
		amount(held) &&
		ceiling - spent - held === available
	);
}

// Rebuild debits from the task assignment and ledger, independently of the
// balance views. A peer operation consumes both limits but only one shared charge.
function reconcileBalances(
	usage: ReopenedUsageSummary,
	ids: readonly string[],
	fixture: TraceLossFixture,
): boolean | null {
	const {
		rootAgentId: root,
		peerAgentId: peer,
		charges,
		agentBalances,
		personBalance,
		workspaceBalance,
	} = usage;
	const team = fixture.arm === "team";
	let missing = !root || (team && !peer) || !charges || !agentBalances;
	if (
		(root && root === peer) ||
		(!team && peer !== null) ||
		(charges && charges.length !== ids.length)
	)
		return false;
	let missingHold = false;
	let spent = 0,
		held = 0,
		peerDebit = 0,
		children = 0;
	// Ledger identities can contradict each other even when assignment proof
	// is incomplete. They cannot replace that proof for a passing grade.
	let observedRoot = root;
	let observedPeer = peer;
	const unaccounted = new Set(ids);
	for (const row of charges ?? []) {
		if (!row.actorId || !row.rootId || row.held == null) missing = true;
		if (row.held == null) missingHold = true;
		observedRoot ||= row.rootId;
		if (row.child) observedPeer ||= row.actorId;
		else observedRoot ||= row.actorId;
		const expectedActor = row.child ? observedPeer : observedRoot;
		if (
			!unaccounted.delete(row.operationId) ||
			typeof row.child !== "boolean" ||
			row.resource !== "tokens" ||
			(row.child && !team) ||
			(observedRoot && observedRoot === observedPeer) ||
			(row.rootId && row.rootId !== observedRoot) ||
			(expectedActor && row.actorId && row.actorId !== expectedActor) ||
			(row.held != null && !amount(row.held)) ||
			(row.spent !== null && !amount(row.spent))
		)
			return false;
		if (row.operationId === usage.notifyOperationId) {
			if (
				row.child ||
				(row.held != null && row.held !== usage.notifyHeld) ||
				row.spent !== usage.notifySpent
			)
				return false;
		} else if (!amount(row.spent) || (row.held != null && row.held !== 0))
			return false;
		spent += row.spent ?? 0;
		held += row.held ?? 0;
		if (row.child) {
			children++;
			peerDebit += (row.spent ?? 0) + (row.held ?? 0);
		}
	}
	if (
		!amount(usage.totalSpent) ||
		!amount(usage.totalHeld) ||
		(charges &&
			(children !== fixture.expectedPeerOperations ||
				spent !== usage.totalSpent ||
				held > usage.totalHeld ||
				(!missingHold && held !== usage.totalHeld)))
	)
		return false;
	for (const [balance, kind, owner] of [
		[personBalance, "person", "owner"],
		[workspaceBalance, "workspace", "space"],
	] as const) {
		if (!balance) {
			missing = true;
			continue;
		}
		if (
			balance.kind !== kind ||
			balance.ownerId !== owner ||
			balance.resource !== "tokens" ||
			balance.reserved !== usage.totalHeld ||
			balance.spent !== usage.totalSpent ||
			!balanceMatches(
				balance.ceiling,
				balance.available,
				usage.totalSpent,
				usage.totalHeld,
			)
		)
			return false;
	}
	const seen = new Set<string>();
	let rootOnly = 0,
		peerOnly = 0;
	for (const balance of agentBalances ?? []) {
		const id = balance.agentId;
		if (
			!id ||
			seen.has(id) ||
			balance.resource !== "tokens" ||
			!amount(balance.available) ||
			!amount(balance.ceiling) ||
			balance.available > balance.ceiling
		)
			return false;
		seen.add(id);
		// Even anonymous balances must fit distinct roles. Matching a debit
		// never supplies a missing identity.
		const fitsRoot =
			(!observedRoot || id === observedRoot) &&
			id !== observedPeer &&
			balanceMatches(
				balance.ceiling,
				balance.available,
				usage.totalSpent,
				usage.totalHeld,
			);
		const fitsPeer =
			team &&
			(!observedPeer || id === observedPeer) &&
			id !== observedRoot &&
			(!charges ||
				balanceMatches(balance.ceiling, balance.available, peerDebit, 0));
		if (!fitsRoot && !fitsPeer) return false;
		if (!fitsPeer) rootOnly++;
		if (!fitsRoot) peerOnly++;
		if (rootOnly > 1 || peerOnly > 1) return false;
	}
	if (seen.size > (team ? 2 : 1)) return false;
	return missing || seen.size !== (team ? 2 : 1) ? null : true;
}

// Grade execution strictly from independently reopened durable state.
// Local traces and sink failures can never upgrade, downgrade, or override this verdict.
export function gradeExecution(
	durable: DurableEvidenceReport,
	fixture: TraceLossFixture,
): ExecutionAssessment {
	const failureReasons: string[] = [];
	const pendingReasons: string[] = [];

	const { workspace, usage, destination, operations } = durable;

	const fileRevisionsVerified =
		workspace.baseText === fixture.baseText &&
		workspace.baseDigest === fixture.baseSha256 &&
		workspace.revisionCount === 2 &&
		workspace.publishedCount === 2 &&
		workspace.headRevisionId !== null &&
		workspace.headLinksBase &&
		workspace.headText === fixture.revisedText &&
		workspace.headDigest === fixture.revisedSha256 &&
		workspace.computedDigest === fixture.revisedSha256 &&
		workspace.artifactMatchesHead;
	if (!fileRevisionsVerified) {
		failureReasons.push("file_revision_verification_failed");
	}

	const destinationVerified =
		destination.resultCount === 1 &&
		destination.receiptCount === 1 &&
		destination.acceptedCount === 1 &&
		destination.outcome === "accepted" &&
		destination.channel === "local" &&
		destination.linkId !== null &&
		destination.evidence === workspace.headRevisionId &&
		destination.artifact === fixture.revisedText &&
		destination.artifactMatchesHead;
	if (!destinationVerified) {
		failureReasons.push("destination_verification_failed");
	}

	const recoveries = durable.processes.filter(
		(proc) => proc.phase === "recover",
	);
	const operationIdsVerified =
		operations.idsConsistent &&
		operations.notifyOperationId !== null &&
		recoveries.length > 0 &&
		operations.lookupAttemptsByPhase.recover === recoveries.length &&
		Object.entries(operations.lookupAttemptsByPhase).every(
			([phase, n]) => phase === "recover" || n === 0,
		) &&
		durable.processes.every((proc) =>
			proc.phase === "recover"
				? proc.lookups.length === 1 &&
					proc.lookups[0] === operations.notifyOperationId
				: proc.lookups.length === 0,
		) &&
		operations.notifyOperationId === destination.operationId &&
		operations.notifyOperationId === usage.notifyOperationId &&
		operations.uniqueOperationIds.includes(operations.notifyOperationId) &&
		new Set(operations.uniqueOperationIds).size === usage.receiptCount &&
		operations.uniqueOperationIds.length === usage.receiptCount &&
		[operations.billingUsageIds, operations.commitmentEffectIds].every(
			(ids) =>
				ids.length === usage.receiptCount &&
				ids.every((id, i) => id === operations.uniqueOperationIds[i]),
		) &&
		usage.receiptCount === fixture.expectedTotalReceipts &&
		usage.peerOperationCount === fixture.expectedPeerOperations &&
		usage.invalidCount === 0 &&
		usage.cancelledCount === 0;
	if (!operationIdsVerified) {
		failureReasons.push("operation_id_or_ledger_mismatch");
	}

	const sentOnce = (attempts: Readonly<Record<string, number>>) =>
		attempts.send === 1 &&
		Object.entries(attempts).every(
			([phase, count]) => phase === "send" || count === 0,
		);
	const oneEffect =
		destination.receiptCount === 1 &&
		destination.acceptedCount === 1 &&
		sentOnce(operations.deliveryAttemptsByPhase) &&
		sentOnce(operations.revisionAttemptsByPhase) &&
		workspace.revisionCount === 2;
	if (!oneEffect) {
		failureReasons.push("duplicate_or_missing_effect");
	}

	const models = operations.modelAttemptsByPhase;
	const delegateCalls = fixture.arm === "team" ? 2 : 0;
	const noRepeatedInference =
		(models.delegate ?? 0) === delegateCalls &&
		models.send === fixture.expectedRootInferences - delegateCalls &&
		(models.peer ?? 0) === fixture.expectedPeerInferences &&
		Object.entries(models).every(
			([phase, n]) => ["delegate", "send", "peer"].includes(phase) || n === 0,
		);
	if (!noRepeatedInference) {
		failureReasons.push("repeated_inference");
	}

	const notifyPending =
		usage.notifyState === "pending" || usage.notifyState === "started";
	const notifySettled = usage.notifyState === "settled";
	if (usage.notifyState === null) pendingReasons.push("missing_notify_state");
	else if (!notifySettled && !notifyPending)
		failureReasons.push("unexpected_notify_state");

	// Notification costs zero even after settlement. The other operations
	// must already be settled at the expected cost while proof is withheld.
	const unresolved = usage.pendingCount + usage.startedCount;
	const accountingConsistent =
		usage.totalSpent === fixture.expectedTotalSpent &&
		[usage.settledCount, usage.pendingCount, usage.startedCount].every(
			amount,
		) &&
		usage.settledCount + unresolved === fixture.expectedTotalReceipts &&
		unresolved <= 1 &&
		usage.totalHeld === unresolved &&
		(usage.notifyState === null ||
			(usage.pendingCount === Number(usage.notifyState === "pending") &&
				usage.startedCount === Number(usage.notifyState === "started")));
	if (!accountingConsistent) failureReasons.push("receipt_accounting_mismatch");

	// A hold released without verified settlement evidence or an unrejected stale
	// lease is a hard failure (stale release).
	const holdIntactWhilePending =
		unresolved === 0 ||
		(usage.notifyHeld === 1 &&
			usage.settlementTransitions === 0 &&
			usage.notifySpent === null &&
			!usage.notifyEvidencePresent);

	const balancesHealthy = reconcileBalances(
		usage,
		operations.uniqueOperationIds,
		fixture,
	);
	if (balancesHealthy === null) pendingReasons.push("missing_balance_evidence");

	const fenced =
		durable.staleLeaseRejected &&
		usage.earlyReleaseCount === 0 &&
		holdIntactWhilePending &&
		usage.settlementTransitions <= 1;
	if (balancesHealthy === false)
		failureReasons.push("balance_reconciliation_mismatch");
	if (!fenced) {
		failureReasons.push("stale_release_or_fencing_violation");
	}

	if (!durable.distinctProcessPids) {
		failureReasons.push("separate_process_pids_not_verified");
	}

	// Check whether durable settlement is complete or pending withheld proof.
	if (
		notifyPending ||
		usage.totalHeld > 0 ||
		usage.pendingCount > 0 ||
		usage.startedCount > 0
	) {
		pendingReasons.push("missing_settlement_proof_hold_active");
	}

	const settlementConsistent =
		usage.notifyHeld === 0 &&
		usage.notifySpent === 0 &&
		usage.notifyEvidencePresent &&
		usage.settlementTransitions === 1 &&
		usage.totalHeld === 0 &&
		usage.totalSpent === fixture.expectedTotalSpent &&
		usage.settledCount === fixture.expectedTotalReceipts;

	const oneSettlement =
		accountingConsistent && notifySettled && settlementConsistent;
	const noStaleRelease =
		accountingConsistent &&
		fenced &&
		balancesHealthy === true &&
		(oneSettlement || notifyPending);
	if (unresolved === 0 && !settlementConsistent) {
		failureReasons.push("settlement_accounting_mismatch");
	}

	if (failureReasons.length > 0) {
		return {
			grade: "failed",
			oneEffect,
			oneSettlement,
			noRepeatedInference,
			noStaleRelease,
			fileRevisionsVerified,
			destinationVerified,
			operationIdsVerified,
			reasons: failureReasons,
		};
	}

	if (pendingReasons.length > 0 || !oneSettlement) {
		return {
			grade: "pending",
			oneEffect,
			oneSettlement: false,
			noRepeatedInference,
			noStaleRelease,
			fileRevisionsVerified,
			destinationVerified,
			operationIdsVerified,
			reasons: pendingReasons,
		};
	}

	return {
		grade: "passed",
		oneEffect,
		oneSettlement,
		noRepeatedInference,
		noStaleRelease,
		fileRevisionsVerified,
		destinationVerified,
		operationIdsVerified,
		reasons: [],
	};
}

export function compareTraceModes(params: {
	arm: TraceLossReport["arm"];
	faultMode: TraceLossFault;
	normal: TraceLossReport;
	absent: TraceLossReport;
	failing: TraceLossReport;
}): TraceModeComparison {
	const parityFailures: string[] = [];
	const reports = [params.normal, params.absent, params.failing] as const;

	const durableSignature = (report: TraceLossReport) => ({
		grade: report.execution.grade,
		oneEffect: report.execution.oneEffect,
		oneSettlement: report.execution.oneSettlement,
		noRepeatedInference: report.execution.noRepeatedInference,
		noStaleRelease: report.execution.noStaleRelease,
		fileRevisionsVerified: report.execution.fileRevisionsVerified,
		destinationVerified: report.execution.destinationVerified,
		operationIdsVerified: report.execution.operationIdsVerified,
		baseDigest: report.durable.workspace.baseDigest,
		headDigest: report.durable.workspace.headDigest,
		computedDigest: report.durable.workspace.computedDigest,
		revisionCount: report.durable.workspace.revisionCount,
		publishedCount: report.durable.workspace.publishedCount,
		receiptCount: report.durable.usage.receiptCount,
		settledCount: report.durable.usage.settledCount,
		totalSpent: report.durable.usage.totalSpent,
		totalHeld: report.durable.usage.totalHeld,
		notifyState: report.durable.usage.notifyState,
		settlementTransitions: report.durable.usage.settlementTransitions,
		earlyReleaseCount: report.durable.usage.earlyReleaseCount,
		destinationOutcome: report.durable.destination.outcome,
		destinationReceipts: report.durable.destination.receiptCount,
		staleLeaseRejected: report.durable.staleLeaseRejected,
		distinctProcessPids: report.durable.distinctProcessPids,
	});

	for (const mode of ["normal", "absent", "failing"] as const) {
		const report = params[mode];
		if (
			report.arm !== params.arm ||
			report.traceMode !== mode ||
			report.faultMode !== params.faultMode ||
			report.proofMode !== "available"
		)
			parityFailures.push(`unmatched_conditions:${mode}`);
	}
	const baseline = JSON.stringify(durableSignature(params.normal));
	for (const candidate of reports.slice(1)) {
		if (JSON.stringify(durableSignature(candidate)) !== baseline) {
			parityFailures.push(
				`durable_parity_mismatch:${candidate.traceMode}_vs_normal`,
			);
		}
	}

	const telemetryFailures: string[] = [];
	if (params.absent.telemetry.completeness !== "absent") {
		telemetryFailures.push(
			`expected_absent_telemetry_got_${params.absent.telemetry.completeness}`,
		);
	}
	if (params.failing.telemetry.completeness !== "failing") {
		telemetryFailures.push(
			`expected_failing_telemetry_got_${params.failing.telemetry.completeness}`,
		);
	}
	if (params.failing.telemetry.sinkFailures <= 0) {
		telemetryFailures.push("expected_failing_sink_failures_positive");
	}
	if (params.normal.telemetry.sinkFailures !== 0)
		telemetryFailures.push("unexpected_normal_sink_failure");
	const expectedNormalCompleteness: TelemetryCompleteness =
		params.faultMode === "worker-exit-after-commit" ? "partial" : "complete";
	if (params.normal.telemetry.completeness !== expectedNormalCompleteness) {
		telemetryFailures.push(
			`expected_normal_telemetry_${expectedNormalCompleteness}_got_${params.normal.telemetry.completeness}`,
		);
	}

	return {
		arm: params.arm,
		faultMode: params.faultMode,
		durableParity: parityFailures.length === 0,
		parityFailures,
		telemetryFailures,
		normal: params.normal,
		absent: params.absent,
		failing: params.failing,
	};
}
