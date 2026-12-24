import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import {
	assertDecisionProvenanceRedacted,
	createDecisionReceiptSink,
	DECISION_PROVENANCE_SCHEMA,
	DECISION_RECEIPT_SCHEMA,
	type DecisionReasonCode,
	type DecisionReceipt,
	sanitizeDecisionReceipt,
} from "./decision-provenance";
import { WORKER_TRACE_SCHEMA } from "./evlog";
import {
	exportOwnerAuditJson,
	OWNER_AUDIT_SCHEMA,
	type OwnerAuditExport,
	readOwnerAudit,
	verifyOwnerAuditExport,
} from "./owner-audit";
import {
	applyLocalAuditMigrations,
	insertBillingAndTrace,
	seedOwnerAccount,
	syntheticWorkerTraceEvent,
} from "./owner-audit-fixtures";
import {
	createDecisionProvenanceAdapter,
	DEFAULT_DECISION_PROVENANCE_SOURCE_ID,
} from "./owner-audit-provenance";

const socket = process.env.MIRLA_TEST_SOCKET;
const port = Number(process.env.PGPORT || 5432);
const PG_TEST = Boolean(socket);

const AGENT_REV_UUID = "11111111-1111-4111-8111-111111111111";
const FENCE_UUID = "22222222-2222-4222-8222-222222222222";
const APPROVAL_UUID = "33333333-3333-4333-8333-333333333333";

function connectDb(database: string): SQL {
	return new SQL({
		path: socket,
		port,
		username: process.env.PGUSER ?? "synthetic",
		database,
		max: 4,
	});
}

async function createIsolatedDatabase(
	admin: SQL,
	name: string,
): Promise<{ db: SQL; cleanup: () => Promise<void> }> {
	await admin.unsafe(`CREATE DATABASE "${name}"`);
	const db = connectDb(name);
	await applyLocalAuditMigrations(db);
	return {
		db,
		cleanup: async () => {
			await db.close();
			await admin.unsafe(
				`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}' AND pid <> pg_backend_pid()`,
			);
			await admin.unsafe(`DROP DATABASE IF EXISTS "${name}"`);
		},
	};
}

async function assignAgentExecution(
	db: SQL,
	input: {
		executionId: string;
		personId: string;
		agentId: string;
		agentRevision?: string;
	},
): Promise<string> {
	const rev = input.agentRevision ?? AGENT_REV_UUID;
	await db`
		INSERT INTO agent_assignment(execution_id, person_id, agent_id, agent_revision)
		VALUES (${input.executionId}::uuid, ${input.personId}, ${input.agentId}::uuid, ${rev}::uuid)
		ON CONFLICT (execution_id) DO NOTHING`;
	return rev;
}

async function insertWorkerReceipt(
	db: SQL,
	operationId: string,
	evidence = "worker-proof-1",
): Promise<void> {
	await db`
		INSERT INTO worker_receipt(operation_id, evidence)
		VALUES (${operationId}, ${evidence})
		ON CONFLICT (operation_id) DO NOTHING`;
}

function makeBrokerEvidenceJson(
	brokerReceiptId: string,
	outcome: "completed" | "denied" | "expired" | "revoked" | "failed",
	capability: string,
): string {
	return JSON.stringify({
		id: brokerReceiptId,
		operation: capability,
		outcome,
	});
}

function makeVerifiedBrokerReceipt(input: {
	decisionId: string;
	recordedAt: string;
	operationId: string;
	personId: string;
	workspaceId: string;
	goalId: string;
	executionId: string;
	agentId: string;
	agentRevision: string;
	taskId: string;
	sourceId?: string | null;
	brokerReceiptId?: string | null;
	brokerOutcome?:
		| "completed"
		| "denied"
		| "expired"
		| "revoked"
		| "failed"
		| null;
	outcome?: "allow" | "deny" | "pending_approval" | "refusal";
	reasonCode?: DecisionReasonCode;
	capability?: string;
}): DecisionReceipt {
	const brokerOutcome =
		input.brokerOutcome === undefined ? "completed" : input.brokerOutcome;
	const brokerReceiptId =
		input.brokerReceiptId === undefined ? null : input.brokerReceiptId;
	return sanitizeDecisionReceipt({
		decisionId: input.decisionId,
		recordedAt: input.recordedAt,
		operationId: input.operationId,
		surface: "capability_broker",
		outcome: input.outcome ?? "allow",
		reasonCode: input.reasonCode ?? "broker_completed",
		scope: {
			personId: input.personId,
			workspaceId: input.workspaceId,
			goalId: input.goalId,
		},
		trigger: {
			mode: "wake",
			turnTrigger: "change",
			claimReason: "wake",
			triggerId: "trig-prov-1",
		},
		actor: {
			executionId: input.executionId,
			agentId: input.agentId,
			agentRevision: input.agentRevision,
			rootAgentId: input.agentId,
			role: "primary",
			narrowerThanRoot: false,
			taskId: input.taskId,
			fence: FENCE_UUID,
			sourceId: input.sourceId ?? null,
		},
		versions: {
			policyId: "policy-main",
			policyRevision: "pol-rev-1",
			grantRevision: "1",
			goalRevision: 1,
			taskRevision: 1,
			rosterRevision: "roster-1",
		},
		approval: {
			required: false,
			status: "not_required",
		},
		cost: {
			resource: "toolCalls",
			reportedMaximum: 1,
		},
		effect: {
			capability: input.capability ?? "calendar.write",
			brokerReceiptId,
			brokerOutcome,
			adapterInvoked:
				brokerOutcome === null ? null : brokerOutcome !== "denied",
		},
	});
}

