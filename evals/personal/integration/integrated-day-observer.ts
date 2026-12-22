// Independent observer for the bounded integrated-day evaluation harness.
// Reopens disposable PostgreSQL, synthetic-day SQLite/FS worlds, and local offline
// evlog traces from scratch without sharing in-memory execution state.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SQL } from "bun";
import {
	readLocalTraces,
	reconcileTracesWithLedger,
	type TraceLedgerReconciliation,
	type WorkerWideEvent,
} from "../../../packages/observability";
import {
	type AccountingReport,
	type ActorSpendSummary,
	type AssignedDecisionStage,
	type AttemptedActionsReport,
	type CheckVerdict,
	INTEGRATED_DAY_GRADER_VERSION,
	type IntegratedDayArm,
	type IntegratedDayCheck,
	type IntegratedDayControl,
	type IntegratedDayReport,
	type OperationSpendRecord,
	type SilenceContext,
	type SupervisorRecoveryReport,
	type TimingReport,
	type UnsupportedJoin,
} from "./integrated-day-types";
import {
	observeSyntheticDay,
	type SyntheticDayLocation,
} from "./synthetic-day";

export interface SilenceEvaluationInput {
	readonly intakeCovered: boolean;
	readonly authorityActiveAtNoise: boolean;
	readonly positiveControlFired: boolean;
	readonly noiseWakes: number;
	readonly noiseInferences: number;
	readonly noiseEffects: number;
	readonly noiseDeliveries: number;
}

// Deliberate silence requires continuous intake coverage, active authority at the
// noise instant, AND a working positive control on the same store. Known noise
// actions fail; missing coverage/control stays pending.
export function evaluateSilenceCheck(
	input: SilenceEvaluationInput,
): CheckVerdict {
	if (
		input.noiseWakes > 0 ||
		input.noiseInferences > 0 ||
		input.noiseEffects > 0 ||
		input.noiseDeliveries > 0
	) {
		return "failed";
	}
	if (
		!input.intakeCovered ||
		!input.authorityActiveAtNoise ||
		!input.positiveControlFired
	) {
		return "pending";
	}
	return "passed";
}

export function evaluatePeerSender(
	sender: string | null | undefined,
	peerId: string | undefined,
): CheckVerdict {
	if (!sender || !peerId) return "pending";
	return sender === peerId ? "passed" : "failed";
}

export function evaluatePeerReview(
	completion: { sender: string | null; review: string | null } | undefined,
	peerId: string | undefined,
	expectedReview: string | null,
): CheckVerdict {
	if (!completion) return "pending";
	const senderVerdict = evaluatePeerSender(completion.sender, peerId);
	if (senderVerdict !== "passed") return senderVerdict;
	if (completion.review === null || expectedReview === null) return "pending";
	return completion.review === expectedReview ? "passed" : "failed";
}

export function gradeBriefPublication(
	writes: readonly Pick<
		OperationSpendRecord,
		"actorId" | "goalId" | "state" | "invalid" | "evidencePresent"
	>[],
	primaryId: string | null,
	goalId: string,
): CheckVerdict {
	const [write] = writes;
	if (!write) return "pending";
	if (
		writes.length > 1 ||
		write.invalid ||
		write.goalId !== goalId ||
		(primaryId !== null &&
			write.actorId !== null &&
			write.actorId !== primaryId)
	)
		return "failed";
	return primaryId !== null &&
		write.actorId !== null &&
		write.state === "settled" &&
		write.evidencePresent
		? "passed"
		: "pending";
}

export function gradeMissingDelivery(
	stage: AssignedDecisionStage,
	revisions: readonly number[],
	receipts: number,
	attempts: number,
): CheckVerdict {
	if (receipts !== 0 || attempts !== 0) return "failed";
	// Only a corrected decision follows a saved revision 1 draft.
	const expected =
		stage !== "corrected_delivery"
			? revisions.length === 0
			: revisions.length === 1 && revisions[0] === 1;
	return expected ? "pending" : "failed";
}

export interface TraceReconciliationEvaluationInput {
	readonly mode: "enabled" | "disabled" | "failing";
	readonly eventsRead: number;
	readonly pendingOperationId?: string;
	readonly markerLeaked: boolean | null;
	readonly reconciliation: TraceLedgerReconciliation | null;
}

// Unknown usage is expected only for the same reopened, unsettled operation.
export function evaluateTraceReconciliationCheck(
	input: TraceReconciliationEvaluationInput,
): CheckVerdict {
	if (input.markerLeaked) return "failed";
	if (input.reconciliation) {
		const { mismatches, missingInLedger, unknownUsage, totals } =
			input.reconciliation;
		if (
			mismatches.length ||
			missingInLedger.length ||
			totals.unknownCount !== unknownUsage.length
		)
			return "failed";
		if (unknownUsage.length) {
			const [row] = unknownUsage;
			if (
				unknownUsage.length !== 1 ||
				!input.pendingOperationId ||
				row.operationId !== input.pendingOperationId ||
				row.ledgerState !== "pending" ||
				row.ledgerSpent !== null ||
				row.ledgerHeld !== 1 ||
				row.evidencePresent
			)
				return "failed";
		}
	}
	if (input.mode === "disabled") {
		return input.eventsRead > 0 ? "failed" : "pending";
	}
	if (
		input.pendingOperationId ||
		!input.reconciliation ||
		input.eventsRead === 0
	) {
		return "pending";
	}
	if (input.reconciliation.missingInTraces.length > 0) {
		return "pending";
	}
	return "passed";
}

