import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import {
	canonicalJson,
	computeIntervalGaps,
	exportOwnerAuditJson,
	normalizeTimeRange,
	OWNER_AUDIT_SCHEMA,
	type OwnerAuditExport,
	RedactionTracker,
	readLocalTraceSnapshot,
	readOwnerAudit,
	sha256Hex,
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

describe("PA-12/18 owner audit pure and local-fs controls", () => {
	test("validates and normalizes half-open time ranges", () => {
		const valid = normalizeTimeRange({
			start: "2026-12-22T09:00:00.000Z",
			end: "2026-12-22T12:00:00.000Z",
		});
		expect(valid).toEqual({
			start: "2026-12-22T09:00:00.000Z",
			end: "2026-12-22T12:00:00.000Z",
			startMs: Date.parse("2026-12-22T09:00:00.000Z"),
			endMs: Date.parse("2026-12-22T12:00:00.000Z"),
			boundary: "half_open",
		});
		expect(
			normalizeTimeRange({
				start: "2026-12-22T12:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			}),
		).toBeNull();
		expect(
			normalizeTimeRange({
				start: "2026-12-22T13:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			}),
		).toBeNull();
		expect(
			normalizeTimeRange({
				start: "not-a-date",
				end: "2026-12-22T12:00:00.000Z",
			}),
		).toBeNull();
	});

	test("redacts hostile secrets, credentials, URLs, paths, emails and tracker labels", () => {
		const tracker = new RedactionTracker();
		const hostileValues = [
			"Bearer synthetic-token-1234567890",
			`sk-${"a".repeat(24)}`,
			"postgres://synthuser:synthpass@localhost:5432/db",
			"https://example.invalid/private?token=abc",
			"/tmp/private-dir/secret.txt",
			"owner@example.invalid",
			["JI", "RA-9999"].join(""),
		];
		for (const value of hostileValues) {
			const cleanId = tracker.sanitizeId(value);
			expect(cleanId).not.toContain(value);
			expect(cleanId?.startsWith("redacted:")).toBe(true);
			expect(tracker.sanitizeReason(value)).toBe("redacted");
		}
		tracker.scrubMetadata({
			rawPrompt: "private text",
			apiKey: "sk-synthetic-api-key-999999999999",
		});
		const report = tracker.report();
		expect(report.rawContentExcluded).toBe(true);
		expect(report.fieldsRedacted).toBeGreaterThanOrEqual(
			hostileValues.length * 2 + 2,
		);
		expect(report.categories).toContain("bearer_token");
		expect(report.categories).toContain("api_key");
		expect(report.categories).toContain("credential_url");
		expect(report.categories).toContain("private_path");
		expect(report.categories).toContain("email");
		expect(report.categories).toContain("tracker_id");
	});

	test("computes interval coverage gaps accurately", () => {
		const range = normalizeTimeRange({
			start: "2026-12-22T09:00:00.000Z",
			end: "2026-12-22T12:00:00.000Z",
		});
		if (!range) throw new Error("Expected valid range");
		const gaps = computeIntervalGaps(
			range,
			"2026-12-22T09:30:00.000Z",
			"2026-12-22T11:30:00.000Z",
			[
				{
					start: "2026-12-22T10:00:00.000Z",
					end: "2026-12-22T10:15:00.000Z",
					reason: "collector_restart",
				},
				{
					start: "2026-12-22T13:00:00.000Z",
					end: "2026-12-22T14:00:00.000Z",
					reason: "out_of_range",
				},
			],
			"retention_truncation",
		);
		expect(gaps).toEqual([
			{
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T09:30:00.000Z",
				reason: "retention_truncation",
			},
			{
				start: "2026-12-22T11:30:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
				reason: "retention_truncation",
			},
			{
				start: "2026-12-22T10:00:00.000Z",
				end: "2026-12-22T10:15:00.000Z",
				reason: "collector_restart",
			},
		]);

		// Malformed or inverted coverage bounds and missingIntervals fail closed with normalized full-range gaps
		expect(
			computeIntervalGaps(
				range,
				"not-a-timestamp",
				"2026-12-22T12:00:00.000Z",
				undefined,
				"invalid_start",
			),
		).toEqual([
			{
				start: range.start,
				end: range.end,
				reason: "invalid_start",
			},
		]);
		expect(
			computeIntervalGaps(
				range,
				"2026-12-22T11:30:00.000Z",
				"2026-12-22T09:30:00.000Z",
				undefined,
				"inverted_bounds",
			),
		).toEqual([
			{
				start: range.start,
				end: range.end,
				reason: "inverted_bounds",
			},
		]);
		expect(
			computeIntervalGaps(
				range,
				"2026-12-22T09:00:00.000Z",
				"2026-12-22T12:00:00.000Z",
				[
					{
						start: "2026-12-22T11:00:00.000Z",
						end: "2026-12-22T10:00:00.000Z",
						reason: "inverted_missing_window",
					},
					{
						start: "bad-start",
						end: "bad-end",
						reason: "malformed_missing_window",
					},
				],
				"fallback_gap",
			),
		).toEqual([
			{
				start: range.start,
				end: range.end,
				reason: "inverted_missing_window",
			},
			{
				start: range.start,
				end: range.end,
				reason: "malformed_missing_window",
			},
		]);

		// sanitizeSourceName falls back to defaultName when sanitizeId returns "[redacted]"
		const tracker = new RedactionTracker();
		expect(tracker.sanitizeSourceName("src\u0000bad", "fallback_src")).toBe(
			"fallback_src",
		);
		expect(tracker.sanitizeSourceName("src\uD800bad", "fallback_src")).toBe(
			"fallback_src",
		);
		expect(tracker.sanitizeSourceName(42, "fallback_src")).toBe("fallback_src");
	});

	test("reads local trace directory read-only, isolates cross-owner, counts corrupt lines, detects deleted dir", () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-owner-audit-trace-"));
		const range = normalizeTimeRange({
			start: "2026-12-22T09:00:00.000Z",
			end: "2026-12-22T12:00:00.000Z",
		});
		if (!range) throw new Error("Expected valid range");
		try {
			const ownTrace = syntheticWorkerTraceEvent({
				turnId: "turn-own-1",
				personId: "owner-a",
				workspaceId: "ws-1",
				goalId: "goal-1",
				timestamp: "2026-12-22T10:00:00.000Z",
			});
			const otherOwnerTrace = syntheticWorkerTraceEvent({
				turnId: "turn-other-1",
				personId: "owner-b",
				workspaceId: "ws-1",
				goalId: "goal-1",
				timestamp: "2026-12-22T10:05:00.000Z",
			});
			const filePath = join(dir, "2026-12-22.jsonl");
			const payload = [
				JSON.stringify(ownTrace),
				JSON.stringify(otherOwnerTrace),
				"{not valid json",
			].join(String.fromCharCode(10));
			writeFileSync(filePath, payload, "utf8");

			const beforeFiles = readdirSync(dir);
			const beforeContent = readFileSync(filePath, "utf8");

			const snap = readLocalTraceSnapshot(
				{ dir, sourceId: "local-test-traces" },
				{ personId: "owner-a", workspaceId: "ws-1", goalId: "goal-1" },
				range,
			);
			expect(snap.deleted).toBe(false);
			expect(snap.events).toHaveLength(1);
			expect(snap.events[0]?.lineage.turnId).toBe("turn-own-1");
			expect(snap.crossOwnerCount).toBe(1);
			expect(snap.corruptLines).toBe(1);

			expect(readdirSync(dir)).toEqual(beforeFiles);
			expect(readFileSync(filePath, "utf8")).toBe(beforeContent);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}

		const deletedSnap = readLocalTraceSnapshot(
			{ dir, sourceId: "local-test-traces" },
			{ personId: "owner-a", workspaceId: "ws-1", goalId: "goal-1" },
			range,
		);
		expect(deletedSnap.deleted).toBe(true);
		expect(deletedSnap.missingIntervals).toHaveLength(1);
	});

	test("produces deterministic canonical JSON and SHA-256 digests", () => {
		const left = canonicalJson({ b: 2, a: 1, nested: { y: true, x: false } });
		const right = canonicalJson({ a: 1, nested: { x: false, y: true }, b: 2 });
		expect(left).toBe(right);
		expect(sha256Hex(left)).toBe(sha256Hex(right));
	});

	test("fails closed on malformed nested trace lines, unparseable timestamps, and unreadable files", () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-owner-audit-malformed-"));
		const range = normalizeTimeRange({
			start: "2026-12-22T09:00:00.000Z",
			end: "2026-12-22T12:00:00.000Z",
		});
		if (!range) throw new Error("Expected valid range");
		const unreadableFile = join(dir, "2026-12-22-locked.jsonl");
		try {
			const malformedLines = [
				// Missing nested decision & effects objects
				JSON.stringify({
					schema: "mirla.worker.wide_event.v1",
					timestamp: "2026-12-22T10:00:00.000Z",
					operation: "turn-broken-1",
					lineage: { turnId: "turn-broken-1", operationIds: [] },
				}),
				// Unparseable timestamp
				JSON.stringify({
					...syntheticWorkerTraceEvent({
						turnId: "turn-bad-ts",
						personId: "owner-a",
						workspaceId: "ws-1",
						goalId: "goal-1",
					}),
					timestamp: "not-a-valid-timestamp",
				}),
				// Malformed operation entry inside effects.operations
				JSON.stringify({
					...syntheticWorkerTraceEvent({
						turnId: "turn-bad-op",
						personId: "owner-a",
						workspaceId: "ws-1",
						goalId: "goal-1",
					}),
					effects: {
						ledgerReadStatus: "verified",
						operations: [{ operationId: 123 }],
					},
				}),
			].join(String.fromCharCode(10));
			writeFileSync(join(dir, "2026-12-22.jsonl"), malformedLines, "utf8");
			writeFileSync(unreadableFile, "{}\n", "utf8");
			chmodSync(unreadableFile, 0o000);

			const snap = readLocalTraceSnapshot(
				{ dir, sourceId: "malformed-traces" },
				{ personId: "owner-a", workspaceId: "ws-1", goalId: "goal-1" },
				range,
			);
			expect(snap.deleted).toBe(false);
			expect(snap.events).toHaveLength(0);
			expect(snap.corruptLines).toBe(3);
			if (process.getuid?.() !== 0) {
				expect(snap.unreadableFiles).toBe(1);
				expect(
					snap.missingIntervals.some(
						(gap) => gap.reason === "unreadable_local_trace_file",
					),
				).toBe(true);
			}
		} finally {
			try {
				chmodSync(unreadableFile, 0o600);
			} catch {}
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

const socket = process.env.MIRLA_TEST_SOCKET;

describe.skipIf(!socket)(
	"PA-12/18 owner audit solo, team, and unknown-vs-zero controls (disposable PostgreSQL)",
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
			const dbName = `owner_audit_${crypto.randomUUID().replaceAll("-", "")}`;
			await admin`CREATE DATABASE ${admin(dbName)}`.simple();
			createdDatabases.push(dbName);
			const db = new SQL({ ...baseConnection, database: dbName });
			await applyLocalAuditMigrations(db);
			return db;
		}

		async function snapshotTableCounts(
			db: SQL,
		): Promise<Record<string, number>> {
			const tables = [
				"billing_receipts",
				"usage_traces",
				"protected_replay.audit",
				"workspace_revision",
				"workspace_publication",
				"delivery_receipt",
				"delivery_result",
				"delivery_discovery_receipt",
				"worker_discovery",
				"worker_owner_decision",
				"worker_owner_resolution",
				"agent_event",
				"memory_record",
			];
			const counts: Record<string, number> = {};
			for (const table of tables) {
				const [row] = await db.unsafe(
					`SELECT count(*)::int AS c FROM ${table}`,
				);
				counts[table] = Number(row.c);
			}
			return counts;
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

		test("solo green control: full summary, export, recomputation, link and paused access, zero mutation", async () => {
			const db = await createFreshDb();
			const traceDir = mkdtempSync(join(tmpdir(), "mirla-audit-solo-"));
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "solo-owner",
					workspaceId: "ws-solo",
					goalId: "goal-solo",
					sessionId: "sess-solo-1",
					expiresAt,
				});

				await insertBillingAndTrace(db, {
					operationId: "op-solo-tokens",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 500,
					spent: 320,
					recordedAt: new Date("2026-12-22T09:30:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "model.complete",
				});
				await insertBillingAndTrace(db, {
					operationId: "op-solo-micros",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "providerMicros",
					state: "settled",
					maximum: 2000,
					spent: 1250,
					recordedAt: new Date("2026-12-22T09:35:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "model.complete",
				});
				await insertBillingAndTrace(db, {
					operationId: "op-solo-cancelled",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "cancelled",
					maximum: 5,
					recordedAt: new Date("2026-12-22T09:40:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "tool.cancelled",
				});

				const [proj] = await db`
					INSERT INTO workspace_project(person_id, workspace_id, goal_id, name, agent_id)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'itinerary', ${owner.primaryAgentId}::uuid)
					RETURNING project_id::text AS "projectId"`;
				await db`
					INSERT INTO workspace_revision(project_id, file_id, path, content, provenance, execution_id, staged_at)
					VALUES (
						${proj.projectId}::uuid,
						${crypto.randomUUID()}::uuid,
						'draft.md',
						${Buffer.from("PRIVATE_RAW_FILE_DRAFT_CONTENT_DO_NOT_LEAK")},
						'{}'::jsonb,
						${owner.executionId}::uuid,
						'2026-12-22T09:45:00.000Z'::timestamptz
					)`;
				const [pubRev] = await db`
					INSERT INTO workspace_revision(project_id, file_id, path, content, provenance, execution_id, staged_at)
					VALUES (
						${proj.projectId}::uuid,
						${crypto.randomUUID()}::uuid,
						'plan.md',
						${Buffer.from("PRIVATE_RAW_FILE_PUBLISHED_CONTENT_DO_NOT_LEAK")},
						'{}'::jsonb,
						${owner.executionId}::uuid,
						'2026-12-22T09:50:00.000Z'::timestamptz
					)
					RETURNING revision_id::text AS "revisionId"`;
				await db`
					INSERT INTO workspace_publication(revision_id, checks, published_at)
					VALUES (${pubRev.revisionId}::uuid, ARRAY['lint'], '2026-12-22T09:51:00.000Z'::timestamptz)`;

				const [delRes] = await db`
					INSERT INTO delivery_result(goal, goal_revision, fence, grant_revision, policy, evidence, artifact, judgment, saved_at)
					VALUES (
						${owner.goalUuid}::uuid,
						1,
						${crypto.randomUUID()}::uuid,
						'1',
						${crypto.randomUUID()}::uuid,
						'ev-del-accepted',
						'PRIVATE_DELIVERY_ARTIFACT_BODY_DO_NOT_LEAK',
						'{"summary":"PRIVATE_JUDGMENT_DO_NOT_LEAK"}'::jsonb,
						'2026-12-22T10:00:00.000Z'::timestamptz
					)
					RETURNING id::text AS id`;

				for (const op of [
					"op-del-accepted",
					"op-del-denied",
					"op-del-silent",
					"op-del-pending",
				]) {
					await insertBillingAndTrace(db, {
						operationId: op,
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
						resource: "externalMicros",
						state: "settled",
						maximum: 100,
						spent: op === "op-del-accepted" ? 40 : 0,
						recordedAt: new Date("2026-12-22T10:00:00.000Z"),
						taskId: owner.rootTaskId,
						capability: "delivery.send",
					});
				}

				await db`
					INSERT INTO delivery_receipt(operation_id, result, goal, evidence, link, channel, outcome, recorded_at)
					VALUES
						('op-del-accepted', ${delRes.id}::uuid, ${owner.goalUuid}::uuid, 'ev-del-accepted', ${owner.linkId}::uuid, 'synthetic-chat', 'accepted', '2026-12-22T10:00:00.000Z'::timestamptz),
						('op-del-denied', NULL, ${owner.goalUuid}::uuid, 'ev-del-denied', NULL, NULL, 'denied', '2026-12-22T10:05:00.000Z'::timestamptz),
						('op-del-silent', NULL, ${owner.goalUuid}::uuid, 'ev-del-silent', NULL, NULL, 'silent', '2026-12-22T10:10:00.000Z'::timestamptz),
						('op-del-pending', NULL, ${owner.goalUuid}::uuid, 'ev-del-pending', NULL, NULL, 'attention_pending', '2026-12-22T10:15:00.000Z'::timestamptz)`;

				await db`
					INSERT INTO protected_replay.audit(accessed_at, actor_id, operation_id, action, purpose, allowed)
					VALUES ('2026-12-22T10:20:00.000Z'::timestamptz, 'auditor-x', 'op-solo-tokens', 'replay', 'evaluation', false)`;

				const [sub] = await db`
					INSERT INTO personal_commitment(person_id, workspace_id, goal_id, source, grant_revision, booking, original_booking, task, revision, reason, kind, resource, cursor, expires_at)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'src-calendar', '1', 'book-1', '{}'::jsonb, NULL, NULL, 'watch', 'discovery', 'cal:main', 1, ${expiresAt})
					RETURNING id::text AS id`;
				const [batchQuiet] = await db`
					INSERT INTO personal_batch(subscription, due_at, claimed)
					VALUES (${sub.id}::uuid, '2026-12-22T10:25:00.000Z'::timestamptz, true)
					RETURNING id::text AS id`;
				const [batchWait] = await db`
					INSERT INTO personal_batch(subscription, due_at, claimed)
					VALUES (${sub.id}::uuid, '2026-12-22T10:30:00.000Z'::timestamptz, true)
					RETURNING id::text AS id`;

				await insertBillingAndTrace(db, {
					operationId: "op-disc-quiet",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 100,
					spent: 20,
					recordedAt: new Date("2026-12-22T10:25:00.000Z"),
				});
				await insertBillingAndTrace(db, {
					operationId: "op-disc-wait",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 100,
					spent: 30,
					recordedAt: new Date("2026-12-22T10:30:00.000Z"),
				});

				await db`
					INSERT INTO worker_discovery(batch, agent_id, checked_at, revision, version, operation, state, note)
					VALUES
						(${batchQuiet.id}::uuid, ${owner.primaryAgentId}, '2026-12-22T10:25:00.000Z'::timestamptz, 'rev-q1', 1, 'op-disc-quiet', 'done', NULL),
						(${batchWait.id}::uuid, ${owner.primaryAgentId}, '2026-12-22T10:30:00.000Z'::timestamptz, 'rev-w1', 2, 'op-disc-wait', 'done', 'PRIVATE_DISCOVERY_NOTE_DO_NOT_LEAK')`;
				await db`
					INSERT INTO worker_owner_decision(batch, owner_id, revision, question, choices)
					VALUES (${batchWait.id}::uuid, ${owner.personId}, 'rev-w1', 'PRIVATE_OWNER_QUESTION_DO_NOT_LEAK?', '["yes","no"]'::jsonb)`;

				writeFileSync(
					join(traceDir, "2026-12-22.jsonl"),
					`${JSON.stringify(
						syntheticWorkerTraceEvent({
							turnId: "turn-solo-quiet",
							personId: owner.personId,
							workspaceId: owner.workspaceId,
							goalId: owner.goalId,
							agentId: owner.primaryAgentId,
							timestamp: "2026-12-22T10:25:00.000Z",
							outcome: "quiet",
							operations: [
								{
									operationId: "op-disc-quiet",
									parentOperationId: null,
									kind: "model",
									attempted: true,
									guardPassed: "yes",
									reportedActual: 20,
									ledgerResource: "tokens",
									ledgerState: "settled",
									ledgerMaximum: 100,
									ledgerSpent: 20,
									ledgerHeld: 0,
									ledgerReleased: 80,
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

				const receipts = [
					syntheticDecisionReceipt({
						receiptId: "rcpt-solo-del-1",
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
						agentId: owner.primaryAgentId,
						operationId: "op-del-accepted",
						occurredAt: "2026-12-22T10:00:00.000Z",
						kind: "delivery",
						status: "accepted",
						evidenceRef: "ev-del-accepted",
					}),
					syntheticDecisionReceipt({
						receiptId: "rcpt-solo-quiet-1",
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
						agentId: owner.primaryAgentId,
						batchId: batchQuiet.id,
						operationId: "op-disc-quiet",
						occurredAt: "2026-12-22T10:25:00.000Z",
						kind: "quiet_check",
						status: "silent",
						evidenceRef: "rev-q1",
					}),
				];
				const adapter = createFixtureDecisionAdapter({ receipts });

				const countsBefore = await snapshotTableCounts(db);
				const filesBefore = readdirSync(traceDir);

				const options = {
					db,
					reader: {
						personId: owner.personId,
						credential: {
							kind: "session" as const,
							sessionId: owner.sessionId,
						},
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: { dir: traceDir, sourceId: "solo-traces" },
					decisionAdapter: adapter,
					clock: () => clockNow,
				};
				for (const change of [
					{ agentId: "other-agent" },
					{ evidenceRef: "ev-different" },
					{ deliveryOutcome: "denied" },
					{ status: "denied" as const },
					{ operationId: "op_solo_connector_read_01" },
				]) {
					const changed = await readOwnerAudit({
						...options,
						decisionAdapter: createFixtureDecisionAdapter({
							receipts: [{ ...receipts[0], ...change }, receipts[1]],
						}),
					});
					if (!changed.ok) throw new Error(changed.reason);
					expect(changed.audit.summary.completeness).not.toBe("complete");
				}
				const result = await readOwnerAudit(options);

				expect(result.ok).toBe(true);
				if (!result.ok) throw new Error(result.reason);
				const { audit } = result;

				expect(audit.schema).toBe(OWNER_AUDIT_SCHEMA);
				expect(audit.summary.topology).toBe("solo");
				expect(audit.summary.readOnlyVerified).toBe(true);
				expect(audit.summary.noInferenceOrDelivery).toBe(true);
				expect(audit.summary.completeness).toBe("complete");
				expect(audit.summary.retentionGapsCount).toBe(0);
				expect(audit.summary.agents).toEqual({
					total: 1,
					primaryCount: 1,
					teammateCount: 0,
				});

				expect(audit.summary.charges.byResource.tokens?.settledUnits).toBe(370);
				expect(audit.summary.charges.byResource.tokens?.spendStatus).toBe(
					"verified_nonzero",
				);
				expect(
					audit.summary.charges.byResource.providerMicros?.settledUnits,
				).toBe(1250);
				expect(audit.summary.charges.byResource.toolCalls?.attemptedCount).toBe(
					1,
				);
				expect(audit.summary.charges.byResource.toolCalls?.cancelledCount).toBe(
					1,
				);
				expect(
					audit.summary.charges.byResource.toolCalls?.acceptedSettledCount,
				).toBe(0);
				expect(audit.summary.charges.byResource.toolCalls?.spendStatus).toBe(
					"verified_zero",
				);
				expect(
					audit.summary.charges.byResource.externalMicros?.settledUnits,
				).toBe(40);

				expect(audit.summary.changes.attempted.verified).toBe(3);
				expect(audit.summary.changes.accepted.verified).toBe(1);

				expect(audit.summary.deliveries.attempted.verified).toBe(4);
				expect(audit.summary.deliveries.acceptedActual.verified).toBe(1);
				expect(audit.summary.deliveries.blockedOrDenied).toBe(1);
				expect(audit.summary.deliveries.pending).toBe(1);
				expect(audit.summary.deliveries.explicitSilence).toBe(1);
				expect(audit.summary.deliveries.unverifiedClaimsRejected).toBe(0);

				expect(audit.summary.quietChecks.verifiedSilence.verified).toBe(2);
				expect(audit.summary.waitingActions.pending.verified).toBe(2);
				expect(audit.summary.waitingActions.silenceDistinctFromPending).toBe(
					true,
				);
				expect(audit.summary.deniedActions.verified).toBe(2);

				const jsonText = exportOwnerAuditJson(audit);
				for (const secret of [
					"PRIVATE_SYNTHETIC_MANDATE_DO_NOT_LEAK",
					"PRIVATE_TASK_ASSIGNMENT_DO_NOT_LEAK",
					"PRIVATE_RAW_FILE_DRAFT_CONTENT_DO_NOT_LEAK",
					"PRIVATE_RAW_FILE_PUBLISHED_CONTENT_DO_NOT_LEAK",
					"PRIVATE_DELIVERY_ARTIFACT_BODY_DO_NOT_LEAK",
					"PRIVATE_JUDGMENT_DO_NOT_LEAK",
					"PRIVATE_DISCOVERY_NOTE_DO_NOT_LEAK",
					"PRIVATE_OWNER_QUESTION_DO_NOT_LEAK",
				]) {
					expect(jsonText).not.toContain(secret);
				}

				const verified = await verifyOwnerAuditExport(audit, {
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					traceSource: { dir: traceDir, sourceId: "solo-traces" },
					decisionAdapter: adapter,
					clock: () => clockNow,
				});
				expect(verified.ok).toBe(true);
				if (verified.ok) {
					expect(verified.status).toBe("verified");
					expect(verified.recomputedDigest).toBe(audit.digest);
				}

				const tampered: OwnerAuditExport = {
					...audit,
					summary: {
						...audit.summary,
						deliveries: {
							...audit.summary.deliveries,
							acceptedActual: {
								verified: 99,
								unknown: 0,
								status: "verified_nonzero",
							},
						},
					},
				};
				const tamperedCheck = await verifyOwnerAuditExport(tampered, {
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					traceSource: { dir: traceDir, sourceId: "solo-traces" },
					decisionAdapter: adapter,
					clock: () => clockNow,
				});
				expect(tamperedCheck.ok).toBe(false);
				if (!tamperedCheck.ok) {
					expect(tamperedCheck.status).toBe("mismatch");
					expect(
						tamperedCheck.differences.some((d) => d.field === "summary"),
					).toBe(true);
				}

				await db`UPDATE identity_person SET paused = true WHERE person_id = ${owner.personId}`;
				const viaLink = await readOwnerAudit({
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "link", linkId: owner.linkId },
					},
					scope: {
						personId: owner.personId,
						workspaceId: owner.workspaceId,
						goalId: owner.goalId,
					},
					range,
					traceSource: { dir: traceDir, sourceId: "solo-traces" },
					decisionAdapter: adapter,
					clock: () => clockNow,
				});
				expect(viaLink.ok).toBe(true);
				if (viaLink.ok) {
					expect(viaLink.audit.owner.credentialKind).toBe("link");
				}

				expect(await snapshotTableCounts(db)).toEqual(countsBefore);
				expect(readdirSync(traceDir)).toEqual(filesBefore);

				// Prove PostgreSQL READ ONLY transaction rejects any mutation attempted during audit read
				await expect(
					readOwnerAudit({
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
						async authorizeReader(tx) {
							await tx`UPDATE identity_person SET paused = false WHERE person_id = ${owner.personId}`;
							return true;
						},
					}),
				).rejects.toThrow(/read-only/i);
			} finally {
				rmSync(traceDir, { recursive: true, force: true });
				await db.close();
			}
		});

		test("team real local store: persistent teammates, delegations, holds, and discovery delivery", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "team-owner",
					workspaceId: "ws-team",
					goalId: "goal-team",
					sessionId: "sess-team-1",
					expiresAt,
				});

				const [researcher] = await db`
					INSERT INTO agent_identity(person_id, name, responsibility, initiative, state)
					VALUES (${owner.personId}, 'Researcher', 'Evidence gathering', true, 'active')
					RETURNING agent_id::text AS "agentId"`;
				const [scheduler] = await db`
					INSERT INTO agent_identity(person_id, name, responsibility, initiative, state)
					VALUES (${owner.personId}, 'Scheduler', 'Logistics coordination', true, 'active')
					RETURNING agent_id::text AS "agentId"`;

				const [branchA] = await db`
					INSERT INTO commitment_task(goal, parent, revision, assignment, share, state, reason)
					VALUES (${owner.goalUuid}::uuid, ${owner.rootTaskId}::uuid, 1, '{"step":"research"}'::jsonb, 300, 'waiting', 'awaiting_peer')
					RETURNING id::text AS id`;
				const [branchB] = await db`
					INSERT INTO commitment_task(goal, parent, revision, assignment, share, state, reason)
					VALUES (${owner.goalUuid}::uuid, ${owner.rootTaskId}::uuid, 1, '{"step":"schedule"}'::jsonb, 200, 'complete', 'declined')
					RETURNING id::text AS id`;
				await db`
					INSERT INTO agent_task(task, agent_id, root_id)
					VALUES
						(${branchA.id}::uuid, ${researcher.agentId}::uuid, ${owner.primaryAgentId}::uuid),
						(${branchB.id}::uuid, ${scheduler.agentId}::uuid, ${owner.primaryAgentId}::uuid)`;

				const [delReqA] = await db`
					INSERT INTO agent_event(owner_id, sender, recipient, branch, revision, correlation, cause, kind, request_id, request, expires_at)
					VALUES (${owner.personId}, ${owner.primaryAgentId}::uuid, ${researcher.agentId}::uuid, ${branchA.id}::uuid, 1, ${owner.rootTaskId}::uuid, NULL, 'delegation.requested', 'req-a', '{"note":"PRIVATE_DELEGATION"}'::jsonb, ${expiresAt})
					RETURNING id::text AS id`;
				await db`
					INSERT INTO agent_event(owner_id, sender, recipient, branch, revision, correlation, cause, kind, request_id, request, expires_at)
					VALUES (${owner.personId}, ${researcher.agentId}::uuid, ${owner.primaryAgentId}::uuid, ${branchA.id}::uuid, 1, ${owner.rootTaskId}::uuid, ${delReqA.id}::uuid, 'approval.requested', 'req-app-a', '{"note":"PRIVATE_APPROVAL"}'::jsonb, ${expiresAt})`;

				const [delReqB] = await db`
					INSERT INTO agent_event(owner_id, sender, recipient, branch, revision, correlation, cause, kind, request_id, request, expires_at)
					VALUES (${owner.personId}, ${owner.primaryAgentId}::uuid, ${scheduler.agentId}::uuid, ${branchB.id}::uuid, 1, ${owner.rootTaskId}::uuid, NULL, 'delegation.requested', 'req-b', '{}'::jsonb, ${expiresAt})
					RETURNING id::text AS id`;
				await db`
					INSERT INTO agent_event(owner_id, sender, recipient, branch, revision, correlation, cause, kind, request_id, request, expires_at, finalized)
					VALUES (${owner.personId}, ${scheduler.agentId}::uuid, ${owner.primaryAgentId}::uuid, ${branchB.id}::uuid, 1, ${owner.rootTaskId}::uuid, ${delReqB.id}::uuid, 'work.declined', 'req-dec-b', '{}'::jsonb, ${expiresAt}, true)`;

				await insertBillingAndTrace(db, {
					operationId: "op-team-research",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 400,
					spent: 250,
					recordedAt: new Date("2026-12-22T10:00:00.000Z"),
					taskId: branchA.id,
					capability: "research.query",
				});
				await insertBillingAndTrace(db, {
					operationId: "op-team-hold",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "runtimeMs",
					state: "reserved",
					maximum: 5000,
					recordedAt: new Date("2026-12-22T10:10:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "sandbox.run",
				});

				const [sub] = await db`
					INSERT INTO personal_commitment(person_id, workspace_id, goal_id, source, grant_revision, booking, original_booking, task, revision, reason, kind, resource, cursor, expires_at)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'src-calendar', '1', 'team-book-1', '{}'::jsonb, NULL, NULL, 'watch', 'discovery', 'cal:team', 1, ${expiresAt})
					RETURNING id::text AS id`;
				const [batch] = await db`
					INSERT INTO personal_batch(subscription, due_at, claimed)
					VALUES (${sub.id}::uuid, '2026-12-22T10:20:00.000Z'::timestamptz, true)
					RETURNING id::text AS id`;
				await insertBillingAndTrace(db, {
					operationId: "op-team-disc-del",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "externalMicros",
					state: "settled",
					maximum: 50,
					spent: 25,
					recordedAt: new Date("2026-12-22T10:20:00.000Z"),
				});
				await db`
					INSERT INTO worker_discovery(batch, agent_id, checked_at, revision, version, operation, state, note)
					VALUES (${batch.id}::uuid, ${researcher.agentId}, '2026-12-22T10:20:00.000Z'::timestamptz, 'rev-t1', 1, 'op-team-disc-del', 'done', 'PRIVATE_TEAM_NOTE')`;
				await db`
					INSERT INTO worker_owner_decision(batch, owner_id, revision, question, choices)
					VALUES (${batch.id}::uuid, ${owner.personId}, 'rev-t1', 'PRIVATE_TEAM_Q', '["approve","skip"]'::jsonb)`;
				await db`
					INSERT INTO worker_owner_resolution(batch, revision, choice, resolved_at)
					VALUES (${batch.id}::uuid, 'rev-t1', 'approve', '2026-12-22T10:21:00.000Z'::timestamptz)`;
				await db`
					INSERT INTO delivery_discovery_receipt(batch, subscription, operation_id, revision, version, policy, suggestion_person, agent_id, link, channel, recorded_at, notice)
					VALUES (${batch.id}::uuid, ${sub.id}::uuid, 'op-team-disc-del', 'rev-t1', 1, ${crypto.randomUUID()}::uuid, ${owner.personId}, ${researcher.agentId}::uuid, ${owner.linkId}::uuid, 'synthetic-chat', '2026-12-22T10:22:00.000Z'::timestamptz, 'PRIVATE_DISCOVERY_NOTICE_DO_NOT_LEAK')`;

				const result = await readOwnerAudit({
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

				expect(result.ok).toBe(true);
				if (!result.ok) throw new Error(result.reason);
				const { audit } = result;

				expect(audit.summary.topology).toBe("team");
				expect(audit.summary.agents).toEqual({
					total: 3,
					primaryCount: 1,
					teammateCount: 2,
				});
				expect(audit.summary.deliveries.acceptedActual.verified).toBe(1);
				expect(audit.summary.holds.heldUnitsByResource.runtimeMs).toBe(5000);
				expect(audit.summary.deniedActions.verified).toBe(1);

				const primaryEntry = audit.records.agents.find(
					(a) => a.role === "primary",
				);
				const researcherEntry = audit.records.agents.find(
					(a) => a.name === "Researcher",
				);
				const schedulerEntry = audit.records.agents.find(
					(a) => a.name === "Scheduler",
				);

				expect(primaryEntry?.delegationsSent).toBe(2);
				expect(primaryEntry?.heldUnitsByResource.runtimeMs).toBe(5000);
				expect(researcherEntry?.delegationsReceived).toBe(1);
				expect(researcherEntry?.settledChargesByResource.tokens).toBe(250);
				expect(researcherEntry?.acceptedDeliveriesCount).toBe(1);
				expect(schedulerEntry?.deniedActionsCount).toBe(1);

				const exportedJson = exportOwnerAuditJson(audit);
				expect(exportedJson).not.toContain(
					"PRIVATE_DISCOVERY_NOTICE_DO_NOT_LEAK",
				);
				expect(exportedJson).not.toContain("PRIVATE_DELEGATION");

				const verified = await verifyOwnerAuditExport(audit, {
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					clock: () => clockNow,
				});
				expect(verified.ok).toBe(true);
				if (verified.ok) expect(verified.status).toBe("verified");
			} finally {
				await db.close();
			}
		});

		test("separates unknown vs zero and keeps missing proof pending", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "zero-owner",
					workspaceId: "ws-zero",
					goalId: "goal-zero",
					sessionId: "sess-zero-1",
					expiresAt,
				});

				const emptyResult = await readOwnerAudit({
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
				expect(emptyResult.ok).toBe(true);
				if (!emptyResult.ok) throw new Error(emptyResult.reason);
				expect(
					emptyResult.audit.summary.quietChecks.verifiedSilence.status,
				).toBe("verified_zero");
				expect(emptyResult.audit.summary.deliveries.acceptedActual.status).toBe(
					"verified_zero",
				);
				expect(emptyResult.audit.summary.deniedActions.status).toBe(
					"verified_zero",
				);
				expect(emptyResult.audit.summary.completeness).toBe("complete");

				await insertBillingAndTrace(db, {
					operationId: "op-unknown-started",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "started",
					maximum: 50,
					recordedAt: new Date("2026-12-22T10:00:00.000Z"),
				});
				await insertBillingAndTrace(db, {
					operationId: "op-invalid-bill",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "providerMicros",
					state: "pending",
					maximum: 100,
					invalid: true,
					recordedAt: new Date("2026-12-22T10:05:00.000Z"),
				});
				await insertBillingAndTrace(db, {
					operationId: "op-missing-proof",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 2,
					spent: 2,
					recordedAt: new Date("2026-12-22T10:10:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "tool.unproven",
					effectEvidence: null,
				});
				await insertBillingAndTrace(db, {
					operationId: "op-untimestamped",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "storageBytes",
					state: "settled",
					maximum: 1024,
					spent: 512,
					recordedAt: null,
				});

				const nonZeroResult = await readOwnerAudit({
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
				expect(nonZeroResult.ok).toBe(true);
				if (!nonZeroResult.ok) throw new Error(nonZeroResult.reason);
				const { audit } = nonZeroResult;

				expect(audit.summary.charges.byResource.tokens?.spendStatus).toBe(
					"unknown",
				);
				expect(audit.summary.charges.byResource.tokens?.heldUnits).toBe(50);
				expect(
					audit.summary.charges.byResource.providerMicros?.invalidCount,
				).toBe(1);
				expect(audit.summary.charges.unknownOperations).toBeGreaterThanOrEqual(
					2,
				);
				expect(audit.summary.charges.invalidOperations).toBe(1);
				expect(
					audit.summary.provenance.claimsPendingProof,
				).toBeGreaterThanOrEqual(2);
				expect(
					audit.retentionGaps.some((g) => g.kind === "untimestamped_records"),
				).toBe(true);
				expect(audit.summary.completeness).toBe("incomplete_with_gaps");

				const verifyRes = await verifyOwnerAuditExport(audit, {
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					clock: () => clockNow,
				});
				expect(verifyRes.ok).toBe(true);
				if (verifyRes.ok) {
					expect(verifyRes.status).toBe("pending_gaps");
				}
			} finally {
				await db.close();
			}
		});

		test("produces byte-identical canonical JSON export and deterministic auditId across repeated reads", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "canon-owner",
					workspaceId: "ws-canon",
					goalId: "goal-canon",
					sessionId: "sess-canon-1",
					expiresAt,
				});
				await insertBillingAndTrace(db, {
					operationId: "op-canon-z",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 100,
					spent: 40,
					recordedAt: new Date("2026-12-22T10:00:00.000Z"),
					taskId: owner.rootTaskId,
				});
				await insertBillingAndTrace(db, {
					operationId: "op-canon-a",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "externalMicros",
					state: "settled",
					maximum: 50,
					spent: 15,
					recordedAt: new Date("2026-12-22T10:01:00.000Z"),
					taskId: owner.rootTaskId,
				});

				const first = await readOwnerAudit({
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
				const second = await readOwnerAudit({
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

				expect(first.ok).toBe(true);
				expect(second.ok).toBe(true);
				if (!first.ok || !second.ok) throw new Error("Expected ok audits");

				expect(first.audit.auditId).toBe(second.audit.auditId);
				expect(first.audit.digest).toBe(second.audit.digest);

				const jsonFirst = exportOwnerAuditJson(first.audit);
				const jsonSecond = exportOwnerAuditJson(second.audit);
				expect(jsonFirst).toBe(jsonSecond);

				// Keys in exported JSON must be canonically sorted at every level
				const parsed = JSON.parse(jsonFirst) as OwnerAuditExport;
				expect(Object.keys(parsed)).toEqual([...Object.keys(parsed)].sort());
				const resourceKeys = Object.keys(parsed.summary.charges.byResource);
				expect(resourceKeys).toEqual([...resourceKeys].sort());
				expect(resourceKeys).toEqual(["externalMicros", "tokens"]);
			} finally {
				await db.close();
			}
		});

		test("reports unknown topology without agent_roster, unknown empty charges under gap, and reconciles pre-range agent holds", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "minor-owner",
					workspaceId: "ws-minor",
					goalId: "goal-minor",
					sessionId: "sess-minor-1",
					expiresAt,
				});

				// Pre-range active billing hold attributed to primary agent (opened before range.start)
				await insertBillingAndTrace(db, {
					operationId: "op-prerange-hold",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "runtimeMs",
					state: "reserved",
					maximum: 2400,
					recordedAt: new Date("2026-12-22T08:00:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "sandbox.hold",
				});

				// Remove agent_roster row to simulate missing roster metadata
				await db`DELETE FROM agent_roster WHERE person_id = ${owner.personId}`;

				// Read with failing adapter to induce a billing/coverage gap while in-range charges are empty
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
					decisionAdapter: createFixtureDecisionAdapter({
						receipts: [],
						shouldThrow: true,
					}),
					clock: () => clockNow,
				});

				expect(res.ok).toBe(true);
				if (!res.ok) throw new Error(res.reason);
				const { audit } = res;

				// MINOR 1 & MINOR 5: missing roster row reports topology "unknown", emits retention gap, and marks incomplete
				expect(audit.summary.topology).toBe("unknown");
				expect(audit.records.agents[0]?.role).toBe("unknown");
				expect(
					audit.retentionGaps.some(
						(g) =>
							g.sourceId === "agent_roster" && g.kind === "incomplete_history",
					),
				).toBe(true);
				expect(audit.summary.completeness).toBe("incomplete_with_gaps");

				// MINOR 2: empty charges under coverage gap report status "unknown" (not verified_zero)
				expect(audit.records.charges).toHaveLength(0);
				expect(audit.summary.charges.status).toBe("unknown");

				// MINOR 3: pre-range active billing hold reconciles into per-agent heldUnitsByResource
				expect(audit.summary.holds.heldUnitsByResource.runtimeMs).toBe(2400);
				const primaryAgent = audit.records.agents.find(
					(a) => a.agentId === owner.primaryAgentId,
				);
				expect(primaryAgent?.heldUnitsByResource.runtimeMs).toBe(2400);

				// MINOR 2b: settled billing row with null spent must classify as unknown_cost (never pending_hold)
				await db`ALTER TABLE billing_receipts DROP CONSTRAINT billing_receipts_check1`;
				await db`
					INSERT INTO billing_receipts(
						operation_id, person_id, workspace_id, goal_id, grant_revision,
						resource, maximum, parent_id, state, spent, invalid
					)
					VALUES (
						'op-settled-null-spent',
						${owner.personId},
						${owner.workspaceId},
						${owner.goalId},
						'1',
						'tokens',
						100,
						NULL,
						'settled',
						NULL,
						false
					)`;
				await db`
					INSERT INTO usage_traces(operation_id, metadata, recorded_at)
					VALUES (
						'op-settled-null-spent',
						${{
							workerId: "worker-synthetic",
							slice: "audit",
							triggerId: "trig-1",
							permissionId: "grant-1",
							modelVersion: "m1",
							toolVersion: "t1",
							skillVersion: "s1",
							artifactVersion: null,
							delivery: "none",
							source: "provider",
							evidenceId: "proof-null-spent",
							deadlineMs: clockNow.getTime() + 60000,
						}},
						'2026-12-22T10:00:00.000Z'::timestamptz
					)`;

				const nullSpentRes = await readOwnerAudit({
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
				expect(nullSpentRes.ok).toBe(true);
				if (!nullSpentRes.ok) throw new Error(nullSpentRes.reason);
				const nullSpentCharge = nullSpentRes.audit.records.charges.find(
					(c) => c.operationId === "op-settled-null-spent",
				);
				expect(nullSpentCharge?.classification).toBe("unknown_cost");
				expect(nullSpentRes.audit.summary.charges.unknownOperations).toBe(1);
				expect(nullSpentRes.audit.summary.charges.status).toBe("unknown");
			} finally {
				await db.close();
			}
		});

		test("review2 MAJOR 1, 2, 5: validates exported.auditId, filters per-agent peerQuestionsOpen by range, and reflects pending_proof in summary.charges.status", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "rev2-owner",
					workspaceId: "ws-rev2",
					goalId: "goal-rev2",
					sessionId: "sess-rev2-1",
					expiresAt,
				});

				// 1. MAJOR 1: verifyOwnerAuditExport rejects missing, non-string, and tampered auditId
				const cleanRes = await readOwnerAudit({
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
				expect(cleanRes.ok).toBe(true);
				if (!cleanRes.ok) throw new Error(cleanRes.reason);

				const forgedIdCheck = await verifyOwnerAuditExport(
					{ ...cleanRes.audit, auditId: "audit-forged-0000000000000000" },
					{
						db,
						reader: {
							personId: owner.personId,
							credential: { kind: "session", sessionId: owner.sessionId },
						},
						clock: () => clockNow,
					},
				);
				expect(forgedIdCheck.ok).toBe(false);
				if (!forgedIdCheck.ok) {
					expect(forgedIdCheck.status).toBe("mismatch");
					expect(
						forgedIdCheck.differences.some((d) => d.field === "auditId"),
					).toBe(true);
				}

				const missingIdCheck = await verifyOwnerAuditExport(
					{ ...cleanRes.audit, auditId: "" },
					{
						db,
						reader: {
							personId: owner.personId,
							credential: { kind: "session", sessionId: owner.sessionId },
						},
						clock: () => clockNow,
					},
				);
				expect(missingIdCheck.ok).toBe(false);
				if (!missingIdCheck.ok) {
					expect(missingIdCheck.status).toBe("invalid_export");
				}

				// 2. MAJOR 5: settled charge missing proof must make summary.charges.status "unknown" (all unproven)
				//    and "partial_unknown" (mixed), never "verified_nonzero"
				await insertBillingAndTrace(db, {
					operationId: "op-rev2-unproven",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 3,
					spent: 3,
					recordedAt: new Date("2026-12-22T10:00:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "tool.unproven",
					effectEvidence: null,
				});

				const unprovenOnly = await readOwnerAudit({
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
				expect(unprovenOnly.ok).toBe(true);
				if (!unprovenOnly.ok) throw new Error(unprovenOnly.reason);
				expect(unprovenOnly.audit.summary.charges.status).toBe("unknown");
				expect(
					unprovenOnly.audit.summary.charges.byResource.toolCalls?.spendStatus,
				).toBe("unknown");

				await insertBillingAndTrace(db, {
					operationId: "op-rev2-proven",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 2,
					spent: 2,
					recordedAt: new Date("2026-12-22T10:05:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "tool.proven",
					effectEvidence: "proof-ok",
				});

				const mixedProof = await readOwnerAudit({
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
				expect(mixedProof.ok).toBe(true);
				if (!mixedProof.ok) throw new Error(mixedProof.reason);
				expect(mixedProof.audit.summary.charges.status).toBe("partial_unknown");
				expect(
					mixedProof.audit.summary.charges.byResource.toolCalls?.spendStatus,
				).toBe("partial_unknown");

				// 3. MAJOR 2: per-agent peerQuestionsOpen applies the same inRange filter as records.waitingActions
				const [teammate] = await db`
					INSERT INTO agent_identity(person_id, name, responsibility, initiative, state)
					VALUES (${owner.personId}, 'Analyst', 'Peer checks', true, 'active')
					RETURNING agent_id::text AS "agentId"`;
				const [proj] = await db`
					INSERT INTO workspace_project(person_id, workspace_id, goal_id, name, agent_id)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'peer-proj', ${owner.primaryAgentId}::uuid)
					RETURNING project_id::text AS "projectId"`;
				const [mem] = await db`
					INSERT INTO memory_record(person_id, workspace_id, goal_id, source_id, execution_id, agent_id, collection, subject, assertion, observed_at, expires_at)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'src-calendar', ${owner.executionId}::uuid, ${owner.primaryAgentId}::uuid, 'private', 'dep', 'checked', '2026-12-22T09:00:00.000Z'::timestamptz, ${expiresAt})
					RETURNING revision::text AS revision`;
				const [disc1] = await db`
					INSERT INTO memory_disclosure(
						person_id, workspace_id, goal_id, authority,
						author, author_revision, reader, reader_revision,
						project_id, summary, record_id,
						approved_at, expires_at, request_id, published_at, current
					)
					VALUES (
						${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, '1',
						${owner.primaryAgentId}::uuid, ${crypto.randomUUID()}::uuid, ${teammate.agentId}::uuid, ${crypto.randomUUID()}::uuid,
						${proj.projectId}::uuid, ${mem.revision}::uuid, ${crypto.randomUUID()}::uuid,
						'2026-12-22T09:00:00.000Z'::timestamptz, ${expiresAt}, ${crypto.randomUUID()}::uuid, '2026-12-22T09:01:00.000Z'::timestamptz, true
					)
					RETURNING grant_id::text AS "grantId"`;
				const [disc2] = await db`
					INSERT INTO memory_disclosure(
						person_id, workspace_id, goal_id, authority,
						author, author_revision, reader, reader_revision,
						project_id, summary, record_id,
						approved_at, expires_at, request_id, published_at, current
					)
					VALUES (
						${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, '1',
						${owner.primaryAgentId}::uuid, ${crypto.randomUUID()}::uuid, ${teammate.agentId}::uuid, ${crypto.randomUUID()}::uuid,
						${proj.projectId}::uuid, ${mem.revision}::uuid, ${crypto.randomUUID()}::uuid,
						'2026-12-22T07:00:00.000Z'::timestamptz, ${expiresAt}, ${crypto.randomUUID()}::uuid, '2026-12-22T07:01:00.000Z'::timestamptz, true
					)
					RETURNING grant_id::text AS "grantId"`;
				const [finding1] = await db`
					INSERT INTO agent_finding_event(owner_id, sender, recipient, project, revision, correlation, expires_at)
					VALUES (${owner.personId}, ${owner.primaryAgentId}::uuid, ${teammate.agentId}::uuid, ${proj.projectId}::uuid, ${disc1.grantId}::uuid, ${owner.rootTaskId}::uuid, ${expiresAt})
					RETURNING id::text AS id`;
				const [finding2] = await db`
					INSERT INTO agent_finding_event(owner_id, sender, recipient, project, revision, correlation, expires_at)
					VALUES (${owner.personId}, ${owner.primaryAgentId}::uuid, ${teammate.agentId}::uuid, ${proj.projectId}::uuid, ${disc2.grantId}::uuid, ${owner.rootTaskId}::uuid, ${expiresAt})
					RETURNING id::text AS id`;
				const [baseArtifact] = await db`
					INSERT INTO commitment_artifact(goal, resource, artifact, current, conflict)
					VALUES (${owner.goalUuid}::uuid, 'doc:peer', 'art-peer', true, false)
					RETURNING version::text AS version`;
				await db`
					INSERT INTO agent_finding_subscription(task, mandate, recipient, agent_revision, authority, project, record_id, target, expires_at, initial_revision)
					VALUES (${owner.rootTaskId}::uuid, 1, ${teammate.agentId}::uuid, ${crypto.randomUUID()}::uuid, '1', ${proj.projectId}::uuid, ${crypto.randomUUID()}::uuid, 'doc:peer', ${expiresAt}, ${disc1.grantId}::uuid)`;

				await insertBillingAndTrace(db, {
					operationId: "op-pq-in-range",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 1,
					spent: 1,
					recordedAt: new Date("2026-12-22T10:30:00.000Z"),
					taskId: owner.rootTaskId,
				});
				await insertBillingAndTrace(db, {
					operationId: "op-pq-out-range",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 1,
					spent: 1,
					recordedAt: new Date("2026-12-22T07:30:00.000Z"),
					taskId: owner.rootTaskId,
				});

				await db`
					INSERT INTO agent_finding_turn(task, mandate, event, operation_id, fence, base, outcome)
					VALUES
						(${owner.rootTaskId}::uuid, 1, ${finding1.id}::uuid, 'op-pq-in-range', ${crypto.randomUUID()}::uuid, ${baseArtifact.version}::uuid, 'yielded'),
						(${owner.rootTaskId}::uuid, 1, ${finding2.id}::uuid, 'op-pq-out-range', ${crypto.randomUUID()}::uuid, ${baseArtifact.version}::uuid, 'yielded')`;

				await db`
					INSERT INTO agent_peer_question(operation_id, task, requester, responder, cause, purpose, revision, deadline, remaining, result)
					VALUES
						('op-pq-in-range', ${owner.rootTaskId}::uuid, ${owner.primaryAgentId}::uuid, ${teammate.agentId}::uuid, ${finding1.id}::uuid, 'confirm_dependency', ${disc1.grantId}::uuid, ${expiresAt}, 100, NULL),
						('op-pq-out-range', ${owner.rootTaskId}::uuid, ${owner.primaryAgentId}::uuid, ${teammate.agentId}::uuid, ${finding2.id}::uuid, 'confirm_dependency', ${disc2.grantId}::uuid, ${expiresAt}, 100, NULL)`;

				const pqRes = await readOwnerAudit({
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
				expect(pqRes.ok).toBe(true);
				if (!pqRes.ok) throw new Error(pqRes.reason);
				const waitingPqs = pqRes.audit.records.waitingActions.filter(
					(w) => w.kind === "peer_question_open",
				);
				expect(waitingPqs).toHaveLength(1);
				const analyst = pqRes.audit.records.agents.find(
					(a) => a.agentId === teammate.agentId,
				);
				expect(analyst?.peerQuestionsOpen).toBe(1);
			} finally {
				await db.close();
			}
		});

		test("non-settled pending_proof charges propagate into summary.charges.status and cross-owner effect/disclosure joins stay isolated", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const ownerA = await seedOwnerAccount(db, {
					personId: "person-r3-a",
					workspaceId: "ws-r3-a",
					goalId: "goal-r3-a",
					sessionId: "sess-r3-a",
					expiresAt,
					sourceId: "src-r3-a",
					sourceActive: true,
				});
				const ownerB = await seedOwnerAccount(db, {
					personId: "person-r3-b",
					workspaceId: "ws-r3-b",
					goalId: "goal-r3-b",
					sessionId: "sess-r3-b",
					expiresAt,
					sourceId: "src-r3-b",
					sourceActive: true,
				});

				// MAJOR 1: reserved hold (pending_hold) with unresolved commitment_effect (evidence IS NULL)
				await insertBillingAndTrace(db, {
					operationId: "op-r3-hold-pending",
					personId: ownerA.personId,
					workspaceId: ownerA.workspaceId,
					goalId: ownerA.goalId,
					resource: "runtimeMs",
					state: "reserved",
					maximum: 100,
					spent: null,
					recordedAt: new Date("2026-12-22T10:15:00.000Z"),
					taskId: ownerA.rootTaskId,
					effectEvidence: null,
				});

				const holdRes = await readOwnerAudit({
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
				expect(holdRes.ok).toBe(true);
				if (!holdRes.ok) throw new Error(holdRes.reason);
				expect(holdRes.audit.records.charges[0]?.classification).toBe(
					"pending_hold",
				);
				expect(holdRes.audit.records.charges[0]?.verification).toBe(
					"pending_proof",
				);
				expect(
					holdRes.audit.summary.charges.byResource.runtimeMs?.spendStatus,
				).toBe("unknown");
				expect(holdRes.audit.summary.charges.status).toBe("unknown");

				// Also verify settled verified + attempted_cancelled pending_proof => partial_unknown
				await insertBillingAndTrace(db, {
					operationId: "op-r3-settled-ok",
					personId: ownerA.personId,
					workspaceId: ownerA.workspaceId,
					goalId: ownerA.goalId,
					resource: "toolCalls",
					state: "settled",
					maximum: 5,
					spent: 2,
					recordedAt: new Date("2026-12-22T10:20:00.000Z"),
					taskId: ownerA.rootTaskId,
					effectEvidence: "ev-settled-ok",
				});
				await insertBillingAndTrace(db, {
					operationId: "op-r3-cancelled-pending",
					personId: ownerA.personId,
					workspaceId: ownerA.workspaceId,
					goalId: ownerA.goalId,
					resource: "toolCalls",
					state: "cancelled",
					maximum: 5,
					spent: null,
					recordedAt: new Date("2026-12-22T10:22:00.000Z"),
					taskId: ownerA.rootTaskId,
					effectEvidence: null,
				});

				// MAJOR 3: Owner B has a commitment_effect + agent_task with colliding operation_id
				// matching Owner A's billing_usage row; Owner A must NOT inherit Owner B's agentId or effect evidence!
				await insertBillingAndTrace(db, {
					operationId: "op-r3-cross-owner-collision",
					personId: ownerA.personId,
					workspaceId: ownerA.workspaceId,
					goalId: ownerA.goalId,
					resource: "tokens",
					state: "settled",
					maximum: 200,
					spent: 50,
					recordedAt: new Date("2026-12-22T10:25:00.000Z"),
				});
				await db`
					INSERT INTO commitment_effect(operation_id, task, revision, capability, evidence)
					VALUES ('op-r3-cross-owner-collision', ${ownerB.rootTaskId}::uuid, 1, 'effect:foreign', NULL)`;

				// MAJOR 3 (memory_disclosure join): Owner B has memory_disclosure with colliding grant_id
				// referenced by Owner A's agent_finding_event — must NOT pull Owner B's workspace/goal/published_at!
				const [teammateA] = await db`
					INSERT INTO agent_identity(person_id, name, responsibility, initiative, state)
					VALUES (${ownerA.personId}, 'AnalystA', 'Peer checks', true, 'active')
					RETURNING agent_id::text AS "agentId"`;
				const [projA] = await db`
					INSERT INTO workspace_project(person_id, workspace_id, goal_id, name, agent_id)
					VALUES (${ownerA.personId}, ${ownerA.workspaceId}, ${ownerA.goalId}, 'r3-a-proj', ${ownerA.primaryAgentId}::uuid)
					RETURNING project_id::text AS "projectId"`;
				const [projB] = await db`
					INSERT INTO workspace_project(person_id, workspace_id, goal_id, name, agent_id)
					VALUES (${ownerB.personId}, ${ownerB.workspaceId}, ${ownerB.goalId}, 'r3-b-proj', ${ownerB.primaryAgentId}::uuid)
					RETURNING project_id::text AS "projectId"`;
				const [memB] = await db`
					INSERT INTO memory_record(person_id, workspace_id, goal_id, source_id, execution_id, agent_id, collection, subject, assertion, observed_at, expires_at)
					VALUES (${ownerB.personId}, ${ownerB.workspaceId}, ${ownerB.goalId}, 'src-r3-b', ${ownerB.executionId}::uuid, ${ownerB.primaryAgentId}::uuid, 'private', 'foreign', 'secret', '2026-12-22T09:00:00.000Z'::timestamptz, ${expiresAt})
					RETURNING revision::text AS revision`;
				const [teammateB] = await db`
					INSERT INTO agent_identity(person_id, name, responsibility, initiative, state)
					VALUES (${ownerB.personId}, 'AnalystB', 'Peer checks B', true, 'active')
					RETURNING agent_id::text AS "agentId"`;
				const [foreignDisc] = await db`
					INSERT INTO memory_disclosure(
						person_id, workspace_id, goal_id, authority,
						author, author_revision, reader, reader_revision,
						project_id, summary, record_id,
						approved_at, expires_at, request_id, published_at, current
					)
					VALUES (
						${ownerB.personId}, ${ownerB.workspaceId}, ${ownerB.goalId}, '1',
						${ownerB.primaryAgentId}::uuid, ${crypto.randomUUID()}::uuid, ${teammateB.agentId}::uuid, ${crypto.randomUUID()}::uuid,
						${projB.projectId}::uuid, ${memB.revision}::uuid, ${crypto.randomUUID()}::uuid,
						'2026-12-22T10:00:00.000Z'::timestamptz, ${expiresAt}, ${crypto.randomUUID()}::uuid, '2026-12-22T10:26:00.000Z'::timestamptz, true
					)
					RETURNING grant_id::text AS "grantId"`;
				await db`
					INSERT INTO agent_finding_event(owner_id, sender, recipient, project, revision, correlation, expires_at)
					VALUES (${ownerA.personId}, ${ownerA.primaryAgentId}::uuid, ${teammateA.agentId}::uuid, ${projA.projectId}::uuid, ${foreignDisc.grantId}::uuid, ${ownerA.rootTaskId}::uuid, ${expiresAt})`;

				const mixedRes = await readOwnerAudit({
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
				expect(mixedRes.ok).toBe(true);
				if (!mixedRes.ok) throw new Error(mixedRes.reason);
				expect(mixedRes.audit.summary.charges.status).toBe("partial_unknown");
				const collidedCharge = mixedRes.audit.records.charges.find(
					(c) => c.operationId === "op-r3-cross-owner-collision",
				);
				expect(collidedCharge).toBeDefined();
				expect(collidedCharge?.agentId).toBeNull();
				expect(collidedCharge?.verification).toBe("verified");
				expect(
					mixedRes.audit.records.agents.some(
						(a) => a.agentId === ownerB.primaryAgentId,
					),
				).toBe(false);
				// Finding referencing foreign disclosure must not inherit Owner B's workspace/goal/agent
				const serialized = JSON.stringify(mixedRes.audit);
				expect(serialized).not.toContain(ownerB.workspaceId);
				expect(serialized).not.toContain(ownerB.goalId);
				expect(serialized).not.toContain(ownerB.primaryAgentId);
			} finally {
				await db.close();
			}
		});

		test("optional workspace_publication and commitment_task joins fail safe and missing delivery_receipt/agent_identity emit unavailable_source gaps", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "person-r3-partial",
					workspaceId: "ws-r3-partial",
					goalId: "goal-r3-partial",
					sessionId: "sess-r3-partial",
					expiresAt,
					sourceId: "src-r3-partial",
					sourceActive: true,
				});
				const [proj] = await db`
					INSERT INTO workspace_project(person_id, workspace_id, goal_id, name, agent_id)
					VALUES (${owner.personId}, ${owner.workspaceId}, ${owner.goalId}, 'partial-proj', ${owner.primaryAgentId}::uuid)
					RETURNING project_id::text AS "projectId"`;
				await db`
					INSERT INTO workspace_revision(project_id, file_id, path, content, provenance, execution_id, staged_at)
					VALUES (${proj.projectId}::uuid, ${crypto.randomUUID()}::uuid, 'partial.md', convert_to('staged', 'utf8'), '{"kind":"synthetic"}'::jsonb, ${owner.executionId}::uuid, '2026-12-22T10:10:00.000Z'::timestamptz)`;
				await insertBillingAndTrace(db, {
					operationId: "op-r3-del-partial",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "externalMicros",
					state: "settled",
					maximum: 10,
					spent: 5,
					recordedAt: new Date("2026-12-22T10:15:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "delivery.send",
					effectEvidence: "ev-del-partial",
				});
				const [delRes] = await db`
					INSERT INTO delivery_result(goal, goal_revision, fence, grant_revision, policy, evidence, artifact, judgment, saved_at)
					VALUES (${owner.goalUuid}::uuid, 1, ${crypto.randomUUID()}::uuid, '1', ${crypto.randomUUID()}::uuid, 'ev-del-partial', 'art', '{}'::jsonb, '2026-12-22T10:15:00.000Z'::timestamptz)
					RETURNING id::text AS id`;
				await db`
					INSERT INTO delivery_receipt(operation_id, result, goal, evidence, link, channel, outcome, recorded_at)
					VALUES ('op-r3-del-partial', ${delRes.id}::uuid, ${owner.goalUuid}::uuid, 'ev-del-partial', ${owner.linkId}::uuid, 'synthetic-chat', 'accepted', '2026-12-22T10:15:00.000Z'::timestamptz)`;

				// MAJOR 4a: drop workspace_publication while workspace_project & workspace_revision exist
				await db`DROP TABLE workspace_publication CASCADE`;

				const noPubRes = await readOwnerAudit({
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
				expect(noPubRes.ok).toBe(true);
				if (!noPubRes.ok) throw new Error(noPubRes.reason);
				expect(
					noPubRes.audit.records.changes.some(
						(c) => c.kind === "workspace_staged",
					),
				).toBe(true);

				// MAJOR 4b: drop commitment_task while delivery_receipt, commitment_goal, commitment_effect & agent_task exist
				await db`DROP TABLE commitment_task CASCADE`;

				const noTaskRes = await readOwnerAudit({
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
				expect(noTaskRes.ok).toBe(true);
				if (!noTaskRes.ok) throw new Error(noTaskRes.reason);
				expect(noTaskRes.audit.records.deliveries).toHaveLength(1);

				// MINOR 1a: drop delivery_receipt -> must emit unavailable_source gap & incomplete_with_gaps & pending_gaps verification
				await db`DROP TABLE delivery_receipt CASCADE`;

				const noDelRes = await readOwnerAudit({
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
				expect(noDelRes.ok).toBe(true);
				if (!noDelRes.ok) throw new Error(noDelRes.reason);
				expect(
					noDelRes.audit.retentionGaps.some(
						(g) =>
							g.kind === "unavailable_source" &&
							g.sourceId === "delivery_receipt",
					),
				).toBe(true);
				expect(noDelRes.audit.summary.completeness).toBe(
					"incomplete_with_gaps",
				);
				const delVerification = await verifyOwnerAuditExport(noDelRes.audit, {
					db,
					reader: {
						personId: owner.personId,
						credential: { kind: "session", sessionId: owner.sessionId },
					},
					clock: () => clockNow,
				});
				expect(delVerification.status).toBe("pending_gaps");

				// MINOR 1b: drop agent_identity -> must emit unavailable_source gap for agent_identity
				await db`DROP TABLE agent_identity CASCADE`;

				const noAgentRes = await readOwnerAudit({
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
				expect(noAgentRes.ok).toBe(true);
				if (!noAgentRes.ok) throw new Error(noAgentRes.reason);
				expect(
					noAgentRes.audit.retentionGaps.some(
						(g) =>
							g.kind === "unavailable_source" &&
							g.sourceId === "agent_identity",
					),
				).toBe(true);
				expect(noAgentRes.audit.summary.topology).toBe("unknown");
				expect(noAgentRes.audit.summary.completeness).toBe(
					"incomplete_with_gaps",
				);
			} finally {
				await db.close();
			}
		});

		test("unresolvedEffects preserves agentId attribution without usage_traces and agentEvents scopes commitment_goal to personId", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const ownerA = await seedOwnerAccount(db, {
					personId: "person-r4-a",
					workspaceId: "ws-r4-shared",
					goalId: "goal-r4-a",
					sessionId: "sess-r4-a",
					expiresAt,
					sourceId: "src-r4-a",
					sourceActive: true,
				});
				const ownerB = await seedOwnerAccount(db, {
					personId: "person-r4-b",
					workspaceId: "ws-r4-shared",
					goalId: "goal-r4-b",
					sessionId: "sess-r4-b",
					expiresAt,
					sourceId: "src-r4-b",
					sourceActive: true,
				});
				const [teammateA] = await db`
					INSERT INTO agent_identity(person_id, name, responsibility, initiative, state)
					VALUES (${ownerA.personId}, 'HelperA', 'Delegation target', true, 'active')
					RETURNING agent_id::text AS "agentId"`;

				// Unresolved commitment_effect (evidence IS NULL) owned by ownerA's primaryAgent via agent_task
				await insertBillingAndTrace(db, {
					operationId: "op-r4-unres-no-ut",
					personId: ownerA.personId,
					workspaceId: ownerA.workspaceId,
					goalId: ownerA.goalId,
					resource: "toolCalls",
					state: "reserved",
					maximum: 10,
					spent: null,
					recordedAt: new Date("2026-12-22T10:15:00.000Z"),
					taskId: ownerA.rootTaskId,
					effectEvidence: null,
				});

				// Drop usage_traces while agent_task remains intact (MINOR 1)
				await db`ALTER TABLE protected_replay.records DROP CONSTRAINT records_operation_id_fkey`;
				await db`DROP TABLE usage_traces`;

				// Agent event with owner_id = ownerA pointing to ownerB's commitment_task/goal in same workspace (MINOR 2)
				await db`
					INSERT INTO agent_event(
						owner_id, sender, recipient, branch, revision, correlation, cause, kind,
						request_id, request, finalized, expires_at
					)
					VALUES (
						${ownerA.personId},
						${ownerA.primaryAgentId}::uuid,
						${teammateA.agentId}::uuid,
						${ownerB.rootTaskId}::uuid,
						1,
						${ownerA.rootTaskId}::uuid,
						NULL,
						'delegation.requested',
						'req-r4-cross',
						'{}'::jsonb,
						false,
						${expiresAt}
					)`;

				const res = await readOwnerAudit({
					db,
					reader: {
						personId: ownerA.personId,
						credential: { kind: "session", sessionId: ownerA.sessionId },
					},
					scope: {
						personId: ownerA.personId,
						workspaceId: ownerA.workspaceId,
					},
					range,
					clock: () => clockNow,
				});
				expect(res.ok).toBe(true);
				if (!res.ok) throw new Error(res.reason);

				// MINOR 1: unresolved_effect hold STILL carries ownerA.primaryAgentId even without usage_traces
				const unresHold = res.audit.records.holds.find(
					(h) =>
						h.kind === "unresolved_effect" &&
						h.operationId === "op-r4-unres-no-ut",
				);
				expect(unresHold).toBeDefined();
				expect(unresHold?.agentId).toBe(ownerA.primaryAgentId);

				// MINOR 2: agent_event referencing ownerB's commitment_goal is excluded by g.person_id = personId
				const primaryAgent = res.audit.records.agents.find(
					(a) => a.agentId === ownerA.primaryAgentId,
				);
				expect(primaryAgent?.delegationsSent).toBe(0);
				expect(JSON.stringify(res.audit)).not.toContain(ownerB.goalId);
			} finally {
				await db.close();
			}
		});

		test("out-of-range delivery billing excludes cleanly without usage_traces and task-only agents surface without agent_identity", async () => {
			const db = await createFreshDb();
			const clockNow = new Date("2026-12-22T12:00:00.000Z");
			const expiresAt = new Date("2026-12-23T00:00:00.000Z");
			const range = {
				start: "2026-12-22T09:00:00.000Z",
				end: "2026-12-22T12:00:00.000Z",
			};
			try {
				const owner = await seedOwnerAccount(db, {
					personId: "person-r5-store",
					workspaceId: "ws-r5-store",
					goalId: "goal-r5-store",
					sessionId: "sess-r5-store",
					expiresAt,
					sourceId: "src-r5-store",
					sourceActive: true,
				});

				// Out-of-range delivery op (07:30Z, before 09:00Z window) backed by delivery_receipt
				await insertBillingAndTrace(db, {
					operationId: "op-r5-out-of-range-del",
					personId: owner.personId,
					workspaceId: owner.workspaceId,
					goalId: owner.goalId,
					resource: "externalMicros",
					state: "settled",
					maximum: 20,
					spent: 10,
					recordedAt: new Date("2026-12-22T07:30:00.000Z"),
					taskId: owner.rootTaskId,
					capability: "delivery.send",
					effectEvidence: "ev-r5-oor",
				});
				const [delRes] = await db`
					INSERT INTO delivery_result(goal, goal_revision, fence, grant_revision, policy, evidence, artifact, judgment, saved_at)
					VALUES (${owner.goalUuid}::uuid, 1, ${crypto.randomUUID()}::uuid, '1', ${crypto.randomUUID()}::uuid, 'ev-r5-oor', 'art', '{}'::jsonb, '2026-12-22T07:30:00.000Z'::timestamptz)
					RETURNING id::text AS id`;
				await db`
					INSERT INTO delivery_receipt(operation_id, result, goal, evidence, link, channel, outcome, recorded_at)
					VALUES ('op-r5-out-of-range-del', ${delRes.id}::uuid, ${owner.goalUuid}::uuid, 'ev-r5-oor', ${owner.linkId}::uuid, 'synthetic-chat', 'accepted', '2026-12-22T07:30:00.000Z'::timestamptz)`;

				// Seed a second task owned by a task-only agent, then drop usage_traces AND agent_identity
				const [taskOnlyAgent] = await db`
					INSERT INTO agent_identity(person_id, name, responsibility, initiative, state)
					VALUES (${owner.personId}, 'TaskOnlyWorker', 'Background checks', false, 'active')
					RETURNING agent_id::text AS "agentId"`;
				const [extraTask] = await db`
					INSERT INTO commitment_task(goal, parent, revision, assignment, share, state, reason)
					VALUES (${owner.goalUuid}::uuid, ${owner.rootTaskId}::uuid, 1, '{"step":"background"}'::jsonb, 100, 'complete', 'done')
					RETURNING id::text AS id`;
				await db`
					INSERT INTO agent_task(task, agent_id, root_id)
					VALUES (${extraTask.id}::uuid, ${taskOnlyAgent.agentId}::uuid, ${owner.primaryAgentId}::uuid)`;

				await db`ALTER TABLE protected_replay.records DROP CONSTRAINT records_operation_id_fkey`;
				await db`DROP TABLE usage_traces`;
				await db`DROP TABLE agent_identity CASCADE`;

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

				// MINOR 1: out-of-range delivery billing op is cleanly excluded via delivery_receipt fallback timestamp
				expect(res.audit.records.charges).toHaveLength(0);
				expect(
					res.audit.provenance.discrepancies.some(
						(d) => d.kind === "missing_interval_record",
					),
				).toBe(false);

				// MINOR 3: task-only agent from agent_task is surfaced in records.agents with tasksCount === 1 even without agent_identity
				const surfacedTaskOnly = res.audit.records.agents.find(
					(a) => a.agentId === taskOnlyAgent.agentId,
				);
				expect(surfacedTaskOnly).toBeDefined();
				expect(surfacedTaskOnly?.tasksCount).toBe(1);
			} finally {
				await db.close();
			}
		});
	},
);