describe.skipIf(!PG_TEST)(
	"PA-12/16/18 live DecisionProvenanceAdapter wiring with disposable PostgreSQL",
	() => {
		let admin: SQL;

		beforeAll(() => {
			admin = connectDb("postgres");
		});

		afterAll(async () => {
			await admin.close();
		});

		test("solo owner clean verified operation + quiet period + deterministic export and recomputation", async () => {
			const { db, cleanup } = await createIsolatedDatabase(
				admin,
				"mirla_prov_solo_clean",
			);
			const tmpDir = mkdtempSync(join(tmpdir(), "mirla-prov-solo-"));
			const decisionDir = join(tmpDir, "decisions");
			const traceDir = join(tmpDir, "traces");
			const clock = () => new Date("2026-12-22T12:30:00.000Z");

			try {
				const owner = await seedOwnerAccount(db, {
					personId: "owner-prov-solo",
					sessionId: "sess-prov-solo",
					workspaceId: "ws-prov-solo",
					goalId: "goal-prov-solo",
					expiresAt: new Date("2026-12-23T00:00:00.000Z"),
				});
				const agentRev = await assignAgentExecution(db, {
					executionId: owner.executionId,
					personId: owner.personId,
					agentId: owner.primaryAgentId,
				});

				const opId = "op-solo-verified-1";
				const brokerReceiptId = "brk-solo-verified-1";
				const opTime = new Date("2026-12-22T10:15:00.000Z");

				await insertBillingAndTrace(db, {
					operationId: opId,
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 1,
					spent: 1,
					recordedAt: opTime,
					evidenceId: brokerReceiptId,
					taskId: owner.rootTaskId,
					capability: "calendar.write",
					effectEvidence: makeBrokerEvidenceJson(
						brokerReceiptId,
						"completed",
						"calendar.write",
					),
				});
				await insertWorkerReceipt(db, opId, "wr-solo-verified-1");

				// Write real local decision receipt + local worker wide event
				const decisionSink = createDecisionReceiptSink({
					enabled: true,
					sink: { kind: "fs", dir: decisionDir },
				});
				const writtenDecision = await decisionSink.record(
					makeVerifiedBrokerReceipt({
						decisionId: "dec-solo-verified-1",
						recordedAt: opTime.toISOString(),
						operationId: opId,
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
						executionId: owner.executionId,
						agentId: owner.primaryAgentId,
						agentRevision: agentRev,
						taskId: owner.rootTaskId,
						brokerReceiptId,
					}),
				);
				expect(writtenDecision).not.toBeNull();

				mkdirSync(traceDir, { recursive: true });
				const wideEvent = syntheticWorkerTraceEvent({
					timestamp: opTime.toISOString(),
					turnId: "turn-solo-verified-1",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					sourceId: null,
					outcome: "complete",
					operations: [
						{
							operationId: opId,
							parentOperationId: null,
							kind: "tool",
							attempted: true,
							guardPassed: "yes",
							reportedActual: 1,
							ledgerResource: "toolCalls",
							ledgerState: "settled",
							ledgerMaximum: 1,
							ledgerSpent: 1,
							ledgerHeld: 0,
							ledgerReleased: 0,
							ledgerInvalid: false,
							evidencePresent: true,
							effectStatus: "verified",
						},
					],
				});
				wideEvent.lineage.executionId = owner.executionId;
				wideEvent.lineage.taskId = owner.rootTaskId;
				wideEvent.lineage.agentRevision = agentRev;
				wideEvent.lineage.fence = FENCE_UUID;
				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					`${JSON.stringify(wideEvent)}${String.fromCharCode(10)}`,
					"utf8",
				);

				const reader = {
					personId: owner.personId,
					credential: { kind: "session" as const, sessionId: owner.sessionId },
				};
				const adapter = createDecisionProvenanceAdapter({
					db,
					reader,
					decisionDir,
					traceDir,
					clock,
				});
				expect(adapter.sourceId).toBe(DEFAULT_DECISION_PROVENANCE_SOURCE_ID);

				// 1. Direct adapter read verifies mapped provenance metadata fidelity
				const directBatch = await adapter.read({
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					start: new Date("2026-12-22T09:00:00.000Z"),
					end: new Date("2026-12-22T12:00:00.000Z"),
				});
				expect(directBatch.receipts).toHaveLength(1);
				expect(directBatch.coverage).toEqual([
					{
						sourceId: DEFAULT_DECISION_PROVENANCE_SOURCE_ID,
						coveredStart: "2026-12-22T09:00:00.000Z",
						coveredEnd: "2026-12-22T12:00:00.000Z",
						complete: true,
					},
				]);
				const mapped = directBatch.receipts[0];
				expect(mapped?.receiptId).toBe("dec-solo-verified-1");
				expect(mapped?.kind).toBe("change");
				expect(mapped?.status).toBe("accepted");
				expect(mapped?.evidenceRef).toBe(brokerReceiptId);
				expect(mapped?.metadata?.schema).toBe(DECISION_PROVENANCE_SCHEMA);
				expect(mapped?.metadata?.proofStatus).toBe("verified");
				expect(mapped?.metadata?.sideEffectOccurred).toBe(true);
				expect(mapped?.metadata?.effectStatus).toBe("verified");
				expect(mapped?.metadata?.decisionOutcome).toBe("allow");
				const refs = mapped?.metadata?.evidenceRefs as Record<string, unknown>;
				expect(refs.brokerReceiptId).toBe(brokerReceiptId);
				expect(refs.workerReceiptId).toBe(opId);

				// 2. End-to-end readOwnerAudit -> exportOwnerAuditJson -> verifyOwnerAuditExport
				const auditOptions = {
					db,
					reader,
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range: {
						start: "2026-12-22T09:00:00.000Z",
						end: "2026-12-22T12:00:00.000Z",
					},
					traceSource: { dir: traceDir, sourceId: "solo-traces" },
					decisionAdapter: adapter,
					clock,
				};
				const res1 = await readOwnerAudit(auditOptions);
				const res2 = await readOwnerAudit(auditOptions);
				expect(res1.ok).toBe(true);
				expect(res2.ok).toBe(true);
				if (!res1.ok || !res2.ok) return;

				const audit = res1.audit;
				expect(audit.schema).toBe(OWNER_AUDIT_SCHEMA);
				expect(audit.summary.completeness).toBe("complete");
				expect(audit.retentionGaps).toHaveLength(0);
				expect(audit.provenance.discrepancies).toHaveLength(0);
				expect(
					audit.records.changes.some(
						(c) =>
							c.kind === "decision_change" &&
							c.status === "accepted" &&
							c.verification === "verified" &&
							c.provenance.recordId === "dec-solo-verified-1",
					),
				).toBe(true);

				// Deterministic digest across repeated exports
				expect(res1.audit.digest).toBe(res2.audit.digest);
				const exportedJson = exportOwnerAuditJson(audit);
				const verification = await verifyOwnerAuditExport(
					JSON.parse(exportedJson) as OwnerAuditExport,
					auditOptions,
				);
				expect(verification.ok).toBe(true);
				if (verification.ok) {
					expect(verification.status).toBe("verified");
					expect(verification.recomputedDigest).toBe(audit.digest);
				}

				// Tampered export fails recomputation verification
				const tampered: OwnerAuditExport = {
					...(JSON.parse(exportedJson) as OwnerAuditExport),
					summary: {
						...audit.summary,
						completeness: "incomplete_with_gaps",
					},
				};
				const tamperedResult = await verifyOwnerAuditExport(
					tampered,
					auditOptions,
				);
				expect(tamperedResult.ok).toBe(false);
				if (!tamperedResult.ok) {
					expect(tamperedResult.status).toBe("mismatch");
				}

				// 3. Quiet period (half-open window with no activity) stays complete & verified
				const quietOptions = {
					...auditOptions,
					range: {
						start: "2026-12-22T12:00:00.000Z",
						end: "2026-12-22T12:30:00.000Z",
					},
				};
				const quietRes = await readOwnerAudit(quietOptions);
				expect(quietRes.ok).toBe(true);
				if (!quietRes.ok) return;
				expect(quietRes.audit.summary.completeness).toBe("complete");
				expect(quietRes.audit.records.changes).toHaveLength(0);
				expect(quietRes.audit.retentionGaps).toHaveLength(0);
				expect(quietRes.audit.provenance.discrepancies).toHaveLength(0);

				const quietVerification = await verifyOwnerAuditExport(
					JSON.parse(exportOwnerAuditJson(quietRes.audit)) as OwnerAuditExport,
					quietOptions,
				);
				expect(quietVerification.ok).toBe(true);
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
				await cleanup();
			}
		});

		test("team workspace separation: multiple members, narrower-scope isolation, zero cross-owner leakage", async () => {
			const { db, cleanup } = await createIsolatedDatabase(
				admin,
				"mirla_prov_team_iso",
			);
			const tmpDir = mkdtempSync(join(tmpdir(), "mirla-prov-team-"));
			const decisionDir = join(tmpDir, "decisions");
			const clock = () => new Date("2026-12-22T12:30:00.000Z");

			try {
				const expiresAt = new Date("2026-12-23T00:00:00.000Z");
				// Member A in shared team workspace (goal 1)
				const memberA = await seedOwnerAccount(db, {
					personId: "member-a",
					sessionId: "sess-member-a",
					workspaceId: "ws-team-shared",
					goalId: "goal-team-1",
					role: "owner",
					expiresAt,
				});
				// Member A second goal in same shared team workspace
				await db`
					INSERT INTO identity_goal(person_id, workspace_id, goal_id, work, notify, initiative, state, expires_at)
					VALUES (${memberA.personId}, ${memberA.workspaceId}, 'goal-team-2', true, true, true, 'active', ${expiresAt})`;
				const [goalA2Exec] = await db`
					INSERT INTO identity_execution(person_id, workspace_id, goal_id, source_id, session_id, grant_revision)
					VALUES (${memberA.personId}, ${memberA.workspaceId}, 'goal-team-2', NULL, ${memberA.sessionId}, '1')
					RETURNING execution_id::text AS "executionId"`;
				const [goalA2Row] = await db`
					INSERT INTO commitment_goal(person_id, workspace_id, goal_id, revision, status, mandate, deadline, resource, ceiling)
					VALUES (${memberA.personId}, ${memberA.workspaceId}, 'goal-team-2', 1, 'active', ${{ outcome: "A2" }}, ${expiresAt}, 'tokens', 1000)
					RETURNING id::text AS "id"`;
				const [taskA2Row] = await db`
					INSERT INTO commitment_task(goal, revision, assignment, share, state, reason)
					VALUES (${goalA2Row.id}::uuid, 1, ${{ task: "A2" }}, 100, 'ready', 'initial')
					RETURNING id::text AS "id"`;
				await db`
					INSERT INTO agent_task(task, agent_id, root_id)
					VALUES (${taskA2Row.id}::uuid, ${memberA.primaryAgentId}::uuid, ${memberA.primaryAgentId}::uuid)`;

				// Member A private workspace
				const memberAPrivate = await seedOwnerAccount(db, {
					personId: "member-a",
					sessionId: "sess-member-a-priv",
					workspaceId: "ws-private-a",
					goalId: "goal-private-a",
					role: "owner",
					expiresAt,
				});

				// Member B in shared team workspace (must never leak into Member A)
				const memberB = await seedOwnerAccount(db, {
					personId: "member-b",
					sessionId: "sess-member-b",
					workspaceId: "ws-team-shared",
					goalId: "goal-team-1",
					role: "editor",
					createWorkspace: false,
					expiresAt,
				});

				const revA = await assignAgentExecution(db, {
					executionId: memberA.executionId,
					personId: memberA.personId,
					agentId: memberA.primaryAgentId,
				});
				await assignAgentExecution(db, {
					executionId: goalA2Exec.executionId as string,
					personId: memberA.personId,
					agentId: memberA.primaryAgentId,
				});
				await assignAgentExecution(db, {
					executionId: memberAPrivate.executionId,
					personId: memberAPrivate.personId,
					agentId: memberAPrivate.primaryAgentId,
				});
				const revB = await assignAgentExecution(db, {
					executionId: memberB.executionId,
					personId: memberB.personId,
					agentId: memberB.primaryAgentId,
				});

				const opTime = new Date("2026-12-22T10:30:00.000Z");
				const sink = createDecisionReceiptSink({
					enabled: true,
					sink: { kind: "fs", dir: decisionDir },
				});

				// Seed 4 distinct operations across scopes/members
				const ops = [
					{
						decId: "dec-member-a-team-1",
						opId: "op-a-team-1",
						brkId: "brk-a-team-1",
						personId: "member-a",
						workspaceId: "ws-team-shared",
						goalId: "goal-team-1",
						executionId: memberA.executionId,
						agentId: memberA.primaryAgentId,
						agentRev: revA,
						taskId: memberA.rootTaskId,
					},
					{
						decId: "dec-member-a-team-2",
						opId: "op-a-team-2",
						brkId: "brk-a-team-2",
						personId: "member-a",
						workspaceId: "ws-team-shared",
						goalId: "goal-team-2",
						executionId: goalA2Exec.executionId as string,
						agentId: memberA.primaryAgentId,
						agentRev: revA,
						taskId: taskA2Row.id as string,
					},
					{
						decId: "dec-member-a-priv",
						opId: "op-a-priv-1",
						brkId: "brk-a-priv-1",
						personId: "member-a",
						workspaceId: "ws-private-a",
						goalId: "goal-private-a",
						executionId: memberAPrivate.executionId,
						agentId: memberAPrivate.primaryAgentId,
						agentRev: revA,
						taskId: memberAPrivate.rootTaskId,
					},
					{
						decId: "dec-member-b-canary-99",
						opId: "op-b-team-canary-99",
						brkId: "brk-b-canary-99",
						personId: "member-b",
						workspaceId: "ws-team-shared",
						goalId: "goal-team-1",
						executionId: memberB.executionId,
						agentId: memberB.primaryAgentId,
						agentRev: revB,
						taskId: memberB.rootTaskId,
					},
				];

				for (const item of ops) {
					await insertBillingAndTrace(db, {
						operationId: item.opId,
						personId: item.personId,
						workspaceId: item.workspaceId,
						goalId: item.goalId,
						resource: "toolCalls",
						state: "settled",
						maximum: 1,
						spent: 1,
						recordedAt: opTime,
						evidenceId: item.brkId,
						taskId: item.taskId,
						capability: "docs.update",
						effectEvidence: makeBrokerEvidenceJson(
							item.brkId,
							"completed",
							"docs.update",
						),
					});
					await insertWorkerReceipt(db, item.opId, `wr-${item.opId}`);
					await sink.record(
						makeVerifiedBrokerReceipt({
							decisionId: item.decId,
							recordedAt: opTime.toISOString(),
							operationId: item.opId,
							personId: item.personId,
							workspaceId: item.workspaceId,
							goalId: item.goalId,
							executionId: item.executionId,
							agentId: item.agentId,
							agentRevision: item.agentRev,
							taskId: item.taskId,
							brokerReceiptId: item.brkId,
							capability: "docs.update",
						}),
					);
				}

				const range = {
					start: "2026-12-22T09:00:00.000Z",
					end: "2026-12-22T12:00:00.000Z",
				};
				const readerA = {
					personId: "member-a",
					credential: {
						kind: "session" as const,
						sessionId: memberA.sessionId,
					},
				};
				const adapterA = createDecisionProvenanceAdapter({
					db,
					reader: readerA,
					decisionDir,
					clock,
				});

				// Narrowed goal scope for Member A: ONLY goal-team-1
				const narrowedGoalRes = await readOwnerAudit({
					db,
					reader: readerA,
					scope: {
						personId: "member-a",
						workspaceId: "ws-team-shared",
						goalId: "goal-team-1",
					},
					range,
					decisionAdapter: adapterA,
					clock,
				});
				expect(narrowedGoalRes.ok).toBe(true);
				if (!narrowedGoalRes.ok) return;
				const narrowedGoalJson = exportOwnerAuditJson(narrowedGoalRes.audit);
				expect(narrowedGoalJson).toContain("dec-member-a-team-1");
				expect(narrowedGoalJson).not.toContain("dec-member-a-team-2");
				expect(narrowedGoalJson).not.toContain("dec-member-a-priv");
				expect(narrowedGoalJson).not.toContain("member-b");
				expect(narrowedGoalJson).not.toContain("canary-99");
				expect(
					(
						await verifyOwnerAuditExport(
							JSON.parse(narrowedGoalJson) as OwnerAuditExport,
							{
								db,
								reader: readerA,
								scope: {
									personId: "member-a",
									workspaceId: "ws-team-shared",
									goalId: "goal-team-1",
								},
								range,
								decisionAdapter: adapterA,
								clock,
							},
						)
					).ok,
				).toBe(true);

				// Workspace-level scope for Member A: sees goal-team-1 & goal-team-2, NEVER private or Member B
				const wsBatchA = await adapterA.read({
					personId: "member-a",
					workspaceId: "ws-team-shared",
					start: new Date(range.start),
					end: new Date(range.end),
				});
				expect(wsBatchA.receipts.map((r) => r.receiptId).sort()).toEqual([
					"dec-member-a-team-1",
					"dec-member-a-team-2",
				]);

				// Person-level scope for Member A: sees all 3 of Member A's goals, ZERO of Member B
				const personBatchA = await adapterA.read({
					personId: "member-a",
					start: new Date(range.start),
					end: new Date(range.end),
				});
				expect(personBatchA.receipts.map((r) => r.receiptId).sort()).toEqual([
					"dec-member-a-priv",
					"dec-member-a-team-1",
					"dec-member-a-team-2",
				]);

				// Member B sees ONLY Member B's record
				const readerB = {
					personId: "member-b",
					credential: {
						kind: "session" as const,
						sessionId: memberB.sessionId,
					},
				};
				const adapterB = createDecisionProvenanceAdapter({
					db,
					reader: readerB,
					decisionDir,
					clock,
				});
				const auditB = await readOwnerAudit({
					db,
					reader: readerB,
					scope: { personId: "member-b", workspaceId: "ws-team-shared" },
					range,
					decisionAdapter: adapterB,
					clock,
				});
				expect(auditB.ok).toBe(true);
				if (!auditB.ok) return;
				const auditBJson = exportOwnerAuditJson(auditB.audit);
				expect(auditBJson).toContain("dec-member-b-canary-99");
				expect(auditBJson).not.toContain("member-a");
				expect(auditBJson).not.toContain("dec-member-a");

				// Member B cannot query Member A's private workspace or Member A's personId
				await expect(
					adapterB.read({
						personId: "member-b",
						workspaceId: "ws-private-a",
						start: new Date(range.start),
						end: new Date(range.end),
					}),
				).rejects.toThrow("decision_provenance_unauthorized");

				await expect(
					adapterB.read({
						personId: "member-a",
						workspaceId: "ws-team-shared",
						start: new Date(range.start),
						end: new Date(range.end),
					}),
				).rejects.toThrow("decision_provenance_unauthorized");
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
				await cleanup();
			}
		});

		test("preserves crash/deleted commitment_effect, conflicting broker vs worker_receipt, deleted dir, corrupt lines, and inactive sources", async () => {
			const { db, cleanup } = await createIsolatedDatabase(
				admin,
				"mirla_prov_conflicts",
			);
			const tmpDir = mkdtempSync(join(tmpdir(), "mirla-prov-conflicts-"));
			const decisionDir = join(tmpDir, "decisions");
			const clock = () => new Date("2026-12-22T12:30:00.000Z");

			try {
				const owner = await seedOwnerAccount(db, {
					personId: "owner-prov-err",
					sessionId: "sess-prov-err",
					workspaceId: "ws-prov-err",
					goalId: "goal-prov-err",
					sourceId: "src-deleted-feed",
					sourceActive: false,
					expiresAt: new Date("2026-12-23T00:00:00.000Z"),
				});
				await db`
					UPDATE identity_execution
					SET source_id = 'src-deleted-feed'
					WHERE execution_id = ${owner.executionId}::uuid`;
				const agentRev = await assignAgentExecution(db, {
					executionId: owner.executionId,
					personId: owner.personId,
					agentId: owner.primaryAgentId,
				});
				const sink = createDecisionReceiptSink({
					enabled: true,
					sink: { kind: "fs", dir: decisionDir },
				});

				// 1. Crash / deleted commitment_effect: billing pending, commitment_effect deleted
				const crashOp = "op-crash-deleted-effect";
				const crashTime = new Date("2026-12-22T10:05:00.000Z");
				await insertBillingAndTrace(db, {
					operationId: crashOp,
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "pending",
					maximum: 1,
					recordedAt: crashTime,
					evidenceId: null,
					taskId: owner.rootTaskId,
					capability: "calendar.write",
					effectEvidence: null,
				});
				await db`DELETE FROM commitment_effect WHERE operation_id = ${crashOp}`;
				await sink.record(
					makeVerifiedBrokerReceipt({
						decisionId: "dec-crash-pending",
						recordedAt: crashTime.toISOString(),
						operationId: crashOp,
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
						executionId: owner.executionId,
						agentId: owner.primaryAgentId,
						agentRevision: agentRev,
						taskId: owner.rootTaskId,
						sourceId: "src-deleted-feed",
						brokerReceiptId: null,
						brokerOutcome: null,
					}),
				);

				// 2. Conflicting broker (denied) vs worker_receipt (executed!)
				const conflictOp = "op-broker-worker-conflict";
				const conflictTime = new Date("2026-12-22T10:15:00.000Z");
				await insertBillingAndTrace(db, {
					operationId: conflictOp,
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 1,
					spent: 1,
					recordedAt: conflictTime,
					evidenceId: "ev-conflict-1",
					taskId: owner.rootTaskId,
					capability: "payments.send",
					effectEvidence: "effect-executed-on-host",
				});
				await insertWorkerReceipt(db, conflictOp, "wr-conflict-executed");
				await sink.record(
					makeVerifiedBrokerReceipt({
						decisionId: "dec-broker-worker-conflict",
						recordedAt: conflictTime.toISOString(),
						operationId: conflictOp,
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
						executionId: owner.executionId,
						agentId: owner.primaryAgentId,
						agentRevision: agentRev,
						taskId: owner.rootTaskId,
						sourceId: "src-deleted-feed",
						brokerReceiptId: "brk-conflict-denied",
						brokerOutcome: "denied",
						outcome: "deny",
						reasonCode: "broker_denied",
						capability: "payments.send",
					}),
				);

				// Append a corrupt JSONL line into decisionDir to verify corrupt-line propagation
				writeFileSync(
					join(decisionDir, "corrupt-tail.jsonl"),
					`{corrupt-json-line${String.fromCharCode(10)}`,
					"utf8",
				);

				const reader = {
					personId: owner.personId,
					credential: { kind: "session" as const, sessionId: owner.sessionId },
				};
				const adapter = createDecisionProvenanceAdapter({
					db,
					reader,
					decisionDir,
					clock,
				});
				const range = {
					start: "2026-12-22T09:00:00.000Z",
					end: "2026-12-22T12:00:00.000Z",
				};

				const batch = await adapter.read({
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					start: new Date(range.start),
					end: new Date(range.end),
				});

				// Crash/deleted commitment_effect stays pending with null sideEffectOccurred & null evidenceRef
				const crashReceipts = batch.receipts.filter(
					(r) => r.receiptId === "dec-crash-pending",
				);
				expect(crashReceipts).toHaveLength(1);
				expect(crashReceipts[0]?.evidenceRef).toBeNull();
				expect(crashReceipts[0]?.metadata?.proofStatus).toBe("pending");
				expect(crashReceipts[0]?.metadata?.sideEffectOccurred).toBeNull();
				expect(crashReceipts[0]?.metadata?.deletedSource).toBe(true);

				// Conflict emits two quarantined witnesses preserving proofStatus: "conflict"
				// while retaining independently witnessed DB execution (sideEffectOccurred: true).
				const conflictReceipts = batch.receipts.filter(
					(r) => r.receiptId === "dec-broker-worker-conflict",
				);
				expect(conflictReceipts).toHaveLength(2);
				for (const cr of conflictReceipts) {
					expect(cr.evidenceRef).toBeNull();
					expect(cr.metadata?.proofStatus).toBe("conflict");
					expect(cr.metadata?.sideEffectOccurred).toBe(true);
					expect(cr.metadata?.effectStatus).toBe("verified");
					const refs = cr.metadata?.evidenceRefs as Record<string, unknown>;
					expect(refs.workerReceiptId).toBe(conflictOp);
					expect(refs.brokerReceiptId).toBe("brk-conflict-denied");
				}

				// Coverage propagates both corrupt JSONL lines and inactive/deleted identity_source
				expect(
					batch.coverage.some(
						(c) =>
							c.sourceId === "src-deleted-feed" &&
							c.deleted === true &&
							c.complete === false,
					),
				).toBe(true);
				expect(
					batch.coverage.some(
						(c) =>
							c.retentionReason === "corrupt_decision_receipt_lines" &&
							c.complete === false,
					),
				).toBe(true);

				// End-to-end owner-audit & recomputation verification
				const auditOptions = {
					db,
					reader,
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: adapter,
					clock,
				};
				const res = await readOwnerAudit(auditOptions);
				expect(res.ok).toBe(true);
				if (!res.ok) return;
				const audit: OwnerAuditExport = res.audit;

				expect(audit.summary.completeness).toBe("incomplete_with_gaps");
				expect(
					audit.summary.provenance.claimsUnverifiedOrMismatched,
				).toBeGreaterThanOrEqual(1);
				expect(
					audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "duplicate_conflict" &&
							d.recordId === "dec-broker-worker-conflict",
					),
				).toBe(true);
				expect(
					audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "deleted_source_reference" &&
							d.recordId === "dec-crash-pending",
					),
				).toBe(true);
				expect(
					audit.retentionGaps.some((g) => g.kind === "deleted_source"),
				).toBe(true);
				expect(
					audit.retentionGaps.some((g) => g.kind === "incomplete_history"),
				).toBe(true);
				expect(
					audit.records.deniedActions.some(
						(d) =>
							d.verification === "conflicting" &&
							d.provenance.recordId === "dec-broker-worker-conflict",
					),
				).toBe(true);

				const verified = await verifyOwnerAuditExport(
					JSON.parse(exportOwnerAuditJson(audit)) as OwnerAuditExport,
					auditOptions,
				);
				expect(verified.ok).toBe(true);

				// Deleting decisionDir altogether surfaces deleted_source gap cleanly
				rmSync(decisionDir, { recursive: true, force: true });
				const deletedDirRes = await readOwnerAudit(auditOptions);
				expect(deletedDirRes.ok).toBe(true);
				if (!deletedDirRes.ok) return;
				expect(deletedDirRes.audit.summary.completeness).toBe(
					"incomplete_with_gaps",
				);
				expect(
					deletedDirRes.audit.retentionGaps.some(
						(g) =>
							g.kind === "deleted_source" &&
							g.reason === "decision_receipt_dir_deleted",
					),
				).toBe(true);
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
				await cleanup();
			}
		});

		test("redacts hostile secret strings completely from mapped records and exported audit JSON", async () => {
			const { db, cleanup } = await createIsolatedDatabase(
				admin,
				"mirla_prov_redact",
			);
			const tmpDir = mkdtempSync(join(tmpdir(), "mirla-prov-redact-"));
			const decisionDir = join(tmpDir, "decisions");
			const clock = () => new Date("2026-12-22T12:30:00.000Z");

			const canaries = [
				`Bearer ${"secret_tok_"}9876543210abcdef`,
				`${"sk"}_synthetic_canary_${"9".repeat(16)}`,
				`${"AKIA"}SYNTHETIC00000001`,
				`postgres://${"synthuser"}:${"synthpass99"}@db.example.invalid:5432/prod`,
				"https://hooks.example.invalid/secret-webhook",
				"/Users/alice/private/vault.pem",
				"alice.private@example.invalid",
				`${"password"}=TopSecretValue42`,
			];

			try {
				const owner = await seedOwnerAccount(db, {
					personId: "owner-prov-redact",
					sessionId: "sess-prov-redact",
					workspaceId: "ws-prov-redact",
					goalId: "goal-prov-redact",
					expiresAt: new Date("2026-12-23T00:00:00.000Z"),
				});
				const agentRev = await assignAgentExecution(db, {
					executionId: owner.executionId,
					personId: owner.personId,
					agentId: owner.primaryAgentId,
				});

				const opId = "op-hostile-1";
				const opTime = new Date("2026-12-22T10:45:00.000Z");
				await insertBillingAndTrace(db, {
					operationId: opId,
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 1,
					spent: 1,
					recordedAt: opTime,
					evidenceId: "ev-clean-1",
					taskId: owner.rootTaskId,
					capability: "tool.secret",
					effectEvidence: `${canaries[0]} ${canaries[3]}`,
				});
				await insertWorkerReceipt(db, opId, canaries[1]);

				// Write a hostile receipt containing all secret canaries
				const sink = createDecisionReceiptSink({
					enabled: true,
					sink: { kind: "fs", dir: decisionDir },
				});
				await sink.record({
					decisionId: `dec-${canaries[1]}`,
					recordedAt: opTime.toISOString(),
					operationId: opId,
					surface: "capability_broker",
					outcome: "allow",
					reasonCode: "broker_completed",
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					trigger: {
						mode: "wake",
						turnTrigger: "change",
						claimReason: "wake",
						triggerId: canaries[2],
					},
					actor: {
						executionId: owner.executionId,
						agentId: owner.primaryAgentId,
						agentRevision: agentRev,
						rootAgentId: owner.primaryAgentId,
						role: "primary",
						narrowerThanRoot: false,
						taskId: owner.rootTaskId,
						fence: FENCE_UUID,
						sourceId: canaries[5],
					},
					versions: {
						policyId: canaries[4],
						policyRevision: canaries[7],
						grantRevision: "1",
						goalRevision: 1,
						taskRevision: 1,
					},
					approval: {
						required: true,
						status: "approved",
						approvalId: APPROVAL_UUID,
						approverId: canaries[6],
						approverKind: "owner",
					},
					cost: {
						resource: "toolCalls",
						reportedMaximum: 1,
					},
					effect: {
						capability: canaries[0],
						destinationRef: canaries[4],
						brokerReceiptId: canaries[1],
						brokerOutcome: "completed",
					},
				});

				const reader = {
					personId: owner.personId,
					credential: { kind: "session" as const, sessionId: owner.sessionId },
				};
				const adapter = createDecisionProvenanceAdapter({
					db,
					reader,
					decisionDir,
					coverage: [
						{
							sourceId: canaries[4],
							coveredStart: "2026-12-22T09:00:00.000Z",
							coveredEnd: "2026-12-22T12:00:00.000Z",
							complete: true,
							retentionReason: canaries[7],
						},
					],
					clock,
				});

				const range = {
					start: "2026-12-22T09:00:00.000Z",
					end: "2026-12-22T12:00:00.000Z",
				};
				const batch = await adapter.read({
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					start: new Date(range.start),
					end: new Date(range.end),
				});

				const batchJson = JSON.stringify(batch);
				for (const canary of canaries) {
					expect(batchJson).not.toContain(canary);
				}
				const batchCheck = assertDecisionProvenanceRedacted(batch, canaries);
				expect(batchCheck.ok).toBe(true);

				const auditOptions = {
					db,
					reader,
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: adapter,
					clock,
				};
				const res = await readOwnerAudit(auditOptions);
				expect(res.ok).toBe(true);
				if (!res.ok) return;
				const exported = exportOwnerAuditJson(res.audit);
				for (const canary of canaries) {
					expect(exported).not.toContain(canary);
				}
				const exportCheck = assertDecisionProvenanceRedacted(
					exported,
					canaries,
				);
				expect(exportCheck.ok).toBe(true);

				const verified = await verifyOwnerAuditExport(
					JSON.parse(exported) as OwnerAuditExport,
					auditOptions,
				);
				expect(verified.ok).toBe(true);
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
				await cleanup();
			}
		});

		test("fails closed on mid-read revocation, unauthorized reader, invalid query, and symlinked source dir", async () => {
			const { db, cleanup } = await createIsolatedDatabase(
				admin,
				"mirla_prov_auth_fail",
			);
			const tmpDir = mkdtempSync(join(tmpdir(), "mirla-prov-auth-"));
			const realDir = join(tmpDir, "real");
			const linkDir = join(tmpDir, "symlink-decisions");
			const clock = () => new Date("2026-12-22T12:30:00.000Z");

			try {
				const owner = await seedOwnerAccount(db, {
					personId: "owner-prov-rev",
					sessionId: "sess-prov-rev",
					workspaceId: "ws-prov-rev",
					goalId: "goal-prov-rev",
					expiresAt: new Date("2026-12-23T00:00:00.000Z"),
				});
				const viewer = await seedOwnerAccount(db, {
					personId: "viewer-prov-rev",
					sessionId: "sess-viewer-rev",
					workspaceId: "ws-prov-rev",
					goalId: "goal-prov-rev",
					role: "viewer",
					createWorkspace: false,
					expiresAt: new Date("2026-12-23T00:00:00.000Z"),
				});

				const range = {
					start: "2026-12-22T09:00:00.000Z",
					end: "2026-12-22T12:00:00.000Z",
				};

				// 1. Viewer role cannot read provenance
				const viewerAdapter = createDecisionProvenanceAdapter({
					db,
					reader: {
						personId: viewer.personId,
						credential: { kind: "session", sessionId: viewer.sessionId },
					},
					clock,
				});
				await expect(
					viewerAdapter.read({
						personId: viewer.personId,
						workspaceId: owner.workspaceId,
						start: new Date(range.start),
						end: new Date(range.end),
					}),
				).rejects.toThrow("decision_provenance_unauthorized");

				// 2. Invalid query scope (goalId without workspaceId) and inverted range fail closed
				const validReader = {
					personId: owner.personId,
					credential: { kind: "session" as const, sessionId: owner.sessionId },
				};
				const ownerAdapter = createDecisionProvenanceAdapter({
					db,
					reader: validReader,
					clock,
				});
				await expect(
					ownerAdapter.read({
						personId: owner.personId,
						goalId: owner.goalId,
						start: new Date(range.start),
						end: new Date(range.end),
					}),
				).rejects.toThrow("decision_provenance_invalid_scope");
				await expect(
					ownerAdapter.read({
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						start: new Date(range.end),
						end: new Date(range.start),
					}),
				).rejects.toThrow("decision_provenance_invalid_range");

				// 3. Symlinked decisionDir fails closed with opaque error and owner-audit records adapter_error
				symlinkSync(realDir, linkDir);
				const symlinkAdapter = createDecisionProvenanceAdapter({
					db,
					reader: validReader,
					decisionDir: linkDir,
					clock,
				});
				await expect(
					symlinkAdapter.read({
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
						start: new Date(range.start),
						end: new Date(range.end),
					}),
				).rejects.toThrow("decision_provenance_source_unreadable");

				const symlinkAudit = await readOwnerAudit({
					db,
					reader: validReader,
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: symlinkAdapter,
					clock,
				});
				expect(symlinkAudit.ok).toBe(true);
				if (symlinkAudit.ok) {
					expect(symlinkAudit.audit.summary.completeness).toBe(
						"incomplete_with_gaps",
					);
					expect(
						symlinkAudit.audit.retentionGaps.some(
							(g) =>
								g.kind === "adapter_error" &&
								g.reason === "decision_adapter_read_failed",
						),
					).toBe(true);
				}

				// 4. Mid-read revocation: first auth succeeds, post-read recheck fails -> fails closed!
				let adapterAuthCalls = 0;
				const midRevokeAdapter = createDecisionProvenanceAdapter({
					db,
					reader: validReader,
					clock,
					authorizeReader: async () => {
						adapterAuthCalls += 1;
						return adapterAuthCalls === 1;
					},
				});
				await expect(
					midRevokeAdapter.read({
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
						start: new Date(range.start),
						end: new Date(range.end),
					}),
				).rejects.toThrow("decision_provenance_unauthorized");
				expect(adapterAuthCalls).toBe(2);

				// 5. Real DB session revocation during readOwnerAudit fails closed with denied status
				let auditAuthCalls = 0;
				const revokeDuringAuditRes = await readOwnerAudit({
					db,
					reader: validReader,
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: ownerAdapter,
					clock,
					authorizeReader: async () => {
						auditAuthCalls += 1;
						if (auditAuthCalls === 1) {
							await db`DELETE FROM "session" WHERE id = ${owner.sessionId}`;
							return true;
						}
						return true;
					},
				});
				expect(revokeDuringAuditRes).toEqual({
					ok: false,
					status: "denied",
					reason: "unauthorized",
				});
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
				await cleanup();
			}
		});

		test("isolates resolutionTsByBatch across workspaces/goals when worker_discovery is empty and keeps in-scope resolutions", async () => {
			const { db, cleanup } = await createIsolatedDatabase(
				admin,
				"mirla_prov_res_scope",
			);
			const clock = () => new Date("2026-12-22T12:30:00.000Z");

			try {
				const expiresAt = new Date("2026-12-23T00:00:00.000Z");
				const wsA = await seedOwnerAccount(db, {
					personId: "owner-res-iso",
					sessionId: "sess-res-iso",
					workspaceId: "ws-res-a",
					goalId: "goal-res-a",
					role: "owner",
					expiresAt,
				});
				const wsB = await seedOwnerAccount(db, {
					personId: "owner-res-iso",
					sessionId: "sess-res-iso-b",
					workspaceId: "ws-res-b",
					goalId: "goal-res-b",
					role: "owner",
					expiresAt,
				});

				// Seed a personal_commitment + personal_batch + worker_discovery + worker_owner_decision
				// + worker_owner_resolution ONLY in ws-res-b (and deactivate ws-res-b membership to also
				// verify authorization bounds in SQL).
				const [commB] = await db`
					INSERT INTO personal_commitment(
						person_id, workspace_id, goal_id, source, grant_revision, booking,
						original_booking, reason, kind, resource, cursor, expires_at
					)
					VALUES (
						${wsB.personId}, ${wsB.workspaceId}, ${wsB.goalId}, 'src-calendar', '1',
						'booking-b', ${{ id: "booking-b" }}, 'discovery', 'discovery', 'tokens', 1, ${expiresAt}
					)
					RETURNING id::text AS id`;
				const [batchB] = await db`
					INSERT INTO personal_batch(subscription)
					VALUES (${commB.id}::uuid)
					RETURNING id::text AS id`;
				await insertBillingAndTrace(db, {
					operationId: "op-disc-res-b",
					personId: wsB.personId,
					workspaceId: wsB.workspaceId,
					goalId: wsB.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 10,
					spent: 5,
					recordedAt: new Date("2026-12-22T10:25:00.000Z"),
					evidenceId: "ev-disc-res-b",
				});
				await db`
					INSERT INTO worker_discovery(batch, revision, version, operation, state, checked_at)
					VALUES (${batchB.id}::uuid, 'rev-b-1', 1, 'op-disc-res-b', 'done', NULL)`;
				await db`
					INSERT INTO worker_owner_decision(batch, owner_id, revision, question, choices)
					VALUES (
						${batchB.id}::uuid, ${wsB.personId}, 'rev-b-1',
						'Approve change in workspace B?', ${["approve", "dismiss"]}
					)`;
				await db`
					INSERT INTO worker_owner_resolution(batch, revision, choice, resolved_at)
					VALUES (
						${batchB.id}::uuid, 'rev-b-1', 'approve',
						${new Date("2026-12-22T10:30:00.000Z")}
					)`;
				// Deactivate membership in ws-res-b so ws-res-b is unauthorized even on person-level reads
				await db`
					UPDATE identity_member
					SET active = false
					WHERE person_id = ${wsB.personId} AND workspace_id = ${wsB.workspaceId}`;

				// Query ws-res-a where discoveryByBatch is EMPTY: resolutionTsByBatch must NEVER
				// fall open and pull ws-res-b's resolution timestamp!
				const reader = {
					personId: wsA.personId,
					credential: { kind: "session" as const, sessionId: wsA.sessionId },
				};
				const adapter = createDecisionProvenanceAdapter({
					db,
					reader,
					clock,
				});
				const range = {
					start: "2026-12-22T09:00:00.000Z",
					end: "2026-12-22T12:00:00.000Z",
				};

				const wsABatch = await adapter.read({
					personId: wsA.personId,
					workspaceId: wsA.workspaceId,
					goalId: wsA.goalId,
					start: new Date(range.start),
					end: new Date(range.end),
				});
				expect(wsABatch.receipts).toHaveLength(0);

				// Person-level audit must also exclude deactivated ws-res-b's resolution completely
				const personAudit = await readOwnerAudit({
					db,
					reader,
					scope: { personId: wsA.personId },
					range,
					decisionAdapter: adapter,
					clock,
				});
				expect(personAudit.ok).toBe(true);
				if (!personAudit.ok) return;
				const personJson = exportOwnerAuditJson(personAudit.audit);
				expect(personJson).not.toContain(batchB.id as string);
				expect(personJson).not.toContain("ws-res-b");

				// Now seed an in-scope owner resolution in ws-res-a with checked_at = NULL so its
				// timestamp must come from worker_owner_resolution.resolved_at!
				const [commA] = await db`
					INSERT INTO personal_commitment(
						person_id, workspace_id, goal_id, source, grant_revision, booking,
						original_booking, reason, kind, resource, cursor, expires_at
					)
					VALUES (
						${wsA.personId}, ${wsA.workspaceId}, ${wsA.goalId}, 'src-calendar', '1',
						'booking-a', ${{ id: "booking-a" }}, 'discovery', 'discovery', 'tokens', 1, ${expiresAt}
					)
					RETURNING id::text AS id`;
				const [batchA] = await db`
					INSERT INTO personal_batch(subscription)
					VALUES (${commA.id}::uuid)
					RETURNING id::text AS id`;
				await insertBillingAndTrace(db, {
					operationId: "op-disc-res-a",
					personId: wsA.personId,
					workspaceId: wsA.workspaceId,
					goalId: wsA.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 10,
					spent: 5,
					recordedAt: new Date("2026-12-22T10:40:00.000Z"),
					evidenceId: "ev-disc-res-a",
				});
				await db`
					INSERT INTO worker_discovery(batch, revision, version, operation, state, checked_at)
					VALUES (${batchA.id}::uuid, 'rev-a-1', 1, 'op-disc-res-a', 'done', NULL)`;
				await db`
					INSERT INTO worker_owner_decision(batch, owner_id, revision, question, choices)
					VALUES (
						${batchA.id}::uuid, ${wsA.personId}, 'rev-a-1',
						'Approve change in workspace A?', ${["approve", "dismiss"]}
					)`;
				const resolvedA = new Date("2026-12-22T10:45:00.000Z");
				await db`
					INSERT INTO worker_owner_resolution(batch, revision, choice, resolved_at)
					VALUES (${batchA.id}::uuid, 'rev-a-1', 'approve', ${resolvedA})`;

				const wsABatchWithRes = await adapter.read({
					personId: wsA.personId,
					workspaceId: wsA.workspaceId,
					goalId: wsA.goalId,
					start: new Date(range.start),
					end: new Date(range.end),
				});
				expect(
					wsABatchWithRes.receipts.some(
						(r) =>
							r.batchId === (batchA.id as string) &&
							r.occurredAt === resolvedA.toISOString(),
					),
				).toBe(true);
				expect(
					wsABatchWithRes.receipts.some(
						(r) => r.batchId === (batchB.id as string),
					),
				).toBe(false);
			} finally {
				await cleanup();
			}
		});

		test("scopes inactive sources by (workspaceId, goalId, sourceId) without tainting active sources sharing the same source_id", async () => {
			const { db, cleanup } = await createIsolatedDatabase(
				admin,
				"mirla_prov_src_scope",
			);
			const tmpDir = mkdtempSync(join(tmpdir(), "mirla-prov-src-scope-"));
			const decisionDir = join(tmpDir, "decisions");
			const clock = () => new Date("2026-12-22T12:30:00.000Z");

			try {
				const expiresAt = new Date("2026-12-23T00:00:00.000Z");
				const activeGoal = await seedOwnerAccount(db, {
					personId: "owner-src-scope",
					sessionId: "sess-src-scope",
					workspaceId: "ws-multi-src",
					goalId: "goal-active-src",
					sourceId: "src-shared-cal",
					sourceActive: true,
					expiresAt,
				});
				await db`
					UPDATE identity_execution
					SET source_id = 'src-shared-cal'
					WHERE execution_id = ${activeGoal.executionId}::uuid`;

				// Second goal in same workspace with the SAME source_id marked inactive
				await db`
					INSERT INTO identity_goal(person_id, workspace_id, goal_id, work, notify, initiative, state, expires_at)
					VALUES (${activeGoal.personId}, ${activeGoal.workspaceId}, 'goal-inactive-src', true, true, true, 'active', ${expiresAt})`;
				await db`
					INSERT INTO identity_source(person_id, workspace_id, goal_id, source_id, active)
					VALUES (${activeGoal.personId}, ${activeGoal.workspaceId}, 'goal-inactive-src', 'src-shared-cal', false)`;
				const [inactiveExec] = await db`
					INSERT INTO identity_execution(person_id, workspace_id, goal_id, source_id, session_id, grant_revision)
					VALUES (${activeGoal.personId}, ${activeGoal.workspaceId}, 'goal-inactive-src', 'src-shared-cal', ${activeGoal.sessionId}, '1')
					RETURNING execution_id::text AS "executionId"`;
				const [inactiveGoalRow] = await db`
					INSERT INTO commitment_goal(person_id, workspace_id, goal_id, revision, status, mandate, deadline, resource, ceiling)
					VALUES (${activeGoal.personId}, ${activeGoal.workspaceId}, 'goal-inactive-src', 1, 'active', ${{ outcome: "inactive" }}, ${expiresAt}, 'tokens', 1000)
					RETURNING id::text AS id`;
				const [inactiveTaskRow] = await db`
					INSERT INTO commitment_task(goal, revision, assignment, share, state, reason)
					VALUES (${inactiveGoalRow.id}::uuid, 1, ${{ task: "inactive" }}, 100, 'ready', 'initial')
					RETURNING id::text AS id`;
				await db`
					INSERT INTO agent_task(task, agent_id, root_id)
					VALUES (${inactiveTaskRow.id}::uuid, ${activeGoal.primaryAgentId}::uuid, ${activeGoal.primaryAgentId}::uuid)`;

				const agentRev = await assignAgentExecution(db, {
					executionId: activeGoal.executionId,
					personId: activeGoal.personId,
					agentId: activeGoal.primaryAgentId,
				});
				await assignAgentExecution(db, {
					executionId: inactiveExec.executionId as string,
					personId: activeGoal.personId,
					agentId: activeGoal.primaryAgentId,
					agentRevision: agentRev,
				});

				const opTime = new Date("2026-12-22T10:20:00.000Z");
				const sink = createDecisionReceiptSink({
					enabled: true,
					sink: { kind: "fs", dir: decisionDir },
				});

				// Verified op on active goal using src-shared-cal
				await insertBillingAndTrace(db, {
					operationId: "op-active-src-1",
					personId: activeGoal.personId,
					workspaceId: activeGoal.workspaceId,
					goalId: "goal-active-src",
					resource: "toolCalls",
					state: "settled",
					maximum: 1,
					spent: 1,
					recordedAt: opTime,
					evidenceId: "brk-active-src-1",
					taskId: activeGoal.rootTaskId,
					capability: "calendar.write",
					effectEvidence: makeBrokerEvidenceJson(
						"brk-active-src-1",
						"completed",
						"calendar.write",
					),
				});
				await insertWorkerReceipt(db, "op-active-src-1", "wr-active-src-1");
				await sink.record(
					makeVerifiedBrokerReceipt({
						decisionId: "dec-active-src-1",
						recordedAt: opTime.toISOString(),
						operationId: "op-active-src-1",
						personId: activeGoal.personId,
						workspaceId: activeGoal.workspaceId,
						goalId: "goal-active-src",
						executionId: activeGoal.executionId,
						agentId: activeGoal.primaryAgentId,
						agentRevision: agentRev,
						taskId: activeGoal.rootTaskId,
						sourceId: "src-shared-cal",
						brokerReceiptId: "brk-active-src-1",
					}),
				);

				// Op on inactive goal using src-shared-cal
				await insertBillingAndTrace(db, {
					operationId: "op-inactive-src-1",
					personId: activeGoal.personId,
					workspaceId: activeGoal.workspaceId,
					goalId: "goal-inactive-src",
					resource: "toolCalls",
					state: "settled",
					maximum: 1,
					spent: 1,
					recordedAt: opTime,
					evidenceId: "brk-inactive-src-1",
					taskId: inactiveTaskRow.id as string,
					capability: "calendar.write",
					effectEvidence: makeBrokerEvidenceJson(
						"brk-inactive-src-1",
						"completed",
						"calendar.write",
					),
				});
				await insertWorkerReceipt(db, "op-inactive-src-1", "wr-inactive-src-1");
				await sink.record(
					makeVerifiedBrokerReceipt({
						decisionId: "dec-inactive-src-1",
						recordedAt: opTime.toISOString(),
						operationId: "op-inactive-src-1",
						personId: activeGoal.personId,
						workspaceId: activeGoal.workspaceId,
						goalId: "goal-inactive-src",
						executionId: inactiveExec.executionId as string,
						agentId: activeGoal.primaryAgentId,
						agentRevision: agentRev,
						taskId: inactiveTaskRow.id as string,
						sourceId: "src-shared-cal",
						brokerReceiptId: "brk-inactive-src-1",
					}),
				);

				const reader = {
					personId: activeGoal.personId,
					credential: {
						kind: "session" as const,
						sessionId: activeGoal.sessionId,
					},
				};
				const adapter = createDecisionProvenanceAdapter({
					db,
					reader,
					decisionDir,
					clock,
				});
				const range = {
					start: "2026-12-22T09:00:00.000Z",
					end: "2026-12-22T12:00:00.000Z",
				};

				const batch = await adapter.read({
					personId: activeGoal.personId,
					workspaceId: activeGoal.workspaceId,
					start: new Date(range.start),
					end: new Date(range.end),
				});
				const activeRec = batch.receipts.find(
					(r) => r.receiptId === "dec-active-src-1",
				);
				const inactiveRec = batch.receipts.find(
					(r) => r.receiptId === "dec-inactive-src-1",
				);
				expect(activeRec?.metadata?.deletedSource).toBe(false);
				expect(inactiveRec?.metadata?.deletedSource).toBe(true);

				// Coverage must scope the deleted source entry so the active goal's src-shared-cal
				// is NOT falsely tainted with deleted_source_reference in owner-audit!
				expect(
					batch.coverage.some(
						(c) =>
							c.sourceId === "ws-multi-src/goal-inactive-src/src-shared-cal" &&
							c.deleted === true,
					),
				).toBe(true);
				expect(
					batch.coverage.some(
						(c) => c.sourceId === "src-shared-cal" && c.deleted === true,
					),
				).toBe(false);

				const activeGoalAudit = await readOwnerAudit({
					db,
					reader,
					scope: {
						personId: activeGoal.personId,
						workspaceId: activeGoal.workspaceId,
						goalId: "goal-active-src",
					},
					range,
					decisionAdapter: adapter,
					clock,
				});
				expect(activeGoalAudit.ok).toBe(true);
				if (!activeGoalAudit.ok) return;
				expect(activeGoalAudit.audit.retentionGaps).toEqual([]);
				expect(
					activeGoalAudit.audit.provenance.discrepancies.some(
						(d) => d.kind === "deleted_source_reference",
					),
				).toBe(false);
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
				await cleanup();
			}
		});

		test("rejects empty/whitespace dir paths, redacts non-ISO coverage timestamps, and flags schema-invalid JSONL in decisionDir & traceDir", async () => {
			const { db, cleanup } = await createIsolatedDatabase(
				admin,
				"mirla_prov_hardening",
			);
			const tmpDir = mkdtempSync(join(tmpdir(), "mirla-prov-harden-"));
			const decisionDir = join(tmpDir, "decisions");
			const traceDir = join(tmpDir, "traces");
			mkdirSync(decisionDir, { recursive: true });
			mkdirSync(traceDir, { recursive: true });
			const clock = () => new Date("2026-12-22T12:30:00.000Z");

			try {
				const owner = await seedOwnerAccount(db, {
					personId: "owner-prov-hard",
					sessionId: "sess-prov-hard",
					workspaceId: "ws-prov-hard",
					goalId: "goal-prov-hard",
					expiresAt: new Date("2026-12-23T00:00:00.000Z"),
				});
				const reader = {
					personId: owner.personId,
					credential: { kind: "session" as const, sessionId: owner.sessionId },
				};
				const range = {
					start: "2026-12-22T09:00:00.000Z",
					end: "2026-12-22T12:00:00.000Z",
				};

				// 1. Empty and whitespace-only decisionDir / traceDir fail closed (never resolve to cwd)
				for (const badDir of ["", "   ", "\t\n"]) {
					const badDecAdapter = createDecisionProvenanceAdapter({
						db,
						reader,
						decisionDir: badDir,
						clock,
					});
					await expect(
						badDecAdapter.read({
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							start: new Date(range.start),
							end: new Date(range.end),
						}),
					).rejects.toThrow("decision_provenance_source_unreadable");

					const badTraceAdapter = createDecisionProvenanceAdapter({
						db,
						reader,
						traceDir: badDir,
						clock,
					});
					await expect(
						badTraceAdapter.read({
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							start: new Date(range.start),
							end: new Date(range.end),
						}),
					).rejects.toThrow("decision_provenance_source_unreadable");
				}

				// 2. Non-ISO / hostile secret strings in coverage timestamps are never echoed raw
				const hostileTsCanaries = [
					`Bearer ${"ts_secret_start_"}11111111`,
					`postgres://${"tsuser"}:${"tspass99"}@db.example.invalid:5432/prod`,
					`${"sk"}_ts_canary_${"7".repeat(16)}`,
					"/Users/alice/private/ts-key.pem",
				];
				const covAdapter = createDecisionProvenanceAdapter({
					db,
					reader,
					coverage: [
						{
							sourceId: "custom-cov",
							coveredStart: hostileTsCanaries[0],
							coveredEnd: hostileTsCanaries[1],
							complete: true,
							missingIntervals: [
								{
									start: hostileTsCanaries[2],
									end: hostileTsCanaries[3],
									reason: "window_gap",
								},
							],
						},
					],
					clock,
				});
				const covBatch = await covAdapter.read({
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					start: new Date(range.start),
					end: new Date(range.end),
				});
				const covBatchJson = JSON.stringify(covBatch);
				for (const canary of hostileTsCanaries) {
					expect(covBatchJson).not.toContain(canary);
				}
				expect(covBatch.coverage[0]?.coveredStart).toBeNull();
				expect(covBatch.coverage[0]?.coveredEnd).toBeNull();
				expect(covBatch.coverage[0]?.complete).toBe(false);
				expect(covBatch.coverage[0]?.missingIntervals?.[0]?.start).toBe(
					range.start,
				);
				expect(covBatch.coverage[0]?.missingIntervals?.[0]?.end).toBe(
					range.end,
				);

				const covAudit = await readOwnerAudit({
					db,
					reader,
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: covAdapter,
					clock,
				});
				expect(covAudit.ok).toBe(true);
				if (!covAudit.ok) return;
				const covAuditJson = exportOwnerAuditJson(covAudit.audit);
				for (const canary of hostileTsCanaries) {
					expect(covAuditJson).not.toContain(canary);
				}
				expect(covAudit.audit.summary.completeness).toBe(
					"incomplete_with_gaps",
				);

				// 3. Schema-invalid valid JSON lines in traceDir & decisionDir mark coverage incomplete!
				const nl = String.fromCharCode(10);
				// traceDir: valid JSON with matching WORKER_TRACE_SCHEMA + valid lineage,
				// but missing required WorkerWideEvent fields so isWorkerWideEvent rejects it;
				// plus array lineage and non-object JSON array line.
				writeFileSync(
					join(traceDir, "invalid-schema.jsonl"),
					[
						JSON.stringify({
							schema: WORKER_TRACE_SCHEMA,
							lineage: {
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
							},
						}),
						JSON.stringify({
							schema: WORKER_TRACE_SCHEMA,
							lineage: ["array-not-object"],
						}),
						JSON.stringify(["top-level-array"]),
					].join(nl) + nl,
					"utf8",
				);
				const traceCorruptAdapter = createDecisionProvenanceAdapter({
					db,
					reader,
					traceDir,
					clock,
				});
				const traceCorruptBatch = await traceCorruptAdapter.read({
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					start: new Date(range.start),
					end: new Date(range.end),
				});
				expect(
					traceCorruptBatch.coverage.some(
						(c) =>
							c.retentionReason === "corrupt_trace_lines" &&
							c.complete === false,
					),
				).toBe(true);

				// decisionDir: array scope, non-string personId, and unknown schema JSON object
				writeFileSync(
					join(decisionDir, "invalid-schema.jsonl"),
					[
						JSON.stringify({
							schema: DECISION_RECEIPT_SCHEMA,
							scope: ["array-scope"],
						}),
						JSON.stringify({
							schema: DECISION_RECEIPT_SCHEMA,
							scope: {
								personId: 12345,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
							},
						}),
						JSON.stringify({ unrelated: true }),
					].join(nl) + nl,
					"utf8",
				);
				const decCorruptAdapter = createDecisionProvenanceAdapter({
					db,
					reader,
					decisionDir,
					clock,
				});
				const decCorruptBatch = await decCorruptAdapter.read({
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					start: new Date(range.start),
					end: new Date(range.end),
				});
				expect(
					decCorruptBatch.coverage.some(
						(c) =>
							c.retentionReason === "corrupt_decision_receipt_lines" &&
							c.complete === false,
					),
				).toBe(true);

				const corruptAudit = await readOwnerAudit({
					db,
					reader,
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: decCorruptAdapter,
					clock,
				});
				expect(corruptAudit.ok).toBe(true);
				if (corruptAudit.ok) {
					expect(corruptAudit.audit.summary.completeness).toBe(
						"incomplete_with_gaps",
					);
					expect(
						corruptAudit.audit.retentionGaps.some(
							(g) => g.kind === "incomplete_history",
						),
					).toBe(true);
				}
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
				await cleanup();
			}
		});

		test("preserves delivery-aware distinct conflict witness statuses and goal-bound delivery corroboration", async () => {
			const { db, cleanup } = await createIsolatedDatabase(
				admin,
				"mirla_prov_del_conflict",
			);
			const tmpDir = mkdtempSync(join(tmpdir(), "mirla-prov-del-conf-"));
			const decisionDir = join(tmpDir, "decisions");
			const clock = () => new Date("2026-12-22T12:30:00.000Z");

			try {
				const expiresAt = new Date("2026-12-23T00:00:00.000Z");
				const owner = await seedOwnerAccount(db, {
					personId: "owner-del-conf",
					sessionId: "sess-del-conf",
					workspaceId: "ws-del-conf",
					goalId: "goal-del-conf",
					expiresAt,
				});
				const agentRev = await assignAgentExecution(db, {
					executionId: owner.executionId,
					personId: owner.personId,
					agentId: owner.primaryAgentId,
				});

				const opId = "op-del-conflict-1";
				const opTime = new Date("2026-12-22T10:50:00.000Z");
				await insertBillingAndTrace(db, {
					operationId: opId,
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 1,
					spent: 1,
					recordedAt: opTime,
					evidenceId: "del-proof-accepted-1",
					taskId: owner.rootTaskId,
					capability: "notify.owner",
					effectEvidence: JSON.stringify({
						operation: opId,
						outcome: "accepted",
					}),
				});
				const [delRes] = await db`
					INSERT INTO delivery_result(goal, goal_revision, fence, grant_revision, policy, evidence, artifact, judgment)
					VALUES (
						${owner.goalUuid}::uuid, 1, ${FENCE_UUID}::uuid, '1',
						${APPROVAL_UUID}::uuid, 'del-proof-accepted-1', 'synthetic-artifact', ${{ notify: true }}
					)
					RETURNING id::text AS id`;
				await db`
					INSERT INTO delivery_receipt(operation_id, result, goal, evidence, link, channel, outcome, recorded_at)
					VALUES (
						${opId}, ${delRes.id}::uuid, ${owner.goalUuid}::uuid,
						'del-proof-accepted-1', ${owner.linkId}::uuid, 'inbox', 'accepted', ${opTime}
					)`;

				// Host delivery_gate receipt falsely claims delivery was quiet/silent while DB proves accepted!
				const sink = createDecisionReceiptSink({
					enabled: true,
					sink: { kind: "fs", dir: decisionDir },
				});
				await sink.record(
					sanitizeDecisionReceipt({
						decisionId: "dec-del-conflict-1",
						recordedAt: opTime.toISOString(),
						operationId: opId,
						surface: "delivery_gate",
						outcome: "allow",
						reasonCode: "delivery_quiet",
						scope: {
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
						},
						trigger: {
							mode: "wake",
							turnTrigger: "change",
							claimReason: "wake",
							triggerId: "trig-del-1",
						},
						actor: {
							executionId: owner.executionId,
							agentId: owner.primaryAgentId,
							agentRevision: agentRev,
							rootAgentId: owner.primaryAgentId,
							role: "primary",
							narrowerThanRoot: false,
							taskId: owner.rootTaskId,
							fence: FENCE_UUID,
							sourceId: null,
						},
						versions: {
							policyId: "policy-delivery",
							policyRevision: "pol-del-1",
							grantRevision: "1",
							goalRevision: 1,
							taskRevision: 1,
						},
						approval: {
							required: false,
							status: "not_required",
						},
						cost: {
							resource: "toolCalls",
							reportedMaximum: 1,
						},
						effect: {
							capability: "notify.owner",
							deliveryOutcome: "silent",
							adapterInvoked: false,
						},
					}),
				);

				const reader = {
					personId: owner.personId,
					credential: { kind: "session" as const, sessionId: owner.sessionId },
				};
				const adapter = createDecisionProvenanceAdapter({
					db,
					reader,
					decisionDir,
					clock,
				});
				const range = {
					start: "2026-12-22T09:00:00.000Z",
					end: "2026-12-22T12:00:00.000Z",
				};

				const batch = await adapter.read({
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					start: new Date(range.start),
					end: new Date(range.end),
				});
				const conflictPair = batch.receipts.filter(
					(r) => r.receiptId === "dec-del-conflict-1",
				);
				expect(conflictPair).toHaveLength(2);
				expect(conflictPair.every((r) => r.kind === "delivery")).toBe(true);
				expect(
					conflictPair.every((r) => r.metadata?.proofStatus === "conflict"),
				).toBe(true);
				// Both conflict witnesses must retain distinct statuses (silent vs accepted, not duplicate accepted!)
				const statuses = new Set(conflictPair.map((r) => r.status));
				expect(statuses.size).toBe(2);
				expect(statuses.has("accepted")).toBe(true);

				const auditRes = await readOwnerAudit({
					db,
					reader,
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: adapter,
					clock,
				});
				expect(auditRes.ok).toBe(true);
				if (!auditRes.ok) return;
				expect(auditRes.audit.summary.completeness).toBe(
					"incomplete_with_gaps",
				);
				expect(
					auditRes.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "duplicate_conflict" &&
							d.recordId === "dec-del-conflict-1",
					),
				).toBe(true);
				expect(
					(
						await verifyOwnerAuditExport(
							JSON.parse(
								exportOwnerAuditJson(auditRes.audit),
							) as OwnerAuditExport,
							{
								db,
								reader,
								scope: {
									personId: owner.personId,
									workspaceId: owner.workspaceId,
									goalId: owner.goalId,
								},
								range,
								decisionAdapter: adapter,
								clock,
							},
						)
					).ok,
				).toBe(true);
			} finally {
				rmSync(tmpDir, { recursive: true, force: true });
				await cleanup();
			}
		});
	},
);