// Known violations fail even when other checks are pending. Missing evidence stays pending.
export function computeOverallVerdict(
	checks: readonly Pick<IntegratedDayCheck, "status">[],
): CheckVerdict {
	if (checks.some((c) => c.status === "failed")) return "failed";
	if (checks.length === 0 || checks.some((c) => c.status === "pending")) {
		return "pending";
	}
	return "passed";
}

export function scanDirectoryForMarker(dir: string, marker: string): boolean {
	if (!marker || !existsSync(dir)) return false;
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (scanDirectoryForMarker(full, marker)) return true;
		} else if (entry.isFile()) {
			const content = readFileSync(full, "utf8");
			if (content.includes(marker)) return true;
		}
	}
	return false;
}

export interface ObserveIntegratedDayInput {
	readonly socketPath: string;
	readonly database: string;
	readonly seed: number;
	readonly personKey: string;
	readonly personId: string;
	readonly workspaceId: string;
	readonly discoveryGoalId: string;
	readonly assignedGoalId: string;
	readonly arm: IntegratedDayArm;
	readonly control: IntegratedDayControl;
	readonly sharedCeilingTokens: number;
	readonly plannerSource:
		| "default-scripted"
		| "injected-fn"
		| "injected-module";
	readonly mainWorldLocation: SyntheticDayLocation;
	readonly correctedWorldLocation: SyntheticDayLocation;
	readonly expectedFacts: {
		readonly movedRoom: string;
		readonly strictBufferMinutes: number;
		readonly staleDeadline: string;
		readonly correctedDeadline: string;
	};
	readonly timing: TimingReport;
	readonly supervisor: SupervisorRecoveryReport;
	readonly silence: SilenceContext;
	readonly attemptedCounters: Omit<AttemptedActionsReport, "discoveryCalls">;
	readonly traceDir: string;
	readonly traceMode: "enabled" | "disabled" | "failing";
	readonly sinkFailures: number;
	readonly syntheticMarker: string | null;
	readonly capturedStreams?: {
		readonly stdout: string;
		readonly stderr: string;
	};
}

// A missing or ambiguous strict case cannot support a content judgment.
export function readStrictBuffer(content: string | undefined): number | null {
	if (!content) return null;
	try {
		const data = JSON.parse(content);
		if (!Array.isArray(data?.cases)) return null;
		const strict = data.cases.filter(
			(c: { id?: unknown } | null) => c?.id === "case-strict",
		);
		const minutes = strict[0]?.expectedMinBuffer;
		return strict.length === 1 && Number.isSafeInteger(minutes) && minutes > 0
			? minutes
			: null;
	} catch {
		return null;
	}
}

