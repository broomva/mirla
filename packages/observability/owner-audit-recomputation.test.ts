import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import {
	exportOwnerAuditJson,
	readOwnerAudit,
	verifyOwnerAuditExport,
} from "./owner-audit";
import {
	applyLocalAuditMigrations,
	createFixtureDecisionAdapter,
	insertBillingAndTrace,
	seedOwnerAccount,
	syntheticDecisionReceipt,
	syntheticWorkerTraceEvent,
} from "./owner-audit-fixtures";

const socket = process.env.MIRLA_TEST_SOCKET;

describe.skipIf(!socket)(
	"PA-12/18 owner audit red controls: recomputation, gaps, revocation, isolation, deleted sources, redaction",
	() => {
		if (socket && !socket.startsWith("/")) {
			throw new Error("Expected local socket directory");
		}
		const baseConnection = {
			path: socket,
			username: "synthetic",
			port: 5432,
		};
		let admin: SQL;
		const createdDatabases: string[] = [];

		async function createFreshDb(): Promise<SQL> {
			const dbName = `owner_audit_red_${crypto.randomUUID().replaceAll("-", "")}`;
			await admin`CREATE DATABASE ${admin(dbName)}`.simple();
			createdDatabases.push(dbName);
			const db = new SQL({ ...baseConnection, database: dbName });
			await applyLocalAuditMigrations(db);
			return db;
		}

		beforeAll(async () => {
			admin = new SQL({ ...baseConnection, database: "postgres" });
		});

		afterAll(async () => {
			for (const dbName of createdDatabases) {
				await admin`DROP DATABASE IF EXISTS ${admin(dbName)} WITH (FORCE)`.simple();
			}
			await admin.close();
		});

		test("recomputes duplicates, conflicting duplicates, unbacked deliveries, and mismatched claims", async () => {
			const db = await createFreshDb();
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-audit-recomp-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "recomp-owner",
					workspaceId: "ws-recomp",
					goalId: "goal-recomp",
					sessionId: "sess-recomp-1",
					expiresAt,
				});

				await insertBillingAndTrace(db, {
					operationId: "op-bill-25",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 100,
					spent: 25,
					recordedAt: new Date("2026-12-22T10:00:00.000Z"),
				});
				await insertBillingAndTrace(db, {
					operationId: "op-del-actually-denied",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "externalMicros",
					state: "settled",
					maximum: 10,
					spent: 0,
					recordedAt: new Date("2026-12-22T10:05:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "delivery.send",
				});
				await db`
					INSERT INTO delivery_receipt(operation_id, result, goal, evidence, link, channel, outcome, recorded_at)
					VALUES ('op-del-actually-denied', NULL, ${owner.goalUuid}::uuid, 'ev-1', NULL, NULL, 'denied', '2026-12-22T10:05:00.000Z'::timestamptz)`;

				const [sub] = await db`
					INSERT INTO personal_commitment(person_id, workspace_id, goal_id, source, grant_revision, booking, original_booking, task, revision, reason, kind, resource, cursor, expires_at)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'src-calendar', '1', 'b-pend', '{}'::jsonb, NULL, NULL, 'watch', 'discovery', 'cal:1', 1, ${expiresAt})
					RETURNING id::text AS id`;
				const [batchPend] = await db`
					INSERT INTO personal_batch(subscription, due_at, claimed)
					VALUES (${sub.id}::uuid, '2026-12-22T10:10:00.000Z'::timestamptz, true)
					RETURNING id::text AS id`;
				await insertBillingAndTrace(db, {
					operationId: "op-disc-pend",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "started",
					maximum: 50,
					recordedAt: new Date("2026-12-22T10:10:00.000Z"),
				});
				await db`
					INSERT INTO worker_discovery(batch, agent_id, checked_at, revision, version, operation, state)
					VALUES (${batchPend.id}::uuid, ${owner.primaryAgentId}, '2026-12-22T10:10:00.000Z'::timestamptz, 'rev-p', 1, 'op-disc-pend', 'pending')`;

				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					`${JSON.stringify(
						syntheticWorkerTraceEvent({
							turnId: "turn-false-del",
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							timestamp: "2026-12-22T10:05:00.000Z",
							outcome: "notified",
							operations: [
								{
									operationId: "op-del-actually-denied",
									parentOperationId: null,
									kind: "delivery",
									attempted: true,
									guardPassed: "yes",
									reportedActual: 0,
									ledgerResource: "externalMicros",
									ledgerState: "settled",
									ledgerMaximum: 10,
									ledgerSpent: 0,
									ledgerHeld: 0,
									ledgerReleased: 10,
									ledgerInvalid: false,
									evidencePresent: true,
									effectStatus: "verified",
								},
							],
						}),
					)}
`,
					"utf8",
				);

				const dupQuiet = syntheticDecisionReceipt({
					receiptId: "rcpt-dup-identical",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					occurredAt: "2026-12-22T10:20:00.000Z",
					kind: "quiet_check",
					status: "silent",
					evidenceRef: "ev-dup-1",
				});
				const adapter = createFixtureDecisionAdapter({
					receipts: [
						dupQuiet,
						{ ...dupQuiet },
						syntheticDecisionReceipt({
							receiptId: "rcpt-dup-conflict",
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							occurredAt: "2026-12-22T10:21:00.000Z",
							kind: "action_denied",
							status: "denied",
							reasonCode: "policy_a",
							evidenceRef: "ev-c1",
						}),
						syntheticDecisionReceipt({
							receiptId: "rcpt-dup-conflict",
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							occurredAt: "2026-12-22T10:21:00.000Z",
							kind: "action_denied",
							status: "denied",
							reasonCode: "policy_b_conflicting",
							evidenceRef: "ev-c2",
						}),
						syntheticDecisionReceipt({
							receiptId: "rcpt-fake-delivery",
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							operationId: "op-nonexistent-delivery",
							occurredAt: "2026-12-22T10:22:00.000Z",
							kind: "delivery",
							status: "accepted",
							evidenceRef: "ev-fake",
						}),
						syntheticDecisionReceipt({
							receiptId: "rcpt-wrong-charge",
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							operationId: "op-bill-25",
							occurredAt: "2026-12-22T10:00:00.000Z",
							kind: "charge",
							status: "accepted",
							resource: "tokens",
							reportedUnits: 5,
							evidenceRef: "ev-bill",
						}),
						syntheticDecisionReceipt({
							receiptId: "rcpt-false-silence",
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							batchId: batchPend.id,
							occurredAt: "2026-12-22T10:10:00.000Z",
							kind: "quiet_check",
							status: "silent",
							evidenceRef: "ev-pend",
						}),
					],
				});

				const res = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: { dir: traceDir, sourceId: "recomp-traces" },
					decisionAdapter: adapter,
					clock: () => clockNow,
				});

				expect(res.ok).toBe(true);
				if (!res.ok) throw new Error(res.reason);
				const { audit } = res;

				expect(audit.summary.quietChecks.verifiedSilence.verified).toBe(1);
				expect(audit.summary.provenance.duplicatesCollapsed).toBe(1);
				expect(audit.summary.deliveries.acceptedActual.verified).toBe(0);
				expect(audit.summary.deliveries.unverifiedClaimsRejected).toBe(2);
				expect(audit.summary.charges.byResource.tokens?.settledUnits).toBe(25);

				const kinds = audit.provenance.discrepancies.map((d) => d.kind);
				expect(kinds).toContain("duplicate_collapsed");
				expect(kinds).toContain("duplicate_conflict");
				expect(kinds).toContain("unbacked_delivery");
				expect(kinds).toContain("claim_mismatch");
			} finally {
				rmSync(traceDir, { recursive: true, force: true });
				await db.close();
			}
		});

		test("detects missing intervals, incomplete history, corrupt trace lines, and adapter failures", async () => {
			const db = await createFreshDb();
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-audit-gaps-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "gap-owner",
					workspaceId: "ws-gap",
					goalId: "goal-gap",
					sessionId: "sess-gap-1",
					expiresAt,
				});

				await db`
					INSERT INTO delivery_attention(person_id, starts_at, ends_at, allowance, history_complete)
					VALUES (${owner.personId}, '2026-12-22T10:00:00.000Z'::timestamptz, '2026-12-22T12:00:00.000Z'::timestamptz, 5, false)`;
				await db`
					INSERT INTO delivery_topic(person_id, topic_id, history_complete)
					VALUES (${owner.personId}, ${crypto.randomUUID()}::uuid, false)`;

				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					`corrupt-line${String.fromCharCode(10)}`,
					"utf8",
				);

				const adapterWithGap = createFixtureDecisionAdapter({
					receipts: [
						syntheticDecisionReceipt({
							receiptId: "rcpt-no-ts",
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							occurredAt: null,
							kind: "quiet_check",
							status: "silent",
							evidenceRef: "ev-nots",
						}),
					],
					coverage: [
						{
							sourceId: "decision-log-v1",
							coveredStart: "2026-12-22T09:30:00.000Z",
							coveredEnd: "2026-12-22T11:30:00.000Z",
							complete: false,
							missingIntervals: [
								{
									start: "2026-12-22T10:15:00.000Z",
									end: "2026-12-22T10:30:00.000Z",
									reason: "retention_gap_window",
								},
							],
						},
					],
				});

				const res = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: {
						dir: traceDir,
						sourceId: "gap-traces",
						coveredStart: "2026-12-22T09:45:00.000Z",
						coveredEnd: "2026-12-22T12:00:00.000Z",
					},
					decisionAdapter: adapterWithGap,
					clock: () => clockNow,
				});

				expect(res.ok).toBe(true);
				if (!res.ok) throw new Error(res.reason);
				const gapKinds = res.audit.retentionGaps.map((g) => g.kind);
				expect(gapKinds).toContain("incomplete_history");
				expect(gapKinds).toContain("missing_interval");
				expect(gapKinds).toContain("corrupt_records");
				expect(gapKinds).toContain("untimestamped_records");
				expect(res.audit.summary.completeness).toBe("incomplete_with_gaps");
				expect(res.audit.summary.deliveries.acceptedActual.status).toBe(
					"unknown",
				);

				const failingRes = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						receipts: [],
						shouldThrow: true,
					}),
					clock: () => clockNow,
				});
				expect(failingRes.ok).toBe(true);
				if (failingRes.ok) {
					expect(
						failingRes.audit.retentionGaps.some(
							(g) => g.kind === "adapter_error",
						),
					).toBe(true);
					expect(
						failingRes.audit.summary.deliveries.acceptedActual.status,
					).toBe("unknown");
				}
			} finally {
				rmSync(traceDir, { recursive: true, force: true });
				await db.close();
			}
		});

		test("denies revoked readers, mid-read revocation, viewers, and another owner; isolates cross-owner injection", async () => {
			const db = await createFreshDb();
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-audit-auth-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const ownerA = await seedOwnerAccount(db, {
					personId: "owner-alpha",
					workspaceId: "ws-shared",
					goalId: "goal-alpha",
					sessionId: "sess-alpha-live",
					expiresAt,
				});
				const ownerB = await seedOwnerAccount(db, {
					personId: "owner-beta",
					workspaceId: "ws-shared",
					goalId: "goal-beta",
					sessionId: "sess-beta-live",
					expiresAt,
					createWorkspace: false,
				});
				const viewer = await seedOwnerAccount(db, {
					personId: "viewer-gamma",
					workspaceId: "ws-shared",
					goalId: "goal-gamma",
					sessionId: "sess-gamma-live",
					expiresAt,
					role: "viewer",
					createWorkspace: false,
				});

				expect(
					await readOwnerAudit({
						db,
						reader: {
							personId: ownerB.personId,
							credential: { kind: "session", sessionId: ownerB.sessionId },
						},
						scope: {
							personId: ownerA.personId,
							workspaceId: ownerA.workspaceId,
							goalId: ownerA.goalId,
						},
						range,
						clock: () => clockNow,
					}),
				).toEqual({
					ok: false,
					status: "denied",
					reason: "unauthorized",
				});

				expect(
					await readOwnerAudit({
						db,
						reader: {
							personId: viewer.personId,
							credential: { kind: "session", sessionId: viewer.sessionId },
						},
						scope: {
							personId: viewer.personId,
							workspaceId: viewer.workspaceId,
						},
						range,
						clock: () => clockNow,
					}),
				).toEqual({
					ok: false,
					status: "denied",
					reason: "unauthorized",
				});

				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					`${JSON.stringify(
						syntheticWorkerTraceEvent({
							turnId: "turn-beta-leak",
							personId: ownerB.personId,
							workspaceId: "ws-shared",
							goalId: ownerA.goalId,
							timestamp: "2026-12-22T10:00:00.000Z",
						}),
					)}
`,
					"utf8",
				);
				const crossOwnerAdapter = createFixtureDecisionAdapter({
					receipts: [
						syntheticDecisionReceipt({
							receiptId: "rcpt-beta-injected",
							personId: ownerB.personId,
							workspaceId: "ws-shared",
							goalId: ownerA.goalId,
							occurredAt: "2026-12-22T10:05:00.000Z",
							kind: "quiet_check",
							status: "silent",
							evidenceRef: "ev-beta",
						}),
					],
				});

				const alphaRes = await readOwnerAudit({
					db,
					reader: {
						personId: ownerA.personId,
						credential: { kind: "session", sessionId: ownerA.sessionId },
					},
					scope: {
						personId: ownerA.personId,
						workspaceId: ownerA.workspaceId,
						goalId: ownerA.goalId,
					},
					range,
					traceSource: { dir: traceDir, sourceId: "shared-trace-dir" },
					decisionAdapter: crossOwnerAdapter,
					clock: () => clockNow,
				});
				expect(alphaRes.ok).toBe(true);
				if (!alphaRes.ok) throw new Error(alphaRes.reason);
				expect(alphaRes.audit.records.quietChecks).toHaveLength(0);
				expect(
					alphaRes.audit.provenance.discrepancies.filter(
						(d) => d.kind === "cross_owner_rejected",
					).length,
				).toBe(2);

				const crossVerify = await verifyOwnerAuditExport(alphaRes.audit, {
					db,
					reader: {
						personId: ownerB.personId,
						credential: { kind: "session", sessionId: ownerB.sessionId },
					},
					clock: () => clockNow,
				});
				expect(crossVerify.ok).toBe(false);
				if (!crossVerify.ok) expect(crossVerify.status).toBe("denied");

				const midRevokeAdapter = createFixtureDecisionAdapter({
					receipts: [],
					async onRead() {
						await db`DELETE FROM "session" WHERE id = ${ownerA.sessionId}`;
					},
				});
				expect(
					await readOwnerAudit({
						db,
						reader: {
							personId: ownerA.personId,
							credential: { kind: "session", sessionId: ownerA.sessionId },
						},
						scope: {
							personId: ownerA.personId,
							workspaceId: ownerA.workspaceId,
							goalId: ownerA.goalId,
						},
						range,
						decisionAdapter: midRevokeAdapter,
						clock: () => clockNow,
					}),
				).toEqual({
					ok: false,
					status: "denied",
					reason: "unauthorized",
				});

				await db`UPDATE identity_link SET revoked_at = '2026-12-22T11:00:00.000Z'::timestamptz WHERE link_id = ${ownerA.linkId}::uuid`;
				expect(
					await readOwnerAudit({
						db,
						reader: {
							personId: ownerA.personId,
							credential: { kind: "link", linkId: ownerA.linkId },
						},
						scope: { personId: ownerA.personId },
						range,
						clock: () => clockNow,
					}),
				).toEqual({
					ok: false,
					status: "denied",
					reason: "unauthorized",
				});

				await db`
					INSERT INTO "session"(id, "expiresAt", token, "createdAt", "updatedAt", "userId")
					VALUES ('sess-expired', '2026-12-22T11:59:59.000Z'::timestamptz, 'tok-exp', '2026-12-22T09:00:00.000Z'::timestamptz, '2026-12-22T09:00:00.000Z'::timestamptz, ${ownerA.personId})`;
				expect(
					await readOwnerAudit({
						db,
						reader: {
							personId: ownerA.personId,
							credential: { kind: "session", sessionId: "sess-expired" },
						},
						scope: { personId: ownerA.personId },
						range,
						clock: () => clockNow,
					}),
				).toEqual({
					ok: false,
					status: "denied",
					reason: "unauthorized",
				});

				await db`UPDATE "user" SET "emailVerified" = false WHERE id = ${ownerB.personId}`;
				expect(
					await readOwnerAudit({
						db,
						reader: {
							personId: ownerB.personId,
							credential: { kind: "session", sessionId: ownerB.sessionId },
						},
						scope: { personId: ownerB.personId },
						range,
						clock: () => clockNow,
					}),
				).toEqual({
					ok: false,
					status: "denied",
					reason: "unauthorized",
				});
			} finally {
				rmSync(traceDir, { recursive: true, force: true });
				await db.close();
			}
		});

		test("detects deleted sources across DB, replay tombstones, local traces, and decision adapter", async () => {
			const db = await createFreshDb();
			const deletedTraceDir = join(
				tmpdir(),
				`mirla-deleted-${crypto.randomUUID()}`,
			);
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "del-owner",
					workspaceId: "ws-del",
					goalId: "goal-del",
					sessionId: "sess-del-1",
					expiresAt,
					sourceId: "src-removed",
					sourceActive: true,
				});

				const [proj] = await db`
					INSERT INTO workspace_project(person_id, workspace_id, goal_id, name, agent_id)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'report', ${owner.primaryAgentId}::uuid)
					RETURNING project_id::text AS "projectId"`;
				await db`
					INSERT INTO workspace_revision(project_id, file_id, path, content, provenance, execution_id, staged_at)
					VALUES (${proj.projectId}::uuid, ${crypto.randomUUID()}::uuid, 'report.md', ${Buffer.from("PRIVATE_REPORT")}, '{}'::jsonb, ${owner.executionId}::uuid, '2026-12-22T10:00:00.000Z'::timestamptz)`;
				await db`
					INSERT INTO personal_change(person_id, workspace_id, goal_id, source, grant_revision, event_id, resource, version, occurred_at)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'src-removed', '1', 'ev-src-1', 'doc:1', 1, '2026-12-22T10:05:00.000Z'::timestamptz)`;

				const beforeDelete = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					clock: () => clockNow,
				});
				expect(beforeDelete.ok).toBe(true);
				if (!beforeDelete.ok) throw new Error(beforeDelete.reason);
				expect(beforeDelete.audit.summary.completeness).toBe("complete");

				await db`UPDATE identity_source SET active = false WHERE person_id = ${owner.personId} AND source_id = 'src-removed'`;
				await db`UPDATE workspace_project SET deleted_at = '2026-12-22T11:00:00.000Z'::timestamptz WHERE project_id = ${proj.projectId}::uuid`;
				await insertBillingAndTrace(db, {
					operationId: "op-tombstoned",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 100,
					spent: 50,
					recordedAt: new Date("2026-12-22T10:15:00.000Z"),
				});
				await db`
					INSERT INTO protected_replay.records(operation_id, expires_ms, nonce, ciphertext)
					VALUES ('op-tombstoned', ${clockNow.getTime() + 60000}, NULL, NULL)`;

				const deletedAdapter = createFixtureDecisionAdapter({
					receipts: [
						syntheticDecisionReceipt({
							receiptId: "rcpt-from-deleted",
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							sourceId: "src-deleted-feed",
							occurredAt: "2026-12-22T10:20:00.000Z",
							kind: "quiet_check",
							status: "silent",
							evidenceRef: "ev-del-src",
						}),
					],
					coverage: [
						{
							sourceId: "src-deleted-feed",
							coveredStart: null,
							coveredEnd: null,
							complete: false,
							deleted: true,
							retentionReason: "source_erased_by_owner",
						},
					],
				});

				const afterDelete = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: {
						dir: deletedTraceDir,
						sourceId: "missing-trace-store",
					},
					decisionAdapter: deletedAdapter,
					clock: () => clockNow,
				});

				expect(afterDelete.ok).toBe(true);
				if (!afterDelete.ok) throw new Error(afterDelete.reason);
				const gapKinds = afterDelete.audit.retentionGaps.map((g) => g.kind);
				expect(
					gapKinds.filter((k) => k === "deleted_source").length,
				).toBeGreaterThanOrEqual(4);
				expect(gapKinds).toContain("tombstoned_replay");
				expect(
					afterDelete.audit.records.changes.every(
						(c) => c.verification === "deleted_source" && c.sourceDeleted,
					),
				).toBe(true);
				expect(afterDelete.audit.records.quietChecks[0]?.verification).toBe(
					"deleted_source",
				);

				const staleVerify = await verifyOwnerAuditExport(beforeDelete.audit, {
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					clock: () => clockNow,
				});
				expect(staleVerify.ok).toBe(false);
				if (!staleVerify.ok) {
					expect(staleVerify.status).toBe("mismatch");
				}
			} finally {
				await db.close();
			}
		});

		test("redacts hostile secrets across DB, decision adapter, and exported JSON", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "redact-owner",
					workspaceId: "ws-redact",
					goalId: "goal-redact",
					sessionId: "sess-redact-1",
					expiresAt,
				});

				await db`
					INSERT INTO memory_record(person_id, workspace_id, goal_id, source_id, execution_id, agent_id, collection, subject, assertion, observed_at, expires_at)
					VALUES (
						${owner.personId},
						${owner.workspaceId},
						${owner.goalId},
						'src-calendar',
						${owner.executionId}::uuid,
						${owner.primaryAgentId}::uuid,
						'private',
						'PRIVATE_MEMORY_SUBJECT_SECRET',
						'PRIVATE_MEMORY_ASSERTION_BEARER_TOKEN_12345',
						'2026-12-22T10:00:00.000Z'::timestamptz,
						${expiresAt}
					)`;

				const hostileAdapter = createFixtureDecisionAdapter({
					receipts: [
						syntheticDecisionReceipt({
							receiptId: "rcpt-hostile-1",
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							occurredAt: "2026-12-22T10:05:00.000Z",
							kind: "action_denied",
							status: "denied",
							reasonCode: "Bearer hostile-secret-token-999999999",
							evidenceRef: "sk-hostile-secret-key-000000000000000",
							metadata: {
								url: "postgres://admin:supersecret@db.internal:5432/prod",
								path: "/tmp/private/credentials.json",
								email: "secret.person@example.invalid",
								rawBody: "DO_NOT_LEAK_RAW_METADATA_BODY",
							},
						}),
					],
				});

				const res = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: hostileAdapter,
					clock: () => clockNow,
				});

				expect(res.ok).toBe(true);
				if (!res.ok) throw new Error(res.reason);
				const jsonText = exportOwnerAuditJson(res.audit);

				for (const secret of [
					"PRIVATE_MEMORY_SUBJECT_SECRET",
					"PRIVATE_MEMORY_ASSERTION_BEARER_TOKEN_12345",
					"hostile-secret-token-999999999",
					"sk-hostile-secret-key-000000000000000",
					"supersecret",
					"/tmp/private/credentials.json",
					"secret.person@example.invalid",
					"DO_NOT_LEAK_RAW_METADATA_BODY",
				]) {
					expect(jsonText).not.toContain(secret);
				}
				expect(res.audit.redaction.rawContentExcluded).toBe(true);
				expect(res.audit.redaction.fieldsRedacted).toBeGreaterThan(0);
			} finally {
				await db.close();
			}
		});

		test("BLOCKER 1: enforces active non-viewer workspace membership when scope.workspaceId is omitted, including mid-read revocation", async () => {
			const db = await createFreshDb();
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-audit-blocker1-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				// 1. Viewer-only person omitting scope.workspaceId MUST be denied
				const viewerOnly = await seedOwnerAccount(db, {
					personId: "viewer-unscoped",
					workspaceId: "ws-viewer-only",
					goalId: "goal-v",
					sessionId: "sess-viewer-unscoped",
					expiresAt,
					role: "viewer",
				});
				expect(
					await readOwnerAudit({
						db,
						reader: {
							personId: viewerOnly.personId,
							credential: {
								kind: "session",
								sessionId: viewerOnly.sessionId,
							},
						},
						scope: { personId: viewerOnly.personId },
						range,
						clock: () => clockNow,
					}),
				).toEqual({
					ok: false,
					status: "denied",
					reason: "unauthorized",
				});

				// 2. Multi-workspace person: owner in ws-allowed, viewer in ws-viewer, inactive in ws-revoked
				const multi = await seedOwnerAccount(db, {
					personId: "multi-owner",
					workspaceId: "ws-allowed",
					goalId: "goal-allowed",
					sessionId: "sess-multi-1",
					expiresAt,
					role: "owner",
				});
				await db`
					INSERT INTO identity_workspace(workspace_id, work, notify, initiative)
					VALUES ('ws-viewer', true, true, true), ('ws-revoked', true, true, true)`;
				await db`
					INSERT INTO identity_member(person_id, workspace_id, role, active)
					VALUES
						(${multi.personId}, 'ws-viewer', 'viewer', true),
						(${multi.personId}, 'ws-revoked', 'owner', false)`;

				await insertBillingAndTrace(db, {
					operationId: "op-ws-allowed",
					personId: multi.personId,
					workspaceId: "ws-allowed",
					goalId: "goal-allowed",
					resource: "tokens",
					state: "settled",
					maximum: 100,
					spent: 30,
					recordedAt: new Date("2026-12-22T10:00:00.000Z"),
				});
				await insertBillingAndTrace(db, {
					operationId: "op-ws-viewer",
					personId: multi.personId,
					workspaceId: "ws-viewer",
					goalId: "goal-v2",
					resource: "tokens",
					state: "settled",
					maximum: 100,
					spent: 70,
					recordedAt: new Date("2026-12-22T10:01:00.000Z"),
				});
				await insertBillingAndTrace(db, {
					operationId: "op-ws-revoked",
					personId: multi.personId,
					workspaceId: "ws-revoked",
					goalId: "goal-r2",
					resource: "tokens",
					state: "settled",
					maximum: 100,
					spent: 90,
					recordedAt: new Date("2026-12-22T10:02:00.000Z"),
				});

				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					[
						JSON.stringify(
							syntheticWorkerTraceEvent({
								turnId: "turn-ws-allowed",
								personId: multi.personId,
								workspaceId: "ws-allowed",
								goalId: "goal-allowed",
								timestamp: "2026-12-22T10:00:00.000Z",
								outcome: "quiet",
							}),
						),
						JSON.stringify(
							syntheticWorkerTraceEvent({
								turnId: "turn-ws-viewer",
								personId: multi.personId,
								workspaceId: "ws-viewer",
								goalId: "goal-v2",
								timestamp: "2026-12-22T10:01:00.000Z",
								outcome: "quiet",
							}),
						),
					].join(String.fromCharCode(10)),
					"utf8",
				);

				const multiAdapter = createFixtureDecisionAdapter({
					receipts: [
						syntheticDecisionReceipt({
							receiptId: "rcpt-ws-allowed",
							personId: multi.personId,
							workspaceId: "ws-allowed",
							goalId: "goal-allowed",
							occurredAt: "2026-12-22T10:05:00.000Z",
							kind: "quiet_check",
							status: "silent",
							evidenceRef: "ev-a",
						}),
						syntheticDecisionReceipt({
							receiptId: "rcpt-ws-revoked",
							personId: multi.personId,
							workspaceId: "ws-revoked",
							goalId: "goal-r2",
							occurredAt: "2026-12-22T10:06:00.000Z",
							kind: "quiet_check",
							status: "silent",
							evidenceRef: "ev-r",
						}),
					],
				});

				const unscopedRes = await readOwnerAudit({
					db,
					reader: {
						personId: multi.personId,
						credential: { kind: "session", sessionId: multi.sessionId },
					},
					scope: { personId: multi.personId },
					range,
					traceSource: { dir: traceDir, sourceId: "multi-traces" },
					decisionAdapter: multiAdapter,
					clock: () => clockNow,
				});

				expect(unscopedRes.ok).toBe(true);
				if (!unscopedRes.ok) throw new Error(unscopedRes.reason);
				expect(
					unscopedRes.audit.records.charges.map((c) => c.operationId),
				).toEqual(["op-ws-allowed"]);
				expect(
					unscopedRes.audit.summary.charges.byResource.tokens?.settledUnits,
				).toBe(30);
				expect(
					unscopedRes.audit.records.quietChecks.every(
						(q) => q.workspaceId === "ws-allowed",
					),
				).toBe(true);
				expect(unscopedRes.audit.records.quietChecks).toHaveLength(2);

				// 3. Mid-read workspace membership deactivation denies unscoped read
				const midRevokeMemberAdapter = createFixtureDecisionAdapter({
					receipts: [],
					async onRead() {
						await db`UPDATE identity_member SET active = false WHERE person_id = ${multi.personId} AND workspace_id = 'ws-allowed'`;
					},
				});
				expect(
					await readOwnerAudit({
						db,
						reader: {
							personId: multi.personId,
							credential: { kind: "session", sessionId: multi.sessionId },
						},
						scope: { personId: multi.personId },
						range,
						decisionAdapter: midRevokeMemberAdapter,
						clock: () => clockNow,
					}),
				).toEqual({
					ok: false,
					status: "denied",
					reason: "unauthorized",
				});
			} finally {
				rmSync(traceDir, { recursive: true, force: true });
				await db.close();
			}
		});

		test("BLOCKER 2: redacts hostile secrets in pre-range active hold IDs and billing_cancellations hold IDs", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const hostileWs = "ws-sk-hold-secret-111111111111";
				const hostileGoal = "goal-/tmp/private-hold/secret.env";
				const hostileOp = "Bearer hold-secret-token-22222222";
				const owner = await seedOwnerAccount(db, {
					personId: "hold-redact-owner",
					workspaceId: hostileWs,
					goalId: hostileGoal,
					sessionId: "sess-hold-redact-1",
					expiresAt,
				});

				// Pre-range active billing hold with hostile operation_id
				await insertBillingAndTrace(db, {
					operationId: hostileOp,
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "reserved",
					maximum: 200,
					recordedAt: new Date("2026-12-22T08:00:00.000Z"),
				});

				// Billing cancellation row with hostile workspace_id and goal_id
				await db`
					INSERT INTO billing_cancellations(person_id, workspace_id, goal_id)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId})`;

				const res = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					clock: () => clockNow,
				});

				expect(res.ok).toBe(true);
				if (!res.ok) throw new Error(res.reason);
				expect(res.audit.records.holds).toHaveLength(2);
				for (const hold of res.audit.records.holds) {
					expect(hold.id).not.toContain("hold-secret");
					expect(hold.id).not.toContain("/tmp/private-hold");
					expect(hold.id).toContain("redacted:");
				}
				const jsonText = exportOwnerAuditJson(res.audit);
				expect(jsonText).not.toContain(hostileOp);
				expect(jsonText).not.toContain(hostileWs);
				expect(jsonText).not.toContain(hostileGoal);
			} finally {
				await db.close();
			}
		});

		test("MAJOR 2: quarantines BOTH sides of conflicting duplicate traces and decision receipts order-independently", async () => {
			const db = await createFreshDb();
			const traceDirAB = mkdtempSync(join(tmpdir(), "mirla-audit-conf-ab-"));
			const traceDirBA = mkdtempSync(join(tmpdir(), "mirla-audit-conf-ba-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "conflict-owner",
					workspaceId: "ws-conflict",
					goalId: "goal-conflict",
					sessionId: "sess-conflict-1",
					expiresAt,
				});

				const traceA = syntheticWorkerTraceEvent({
					turnId: "turn-conf-1",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					timestamp: "2026-12-22T10:00:00.000Z",
					outcome: "quiet",
				});
				const traceB = syntheticWorkerTraceEvent({
					turnId: "turn-conf-1",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					timestamp: "2026-12-22T10:00:00.000Z",
					outcome: "withheld",
				});
				writeFileSync(
					join(traceDirAB, "2026-12-22.jsonl"),
					[JSON.stringify(traceA), JSON.stringify(traceB)].join(
						String.fromCharCode(10),
					),
					"utf8",
				);
				writeFileSync(
					join(traceDirBA, "2026-12-22.jsonl"),
					[JSON.stringify(traceB), JSON.stringify(traceA)].join(
						String.fromCharCode(10),
					),
					"utf8",
				);

				const rcptA = syntheticDecisionReceipt({
					receiptId: "rcpt-conf-1",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					occurredAt: "2026-12-22T10:15:00.000Z",
					kind: "action_denied",
					status: "denied",
					reasonCode: "reason_alpha",
					evidenceRef: "ev-a",
				});
				const rcptB = syntheticDecisionReceipt({
					receiptId: "rcpt-conf-1",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					occurredAt: "2026-12-22T10:15:00.000Z",
					kind: "action_denied",
					status: "denied",
					reasonCode: "reason_beta",
					evidenceRef: "ev-b",
				});

				const resAB = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: { dir: traceDirAB, sourceId: "conf-traces" },
					decisionAdapter: createFixtureDecisionAdapter({
						receipts: [rcptA, rcptB],
					}),
					clock: () => clockNow,
				});
				const resBA = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: { dir: traceDirBA, sourceId: "conf-traces" },
					decisionAdapter: createFixtureDecisionAdapter({
						receipts: [rcptB, rcptA],
					}),
					clock: () => clockNow,
				});

				expect(resAB.ok).toBe(true);
				expect(resBA.ok).toBe(true);
				if (!resAB.ok || !resBA.ok) throw new Error("Expected ok audits");

				// Both sides quarantined -> 0 verified, 1 conflicting unknown in each category
				expect(resAB.audit.summary.quietChecks.verifiedSilence.verified).toBe(
					0,
				);
				expect(resAB.audit.summary.quietChecks.verifiedSilence.unknown).toBe(1);
				expect(resAB.audit.records.quietChecks[0]?.verification).toBe(
					"conflicting",
				);

				expect(resAB.audit.summary.deniedActions.verified).toBe(0);
				expect(resAB.audit.summary.deniedActions.unknown).toBe(1);
				expect(resAB.audit.records.deniedActions[0]?.verification).toBe(
					"conflicting",
				);

				// Reversing input order produces byte-identical canonical JSON, digest, and auditId!
				expect(resAB.audit.digest).toBe(resBA.audit.digest);
				expect(resAB.audit.auditId).toBe(resBA.audit.auditId);
				expect(exportOwnerAuditJson(resAB.audit)).toBe(
					exportOwnerAuditJson(resBA.audit),
				);
			} finally {
				rmSync(traceDirAB, { recursive: true, force: true });
				rmSync(traceDirBA, { recursive: true, force: true });
				await db.close();
			}
		});

		test("MAJOR 4: surfaces unbacked discovery deliveries as missing_proof even when billing belongs to another owner or decision table is absent", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const ownerA = await seedOwnerAccount(db, {
					personId: "disc-owner-a",
					workspaceId: "ws-disc-a",
					goalId: "goal-disc-a",
					sessionId: "sess-disc-a",
					expiresAt,
				});
				const ownerB = await seedOwnerAccount(db, {
					personId: "disc-owner-b",
					workspaceId: "ws-disc-b",
					goalId: "goal-disc-b",
					sessionId: "sess-disc-b",
					expiresAt,
				});

				const [sub] = await db`
					INSERT INTO personal_commitment(person_id, workspace_id, goal_id, source, grant_revision, booking, original_booking, task, revision, reason, kind, resource, cursor, expires_at)
					VALUES (${ownerA.personId}, ${ownerA.workspaceId}, ${ownerA.goalId}, 'src-calendar', '1', 'book-unbacked', '{}'::jsonb, NULL, NULL, 'watch', 'discovery', 'cal:unbacked', 1, ${expiresAt})
					RETURNING id::text AS id`;
				const [batch] = await db`
					INSERT INTO personal_batch(subscription, due_at, claimed)
					VALUES (${sub.id}::uuid, '2026-12-22T10:00:00.000Z'::timestamptz, true)
					RETURNING id::text AS id`;

				// Billing receipt belongs to ANOTHER owner (ownerB), not ownerA!
				await insertBillingAndTrace(db, {
					operationId: "op-foreign-bill",
					personId: ownerB.personId,
					workspaceId: ownerB.workspaceId,
					goalId: ownerB.goalId,
					resource: "externalMicros",
					state: "settled",
					maximum: 50,
					spent: 20,
					recordedAt: new Date("2026-12-22T10:00:00.000Z"),
				});
				await db`
					INSERT INTO worker_discovery(batch, agent_id, checked_at, revision, version, operation, state, note)
					VALUES (${batch.id}::uuid, ${ownerA.primaryAgentId}, '2026-12-22T10:00:00.000Z'::timestamptz, 'rev-u1', 1, 'op-foreign-bill', 'done', 'note')`;
				await db`
					INSERT INTO worker_owner_decision(batch, owner_id, revision, question, choices)
					VALUES (${batch.id}::uuid, ${ownerA.personId}, 'rev-u1', 'Confirm?', '["yes","no"]'::jsonb)`;
				await db`
					INSERT INTO delivery_discovery_receipt(batch, subscription, operation_id, revision, version, policy, suggestion_person, agent_id, link, channel, recorded_at, notice)
					VALUES (${batch.id}::uuid, ${sub.id}::uuid, 'op-foreign-bill', 'rev-u1', 1, ${crypto.randomUUID()}::uuid, ${ownerA.personId}, ${ownerA.primaryAgentId}::uuid, ${ownerA.linkId}::uuid, 'synthetic-chat', '2026-12-22T10:05:00.000Z'::timestamptz, 'notice')`;

				const res1 = await readOwnerAudit({
					db,
					reader: {
						personId: ownerA.personId,
						credential: { kind: "session", sessionId: ownerA.sessionId },
					},
					scope: {
						personId: ownerA.personId,
						workspaceId: ownerA.workspaceId,
						goalId: ownerA.goalId,
					},
					range,
					clock: () => clockNow,
				});
				expect(res1.ok).toBe(true);
				if (!res1.ok) throw new Error(res1.reason);
				expect(res1.audit.records.deliveries).toHaveLength(1);
				expect(res1.audit.records.deliveries[0]?.classification).toBe(
					"unverified_claim",
				);
				expect(res1.audit.records.deliveries[0]?.verification).toBe(
					"pending_proof",
				);
				expect(
					res1.audit.provenance.discrepancies.some(
						(d) => d.kind === "missing_proof",
					),
				).toBe(true);
				// MAJOR 4: unbacked DB delivery updates summary.deliveries.acceptedActual to unknown (never verified_zero)
				expect(res1.audit.summary.deliveries.unverifiedClaimsRejected).toBe(1);
				expect(res1.audit.summary.deliveries.acceptedActual.status).toBe(
					"unknown",
				);

				// Even if worker_owner_decision table is absent, discovery delivery STILL surfaces as pending_proof!
				await db`ALTER TABLE delivery_discovery_receipt DROP CONSTRAINT delivery_discovery_receipt_batch_fkey`;
				await db`DROP TABLE worker_owner_resolution, worker_owner_decision`;
				const res2 = await readOwnerAudit({
					db,
					reader: {
						personId: ownerA.personId,
						credential: { kind: "session", sessionId: ownerA.sessionId },
					},
					scope: {
						personId: ownerA.personId,
						workspaceId: ownerA.workspaceId,
						goalId: ownerA.goalId,
					},
					range,
					clock: () => clockNow,
				});
				expect(res2.ok).toBe(true);
				if (!res2.ok) throw new Error(res2.reason);
				expect(res2.audit.records.deliveries).toHaveLength(1);
				expect(res2.audit.records.deliveries[0]?.verification).toBe(
					"pending_proof",
				);
			} finally {
				await db.close();
			}
		});

		test("MAJOR 5: cross-owner decision receipts leak zero foreign receiptIds, counts, or metadata redaction side-channels", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const ownerA = await seedOwnerAccount(db, {
					personId: "iso-owner-a",
					workspaceId: "ws-iso",
					goalId: "goal-iso",
					sessionId: "sess-iso-a",
					expiresAt,
				});

				const makeForeignReceipt = (idx: number) =>
					syntheticDecisionReceipt({
						receiptId: `FOREIGN-SECRET-RECEIPT-${idx}`,
						personId: "iso-owner-foreign",
						workspaceId: "ws-iso",
						goalId: "goal-iso",
						occurredAt: "2026-12-22T10:05:00.000Z",
						kind: "action_denied",
						status: "denied",
						metadata: {
							apiKey: `sk-foreign-secret-key-${idx}-000000000000`,
							email: `foreign${idx}@example.invalid`,
							path: `/tmp/foreign/file-${idx}.txt`,
						},
					});

				const resOneForeign = await readOwnerAudit({
					db,
					reader: {
						personId: ownerA.personId,
						credential: { kind: "session", sessionId: ownerA.sessionId },
					},
					scope: {
						personId: ownerA.personId,
						workspaceId: ownerA.workspaceId,
						goalId: ownerA.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						receipts: [makeForeignReceipt(1)],
					}),
					clock: () => clockNow,
				});

				const resFourForeign = await readOwnerAudit({
					db,
					reader: {
						personId: ownerA.personId,
						credential: { kind: "session", sessionId: ownerA.sessionId },
					},
					scope: {
						personId: ownerA.personId,
						workspaceId: ownerA.workspaceId,
						goalId: ownerA.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						receipts: [
							makeForeignReceipt(1),
							makeForeignReceipt(2),
							makeForeignReceipt(3),
							makeForeignReceipt(4),
						],
					}),
					clock: () => clockNow,
				});

				expect(resOneForeign.ok).toBe(true);
				expect(resFourForeign.ok).toBe(true);
				if (!resOneForeign.ok || !resFourForeign.ok) {
					throw new Error("Expected ok audits");
				}

				const jsonOne = exportOwnerAuditJson(resOneForeign.audit);
				const jsonFour = exportOwnerAuditJson(resFourForeign.audit);

				// Zero foreign receiptId, zero redaction side-channel, zero foreign recordCount!
				expect(jsonOne).not.toContain("FOREIGN-SECRET-RECEIPT");
				expect(resOneForeign.audit.redaction.fieldsRedacted).toBe(0);
				expect(resOneForeign.audit.redaction.categories).toEqual([]);
				const adapterSource = resOneForeign.audit.provenance.sources.find(
					(s) => s.sourceKind === "decision_adapter",
				);
				expect(adapterSource?.recordCount).toBe(0);
				expect(
					resOneForeign.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "cross_owner_rejected" &&
							d.recordId === "boundary_violation",
					),
				).toBe(true);

				// 1 foreign receipt vs 4 foreign receipts must produce BYTE-IDENTICAL output!
				expect(jsonOne).toBe(jsonFour);
			} finally {
				await db.close();
			}
		});

		test("MAJOR 6: rejects local trace delivery claims whose agentId or scope disagrees with reopened DB delivery receipt", async () => {
			const db = await createFreshDb();
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-audit-major6-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "trace-bind-owner",
					workspaceId: "ws-bind",
					goalId: "goal-bind",
					sessionId: "sess-bind-1",
					expiresAt,
				});

				const [delRes] = await db`
					INSERT INTO delivery_result(goal, goal_revision, fence, grant_revision, policy, evidence, artifact, judgment, saved_at)
					VALUES (
						${owner.goalUuid}::uuid,
						1,
						${crypto.randomUUID()}::uuid,
						'1',
						${crypto.randomUUID()}::uuid,
						'ev-bind-1',
						'PRIVATE_ARTIFACT',
						'{}'::jsonb,
						'2026-12-22T10:00:00.000Z'::timestamptz
					)
					RETURNING id::text AS id`;
				await insertBillingAndTrace(db, {
					operationId: "op-bind-accepted",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "externalMicros",
					state: "settled",
					maximum: 50,
					spent: 20,
					recordedAt: new Date("2026-12-22T10:00:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "delivery.send",
				});
				await db`
					INSERT INTO delivery_receipt(operation_id, result, goal, evidence, link, channel, outcome, recorded_at)
					VALUES ('op-bind-accepted', ${delRes.id}::uuid, ${owner.goalUuid}::uuid, 'ev-bind-1', ${owner.linkId}::uuid, 'synthetic-chat', 'accepted', '2026-12-22T10:00:00.000Z'::timestamptz)`;

				// Local trace references the real accepted operationId, but SPOOFS a different agentId!
				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					`${JSON.stringify(
						syntheticWorkerTraceEvent({
							turnId: "turn-spoof-actor",
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							agentId: "spoofed-teammate-id",
							timestamp: "2026-12-22T10:00:00.000Z",
							outcome: "notified",
							operations: [
								{
									operationId: "op-bind-accepted",
									parentOperationId: null,
									kind: "delivery",
									attempted: true,
									guardPassed: "yes",
									reportedActual: 20,
									ledgerResource: "externalMicros",
									ledgerState: "settled",
									ledgerMaximum: 50,
									ledgerSpent: 20,
									ledgerHeld: 0,
									ledgerReleased: 30,
									ledgerInvalid: false,
									evidencePresent: true,
									effectStatus: "verified",
								},
							],
						}),
					)}\n`,
					"utf8",
				);

				const res = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: { dir: traceDir, sourceId: "bind-traces" },
					clock: () => clockNow,
				});

				expect(res.ok).toBe(true);
				if (!res.ok) throw new Error(res.reason);
				expect(res.audit.summary.deliveries.acceptedActual.verified).toBe(1);
				expect(res.audit.summary.deliveries.unverifiedClaimsRejected).toBe(1);
				expect(
					res.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "unbacked_delivery" &&
							d.observed === "scope_or_actor_mismatch",
					),
				).toBe(true);
			} finally {
				rmSync(traceDir, { recursive: true, force: true });
				await db.close();
			}
		});

		test("review2 MAJOR 3, MAJOR 6, MINOR 6: quarantines delivery trace conflicts with normalized :: key, quarantines cross-kind receipt conflicts, and pre-filters out-of-range receipts", async () => {
			const db = await createFreshDb();
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-audit-rev2-conf-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "rev2-conf-owner",
					workspaceId: "ws-rev2-conf",
					goalId: "goal-rev2-conf",
					sessionId: "sess-rev2-conf",
					expiresAt,
				});

				// 1. MAJOR 6: out-of-range receipts (even conflicting & containing hostile metadata)
				//    must be filtered BEFORE recordCount, redaction, or conflict quarantine.
				const outOfRangeOnly = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						receipts: [
							syntheticDecisionReceipt({
								receiptId: "rcpt-oor-conflict",
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
								occurredAt: "2026-12-22T07:00:00.000Z",
								kind: "delivery",
								status: "accepted",
								metadata: {
									secret: "sk-out-of-range-secret-111111111111",
								},
							}),
							syntheticDecisionReceipt({
								receiptId: "rcpt-oor-conflict",
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
								occurredAt: "2026-12-22T07:00:00.000Z",
								kind: "quiet_check",
								status: "silent",
								metadata: {
									path: "/tmp/out-of-range/file.txt",
								},
							}),
						],
					}),
					clock: () => clockNow,
				});
				expect(outOfRangeOnly.ok).toBe(true);
				if (!outOfRangeOnly.ok) throw new Error(outOfRangeOnly.reason);
				const oorSource = outOfRangeOnly.audit.provenance.sources.find(
					(s) => s.sourceKind === "decision_adapter",
				);
				expect(oorSource?.recordCount).toBe(0);
				expect(outOfRangeOnly.audit.redaction.fieldsRedacted).toBe(0);
				expect(outOfRangeOnly.audit.redaction.categories).toEqual([]);
				expect(outOfRangeOnly.audit.provenance.discrepancies).toHaveLength(0);
				expect(outOfRangeOnly.audit.summary.completeness).toBe("complete");

				// 2. MAJOR 3 + MINOR 6: conflicting delivery trace events with equivalent timestamps
				//    in different ISO formats ("...Z" vs "...000Z") normalize to same :: key without unsafe_identifier!
				const delTraceA = syntheticWorkerTraceEvent({
					turnId: "turn-del-conf",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					timestamp: "2026-12-22T10:00:00Z",
					outcome: "notified",
					operations: [
						{
							operationId: "op-trace-del-1",
							parentOperationId: null,
							kind: "delivery",
							attempted: true,
							guardPassed: "yes",
							reportedActual: 10,
							ledgerResource: "externalMicros",
							ledgerState: "settled",
							ledgerMaximum: 10,
							ledgerSpent: 10,
							ledgerHeld: 0,
							ledgerReleased: 0,
							ledgerInvalid: false,
							evidencePresent: true,
							effectStatus: "verified",
						},
					],
				});
				const delTraceB = syntheticWorkerTraceEvent({
					turnId: "turn-del-conf",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					timestamp: "2026-12-22T10:00:00.000Z",
					outcome: "notified",
					operations: [
						{
							operationId: "op-trace-del-1",
							parentOperationId: null,
							kind: "delivery",
							attempted: true,
							guardPassed: "yes",
							reportedActual: 20,
							ledgerResource: "externalMicros",
							ledgerState: "settled",
							ledgerMaximum: 20,
							ledgerSpent: 20,
							ledgerHeld: 0,
							ledgerReleased: 0,
							ledgerInvalid: false,
							evidencePresent: true,
							effectStatus: "verified",
						},
					],
				});
				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					[JSON.stringify(delTraceA), JSON.stringify(delTraceB)].join(
						String.fromCharCode(10),
					),
					"utf8",
				);

				// 3. MAJOR 3: cross-kind conflicting decision receipts (delivery vs quiet_check)
				const crossKindA = syntheticDecisionReceipt({
					receiptId: "rcpt-cross-kind",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					occurredAt: "2026-12-22T10:15:00.000Z",
					kind: "delivery",
					status: "accepted",
					evidenceRef: "ev-x1",
				});
				const crossKindB = syntheticDecisionReceipt({
					receiptId: "rcpt-cross-kind",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					occurredAt: "2026-12-22T10:15:00.000Z",
					kind: "quiet_check",
					status: "silent",
					evidenceRef: "ev-x2",
				});

				const resAB = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: { dir: traceDir, sourceId: "rev2-conf-traces" },
					decisionAdapter: createFixtureDecisionAdapter({
						receipts: [crossKindA, crossKindB],
					}),
					clock: () => clockNow,
				});
				const resBA = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: { dir: traceDir, sourceId: "rev2-conf-traces" },
					decisionAdapter: createFixtureDecisionAdapter({
						receipts: [crossKindB, crossKindA],
					}),
					clock: () => clockNow,
				});

				expect(resAB.ok).toBe(true);
				expect(resBA.ok).toBe(true);
				if (!resAB.ok || !resBA.ok) throw new Error("Expected ok audits");

				// Conflicting trace delivery + cross-kind receipt delivery BOTH rejected -> acceptedActual is unknown
				expect(resAB.audit.summary.deliveries.unverifiedClaimsRejected).toBe(2);
				expect(resAB.audit.summary.deliveries.acceptedActual.status).toBe(
					"unknown",
				);
				expect(
					resAB.audit.records.deliveries.filter(
						(d) => d.verification === "conflicting",
					),
				).toHaveLength(2);
				expect(
					resAB.audit.records.quietChecks.filter(
						(q) => q.verification === "conflicting",
					),
				).toHaveLength(1);
				expect(
					resAB.audit.summary.provenance.claimsUnverifiedOrMismatched,
				).toBeGreaterThanOrEqual(3);

				// MINOR 6: clean trace conflict key uses :: and is NOT misflagged as unsafe_identifier
				const traceDisc = resAB.audit.provenance.discrepancies.find(
					(d) =>
						d.sourceId === "rev2-conf-traces" &&
						d.kind === "duplicate_conflict",
				);
				expect(traceDisc?.recordId).toBe(
					"turn-del-conf::2026-12-22T10:00:00.000Z",
				);
				expect(resAB.audit.redaction.categories).not.toContain(
					"unsafe_identifier",
				);

				// Order independence preserved for cross-kind conflicts
				expect(exportOwnerAuditJson(resAB.audit)).toBe(
					exportOwnerAuditJson(resBA.audit),
				);
			} finally {
				rmSync(traceDir, { recursive: true, force: true });
				await db.close();
			}
		});

		test("review2 MINOR 1, 2, 3, 4: decouples optional tables, scopes worker_owner_decision by owner_id, deduplicates sanitized waiting batches, and enforces full delivery proofReopened", async () => {
			const db = await createFreshDb();
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-audit-rev2-minors-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const ownerA = await seedOwnerAccount(db, {
					personId: "minor-a",
					workspaceId: "ws-minors",
					goalId: "goal-minors",
					sessionId: "sess-minor-a",
					expiresAt,
					sourceId: "src-minors",
					sourceActive: true,
				});

				// Setup delivery_receipt + agent attribution + replay tombstone + worker_discovery
				const [delRes] = await db`
					INSERT INTO delivery_result(goal, goal_revision, fence, grant_revision, policy, evidence, artifact, judgment, saved_at)
					VALUES (${ownerA.goalUuid}::uuid, 1, ${crypto.randomUUID()}::uuid, '1', ${crypto.randomUUID()}::uuid, 'ev-m1', 'art', '{}'::jsonb, '2026-12-22T10:00:00.000Z'::timestamptz)
					RETURNING id::text AS id`;
				await insertBillingAndTrace(db, {
					operationId: "op-m-del",
					personId: ownerA.personId,
					workspaceId: ownerA.workspaceId,
					goalId: ownerA.goalId,
					resource: "externalMicros",
					state: "settled",
					maximum: 20,
					spent: 10,
					recordedAt: new Date("2026-12-22T10:00:00.000Z"),
					taskId: ownerA.rootTaskId,
					capability: "delivery.send",
				});
				await db`
					INSERT INTO delivery_receipt(operation_id, result, goal, evidence, link, channel, outcome, recorded_at)
					VALUES ('op-m-del', ${delRes.id}::uuid, ${ownerA.goalUuid}::uuid, 'ev-m1', ${ownerA.linkId}::uuid, 'synthetic-chat', 'accepted', '2026-12-22T10:00:00.000Z'::timestamptz)`;
				await db`
					INSERT INTO protected_replay.records(operation_id, expires_ms, nonce, ciphertext)
					VALUES ('op-m-del', ${clockNow.getTime() + 60000}, NULL, NULL)`;

				const [sub] = await db`
					INSERT INTO personal_commitment(person_id, workspace_id, goal_id, source, grant_revision, booking, original_booking, task, revision, reason, kind, resource, cursor, expires_at)
					VALUES (${ownerA.personId}, ${ownerA.workspaceId}, ${ownerA.goalId}, 'src-minors', '1', 'b-m1', '{}'::jsonb, NULL, NULL, 'watch', 'discovery', 'cal:m1', 1, ${expiresAt})
					RETURNING id::text AS id`;
				const [batchOwn] = await db`
					INSERT INTO personal_batch(subscription, due_at, claimed)
					VALUES (${sub.id}::uuid, '2026-12-22T10:10:00.000Z'::timestamptz, true)
					RETURNING id::text AS id`;
				const [batchForeignDec] = await db`
					INSERT INTO personal_batch(subscription, due_at, claimed)
					VALUES (${sub.id}::uuid, '2026-12-22T10:15:00.000Z'::timestamptz, true)
					RETURNING id::text AS id`;

				await insertBillingAndTrace(db, {
					operationId: "op-m-disc-1",
					personId: ownerA.personId,
					workspaceId: ownerA.workspaceId,
					goalId: ownerA.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 20,
					spent: 10,
					recordedAt: new Date("2026-12-22T10:10:00.000Z"),
				});
				await insertBillingAndTrace(db, {
					operationId: "op-m-disc-2",
					personId: ownerA.personId,
					workspaceId: ownerA.workspaceId,
					goalId: ownerA.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 20,
					spent: 10,
					recordedAt: new Date("2026-12-22T10:15:00.000Z"),
				});

				await db`
					INSERT INTO worker_discovery(batch, agent_id, checked_at, revision, version, operation, state, note)
					VALUES
						(${batchOwn.id}::uuid, ${ownerA.primaryAgentId}, '2026-12-22T10:10:00.000Z'::timestamptz, 'rev-m1', 1, 'op-m-disc-1', 'done', 'note'),
						(${batchForeignDec.id}::uuid, ${ownerA.primaryAgentId}, '2026-12-22T10:15:00.000Z'::timestamptz, 'rev-m2', 2, 'op-m-disc-2', 'done', NULL)`;

				// Own decision on batchOwn; FOREIGN owner_id decision on batchForeignDec (MINOR 3)
				await db`
					INSERT INTO worker_owner_decision(batch, owner_id, revision, question, choices)
					VALUES
						(${batchOwn.id}::uuid, ${ownerA.personId}, 'rev-m1', 'Own?', '["yes","no"]'::jsonb),
						(${batchForeignDec.id}::uuid, 'other-owner-id', 'rev-m2', 'Foreign?', '["yes","no"]'::jsonb)`;

				// MINOR 2: drop delivery_offer_reply and worker_owner_resolution and deactivate identity_source
				await db`DROP TABLE delivery_offer_reply`;
				await db`DROP TABLE worker_owner_resolution`;
				await db`UPDATE identity_source SET active = false WHERE person_id = ${ownerA.personId} AND source_id = 'src-minors'`;

				// MINOR 1: adapter repeats batchOwn as action_waiting -> must deduplicate cleanly
				const dedupAdapter = createFixtureDecisionAdapter({
					receipts: [
						syntheticDecisionReceipt({
							receiptId: "rcpt-wait-dup-batch",
							personId: ownerA.personId,
							workspaceId: ownerA.workspaceId,
							goalId: ownerA.goalId,
							batchId: batchOwn.id,
							occurredAt: "2026-12-22T10:10:00.000Z",
							kind: "action_waiting",
							status: "waiting",
							evidenceRef: "rev-m1",
						}),
					],
				});

				const resA = await readOwnerAudit({
					db,
					reader: {
						personId: ownerA.personId,
						credential: { kind: "session", sessionId: ownerA.sessionId },
					},
					scope: {
						personId: ownerA.personId,
						workspaceId: ownerA.workspaceId,
						goalId: ownerA.goalId,
					},
					range,
					decisionAdapter: dedupAdapter,
					clock: () => clockNow,
				});
				expect(resA.ok).toBe(true);
				if (!resA.ok) throw new Error(resA.reason);

				// MINOR 2: delivery_receipt retains agentId even when delivery_offer_reply is absent
				expect(resA.audit.records.deliveries[0]?.agentId).toBe(
					ownerA.primaryAgentId,
				);
				// MINOR 2 + MINOR 3: batchOwn has 1 waiting decision (deduped with adapter!),
				// batchForeignDec ignores foreign owner_id decision & is detected as deleted_source quiet check!
				expect(resA.audit.records.waitingActions).toHaveLength(1);
				expect(resA.audit.records.waitingActions[0]?.id).toBe(
					`owner-decision:${batchOwn.id}`,
				);
				expect(resA.audit.records.waitingActions[0]?.verification).toBe(
					"deleted_source",
				);
				expect(resA.audit.records.quietChecks).toHaveLength(1);
				expect(resA.audit.records.quietChecks[0]?.verification).toBe(
					"deleted_source",
				);

				// MINOR 2 (replay tombstones without usage_traces) & MINOR 4 (trace delivery proofReopened when delivery_result absent)
				await db`ALTER TABLE protected_replay.records DROP CONSTRAINT records_operation_id_fkey`;
				await db`DROP TABLE usage_traces`;
				await db`ALTER TABLE delivery_receipt DROP CONSTRAINT delivery_receipt_result_fkey`;
				await db`DROP TABLE delivery_result`;

				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					`${JSON.stringify(
						syntheticWorkerTraceEvent({
							turnId: "turn-missing-del-res",
							personId: ownerA.personId,
							workspaceId: ownerA.workspaceId,
							goalId: ownerA.goalId,
							agentId: ownerA.primaryAgentId,
							timestamp: "2026-12-22T10:00:00.000Z",
							outcome: "notified",
							operations: [
								{
									operationId: "op-m-del",
									parentOperationId: null,
									kind: "delivery",
									attempted: true,
									guardPassed: "yes",
									reportedActual: 10,
									ledgerResource: "externalMicros",
									ledgerState: "settled",
									ledgerMaximum: 20,
									ledgerSpent: 10,
									ledgerHeld: 0,
									ledgerReleased: 10,
									ledgerInvalid: false,
									evidencePresent: true,
									effectStatus: "verified",
								},
							],
						}),
					)}\n`,
					"utf8",
				);

				const resB = await readOwnerAudit({
					db,
					reader: {
						personId: ownerA.personId,
						credential: { kind: "session", sessionId: ownerA.sessionId },
					},
					scope: {
						personId: ownerA.personId,
						workspaceId: ownerA.workspaceId,
						goalId: ownerA.goalId,
					},
					range,
					traceSource: { dir: traceDir, sourceId: "minor4-traces" },
					clock: () => clockNow,
				});
				expect(resB.ok).toBe(true);
				if (!resB.ok) throw new Error(resB.reason);

				// Tombstoned replay STILL detected even without usage_traces!
				expect(
					resB.audit.retentionGaps.some((g) => g.kind === "tombstoned_replay"),
				).toBe(true);
				// Both DB delivery_receipt (missing delivery_result) and trace delivery claim rejected!
				expect(resB.audit.summary.deliveries.acceptedActual.verified).toBe(0);
				expect(resB.audit.summary.deliveries.acceptedActual.status).toBe(
					"unknown",
				);
				expect(resB.audit.summary.deliveries.unverifiedClaimsRejected).toBe(2);
			} finally {
				rmSync(traceDir, { recursive: true, force: true });
				await db.close();
			}
		});

		test("billing enrichment runs without usage_traces, non-accepted DB delivery mirrors avoid false discrepancies, and duplicate metadata stays order-independent", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "person-r3-recomp",
					workspaceId: "ws-r3-recomp",
					goalId: "goal-r3-recomp",
					sessionId: "sess-r3-recomp",
					expiresAt,
					sourceId: "src-r3-recomp",
					sourceActive: true,
				});

				// Seed a settled billing_usage + unresolved commitment_effect (evidence IS NULL) + delivery_receipt (providing crossTimestamp)
				await insertBillingAndTrace(db, {
					operationId: "op-r3-no-ut",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 10,
					spent: 4,
					recordedAt: new Date("2026-12-22T10:15:00.000Z"),
					taskId: owner.rootTaskId,
					effectEvidence: null,
				});
				await insertBillingAndTrace(db, {
					operationId: "op-r3-attn-pending",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "externalMicros",
					state: "settled",
					maximum: 10,
					spent: 1,
					recordedAt: new Date("2026-12-22T10:20:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "delivery.send",
					effectEvidence: "ev-attn-1",
				});
				await db`
					INSERT INTO delivery_receipt(operation_id, result, goal, evidence, link, channel, outcome, recorded_at)
					VALUES
						('op-r3-no-ut', NULL, ${owner.goalUuid}::uuid, NULL, ${owner.linkId}::uuid, 'synthetic-chat', 'denied', '2026-12-22T10:15:00.000Z'::timestamptz),
						('op-r3-attn-pending', NULL, ${owner.goalUuid}::uuid, 'ev-attn-1', ${owner.linkId}::uuid, 'synthetic-chat', 'attention_pending', '2026-12-22T10:20:00.000Z'::timestamptz)`;

				// MAJOR 2: drop usage_traces — commitment_effect & agent_task enrichment must STILL run!
				await db`ALTER TABLE protected_replay.records DROP CONSTRAINT records_operation_id_fkey`;
				await db`DROP TABLE usage_traces`;

				// MINOR 2: non-accepted decision_adapter receipts mirroring DB denied (evidence=NULL) & attention_pending (status='pending')
				const deniedMirror = syntheticDecisionReceipt({
					receiptId: "rcpt-r3-denied-mirror",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					operationId: "op-r3-no-ut",
					occurredAt: "2026-12-22T10:15:00.000Z",
					kind: "delivery",
					status: "denied",
					capability: "notify",
					reasonCode: "policy_denied",
					evidenceRef: null,
					deliveryOutcome: "denied",
				});
				const attnMirror = syntheticDecisionReceipt({
					receiptId: "rcpt-r3-attn-mirror",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					operationId: "op-r3-attn-pending",
					occurredAt: "2026-12-22T10:20:00.000Z",
					kind: "delivery",
					status: "pending",
					capability: "notify",
					reasonCode: null,
					evidenceRef: "ev-attn-1",
					deliveryOutcome: "attention_pending",
				});

				const resMirror = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						sourceId: "r3-mirrors",
						receipts: [deniedMirror, attnMirror],
					}),
					clock: () => clockNow,
				});
				expect(resMirror.ok).toBe(true);
				if (!resMirror.ok) throw new Error(resMirror.reason);

				// MAJOR 2 assertions: effect evidence check & agentId attribution STILL worked without usage_traces!
				const charge = resMirror.audit.records.charges.find(
					(c) => c.operationId === "op-r3-no-ut",
				);
				expect(charge).toBeDefined();
				expect(charge?.verification).toBe("pending_proof");
				expect(charge?.agentId).toBe(owner.primaryAgentId);
				expect(
					resMirror.audit.summary.charges.byResource.toolCalls?.spendStatus,
				).toBe("unknown");
				expect(resMirror.audit.summary.charges.status).toBe("partial_unknown");

				// MINOR 2 assertions: valid non-accepted mirrors emit ZERO unbacked_delivery or missing_proof discrepancies!
				expect(
					resMirror.audit.provenance.discrepancies.filter(
						(d) =>
							d.recordId === "rcpt-r3-denied-mirror" ||
							d.recordId === "rcpt-r3-attn-mirror",
					),
				).toHaveLength(0);

				// Contradictory non-accepted claim (claiming 'silent' when DB is 'denied') STILL triggers unbacked_delivery!
				const resMismatch = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						sourceId: "r3-mismatch",
						receipts: [
							{
								...deniedMirror,
								receiptId: "rcpt-r3-contradicts-denied",
								status: "silent",
								deliveryOutcome: null,
							},
						],
					}),
					clock: () => clockNow,
				});
				expect(resMismatch.ok).toBe(true);
				if (!resMismatch.ok) throw new Error(resMismatch.reason);
				expect(
					resMismatch.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "unbacked_delivery" &&
							d.recordId === "rcpt-r3-contradicts-denied",
					),
				).toBe(true);

				// MINOR 3: duplicate decision_adapter receipts with identical core fields but differing metadata
				// must produce byte-identical audit export, digest, auditId, and redaction counts regardless of input order!
				const baseDup = syntheticDecisionReceipt({
					receiptId: "rcpt-r3-dup-meta",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					occurredAt: "2026-12-22T10:30:00.000Z",
					kind: "change",
					status: "accepted",
					capability: "search",
					reasonCode: "selected",
					evidenceRef: "ev-dup-meta",
				});
				const dupWithSecret = {
					...baseDup,
					metadata: { apiKey: "sk-dup-meta-secret-1111111111111111" },
				};
				const dupEmpty = {
					...baseDup,
					metadata: {},
				};

				const order1 = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						sourceId: "r3-dup-meta",
						receipts: [dupWithSecret, dupEmpty],
					}),
					clock: () => clockNow,
				});
				const order2 = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						sourceId: "r3-dup-meta",
						receipts: [dupEmpty, dupWithSecret],
					}),
					clock: () => clockNow,
				});
				expect(order1.ok).toBe(true);
				expect(order2.ok).toBe(true);
				if (!order1.ok || !order2.ok) throw new Error("dup meta audit failed");
				expect(order1.audit.redaction.fieldsRedacted).toBeGreaterThanOrEqual(1);
				expect(order1.audit.redaction).toEqual(order2.audit.redaction);
				expect(order1.audit.digest).toBe(order2.audit.digest);
				expect(order1.audit.auditId).toBe(order2.audit.auditId);
				expect(exportOwnerAuditJson(order1.audit)).toBe(
					exportOwnerAuditJson(order2.audit),
				);
			} finally {
				await db.close();
			}
		});

		test("charge conflicts quarantine without polluting changes, degrade charge status, enforce mid-read clock expiry, and keep ensureAgent [redacted] idempotent", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-22T12:05:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "person-r4-recomp",
					workspaceId: "ws-r4-recomp",
					goalId: "goal-r4-recomp",
					sessionId: "sess-r4-recomp",
					expiresAt,
					sourceId: "src-r4-recomp",
					sourceActive: true,
				});

				// 1. MAJOR: Same-kind `charge` conflict (reportedUnits 100 vs 500)
				const sameKindChargeA = syntheticDecisionReceipt({
					receiptId: "rcpt-r4-charge-conflict",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					operationId: "op-r4-charge-conflict",
					occurredAt: "2026-12-22T10:10:00.000Z",
					kind: "charge",
					status: "accepted",
					resource: "tokens",
					reportedUnits: 100,
					evidenceRef: "ev-chg-1",
				});
				const sameKindChargeB = {
					...sameKindChargeA,
					reportedUnits: 500,
				};

				const resSameKind = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						sourceId: "r4-same-kind-charge",
						receipts: [sameKindChargeA, sameKindChargeB],
					}),
					clock: () => clockNow,
				});
				expect(resSameKind.ok).toBe(true);
				if (!resSameKind.ok) throw new Error(resSameKind.reason);
				expect(resSameKind.audit.records.changes).toHaveLength(0);
				expect(resSameKind.audit.summary.changes.attempted.status).toBe(
					"verified_zero",
				);
				expect(
					resSameKind.audit.records.charges.some(
						(c) =>
							c.operationId ===
								"decision-charge-conflict:rcpt-r4-charge-conflict" &&
							c.verification === "conflicting" &&
							c.classification === "unknown_cost",
					),
				).toBe(true);
				expect(resSameKind.audit.summary.charges.status).toBe("unknown");
				expect(
					resSameKind.audit.summary.charges.byResource.tokens?.spendStatus,
				).toBe("unknown");

				// 2. MAJOR: Cross-kind `charge` + `delivery` conflict AND `hold` conflict (neither pollutes records.changes)
				const crossCharge = syntheticDecisionReceipt({
					receiptId: "rcpt-r4-cross-conflict",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					operationId: "op-r4-cross",
					occurredAt: "2026-12-22T10:15:00.000Z",
					kind: "charge",
					status: "accepted",
					resource: "toolCalls",
					reportedUnits: 3,
					evidenceRef: "ev-cross-1",
				});
				const crossDelivery = {
					...crossCharge,
					kind: "delivery" as const,
					resource: null,
					reportedUnits: null,
					deliveryOutcome: "accepted",
				};
				const holdConflictA = syntheticDecisionReceipt({
					receiptId: "rcpt-r4-hold-conflict",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					occurredAt: "2026-12-22T10:16:00.000Z",
					kind: "hold",
					status: "pending",
					resource: "runtimeMs",
					reportedUnits: 25,
					evidenceRef: "ev-hold-1",
				});
				const holdConflictB = {
					...holdConflictA,
					reportedUnits: 75,
				};

				const resCross = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						sourceId: "r4-cross-kind",
						receipts: [
							crossCharge,
							crossDelivery,
							holdConflictA,
							holdConflictB,
						],
					}),
					clock: () => clockNow,
				});
				expect(resCross.ok).toBe(true);
				if (!resCross.ok) throw new Error(resCross.reason);
				expect(resCross.audit.records.changes).toHaveLength(0);
				expect(resCross.audit.summary.changes.attempted.status).toBe(
					"verified_zero",
				);
				expect(resCross.audit.summary.deliveries.unverifiedClaimsRejected).toBe(
					1,
				);
				expect(resCross.audit.summary.charges.status).toBe("unknown");
				expect(
					resCross.audit.summary.charges.byResource.toolCalls?.spendStatus,
				).toBe("unknown");
				expect(resCross.audit.summary.holds.activeCount.status).toBe("unknown");

				// 3. MAJOR: Single-receipt unbacked_charge and claim_mismatch degrade charges status & byResource spendStatus
				await insertBillingAndTrace(db, {
					operationId: "op-r4-settled-db",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 200,
					spent: 100,
					recordedAt: new Date("2026-12-22T10:20:00.000Z"),
					taskId: owner.rootTaskId,
					effectEvidence: "ev-settled-db",
				});
				const mismatchedCharge = syntheticDecisionReceipt({
					receiptId: "rcpt-r4-charge-mismatch",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					operationId: "op-r4-settled-db",
					occurredAt: "2026-12-22T10:20:00.000Z",
					kind: "charge",
					status: "accepted",
					resource: "tokens",
					reportedUnits: 999,
					evidenceRef: "ev-settled-db",
				});
				const unbackedCharge = syntheticDecisionReceipt({
					receiptId: "rcpt-r4-charge-unbacked",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					operationId: "op-r4-missing-db",
					occurredAt: "2026-12-22T10:21:00.000Z",
					kind: "charge",
					status: "accepted",
					resource: "externalMicros",
					reportedUnits: 50,
					evidenceRef: "ev-missing-db",
				});

				const resChargeDisc = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						sourceId: "r4-charge-disc",
						receipts: [mismatchedCharge, unbackedCharge],
					}),
					clock: () => clockNow,
				});
				expect(resChargeDisc.ok).toBe(true);
				if (!resChargeDisc.ok) throw new Error(resChargeDisc.reason);
				expect(resChargeDisc.audit.summary.charges.status).toBe(
					"partial_unknown",
				);
				expect(
					resChargeDisc.audit.summary.charges.byResource.tokens?.spendStatus,
				).toBe("partial_unknown");
				expect(
					resChargeDisc.audit.summary.charges.byResource.externalMicros
						?.spendStatus,
				).toBe("unknown");

				// 4. MINOR 4: ensureAgent must NOT double-sanitize `[redacted]` agentId from records
				const nulAgentQuiet = syntheticDecisionReceipt({
					receiptId: "rcpt-r4-nul-agent",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: "agent\u0000malformed",
					occurredAt: "2026-12-22T10:25:00.000Z",
					kind: "quiet_check",
					status: "silent",
					reasonCode: "no_change",
					evidenceRef: "ev-nul-agent",
				});
				const resNulAgent = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						sourceId: "r4-nul-agent",
						receipts: [nulAgentQuiet],
					}),
					clock: () => clockNow,
				});
				expect(resNulAgent.ok).toBe(true);
				if (!resNulAgent.ok) throw new Error(resNulAgent.reason);
				const qRec = resNulAgent.audit.records.quietChecks.find(
					(q) => q.id === "decision-quiet:rcpt-r4-nul-agent",
				);
				expect(qRec?.agentId).toBe("[redacted]");
				const redactedAgent = resNulAgent.audit.records.agents.find(
					(a) => a.agentId === "[redacted]",
				);
				expect(redactedAgent).toBeDefined();
				expect(redactedAgent?.quietChecksCount).toBe(1);
				expect(
					resNulAgent.audit.records.agents.some((a) =>
						a.agentId.startsWith("redacted:"),
					),
				).toBe(false);
				expect(resNulAgent.audit.redaction.fieldsRedacted).toBe(1);

				// 5. MINOR 3: injected clock advancing past session expiry during decisionAdapter.read is caught in Step 4
				let currentClock = clockNow;
				const resExpiredMidRead = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: {
						sourceId: "r4-advancing-clock",
						async read() {
							currentClock = new Date("2026-12-22T12:10:00.000Z");
							return {
								sourceId: "r4-advancing-clock",
								status: "available",
								coverage: [],
								receipts: [],
							};
						},
					},
					clock: () => currentClock,
				});
				expect(resExpiredMidRead.ok).toBe(false);
				if (resExpiredMidRead.ok)
					throw new Error("expected mid-read expiry denial");
				expect(resExpiredMidRead.status).toBe("denied");
			} finally {
				await db.close();
			}
		});

		test("hostile coverage timestamps never leak, trace/adapter charge & hold & delivery & quiet & change conflicts degrade summaries", async () => {
			const db = await createFreshDb();
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-r5-trace-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "person-r5-recomp",
					workspaceId: "ws-r5-recomp",
					goalId: "goal-r5-recomp",
					sessionId: "sess-r5-recomp",
					expiresAt,
					sourceId: "src-r5-recomp",
					sourceActive: true,
				});

				// 1. BLOCKER: hostile coveredStart/coveredEnd (secret + local path) & non-UTC valid offset
				const hostileSecret = "Bearer sk_live_HOSTILE_COVERAGE_SECRET_999999";
				const hostilePath = "/Users/victim/private-audit-key.pem";
				const resHostileCov = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: {
						sourceId: "r5-hostile-cov",
						async read() {
							return {
								sourceId: "r5-hostile-cov",
								status: "partial",
								coverage: [
									{
										sourceId: "r5-hostile-cov",
										coveredStart: hostileSecret,
										coveredEnd: hostilePath,
										complete: false,
										deleted: false,
										missingIntervals: [],
										retentionReason: "incomplete_hostile",
									},
									{
										sourceId: "r5-offset-cov",
										coveredStart: "2026-12-22T04:00:00-05:00",
										coveredEnd: "2026-12-22T07:00:00-05:00",
										complete: false,
										deleted: false,
										missingIntervals: [],
										retentionReason: "incomplete_offset",
									},
								],
								receipts: [],
							};
						},
					},
					clock: () => clockNow,
				});
				expect(resHostileCov.ok).toBe(true);
				if (!resHostileCov.ok) throw new Error(resHostileCov.reason);
				const exportedHostile = exportOwnerAuditJson(resHostileCov.audit);
				expect(exportedHostile).not.toContain("HOSTILE_COVERAGE_SECRET");
				expect(exportedHostile).not.toContain("/Users/victim");
				const hostileGap = resHostileCov.audit.retentionGaps.find(
					(g) => g.reason === "incomplete_hostile",
				);
				expect(hostileGap?.start).toBe(range.start);
				expect(hostileGap?.end).toBe(range.end);
				const offsetGap = resHostileCov.audit.retentionGaps.find(
					(g) => g.reason === "incomplete_offset",
				);
				expect(offsetGap?.start).toBe("2026-12-22T09:00:00.000Z");
				expect(offsetGap?.end).toBe("2026-12-22T12:00:00.000Z");
				expect(
					resHostileCov.audit.redaction.fieldsRedacted,
				).toBeGreaterThanOrEqual(2);

				// 2. MAJOR 1 & MINOR 2: Local NDJSON trace unbacked_charge, reportedActual mismatch, scope mismatch,
				// conflicting trace non-delivery attempted op, AND quiet event contradicting pending worker_discovery
				await insertBillingAndTrace(db, {
					operationId: "op-r5-trace-bill",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 200,
					spent: 100,
					recordedAt: new Date("2026-12-22T10:05:00.000Z"),
					taskId: owner.rootTaskId,
					effectEvidence: "ev-r5-tb",
				});
				const [sub] = await db`
					INSERT INTO personal_commitment(person_id, workspace_id, goal_id, source, grant_revision, booking, original_booking, task, revision, reason, kind, resource, cursor, expires_at)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'src-r5-recomp', '1', 'r5-book-1', '{}'::jsonb, NULL, NULL, 'watch', 'discovery', 'cal:r5', 1, ${expiresAt})
					RETURNING id::text AS id`;
				const [batch] = await db`
					INSERT INTO personal_batch(subscription, due_at, claimed)
					VALUES (${sub.id}::uuid, '2026-12-22T10:08:00.000Z'::timestamptz, true)
					RETURNING id::text AS id`;
				await insertBillingAndTrace(db, {
					operationId: "op-r5-pending-disc",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "started",
					maximum: 20,
					recordedAt: new Date("2026-12-22T10:08:00.000Z"),
				});
				await db`
					INSERT INTO worker_discovery(batch, agent_id, checked_at, revision, version, operation, state)
					VALUES (${batch.id}::uuid, ${owner.primaryAgentId}, '2026-12-22T10:08:00.000Z'::timestamptz, 'rev-r5-p', 1, 'op-r5-pending-disc', 'pending')`;

				const quietEventBase = syntheticWorkerTraceEvent({
					timestamp: "2026-12-22T10:08:00.000Z",
					turnId: "turn-r5-false-quiet",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					sourceId: "src-r5-recomp",
					outcome: "quiet",
				});
				const traceEvents = [
					// Trace reporting wrong actual spend (999 vs DB 100) + unbacked attempted op
					syntheticWorkerTraceEvent({
						timestamp: "2026-12-22T10:05:00.000Z",
						turnId: "turn-r5-charge-mismatch",
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
						agentId: owner.primaryAgentId,
						sourceId: "src-r5-recomp",
						outcome: "complete",
						operations: [
							{
								operationId: "op-r5-trace-bill",
								parentOperationId: null,
								kind: "tool",
								attempted: true,
								guardPassed: "yes",
								reportedActual: 999,
								ledgerResource: "tokens",
								ledgerState: "settled",
								ledgerMaximum: 200,
								ledgerSpent: 100,
								ledgerHeld: 0,
								ledgerReleased: 0,
								ledgerInvalid: false,
								evidencePresent: true,
								effectStatus: "verified",
							},
							{
								operationId: "op-r5-trace-unbacked",
								parentOperationId: null,
								kind: "tool",
								attempted: true,
								guardPassed: "yes",
								reportedActual: 42,
								ledgerResource: "tokens",
								ledgerState: "settled",
								ledgerMaximum: 50,
								ledgerSpent: 42,
								ledgerHeld: 0,
								ledgerReleased: 0,
								ledgerInvalid: false,
								evidencePresent: true,
								effectStatus: "verified",
							},
						],
					}),
					// Quiet trace contradicting reopened pending worker_discovery
					{
						...quietEventBase,
						lineage: {
							...quietEventBase.lineage,
							operationIds: ["op-r5-pending-disc"],
						},
					},
				];
				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					`${traceEvents.map((e) => JSON.stringify(e)).join("\n")}\n`,
					"utf8",
				);

				const resTrace = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: {
						sourceId: "r5-trace-log",
						dir: traceDir,
					},
					clock: () => clockNow,
				});
				expect(resTrace.ok).toBe(true);
				if (!resTrace.ok) throw new Error(resTrace.reason);
				expect(resTrace.audit.summary.charges.status).toBe("partial_unknown");
				expect(
					resTrace.audit.summary.charges.byResource.tokens?.spendStatus,
				).toBe("partial_unknown");
				expect(
					resTrace.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "unbacked_charge" &&
							d.recordId === "op-r5-trace-unbacked",
					),
				).toBe(true);
				expect(
					resTrace.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "claim_mismatch" &&
							d.recordId === "turn-r5-false-quiet",
					),
				).toBe(true);
				expect(
					resTrace.audit.records.quietChecks.some(
						(q) =>
							q.id === "trace-quiet-mismatch:turn-r5-false-quiet" &&
							q.disposition === "unknown" &&
							q.verification === "mismatched",
					),
				).toBe(true);
				expect(resTrace.audit.summary.quietChecks.verifiedSilence.status).toBe(
					"unknown",
				);

				// 3. MAJOR 2 (strict charge state & resource/scope), MAJOR 3 (non-accepted delivery conflict),
				// MAJOR 4 (non-conflicting hold receipts), and MAJOR 5 (conflicted change degrades accepted)
				await insertBillingAndTrace(db, {
					operationId: "op-r5-cancelled",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "cancelled",
					maximum: 5,
					spent: null,
					recordedAt: new Date("2026-12-22T10:10:00.000Z"),
					taskId: owner.rootTaskId,
					effectEvidence: "ev-r5-canc",
				});
				await insertBillingAndTrace(db, {
					operationId: "op-r5-reserved-hold",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "runtimeMs",
					state: "reserved",
					maximum: 50,
					spent: null,
					recordedAt: new Date("2026-12-22T10:12:00.000Z"),
					taskId: owner.rootTaskId,
					effectEvidence: "ev-r5-hold",
				});
				await db`
					INSERT INTO delivery_receipt(operation_id, result, goal, evidence, link, channel, outcome, recorded_at)
					VALUES ('op-r5-cancelled', NULL, ${owner.goalUuid}::uuid, NULL, ${owner.linkId}::uuid, 'synthetic-chat', 'denied', '2026-12-22T10:10:00.000Z'::timestamptz)`;

				const resAdapter = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						sourceId: "r5-adapter",
						receipts: [
							// MAJOR 2a: accepted charge against cancelled DB row
							syntheticDecisionReceipt({
								receiptId: "rcpt-r5-acc-vs-cancelled",
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
								agentId: owner.primaryAgentId,
								operationId: "op-r5-cancelled",
								occurredAt: "2026-12-22T10:10:00.000Z",
								kind: "charge",
								status: "accepted",
								resource: "toolCalls",
								reportedUnits: 5,
								evidenceRef: "ev-r5-canc",
							}),
							// MAJOR 2b: accepted charge against reserved DB row
							syntheticDecisionReceipt({
								receiptId: "rcpt-r5-acc-vs-reserved",
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
								agentId: owner.primaryAgentId,
								operationId: "op-r5-reserved-hold",
								occurredAt: "2026-12-22T10:12:00.000Z",
								kind: "charge",
								status: "accepted",
								resource: "runtimeMs",
								reportedUnits: 50,
								evidenceRef: "ev-r5-hold",
							}),
							// MAJOR 2c: wrong resource on settled DB row
							syntheticDecisionReceipt({
								receiptId: "rcpt-r5-wrong-resource",
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
								agentId: owner.primaryAgentId,
								operationId: "op-r5-trace-bill",
								occurredAt: "2026-12-22T10:05:00.000Z",
								kind: "charge",
								status: "accepted",
								resource: "externalMicros",
								reportedUnits: 100,
								evidenceRef: "ev-r5-tb",
							}),
							// MAJOR 3: non-accepted delivery conflict (silent vs DB denied)
							syntheticDecisionReceipt({
								receiptId: "rcpt-r5-nonacc-del-conflict",
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
								agentId: owner.primaryAgentId,
								operationId: "op-r5-cancelled",
								occurredAt: "2026-12-22T10:10:00.000Z",
								kind: "delivery",
								status: "silent",
								evidenceRef: null,
								deliveryOutcome: null,
							}),
							// MAJOR 4a: unbacked non-conflicting hold receipt
							syntheticDecisionReceipt({
								receiptId: "rcpt-r5-unbacked-hold",
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
								agentId: owner.primaryAgentId,
								operationId: "op-r5-nonexistent-hold",
								occurredAt: "2026-12-22T10:13:00.000Z",
								kind: "hold",
								status: "pending",
								resource: "runtimeMs",
								reportedUnits: 10,
								evidenceRef: "ev-r5-h-missing",
							}),
							// MAJOR 4b: valid matching hold receipt (should emit 0 discrepancies)
							syntheticDecisionReceipt({
								receiptId: "rcpt-r5-valid-hold",
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
								agentId: owner.primaryAgentId,
								operationId: "op-r5-reserved-hold",
								occurredAt: "2026-12-22T10:12:00.000Z",
								kind: "hold",
								status: "pending",
								resource: "runtimeMs",
								reportedUnits: 50,
								evidenceRef: "ev-r5-hold",
							}),
							// MAJOR 5: conflicting change receipts -> must degrade summary.changes.accepted!
							syntheticDecisionReceipt({
								receiptId: "rcpt-r5-change-conflict",
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
								agentId: owner.primaryAgentId,
								occurredAt: "2026-12-22T10:14:00.000Z",
								kind: "change",
								status: "accepted",
								evidenceRef: "ev-r5-chg-a",
							}),
							syntheticDecisionReceipt({
								receiptId: "rcpt-r5-change-conflict",
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
								agentId: owner.primaryAgentId,
								occurredAt: "2026-12-22T10:14:00.000Z",
								kind: "change",
								status: "attempted",
								evidenceRef: "ev-r5-chg-b",
							}),
						],
					}),
					clock: () => clockNow,
				});
				expect(resAdapter.ok).toBe(true);
				if (!resAdapter.ok) throw new Error(resAdapter.reason);

				// MAJOR 2 assertions
				expect(
					resAdapter.audit.provenance.discrepancies.some(
						(d) => d.recordId === "rcpt-r5-acc-vs-cancelled",
					),
				).toBe(true);
				expect(
					resAdapter.audit.provenance.discrepancies.some(
						(d) => d.recordId === "rcpt-r5-acc-vs-reserved",
					),
				).toBe(true);
				expect(
					resAdapter.audit.provenance.discrepancies.some(
						(d) => d.recordId === "rcpt-r5-wrong-resource",
					),
				).toBe(true);
				expect(
					resAdapter.audit.summary.charges.byResource.toolCalls?.spendStatus,
				).toBe("unknown");
				expect(
					resAdapter.audit.summary.charges.byResource.runtimeMs?.spendStatus,
				).toBe("unknown");
				expect(
					resAdapter.audit.summary.charges.byResource.externalMicros
						?.spendStatus,
				).toBe("unknown");
				expect(resAdapter.audit.summary.charges.status).toBe("partial_unknown");

				// MAJOR 3 assertions
				expect(
					resAdapter.audit.summary.deliveries.unverifiedClaimsRejected,
				).toBe(1);
				expect(
					resAdapter.audit.records.deliveries.some(
						(d) =>
							d.id ===
								"decision-delivery-conflict:rcpt-r5-nonacc-del-conflict" &&
							d.verification === "conflicting",
					),
				).toBe(true);

				// MAJOR 4 assertions
				expect(
					resAdapter.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "claim_mismatch" &&
							d.recordId === "rcpt-r5-unbacked-hold",
					),
				).toBe(true);
				expect(
					resAdapter.audit.provenance.discrepancies.some(
						(d) => d.recordId === "rcpt-r5-valid-hold",
					),
				).toBe(false);
				expect(resAdapter.audit.summary.holds.activeCount.status).toBe(
					"partial_unknown",
				);

				// MAJOR 5 assertions
				expect(resAdapter.audit.summary.changes.attempted.status).toBe(
					"unknown",
				);
				expect(resAdapter.audit.summary.changes.accepted.status).toBe(
					"unknown",
				);
			} finally {
				rmSync(traceDir, { recursive: true, force: true });
				await db.close();
			}
		});

		test("decision quiet_check guards accepted/silent against pending discovery, malformed intervals fail closed, and conflicting delivery traces degrade charges", async () => {
			const db = await createFreshDb();
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-r6-trace-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "person-r6-recomp",
					workspaceId: "ws-r6-recomp",
					goalId: "goal-r6-recomp",
					sessionId: "sess-r6-recomp",
					expiresAt,
					sourceId: "src-r6-recomp",
					sourceActive: true,
				});

				// Seed a pending worker_discovery + a settled delivery billing row
				const [sub] = await db`
					INSERT INTO personal_commitment(person_id, workspace_id, goal_id, source, grant_revision, booking, original_booking, task, revision, reason, kind, resource, cursor, expires_at)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'src-r6-recomp', '1', 'r6-book-1', '{}'::jsonb, NULL, NULL, 'watch', 'discovery', 'cal:r6', 1, ${expiresAt})
					RETURNING id::text AS id`;
				const [batch] = await db`
					INSERT INTO personal_batch(subscription, due_at, claimed)
					VALUES (${sub.id}::uuid, '2026-12-22T10:10:00.000Z'::timestamptz, true)
					RETURNING id::text AS id`;
				await insertBillingAndTrace(db, {
					operationId: "op-r6-pending-disc",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "started",
					maximum: 20,
					recordedAt: new Date("2026-12-22T10:10:00.000Z"),
				});
				await db`
					INSERT INTO worker_discovery(batch, agent_id, checked_at, revision, version, operation, state)
					VALUES (${batch.id}::uuid, ${owner.primaryAgentId}, '2026-12-22T10:10:00.000Z'::timestamptz, 'rev-r6-p', 1, 'op-r6-pending-disc', 'pending')`;
				await insertBillingAndTrace(db, {
					operationId: "op-r6-del-conflict",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "externalMicros",
					state: "settled",
					maximum: 30,
					spent: 15,
					recordedAt: new Date("2026-12-22T10:15:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "delivery.send",
					effectEvidence: "ev-r6-dc",
				});

				// 1. MAJOR 1: decision_adapter quiet_check with status "accepted" AND "silent" against pending discovery
				// PLUS MAJOR 2: valid in-range coveredStart paired with unparseable coveredEnd + inverted missingIntervals
				const resQuietAndCov = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: {
						sourceId: "r6-quiet-cov",
						async read() {
							return {
								sourceId: "r6-quiet-cov",
								status: "available",
								coverage: [
									{
										sourceId: "r6-partial-invalid-end",
										coveredStart: "2026-12-22T09:30:00.000Z",
										coveredEnd: "Bearer sk_live_BAD_END_BOUND_12345",
										complete: true,
										deleted: false,
										missingIntervals: [
											{
												start: "2026-12-22T11:00:00.000Z",
												end: "2026-12-22T10:00:00.000Z",
												reason: "inverted_adapter_window",
											},
										],
										retentionReason: "partial_invalid_end",
									},
								],
								receipts: [
									syntheticDecisionReceipt({
										receiptId: "rcpt-r6-quiet-accepted",
										personId: owner.personId,
										workspaceId: owner.workspaceId,
										goalId: owner.goalId,
										agentId: owner.primaryAgentId,
										operationId: "op-r6-pending-disc",
										occurredAt: "2026-12-22T10:10:00.000Z",
										kind: "quiet_check",
										status: "accepted",
										evidenceRef: "ev-r6-qa",
									}),
									syntheticDecisionReceipt({
										receiptId: "rcpt-r6-quiet-silent",
										personId: owner.personId,
										workspaceId: owner.workspaceId,
										goalId: owner.goalId,
										agentId: owner.primaryAgentId,
										batchId: batch.id,
										occurredAt: "2026-12-22T10:10:00.000Z",
										kind: "quiet_check",
										status: "silent",
										evidenceRef: "ev-r6-qs",
									}),
								],
							};
						},
					},
					clock: () => clockNow,
				});
				expect(resQuietAndCov.ok).toBe(true);
				if (!resQuietAndCov.ok) throw new Error(resQuietAndCov.reason);
				expect(
					resQuietAndCov.audit.summary.quietChecks.verifiedSilence.verified,
				).toBe(0);
				expect(
					resQuietAndCov.audit.summary.quietChecks.verifiedSilence.status,
				).toBe("unknown");
				expect(
					resQuietAndCov.audit.records.quietChecks.some(
						(q) =>
							q.id === "decision-quiet-mismatch:rcpt-r6-quiet-accepted" &&
							q.disposition === "unknown" &&
							q.verification === "mismatched",
					),
				).toBe(true);
				expect(
					resQuietAndCov.audit.records.quietChecks.some(
						(q) =>
							q.id === "decision-quiet-mismatch:rcpt-r6-quiet-silent" &&
							q.disposition === "unknown" &&
							q.verification === "mismatched",
					),
				).toBe(true);
				// MAJOR 2 assertions on decision_adapter partial invalid bound + inverted missingIntervals
				expect(resQuietAndCov.audit.summary.completeness).toBe(
					"incomplete_with_gaps",
				);
				expect(
					resQuietAndCov.audit.retentionGaps.some(
						(g) => g.kind === "incomplete_history",
					),
				).toBe(true);
				expect(
					resQuietAndCov.audit.retentionGaps.some(
						(g) => g.reason === "inverted_adapter_window",
					),
				).toBe(true);
				expect(exportOwnerAuditJson(resQuietAndCov.audit)).not.toContain(
					"BAD_END_BOUND_12345",
				);

				// 2. MAJOR 2 (local trace invalid coverage bounds), MINOR 1 (conflicting delivery turn degrades charges),
				// and MINOR 3 (local trace quiet check checks operationIds[1], not just [0])
				const conflictTurnA = syntheticWorkerTraceEvent({
					timestamp: "2026-12-22T10:15:00.000Z",
					turnId: "turn-r6-del-conflict",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					sourceId: "src-r6-recomp",
					outcome: "notified",
					operations: [
						{
							operationId: "op-r6-del-conflict",
							parentOperationId: null,
							kind: "delivery",
							attempted: true,
							guardPassed: "yes",
							reportedActual: 15,
							ledgerResource: "externalMicros",
							ledgerState: "settled",
							ledgerMaximum: 30,
							ledgerSpent: 15,
							ledgerHeld: 0,
							ledgerReleased: 0,
							ledgerInvalid: false,
							evidencePresent: true,
							effectStatus: "verified",
						},
					],
				});
				const conflictTurnB = {
					...conflictTurnA,
					decision: {
						...conflictTurnA.decision,
						outcome: "quiet" as const,
					},
				};
				const multiOpQuietBase = syntheticWorkerTraceEvent({
					timestamp: "2026-12-22T10:11:00.000Z",
					turnId: "turn-r6-multiop-quiet",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					sourceId: "src-r6-recomp",
					outcome: "quiet",
				});
				const multiOpQuiet = {
					...multiOpQuietBase,
					lineage: {
						...multiOpQuietBase.lineage,
						operationIds: ["op-benign-first", "op-r6-pending-disc"],
					},
				};
				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					`${[conflictTurnA, conflictTurnB, multiOpQuiet].map((e) => JSON.stringify(e)).join("\n")}\n`,
					"utf8",
				);

				const resTrace = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: {
						sourceId: "r6-trace-bad-cov",
						dir: traceDir,
						coveredStart: "not-a-date",
						missingIntervals: [
							{
								start: "2026-12-22T11:30:00.000Z",
								end: "2026-12-22T10:30:00.000Z",
								reason: "inverted_local_trace_window",
							},
						],
					},
					clock: () => clockNow,
				});
				expect(resTrace.ok).toBe(true);
				if (!resTrace.ok) throw new Error(resTrace.reason);

				// MAJOR 2 on local trace invalid bounds/missingIntervals
				expect(resTrace.audit.summary.completeness).toBe(
					"incomplete_with_gaps",
				);
				expect(
					resTrace.audit.retentionGaps.some(
						(g) => g.reason === "inverted_local_trace_window",
					),
				).toBe(true);

				// MINOR 1: conflicting delivery turn degraded BOTH deliveries and charges!
				expect(resTrace.audit.summary.deliveries.unverifiedClaimsRejected).toBe(
					1,
				);
				expect(
					resTrace.audit.summary.charges.byResource.externalMicros?.spendStatus,
				).toBe("partial_unknown");
				expect(resTrace.audit.summary.charges.status).toBe("partial_unknown");

				// MINOR 3: quiet trace with pending discovery at operationIds[1] was caught and degraded!
				expect(
					resTrace.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "claim_mismatch" &&
							d.recordId === "turn-r6-multiop-quiet",
					),
				).toBe(true);
				expect(
					resTrace.audit.records.quietChecks.some(
						(q) =>
							q.id === "trace-quiet-mismatch:turn-r6-multiop-quiet" &&
							q.operationId === "op-r6-pending-disc" &&
							q.verification === "mismatched",
					),
				).toBe(true);
			} finally {
				rmSync(traceDir, { recursive: true, force: true });
				await db.close();
			}
		});

		test("quiet_check checks both batchId and operationId, charge/hold reject out-of-range DB rows, corrupt traces degrade billing/delivery, and gap/agent/resource invariants hold", async () => {
			const db = await createFreshDb();
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-r7-trace-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "person-r7-recomp",
					workspaceId: "ws-r7-recomp",
					goalId: "goal-r7-recomp",
					sessionId: "sess-r7-recomp",
					expiresAt,
					sourceId: "src-r7-recomp",
					sourceActive: true,
				});

				// Seed:
				// - pending worker_discovery on batchPend / op-r7-pending-disc
				// - pre-range settled billing row (07:00Z) op-r7-pre-range-bill
				// - post-range billing hold (14:00Z) op-r7-post-range-hold
				// - post-range unresolved effect (14:00Z) op-r7-post-range-unres
				// - in-range verified settled billing row (10:15Z) op-r7-in-range-bill
				const [sub] = await db`
					INSERT INTO personal_commitment(person_id, workspace_id, goal_id, source, grant_revision, booking, original_booking, task, revision, reason, kind, resource, cursor, expires_at)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'src-r7-recomp', '1', 'r7-book-1', '{}'::jsonb, NULL, NULL, 'watch', 'discovery', 'cal:r7', 1, ${expiresAt})
					RETURNING id::text AS id`;
				const [batchPend] = await db`
					INSERT INTO personal_batch(subscription, due_at, claimed)
					VALUES (${sub.id}::uuid, '2026-12-22T10:10:00.000Z'::timestamptz, true)
					RETURNING id::text AS id`;
				await insertBillingAndTrace(db, {
					operationId: "op-r7-pending-disc",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "started",
					maximum: 20,
					recordedAt: new Date("2026-12-22T10:10:00.000Z"),
				});
				await db`
					INSERT INTO worker_discovery(batch, agent_id, checked_at, revision, version, operation, state)
					VALUES (${batchPend.id}::uuid, ${owner.primaryAgentId}, '2026-12-22T10:10:00.000Z'::timestamptz, 'rev-r7-p', 1, 'op-r7-pending-disc', 'pending')`;

				await insertBillingAndTrace(db, {
					operationId: "op-r7-pre-range-bill",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 10,
					spent: 5,
					recordedAt: new Date("2026-12-22T07:00:00.000Z"),
					taskId: owner.rootTaskId,
					effectEvidence: "ev-r7-pre",
				});
				await insertBillingAndTrace(db, {
					operationId: "op-r7-post-range-hold",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "runtimeMs",
					state: "reserved",
					maximum: 50,
					spent: null,
					recordedAt: new Date("2026-12-22T14:00:00.000Z"),
					taskId: owner.rootTaskId,
					effectEvidence: "ev-r7-post-hold",
				});
				await insertBillingAndTrace(db, {
					operationId: "op-r7-post-range-unres",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "externalMicros",
					state: "settled",
					maximum: 10,
					spent: 3,
					recordedAt: new Date("2026-12-22T14:00:00.000Z"),
					taskId: owner.rootTaskId,
					effectEvidence: null,
				});
				await insertBillingAndTrace(db, {
					operationId: "op-r7-in-range-bill",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 100,
					spent: 40,
					recordedAt: new Date("2026-12-22T10:15:00.000Z"),
					taskId: owner.rootTaskId,
					effectEvidence: "ev-r7-in",
				});

				// 1. MAJOR 1 (both batchId + operationId checked), MAJOR 2 (out-of-range charge & post-range holds rejected),
				// MINOR 1 (inverted adapter coverage bounds never emit start > end), MINOR 2 (unrostered agent -> unknown topology & decision_adapter provenance),
				// and MINOR 4 (unattributed charge discrepancy degrades per-resource spendStatus)
				const resAdapter = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: {
						sourceId: "r7-adapter",
						async read() {
							return {
								sourceId: "r7-adapter",
								status: "partial",
								coverage: [
									{
										sourceId: "r7-inverted-cov",
										coveredStart: "2026-12-22T11:30:00.000Z",
										coveredEnd: "2026-12-22T09:30:00.000Z",
										complete: false,
										deleted: false,
										missingIntervals: [],
										retentionReason: "inverted_adapter_cov",
									},
								],
								receipts: [
									// MAJOR 1: non-null unrelated batchId paired with pending operationId
									syntheticDecisionReceipt({
										receiptId: "rcpt-r7-quiet-both",
										personId: owner.personId,
										workspaceId: owner.workspaceId,
										goalId: owner.goalId,
										agentId: owner.primaryAgentId,
										batchId: "batch-unrelated-nonnull",
										operationId: "op-r7-pending-disc",
										occurredAt: "2026-12-22T10:10:00.000Z",
										kind: "quiet_check",
										status: "accepted",
										evidenceRef: "ev-r7-qb",
									}),
									// MAJOR 2a: in-range charge receipt referencing pre-range DB billing row
									syntheticDecisionReceipt({
										receiptId: "rcpt-r7-charge-prerange",
										personId: owner.personId,
										workspaceId: owner.workspaceId,
										goalId: owner.goalId,
										agentId: owner.primaryAgentId,
										operationId: "op-r7-pre-range-bill",
										occurredAt: "2026-12-22T10:20:00.000Z",
										kind: "charge",
										status: "accepted",
										resource: "toolCalls",
										reportedUnits: 5,
										evidenceRef: "ev-r7-pre",
									}),
									// MAJOR 2b: in-range hold receipt referencing post-range DB billing hold
									syntheticDecisionReceipt({
										receiptId: "rcpt-r7-hold-postrange",
										personId: owner.personId,
										workspaceId: owner.workspaceId,
										goalId: owner.goalId,
										agentId: owner.primaryAgentId,
										operationId: "op-r7-post-range-hold",
										occurredAt: "2026-12-22T10:21:00.000Z",
										kind: "hold",
										status: "pending",
										resource: "runtimeMs",
										reportedUnits: 50,
										evidenceRef: "ev-r7-post-hold",
									}),
									// MAJOR 2c: in-range hold receipt referencing post-range unresolved effect
									syntheticDecisionReceipt({
										receiptId: "rcpt-r7-unres-postrange",
										personId: owner.personId,
										workspaceId: owner.workspaceId,
										goalId: owner.goalId,
										agentId: owner.primaryAgentId,
										operationId: "op-r7-post-range-unres",
										occurredAt: "2026-12-22T10:22:00.000Z",
										kind: "hold",
										status: "pending",
										evidenceRef: "ev-r7-post-unres",
									}),
									// MINOR 2: external-only unrostered agent surfaced from decision_adapter
									syntheticDecisionReceipt({
										receiptId: "rcpt-r7-ext-agent",
										personId: owner.personId,
										workspaceId: owner.workspaceId,
										goalId: owner.goalId,
										agentId: "agent-external-only-r7",
										occurredAt: "2026-12-22T10:25:00.000Z",
										kind: "quiet_check",
										status: "silent",
										evidenceRef: "ev-r7-ext",
									}),
								],
							};
						},
					},
					clock: () => clockNow,
				});
				expect(resAdapter.ok).toBe(true);
				if (!resAdapter.ok) throw new Error(resAdapter.reason);

				// MAJOR 1 assertion
				expect(
					resAdapter.audit.records.quietChecks.some(
						(q) =>
							q.id === "decision-quiet-mismatch:rcpt-r7-quiet-both" &&
							q.verification === "mismatched",
					),
				).toBe(true);

				// MAJOR 2 assertions
				expect(
					resAdapter.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "claim_mismatch" &&
							d.recordId === "rcpt-r7-charge-prerange",
					),
				).toBe(true);
				expect(
					resAdapter.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "claim_mismatch" &&
							d.recordId === "rcpt-r7-hold-postrange",
					),
				).toBe(true);
				expect(
					resAdapter.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "claim_mismatch" &&
							d.recordId === "rcpt-r7-unres-postrange",
					),
				).toBe(true);
				expect(
					resAdapter.audit.summary.charges.byResource.toolCalls?.spendStatus,
				).toBe("unknown");
				expect(resAdapter.audit.summary.holds.activeCount.status).toBe(
					"partial_unknown",
				);

				// MINOR 1 assertion: ZERO inverted retention gaps
				for (const gap of resAdapter.audit.retentionGaps) {
					if (gap.start !== null && gap.end !== null) {
						expect(Date.parse(gap.start)).toBeLessThanOrEqual(
							Date.parse(gap.end),
						);
					}
				}

				// MINOR 2 assertions: unrostered external agent -> topology "unknown" and decision_adapter provenance
				expect(resAdapter.audit.summary.topology).toBe("unknown");
				const extAgent = resAdapter.audit.records.agents.find(
					(a) => a.agentId === "agent-external-only-r7",
				);
				expect(extAgent).toBeDefined();
				expect(extAgent?.role).toBe("unknown");
				expect(extAgent?.provenance.sourceKind).toBe("decision_adapter");

				// 2. MINOR 4: unattributed charge discrepancy (resource: null) degrades verified per-resource spendStatus
				const resUnattributed = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					decisionAdapter: createFixtureDecisionAdapter({
						sourceId: "r7-unattr-charge",
						receipts: [
							syntheticDecisionReceipt({
								receiptId: "rcpt-r7-null-res-charge",
								personId: owner.personId,
								workspaceId: owner.workspaceId,
								goalId: owner.goalId,
								agentId: owner.primaryAgentId,
								operationId: "op-r7-missing-no-resource",
								occurredAt: "2026-12-22T10:30:00.000Z",
								kind: "charge",
								status: "accepted",
								resource: null,
								reportedUnits: 12,
								evidenceRef: "ev-r7-nr",
							}),
						],
					}),
					clock: () => clockNow,
				});
				expect(resUnattributed.ok).toBe(true);
				if (!resUnattributed.ok) throw new Error(resUnattributed.reason);
				expect(resUnattributed.audit.summary.charges.status).toBe(
					"partial_unknown",
				);
				expect(
					resUnattributed.audit.summary.charges.byResource.tokens?.spendStatus,
				).toBe("partial_unknown");

				// 3. MAJOR 3 (corruptLines > 0 degrades billing, holds, delivery) + MAJOR 2 (trace out-of-range billing)
				// + MINOR 3 (omitted/undefined reportedActual does NOT emit spurious claim_mismatch)
				const traceWithUndefinedReportedBase = syntheticWorkerTraceEvent({
					timestamp: "2026-12-22T10:15:00.000Z",
					turnId: "turn-r7-undef-reported",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					sourceId: "src-r7-recomp",
					outcome: "complete",
					operations: [
						{
							operationId: "op-r7-in-range-bill",
							parentOperationId: null,
							kind: "tool",
							attempted: true,
							guardPassed: "yes",
							reportedActual: null,
							ledgerResource: "tokens",
							ledgerState: "settled",
							ledgerMaximum: 100,
							ledgerSpent: 40,
							ledgerHeld: 0,
							ledgerReleased: 0,
							ledgerInvalid: false,
							evidencePresent: true,
							effectStatus: "verified",
						},
					],
				});
				const traceWithUndefinedReportedJson = JSON.stringify(
					traceWithUndefinedReportedBase,
					(key, val) => (key === "reportedActual" ? undefined : val),
				);
				const traceReferencingPreRange = syntheticWorkerTraceEvent({
					timestamp: "2026-12-22T10:20:00.000Z",
					turnId: "turn-r7-trace-prerange",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					agentId: owner.primaryAgentId,
					sourceId: "src-r7-recomp",
					outcome: "complete",
					operations: [
						{
							operationId: "op-r7-pre-range-bill",
							parentOperationId: null,
							kind: "tool",
							attempted: true,
							guardPassed: "yes",
							reportedActual: 5,
							ledgerResource: "toolCalls",
							ledgerState: "settled",
							ledgerMaximum: 10,
							ledgerSpent: 5,
							ledgerHeld: 0,
							ledgerReleased: 0,
							ledgerInvalid: false,
							evidencePresent: true,
							effectStatus: "verified",
						},
					],
				});
				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					`${traceWithUndefinedReportedJson}\n${JSON.stringify(traceReferencingPreRange)}\n{corrupt-json-line\n`,
					"utf8",
				);

				const resCorruptTrace = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: {
						sourceId: "r7-corrupt-trace",
						dir: traceDir,
					},
					clock: () => clockNow,
				});
				expect(resCorruptTrace.ok).toBe(true);
				if (!resCorruptTrace.ok) throw new Error(resCorruptTrace.reason);

				// MINOR 3: omitted/undefined reportedActual emitted ZERO mismatch for op-r7-in-range-bill
				expect(
					resCorruptTrace.audit.provenance.discrepancies.some(
						(d) => d.recordId === "op-r7-in-range-bill",
					),
				).toBe(false);

				// MAJOR 2: trace referencing pre-range DB row emitted claim_mismatch
				expect(
					resCorruptTrace.audit.provenance.discrepancies.some(
						(d) =>
							d.kind === "claim_mismatch" &&
							d.recordId === "op-r7-pre-range-bill",
					),
				).toBe(true);

				// MAJOR 3: corruptLines > 0 degraded billing, holds, AND deliveries away from verified_zero/verified_nonzero!
				expect(resCorruptTrace.audit.summary.charges.status).toBe(
					"partial_unknown",
				);
				expect(
					resCorruptTrace.audit.summary.charges.byResource.tokens?.spendStatus,
				).toBe("partial_unknown");
				expect(resCorruptTrace.audit.summary.holds.activeCount.status).toBe(
					"partial_unknown",
				);
				expect(resCorruptTrace.audit.summary.deliveries.attempted.status).toBe(
					"unknown",
				);
				expect(
					resCorruptTrace.audit.summary.deliveries.acceptedActual.status,
				).toBe("unknown");
			} finally {
				rmSync(traceDir, { recursive: true, force: true });
				await db.close();
			}
		});
	},
);