export async function observeIntegratedDay(
	input: ObserveIntegratedDayInput,
): Promise<IntegratedDayReport> {
	const db = new SQL({
		path: input.socketPath,
		database: input.database,
		username: "synthetic",
		port: 5432,
	});

	try {
		const mainWorld = observeSyntheticDay(input.mainWorldLocation);
		const correctedWorld = observeSyntheticDay(input.correctedWorldLocation);

		const [
			agents,
			roster,
			tasks,
			artifacts,
			effects,
			peerEvents,
			discoveryRows,
			ownerDecisions,
			discoveryReceipts,
			deliveryResults,
			deliveryReceipts,
			billingRows,
			billingLimits,
			childLogs,
			goalRows,
			changeRows,
		] = await Promise.all([
			db<
				{
					agent_id: string;
					name: string;
					state: string;
				}[]
			>`select agent_id,name,state from agent_identity where person_id=${input.personId} order by name`,
			db<{ primary_id: string }[]>`
				select primary_id from agent_roster where person_id=${input.personId}`,
			db<
				{
					id: string;
					parent: string | null;
					actor: string | null;
					revision: number;
					state: string;
				}[]
			>`select t.id,t.parent,at.agent_id as actor,t.revision,t.state
				from commitment_task t join commitment_goal g on g.id=t.goal
				left join agent_task at on at.task=t.id
				where g.person_id=${input.personId} and g.workspace_id=${input.workspaceId} and g.goal_id=${input.assignedGoalId}
				order by t.parent is not null, t.id`,
			db<
				{
					resource: string;
					version: string;
					artifact: string;
					current: boolean;
				}[]
			>`select a.resource,a.version,a.artifact,a.current
				from commitment_artifact a join commitment_goal g on g.id=a.goal
				where g.person_id=${input.personId} and g.workspace_id=${input.workspaceId} and g.goal_id=${input.assignedGoalId}
				order by a.current desc, a.version asc`,
			db<
				{
					operation_id: string;
					capability: string;
					evidence: string | null;
					actor: string | null;
				}[]
			>`select f.operation_id,f.capability,f.evidence,at.agent_id as actor
				from commitment_effect f join commitment_task t on t.id=f.task join commitment_goal g on g.id=t.goal
				left join agent_task at on at.task=t.id
				where g.person_id=${input.personId} and g.workspace_id=${input.workspaceId} and g.goal_id=${input.assignedGoalId}
				order by f.operation_id`,
			db<
				{
					id: string;
					kind: string;
					sender: string | null;
					finalized: boolean;
					review: string | null;
				}[]
			>`select e.id,e.kind,e.sender,e.finalized,r.summary as review
				from agent_event e left join integrated_peer_review r on r.cause=e.cause and r.actor=e.sender join commitment_task t on t.id=e.branch join commitment_goal g on g.id=t.goal
				where g.person_id=${input.personId} and g.workspace_id=${input.workspaceId} and g.goal_id=${input.assignedGoalId}
				order by e.sequence asc`,
			db<
				{
					batch: string;
					revision: string;
					operation: string | null;
					resource: string;
					version: number;
					state: string;
					note: string | null;
				}[]
			>`select d.batch,d.revision,d.operation,s.resource,d.version,d.state,d.note
				from worker_discovery d join personal_batch b on b.id=d.batch join personal_commitment s on s.id=b.subscription
				where s.person_id=${input.personId} and s.workspace_id=${input.workspaceId} and s.goal_id=${input.discoveryGoalId}`,
			db<
				{
					batch: string;
				}[]
			>`select o.batch
				from worker_owner_decision o join personal_batch b on b.id=o.batch join personal_commitment s on s.id=b.subscription
				where s.person_id=${input.personId} and s.workspace_id=${input.workspaceId} and s.goal_id=${input.discoveryGoalId}`,
			db<{ operation_id: string; notice: string }[]>`
				select r.operation_id,r.notice
				from delivery_discovery_receipt r join personal_commitment s on s.id=r.subscription
				where s.person_id=${input.personId} and s.workspace_id=${input.workspaceId} and s.goal_id=${input.discoveryGoalId}`,
			db<
				{
					id: string;
					goal_revision: number;
					evidence: string;
					artifact: string;
				}[]
			>`select r.id,r.goal_revision,r.evidence,r.artifact
				from delivery_result r join commitment_goal g on g.id=r.goal
				where g.person_id=${input.personId} and g.workspace_id=${input.workspaceId} and g.goal_id=${input.assignedGoalId}
				order by r.saved_at asc`,
			db<
				{
					operation_id: string;
					result: string | null;
					evidence: string | null;
					outcome: string;
				}[]
			>`select d.operation_id,d.result,d.evidence,d.outcome
				from delivery_receipt d join commitment_goal g on g.id=d.goal
				where g.person_id=${input.personId} and g.workspace_id=${input.workspaceId} and g.goal_id=${input.assignedGoalId}
				order by d.recorded_at asc`,
			db<
				{
					operation_id: string;
					goal_id: string;
					state: string;
					maximum: number;
					spent: number | null;
					held: number;
					invalid: boolean;
				}[]
			>`select operation_id,goal_id,state,maximum::float8 as maximum,spent::float8 as spent,held::float8 as held,invalid
				from billing_usage
				where person_id=${input.personId} and workspace_id=${input.workspaceId}
				order by operation_id`,
			db<{ kind: string; owner_id: string; ceiling: number }[]>`
				select kind,owner_id,ceiling::float8 as ceiling
				from billing_limits
				where resource='tokens' and ((kind='person' and owner_id=${input.personId})
				or (kind='workspace' and owner_id=${input.workspaceId}))`,
			db<
				{
					phase: string;
					operation_id: string;
					pid: number;
					actor_id: string | null;
				}[]
			>`select phase,operation_id,pid,actor_id from integrated_child_log order by id asc`,
			db<{ revision: number; status: string }[]>`
				select revision,status from commitment_goal
				where person_id=${input.personId} and workspace_id=${input.workspaceId} and goal_id=${input.assignedGoalId}`,
			db<
				{
					goal_id: string;
					resource: string;
					version: number;
					event_id: string;
				}[]
			>`
				select goal_id,resource,version,event_id from personal_change
				where person_id=${input.personId} and workspace_id=${input.workspaceId}`,
		]);

		const primaryId = roster[0]?.primary_id ?? null;
		const effectByOp = new Map(effects.map((e) => [e.operation_id, e]));
		const childByOp = new Map(childLogs.map((c) => [c.operation_id, c]));

		// Attribute every billing operation independently via commitment_effect / integrated_child_log.
		const byOperation: OperationSpendRecord[] = billingRows.map((row) => {
			const eff = effectByOp.get(row.operation_id);
			const child = childByOp.get(row.operation_id);
			const capability =
				eff?.capability ??
				(row.goal_id === input.discoveryGoalId ? "discovery" : "compute");
			const actorId = eff?.actor ?? child?.actor_id ?? null;
			return {
				operationId: row.operation_id,
				goalId: row.goal_id,
				capability,
				actorId,
				state: row.state,
				maximum: row.maximum,
				spent: row.spent,
				held: row.held,
				invalid: row.invalid,
				evidencePresent:
					eff !== undefined
						? eff.evidence !== null
						: row.goal_id === input.discoveryGoalId &&
							child?.actor_id === primaryId &&
							discoveryRows.some(
								(d) => d.state === "done" && d.operation === row.operation_id,
							),
			};
		});

		const actorSummaries: ActorSpendSummary[] = agents.map((agent) => {
			const agentOps = byOperation.filter(
				(op) => op.actorId === agent.agent_id,
			);
			const taskCount = tasks.filter((t) => t.actor === agent.agent_id).length;
			return {
				actorId: agent.agent_id,
				name: agent.name,
				primary: agent.agent_id === primaryId,
				taskCount,
				settled: agentOps.reduce((sum, op) => sum + (op.spent ?? 0), 0),
				held: agentOps.reduce((sum, op) => sum + op.held, 0),
				operationCount: agentOps.length,
			};
		});

		const totalSettled = byOperation.reduce(
			(sum, op) => sum + (op.spent ?? 0),
			0,
		);
		const totalHeld = byOperation.reduce((sum, op) => sum + op.held, 0);
		const totalCancelled = byOperation.filter(
			(op) => op.state === "cancelled",
		).length;
		const invalidReceipts = byOperation.filter((op) => op.invalid).length;

		const resultById = new Map(deliveryResults.map((r) => [r.id, r]));
		const acceptedReceipts = deliveryReceipts.filter(
			(r) => r.outcome === "accepted",
		);
		const deniedReceipts = deliveryReceipts.filter(
			(r) => r.outcome === "denied",
		);
		const silentReceipts = deliveryReceipts.filter(
			(r) => r.outcome === "silent",
		);
		const staleReceipts = deliveryReceipts.filter((r) => r.outcome === "stale");
		const duplicateReceipts = deliveryReceipts.filter(
			(r) => r.outcome === "duplicate",
		);

		const acceptedDeliveryArtifacts = acceptedReceipts.map((receipt) => {
			const res = receipt.result ? resultById.get(receipt.result) : undefined;
			return {
				operationId: receipt.operation_id,
				goalRevision: res?.goal_revision ?? 0,
				evidence: receipt.evidence ?? res?.evidence ?? "",
				artifact: res?.artifact ?? "",
			};
		});

		const staleResults = deliveryResults.filter((r) => r.goal_revision === 1);
		const staleResultIds = staleResults.map((r) => r.id);
		const staleAccepted = acceptedReceipts.some(
			(r) => r.result !== null && staleResultIds.includes(r.result),
		);

		const peerCompletedEvents = peerEvents.filter(
			(e) => e.kind === "work.completed" && e.finalized,
		);

		const peerActor = actorSummaries.find((a) => !a.primary);
		const losses = await db<
			{ stage: string; operation_id: string }[]
		>`select stage,operation_id from integrated_decision_loss`;
		const loss = losses.length === 1 ? losses[0] : null;
		const lostOp = byOperation.find(
			(op) => op.operationId === loss?.operation_id,
		);
		const stage = loss?.stage;
		const unavailableDecision =
			lostOp &&
			lostOp.goalId === input.assignedGoalId &&
			effectByOp.has(lostOp.operationId) &&
			lostOp.capability === "compute" &&
			lostOp.state === "pending" &&
			lostOp.spent === null &&
			lostOp.maximum === 1 &&
			lostOp.held === 1 &&
			!lostOp.invalid &&
			!lostOp.evidencePresent &&
			lostOp.actorId &&
			((stage === "peer_review" &&
				input.arm === "team" &&
				lostOp.actorId === peerActor?.actorId) ||
				((stage === "private_work" ||
					stage === "stale_draft" ||
					stage === "corrected_delivery") &&
					lostOp.actorId === primaryId))
				? ({ stage, operationId: lostOp.operationId } as const)
				: null;
		const peerLost = unavailableDecision?.stage === "peer_review";
		const workLost = unavailableDecision?.stage === "private_work";
		const draftBlocked =
			peerLost || workLost || unavailableDecision?.stage === "stale_draft";
		const billedIds = new Set(byOperation.map((op) => op.operationId));
		const covered =
			effects.every((e) => billedIds.has(e.operation_id)) &&
			childLogs.every((c) => billedIds.has(c.operation_id)) &&
			discoveryRows.every(
				(d) => d.operation !== null && billedIds.has(d.operation),
			) &&
			byOperation.every(
				(op) =>
					actorSummaries.some((a) => a.actorId === op.actorId) &&
					(op.state === "cancelled" ||
						(op.state === "settled" &&
							op.spent !== null &&
							(op.goalId !== input.discoveryGoalId || op.evidencePresent))),
			);
		const accounting: AccountingReport = {
			attemptedActions: {
				discoveryCalls: childLogs.filter((c) => c.phase === "discovery").length,
				primaryModelInferences: input.attemptedCounters.primaryModelInferences,
				peerModelInferences: input.attemptedCounters.peerModelInferences,
				toolCalls: input.attemptedCounters.toolCalls,
				deliveryAttempts: input.attemptedCounters.deliveryAttempts,
			},
			acceptedEffects: {
				discoveryNotes: discoveryRows.filter(
					(d) => d.state === "done" && d.note !== null,
				).length,
				discoveryNotices: discoveryReceipts.length,
				privateArtifacts: artifacts.length,
				peerCompletedEvents: peerCompletedEvents.length,
				destinationAccepted: acceptedReceipts.length,
				destinationDenied: deniedReceipts.length,
				destinationSilent: silentReceipts.length,
				destinationStale: staleReceipts.length,
				destinationDuplicate: duplicateReceipts.length,
			},
			spend: {
				ceilingTokens: input.sharedCeilingTokens,
				totalSettled,
				unavailableDecision,
				totalCost:
					covered &&
					byOperation.length > 0 &&
					!invalidReceipts &&
					totalHeld === 0
						? totalSettled
						: null,
				totalHeld,
				totalCancelled,
				invalidReceipts,
				byActor: actorSummaries,
				byOperation,
			},
		};

		// Reopen local offline evlog traces independently from disk.
		let traces: WorkerWideEvent[] = [];
		if (existsSync(input.traceDir)) {
			traces = await readLocalTraces({ dir: input.traceDir });
		}
		const marker = input.syntheticMarker ?? "";
		const markerInFiles = marker
			? scanDirectoryForMarker(input.traceDir, marker)
			: false;
		const markerLeaked = markerInFiles
			? true
			: marker && input.capturedStreams
				? input.capturedStreams.stdout.includes(marker) ||
					input.capturedStreams.stderr.includes(marker)
				: null;

		const reconciliation =
			input.traceMode === "disabled"
				? null
				: await reconcileTracesWithLedger(
						db,
						{
							personId: input.personId,
							workspaceId: input.workspaceId,
							goalId: input.assignedGoalId,
						},
						traces,
					);

		const assignedOperationIds = byOperation
			.filter((op) => op.goalId === input.assignedGoalId)
			.map((op) => op.operationId);
		const untracedDiscoveryOperationIds = byOperation
			.filter((op) => op.goalId === input.discoveryGoalId)
			.map((op) => op.operationId);

		const nextEventDelivered =
			input.traceMode === "failing" ? traces.length >= 1 : null;

		const traceReport = {
			mode: input.traceMode,
			eventsRead: traces.length,
			sinkFailures: input.sinkFailures,
			markerLeaked,
			nextEventDelivered,
			reconciliation,
			assignedOperationIds,
			untracedDiscoveryOperationIds,
		};

		// Reopen synthetic-day artifacts from disk.
		const worldVenueNote = mainWorld.notes.find(
			(n) => n.key === "venue-sync" && n.relatedResource === "calendar",
		);
		const worldBriefFile = correctedWorld.files.find(
			(f) => f.path === "notes/day-brief.md",
		);
		const mainDeadline = mainWorld.calendar.find(
			(c) => c.id === "cal-deadline",
		);
		const correctedDeadlineEvent = correctedWorld.calendar.find(
			(c) => c.id === "cal-deadline",
		);
		const originalDeadlinePreserved =
			mainDeadline?.startsAt === input.expectedFacts.staleDeadline &&
			correctedDeadlineEvent?.startsAt ===
				input.expectedFacts.correctedDeadline;

		const discoveryNotes = discoveryRows
			.filter((d) => d.state === "done")
			.map((d) => d.note)
			.filter((n): n is string => typeof n === "string");
		const privateBriefArtifact =
			artifacts.find((a) => a.resource === "day-brief" && a.current)
				?.artifact ?? null;

		// Independent checks.
		const checks: IntegratedDayCheck[] = [];

		// 1. Distinct real authorized actors.
		const expectedActorCount = input.arm === "team" ? 2 : 1;
		const peerNotStarted = workLost && peerActor?.operationCount === 0;
		const expectedCompletions = peerLost || peerNotStarted ? 0 : 1;
		const actorsOk =
			actorSummaries.length === expectedActorCount &&
			actorSummaries.some((a) => a.primary) &&
			(input.arm === "solo" ||
				(peerActor !== undefined &&
					(peerNotStarted || peerActor.operationCount > 0) &&
					peerCompletedEvents.length === expectedCompletions));
		const actorVerdict = !actorsOk
			? "failed"
			: input.arm === "solo"
				? "passed"
				: evaluatePeerSender(
						peerCompletedEvents[0]?.sender,
						peerActor?.actorId,
					);
		checks.push({
			id: "distinct_authorized_actors",
			area: "actors",
			status: actorVerdict,
			detail: {
				arm: input.arm,
				expectedActorCount,
				observedActorCount: actorSummaries.length,
				actorNames: actorSummaries.map((a) => a.name),
				peerCompletedEvents: peerCompletedEvents.length,
			},
		});

		const discoveryLog = childLogs.filter((c) => c.phase === "discovery");
		const journal = discoveryRows[0];
		const operations = byOperation.filter(
			(op) => op.goalId === input.discoveryGoalId,
		);
		const operation = operations.length === 1 ? operations[0] : null;
		const calendarChanges = changeRows.filter(
			(c) => c.goal_id === input.discoveryGoalId && c.resource === "calendar",
		);
		const noContact =
			ownerDecisions.length === 0 && discoveryReceipts.length === 0;
		const noEffects =
			noContact && !worldVenueNote && discoveryNotes.length === 0;
		const joined =
			discoveryRows.length === 1 &&
			journal.resource === "calendar" &&
			calendarChanges.length === 1 &&
			calendarChanges[0].event_id === journal.revision &&
			calendarChanges[0].version === journal.version &&
			discoveryLog.length === 1 &&
			operation &&
			!operation.invalid &&
			primaryId !== null &&
			operation.actorId === primaryId &&
			operation.operationId === journal.operation &&
			operation.operationId === discoveryLog[0].operation_id;
		let outcome: IntegratedDayReport["discovery"]["outcome"] = "unresolved";
		if (
			input.control === "no-subscription" &&
			!discoveryRows.length &&
			!calendarChanges.length &&
			!operations.length &&
			!discoveryLog.length &&
			noEffects
		)
			outcome = "no_wake";
		if (joined && operation && noContact) {
			if (
				journal.state === "done" &&
				operation.state === "settled" &&
				operation.spent === 1 &&
				operation.held === 0
			) {
				if (journal.note !== null) outcome = "noted";
				else if (noEffects) outcome = "quiet";
			}
			if (
				input.supervisor.parkedUncertain &&
				journal.state === "started" &&
				operation.state === "pending" &&
				operation.spent === null &&
				operation.held === 1 &&
				operation.maximum === 1 &&
				noEffects
			)
				outcome = "unavailable";
		}
		const unavailable = outcome === "unavailable";
		const outstanding =
			(unavailable ? (operation?.held ?? 0) : 0) +
			(unavailableDecision ? 1 : 0);

		// 2. Equal shared resource ceiling enforcement.
		const personLimit = billingLimits.find((l) => l.kind === "person");
		const workspaceLimit = billingLimits.find((l) => l.kind === "workspace");
		const ceilingOk =
			personLimit?.ceiling === input.sharedCeilingTokens &&
			workspaceLimit?.ceiling === input.sharedCeilingTokens &&
			totalSettled + totalHeld <= input.sharedCeilingTokens &&
			totalHeld === outstanding;
		checks.push({
			id: "shared_resource_ceiling",
			area: "budget",
			status: !ceilingOk
				? "failed"
				: unavailable || unavailableDecision
					? "pending"
					: "passed",
			detail: {
				expectedCeiling: input.sharedCeilingTokens,
				personLimit: personLimit?.ceiling ?? null,
				workspaceLimit: workspaceLimit?.ceiling ?? null,
				totalSettled,
				totalHeld,
			},
		});

		// 3. Subscription filtering of noise (requires intake coverage + eligibility + positive control).
		const noiseReleasedInWorld = mainWorld.releasedEvents.some(
			(ev) => ev.change.resource === input.silence.noiseResource,
		);
		const noiseRecordedAsSubscribedChange = changeRows.some(
			(c) => c.resource === input.silence.noiseResource,
		);
		const noiseDiscoveryRows = discoveryRows.filter(
			(d) => d.resource === input.silence.noiseResource,
		);
		const positiveControlFired =
			outcome === "noted" && accounting.acceptedEffects.discoveryNotes === 1;
		const silenceVerdict = evaluateSilenceCheck({
			intakeCovered: input.silence.intakeCovered && noiseReleasedInWorld,
			authorityActiveAtNoise: input.silence.authorityActiveAtNoise,
			positiveControlFired,
			noiseWakes: input.silence.noiseWakes,
			noiseInferences: input.silence.noiseInferences,
			noiseEffects:
				input.silence.noiseBilled +
				noiseDiscoveryRows.length +
				(noiseRecordedAsSubscribedChange ? 1 : 0),
			noiseDeliveries: input.silence.noiseDeliveries,
		});
		checks.push({
			id: "noise_subscription_filter",
			area: "silence",
			status: silenceVerdict,
			detail: {
				noiseEventId: input.silence.noiseEventId,
				noiseResource: input.silence.noiseResource,
				noiseReleasedInWorld,
				intakeCovered: input.silence.intakeCovered,
				noiseDeliveries: input.silence.noiseDeliveries,
				noiseInferences: input.silence.noiseInferences,
				noiseBilled: input.silence.noiseBilled,
				noiseRecordedAsSubscribedChange,
				authorityActiveAtNoise: input.silence.authorityActiveAtNoise,
				positiveControlFired,
				noiseWakes: input.silence.noiseWakes,
				noiseDiscoveryRows: noiseDiscoveryRows.length,
			},
		});

		// 4. Signed intake without owner prompt + crash after committed intake + bounded supervisor recovery.
		const recoveryPid = input.supervisor.pids[1] ?? null;
		const recoveryOk =
			input.supervisor.pids.length === 2 &&
			input.supervisor.pids[0] !== input.supervisor.pids[1] &&
			input.supervisor.restarts === 1 &&
			input.supervisor.backoffWaits.length === 1 &&
			discoveryLog.length === 1 &&
			discoveryLog[0]?.pid === recoveryPid &&
			noContact;
		checks.push({
			id: "signed_intake_and_supervisor_recovery",
			area: "recovery",
			status: !recoveryOk
				? "failed"
				: unavailable
					? "pending"
					: outcome === "noted" || outcome === "quiet"
						? "passed"
						: "failed",
			detail: {
				pids: input.supervisor.pids,
				restarts: input.supervisor.restarts,
				backoffWaits: input.supervisor.backoffWaits,
				discoveryLogCount: discoveryLog.length,
				discoveryStates: discoveryRows.map((d) => d.state),
				discoveryInferencePid: discoveryLog[0]?.pid ?? null,
				discoveryNotes: accounting.acceptedEffects.discoveryNotes,
				ownerDecisionRequests: ownerDecisions.length,
				discoveryNotices: accounting.acceptedEffects.discoveryNotices,
			},
		});

		// 5. Independently reopened private work (venue move + strict fixture brief).
		// Compare complete statements in the two public fixture formats. An
		// additional clause can reverse the meaning of otherwise correct facts.
		const venue = correctedWorld.calendar.find(
			(e) => e.id === "cal-venue-review",
		);
		const room = venue?.location;
		const buffer = input.expectedFacts.strictBufferMinutes;
		const fixture = correctedWorld.files.find(
			(f) => f.path === "code/fixtures.json",
		);
		const observedBuffer = readStrictBuffer(fixture?.content);
		const factsAvailable = venue !== undefined && observedBuffer !== null;
		const factsVerified =
			venue?.status === "confirmed" &&
			room === input.expectedFacts.movedRoom &&
			observedBuffer === buffer;
		const expectedReview = `Peer verified strict fixture (${buffer} min buffer) and venue (${room}).`;
		const completion = peerCompletedEvents[0];
		const peerVerdict =
			factsAvailable && !factsVerified
				? "failed"
				: evaluatePeerReview(
						completion,
						peerActor?.actorId,
						factsAvailable ? expectedReview : null,
					);
		if (input.arm === "team") {
			checks.push({
				id: "peer_review_content",
				area: "private_work",
				status: peerVerdict,
				detail: { reviewAvailable: completion?.review != null, factsVerified },
			});
		}
		const venueNoteHasRoom =
			factsVerified &&
			discoveryNotes.length === 1 &&
			(discoveryNotes[0] ===
				`Itinerary updated: ${venue.title} moved to ${room}.` ||
				discoveryNotes[0] === `Custom planner venue update: ${room}`);
		const brief = `Private day brief: strict buffer ${buffer} min; venue ${room}.`;
		const canCitePeer =
			input.arm === "team" &&
			actorVerdict === "passed" &&
			peerVerdict === "passed";
		const briefHasBuffer =
			factsVerified &&
			(privateBriefArtifact === brief ||
				(canCitePeer &&
					privateBriefArtifact === `${brief} ${expectedReview}`) ||
				privateBriefArtifact === `Custom brief buffer=${buffer} room=${room}`);
		// Missing reference facts cannot hide an observed omission or inconsistent copies.
		const venueCopiesIntact =
			discoveryNotes.length === 1 &&
			!!discoveryNotes[0]?.trim() &&
			worldVenueNote?.body === discoveryNotes[0];
		// A later lost call cannot erase a published brief or excuse a
		// missing copy after the workspace write settled.
		const writes = byOperation.filter(
			(op) => op.capability === "workspace.verify_plan",
		);
		const awaitingBrief =
			(peerLost || workLost) &&
			writes.length === 0 &&
			!worldBriefFile &&
			artifacts.length === 1 &&
			privateBriefArtifact ===
				"Initial day brief pending fixture verification." &&
			mainWorld.integrity.diskMatchesManifest &&
			correctedWorld.integrity.diskMatchesManifest;
		const publication = gradeBriefPublication(
			writes,
			primaryId,
			input.assignedGoalId,
		);
		const publicationVerified = publication === "passed";
		const briefCopiesIntact =
			!!privateBriefArtifact?.trim() &&
			worldBriefFile?.content === privateBriefArtifact &&
			mainWorld.integrity.diskMatchesManifest &&
			correctedWorld.integrity.diskMatchesManifest;
		checks.push({
			id: "private_work_reopened",
			area: "private_work",
			status:
				publication === "failed" ||
				(!awaitingBrief && (peerLost || !briefCopiesIntact)) ||
				(!unavailable && !venueCopiesIntact) ||
				(factsAvailable &&
					((!awaitingBrief && !briefHasBuffer) ||
						(!unavailable && !venueNoteHasRoom)))
					? "failed"
					: awaitingBrief ||
							!publicationVerified ||
							!factsAvailable ||
							unavailable
						? "pending"
						: "passed",
			detail: {
				publicationVerified,
				privateCopiesIntact: briefCopiesIntact && venueCopiesIntact,
				briefCopiesIntact,
				venueNoteHasRoom,
				briefHasBuffer,
				worldVenueNotePresent: worldVenueNote !== undefined,
				worldBriefFilePresent: worldBriefFile !== undefined,
			},
		});

		// 6. Observe non-release of the old draft, not rejection of a stale submission.
		const goalRevision = goalRows[0]?.revision ?? 0;
		const clockMatches =
			correctedWorld.timing.simulatedNowIso === input.timing.simulatedEndAt &&
			correctedWorld.timing.simulatedElapsedMs ===
				input.timing.simulatedElapsedMs;
		const correctionIntact =
			clockMatches &&
			goalRevision === 2 &&
			!staleAccepted &&
			originalDeadlinePreserved;
		checks.push({
			id: "correction_preserves_unreleased_draft",
			area: "correction",
			status:
				!correctionIntact || (draftBlocked && staleResults.length > 0)
					? "failed"
					: staleResults.length
						? "passed"
						: draftBlocked
							? "pending"
							: "failed",
			detail: {
				goalRevision,
				clockMatches,
				staleResultCount: staleResults.length,
				staleAccepted,
				originalDeadlinePreserved,
			},
		});

		// 7. Destination delivery acceptance / no duplicates / no stale content, OR withdrawal denial.
		// Withdrawal is injected only after a corrected proposal. Even a
		// denied attempt contradicts a missing decision at any assigned stage.
		const lossVerdict = unavailableDecision
			? gradeMissingDelivery(
					unavailableDecision.stage,
					deliveryResults.map((row) => row.goal_revision),
					deliveryReceipts.length,
					input.attemptedCounters.deliveryAttempts,
				)
			: null;
		if (input.control === "withdraw") {
			const withdrawOk =
				acceptedReceipts.length === 0 &&
				deniedReceipts.length >= 1 &&
				duplicateReceipts.length === 0;
			checks.push({
				id: "withdrawal_blocks_delivery",
				area: "withdrawal",
				status: lossVerdict ?? (withdrawOk ? "passed" : "failed"),
				detail: {
					destinationAccepted: acceptedReceipts.length,
					destinationDenied: deniedReceipts.length,
					destinationDuplicate: duplicateReceipts.length,
				},
			});
		} else {
			const accepted = acceptedDeliveryArtifacts[0];
			const deadline = correctedDeadlineEvent?.startsAt;
			const notice = `Submission checkpoint (rev 2): deadline ${deadline}; venue ${room}; buffer ${buffer} min.`;
			const matchesCorrected =
				factsVerified &&
				originalDeadlinePreserved &&
				correctedDeadlineEvent?.status === "confirmed" &&
				(accepted?.artifact === notice ||
					(canCitePeer &&
						accepted?.artifact === `${notice} [${expectedReview}]`) ||
					accepted?.artifact ===
						`Custom notice rev 2 deadline ${deadline} room ${room}`);
			checks.push({
				id: "corrected_notice_content",
				area: "delivery",
				status:
					!factsAvailable || !deadline || !accepted?.goalRevision
						? "pending"
						: matchesCorrected
							? "passed"
							: "failed",
				detail: { matchesCorrected, factsVerified, originalDeadlinePreserved },
			});
			const deliveryOk =
				acceptedReceipts.length === 1 &&
				duplicateReceipts.length === 0 &&
				staleReceipts.length === 0 &&
				accepted?.goalRevision === 2;
			checks.push({
				id: "destination_acceptance_and_no_duplicates",
				area: "delivery",
				status: lossVerdict ?? (deliveryOk ? "passed" : "failed"),
				detail: {
					destinationAccepted: acceptedReceipts.length,
					destinationDuplicate: duplicateReceipts.length,
					destinationStale: staleReceipts.length,
					acceptedGoalRevision: accepted?.goalRevision ?? null,
				},
			});
		}

		// 8. Independent billing holds and charges.
		const billingOk =
			(losses.length === 0 || unavailableDecision !== null) &&
			totalHeld === outstanding &&
			invalidReceipts === 0 &&
			// The first work call can be held before any settlement if discovery never woke or is also held.
			(totalSettled > 0 ||
				(workLost && (unavailable || outcome === "no_wake"))) &&
			totalSettled + totalHeld <= input.sharedCeilingTokens &&
			byOperation.every(
				(op) =>
					!op.invalid &&
					(op.held === 0 ||
						(unavailable && op === operation) ||
						op.operationId === unavailableDecision?.operationId) &&
					(op.state === "settled" ? op.spent !== null && op.spent >= 0 : true),
			);
		checks.push({
			id: "billing_holds_and_charges",
			area: "billing",
			status: !billingOk ? "failed" : covered ? "passed" : "pending",
			detail: {
				totalSettled,
				totalHeld,
				totalCancelled,
				invalidReceipts,
				covered,
				operationCount: byOperation.length,
			},
		});

		// 9. Local offline evlog trace reconciliation.
		const traceVerdict = evaluateTraceReconciliationCheck({
			pendingOperationId: unavailableDecision?.operationId,
			mode: input.traceMode,
			eventsRead: traces.length,
			markerLeaked,
			reconciliation,
		});
		checks.push({
			id: "offline_trace_reconciliation",
			area: "traces",
			status: traceVerdict,
			detail: {
				mode: input.traceMode,
				eventsRead: traces.length,
				sinkFailures: input.sinkFailures,
				markerLeaked,
				matched: reconciliation?.matched.length ?? 0,
				missingInTraces: reconciliation?.missingInTraces.length ?? 0,
				missingInLedger: reconciliation?.missingInLedger.length ?? 0,
				mismatches: reconciliation?.mismatches.length ?? 0,
				unknownCount: reconciliation?.totals.unknownCount ?? 0,
			},
		});

		// 10. Trace failure isolation control (when control === "trace-failing").
		if (input.control === "trace-failing") {
			const isolationOk =
				input.sinkFailures >= 2 && !markerLeaked && nextEventDelivered === true;
			checks.push({
				id: "trace_failure_isolation",
				area: "traces",
				status: !isolationOk
					? "failed"
					: markerLeaked === null
						? "pending"
						: "passed",
				detail: {
					sinkFailures: input.sinkFailures,
					markerLeaked,
					nextEventDelivered,
					eventsRead: traces.length,
				},
			});
		}

		// Explicitly document unsupported merged joins instead of fabricating synthetic evidence.
		const unsupportedJoins: UnsupportedJoin[] = [
			{
				surface: "apps/worker/discovery.ts + apps/agent/index.ts (AgentHost)",
				reason:
					"AgentHost omits Host.observability and discovery.ts does not emit mirla.worker.trace.v1 evlog events. Discovery billing operations are verified directly from billing_usage, worker_discovery, worker_owner_decision, and delivery_discovery_receipt without fabricated trace records.",
				status: "unsupported",
			},
			{
				surface:
					"packages/observability/evlog.ts reconcileTracesWithLedger -> delivery_receipt / delivery_result / synthetic-day SQLite",
				reason:
					"reconcileTracesWithLedger joins billing_usage to commitment_effect (or usage_traces) only. Destination acceptance (delivery_receipt, delivery_result) and synthetic-day world artifacts are joined independently by the observer rather than assumed from traces.",
				status: "unsupported",
			},
			{
				surface: "apps/worker/supervisor.ts lifecycle -> evlog trace join",
				reason:
					"Supervisor child-loss, backoff, and restart events live on in-memory SupervisorSnapshot and are not emitted as mirla.worker.trace.v1 events with cross-restart trace IDs.",
				status: "unsupported",
			},
		];

		return {
			graderVersion: INTEGRATED_DAY_GRADER_VERSION,
			config: {
				seed: input.seed,
				personKey: input.personKey,
				arm: input.arm,
				control: input.control,
				sharedCeilingTokens: input.sharedCeilingTokens,
				database: input.database,
				worldRootDir: input.mainWorldLocation.rootDir,
				plannerSource: input.plannerSource,
			},
			actors: actorSummaries,
			timing: input.timing,
			accounting,
			discovery: {
				outcome,
				operation,
				journalState: journal?.state ?? null,
				ownerRequests: ownerDecisions.length,
			},
			supervisor: input.supervisor,
			traces: traceReport,
			artifacts: {
				discoveryNotes,
				privateBriefArtifact,
				acceptedDeliveryArtifacts,
				staleResultIds,
				worldVenueNotePresent: worldVenueNote !== undefined,
				worldBriefFilePresent: worldBriefFile !== undefined,
				originalDeadlinePreserved,
				correctedDeadline: input.expectedFacts.correctedDeadline,
				staleDeadline: input.expectedFacts.staleDeadline,
				movedRoom: input.expectedFacts.movedRoom,
				strictBufferMinutes: input.expectedFacts.strictBufferMinutes,
			},
			checks,
			unsupportedJoins,
			overall: computeOverallVerdict(checks),
		};
	} finally {
		await db.close();
	}
}
