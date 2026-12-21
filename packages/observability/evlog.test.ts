import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
	appendFileSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "bun";
import { Billing } from "../billing";
import {
	createLocalTraceSink,
	extractModelTelemetry,
	readLocalTraces,
	reconcileTracesWithLedger,
	sanitizeOpaqueId,
	sanitizeWorkerTrace,
	Usage,
	WORKER_TRACE_SCHEMA,
	type WorkerTracePayload,
} from "./index";

function samplePayload(
	overrides: Partial<WorkerTracePayload> = {},
): WorkerTracePayload {
	return {
		schema: WORKER_TRACE_SCHEMA,
		operation: "turn-001",
		trigger: {
			mode: "request",
			turnTrigger: "request",
			claimReason: "request",
			gapsCount: 0,
		},
		lineage: {
			turnId: "turn-001",
			taskId: "task-001",
			parentTaskId: null,
			executionId: "exec-001",
			sourceId: null,
			agentId: "agent-001",
			agentRevision: "rev-001",
			personId: "person-1",
			workspaceId: "space-1",
			goalId: "goal-1",
			grantRevision: "1",
			revision: 1,
			fence: "fence-1",
			operationIds: ["op-1"],
			parentOperations: [{ operationId: "op-1", parentOperationId: null }],
			childTaskIds: [],
		},
		context: {
			status: "observed",
			eventsCount: 1,
			evidenceCount: 0,
			artifactsCount: 0,
			questionsCount: 0,
			recentCount: 1,
			capabilitiesCount: 2,
			effortLevelsCount: 2,
			resource: "tokens",
			spent: 0,
			held: 0,
			unknown: 0,
			remaining: 50,
		},
		decision: {
			status: "answer",
			outcome: "complete",
			malformedCount: 0,
			steps: [
				{
					operationId: "op-1",
					status: "answer",
					toolName: null,
					effortLevel: null,
				},
			],
			policy: {
				allow: 1,
				deny: 0,
				approval: 0,
				error: 0,
				decisions: [
					{ proposalKind: "model", capability: "compute", verdict: "allow" },
				],
			},
		},
		model: {
			profile: "synthetic-model",
			provider: "gateway-synthetic",
			effortLevel: "default",
			inferences: 1,
			chunks: 2,
			usage: {
				status: "known",
				reportedActual: 4,
				maximum: 10,
				unknownOperations: 0,
			},
		},
		timing: {
			startedAt: "2026-12-20T00:00:00.000Z",
			durationMs: 12,
			firstTokenMs: 3,
			modelDurationMs: 10,
			toolDurationMs: 0,
			lookupDurationMs: 0,
			deadlineRemainingMs: 60000,
			leaseRemainingMs: 30000,
		},
		cache: {
			status: "known",
			uncached: 100,
			read: 50,
			written: 25,
		},
		retries: {
			attemptCount: 1,
			modelRetries: 0,
			recovery: false,
			pendingOperationId: null,
			lookupCount: 0,
			retryReason: "none",
			lookups: [],
		},
		tools: {
			callCount: 0,
			deliveryCount: 0,
			calls: [],
		},
		effects: {
			ledgerReadStatus: "verified",
			attempted: 1,
			verified: 1,
			undispatched: 0,
			deferred: 0,
			pendingUnknown: 0,
			cancelled: 0,
			invalid: 0,
			unreconciled: 0,
			missingEvidence: 0,
			operations: [
				{
					operationId: "op-1",
					parentOperationId: null,
					kind: "model",
					attempted: true,
					guardPassed: "yes",
					reportedActual: 4,
					ledgerResource: "tokens",
					ledgerState: "settled",
					ledgerMaximum: 10,
					ledgerSpent: 4,
					ledgerHeld: 0,
					ledgerReleased: 6,
					ledgerInvalid: false,
					evidencePresent: true,
					effectStatus: "verified",
				},
			],
		},
		errorCategory: "none",
		...overrides,
	};
}

describe("PA-11/12 opt-in evlog allowlist and local sinks", () => {
	test("opt-in disabled sink emits nothing and records zero failures", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-evlog-disabled-"));
		try {
			const sink = createLocalTraceSink({
				enabled: false,
				sink: { kind: "fs", dir },
			});
			expect(await sink.emit(samplePayload())).toBeNull();
			expect(await sink.read()).toEqual([]);
			expect(readdirSync(dir)).toEqual([]);
			expect(sink.failures()).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("invalid rotation limits fail before writing local events", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-rotation-"));
		try {
			for (const limits of [
				{ maxFiles: 0 },
				{ maxSizePerFile: 0 },
				{ maxFiles: -1 },
				{ maxSizePerFile: 0.5 },
			]) {
				const sink = createLocalTraceSink({
					enabled: true,
					sink: { kind: "fs", dir, ...limits },
				});
				expect(await sink.emit(samplePayload())).toBeNull();
				expect(sink.failures()).toBe(1);
			}
			expect(readdirSync(dir)).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("network drain URLs are rejected for local fs sink and reader", async () => {
		expect(() =>
			createLocalTraceSink({
				enabled: true,
				sink: { kind: "fs", dir: "https://collector.example/v1/logs" },
			}),
		).toThrow("network drains are disallowed");
		await expect(
			readLocalTraces({ dir: "http://127.0.0.1:4318/v1/logs" }),
		).rejects.toThrow("network drains are disallowed");
	});

	test("allowlist strips arbitrary strings, prompts, URLs, credentials and extra keys", async () => {
		const dir = mkdtempSync(join(tmpdir(), "mirla-evlog-allowlist-"));
		try {
			const hostile = {
				...samplePayload(),
				prompt: "SECRET_PROMPT_BODY",
				content: "PRIVATE_USER_CONTENT",
				model: {
					profile: "https://gateway.example/secret?token=abc",
					provider: "sk-live-secret-token-9999",
					effortLevel: "freeform text with spaces",
					inferences: 1,
					chunks: 1,
					usage: {
						status: "known" as const,
						reportedActual: -5,
						maximum: 10,
						unknownOperations: 0,
					},
				},
				lineage: {
					...samplePayload().lineage,
					personId: "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
					goalId: "ghp_supersecretgithubtoken123456",
					sourceId: "../etc/passwd",
					operationIds: ["op-valid-1", "https://bad.url", "sk-leak-123"],
				},
				cache: {
					status: "known" as const,
					uncached: -1,
					read: 10,
					written: 5,
				},
			} as WorkerTracePayload;

			const sanitized = sanitizeWorkerTrace(hostile);
			expect(sanitized.model.profile).toBe("unknown");
			expect(sanitized.model.provider).toBe("unknown");
			expect(sanitized.model.effortLevel).toBe("unknown");
			expect(sanitized.model.usage.status).toBe("unknown");
			expect(sanitized.model.usage.reportedActual).toBeNull();
			expect(sanitized.lineage.personId).toBe("unknown");
			expect(sanitized.lineage.goalId).toBe("unknown");
			expect(sanitized.lineage.sourceId).toBeNull();
			expect(sanitized.lineage.operationIds).toEqual(["op-valid-1"]);
			expect(sanitized.cache).toEqual({
				status: "unknown",
				uncached: null,
				read: null,
				written: null,
			});
			expect("prompt" in sanitized).toBe(false);
			expect("content" in sanitized).toBe(false);

			const sink = createLocalTraceSink({
				enabled: true,
				service: "mirla-worker",
				sink: { kind: "fs", dir, maxFiles: 3 },
			});
			const emitted = await sink.emit(hostile);
			expect(emitted).not.toBeNull();

			const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
			expect(files.length).toBe(1);
			const raw = readFileSync(join(dir, files[0]), "utf8");
			for (const forbidden of [
				"SECRET_PROMPT_BODY",
				"PRIVATE_USER_CONTENT",
				"gateway.example",
				"sk-live-secret",
				"eyJhbGciOi",
				"ghp_supersecret",
				"etc/passwd",
				"freeform text",
			]) {
				expect(raw).not.toContain(forbidden);
			}

			appendFileSync(
				join(dir, files[0]),
				`${JSON.stringify({ schema: WORKER_TRACE_SCHEMA })}\n`,
			);
			const reopened = await readLocalTraces({ dir });
			expect(reopened).toHaveLength(1);
			expect(reopened[0].schema).toBe(WORKER_TRACE_SCHEMA);
			expect(reopened[0].lineage.operationIds).toEqual(["op-valid-1"]);
			expect(reopened[0].cache.status).toBe("unknown");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("direct Gateway telemetry helper allows structured counts and rejects secrets", () => {
		expect(
			extractModelTelemetry({
				telemetry: {
					provider: "ai-gateway",
					modelVersion: "openai/gpt-5-mini",
					cache: { uncached: 120, read: 40, written: 15 },
					prompt: "ignored",
				},
			}),
		).toEqual({
			provider: "ai-gateway",
			modelVersion: "openai/gpt-5-mini",
			cache: { uncached: 120, read: 40, written: 15 },
		});

		expect(
			extractModelTelemetry({
				telemetry: {
					provider: "https://ai-gateway.example",
					modelVersion: "sk-secret-key",
					cache: { uncached: -1, read: 0, written: 0 },
				},
			}),
		).toEqual({
			provider: null,
			modelVersion: null,
			cache: null,
		});
		expect(sanitizeOpaqueId("ai-gateway/v1")).toBe("ai-gateway/v1");
		expect(sanitizeOpaqueId("sk-12345")).toBeNull();
		expect(sanitizeOpaqueId("provider/sk-synthetic")).toBeNull();
		for (const path of ["/private", "/etc/passwd", "dir/file/other", "dir/"])
			expect(sanitizeOpaqueId(path)).toBeNull();
		const partial = sanitizeWorkerTrace({} as WorkerTracePayload);
		expect(partial.effects.ledgerReadStatus).toBe("unavailable");
		expect(partial.model.usage.status).toBe("unknown");
	});

	test("logger and sink failures are isolated and never throw", async () => {
		let failureCallbacks = 0;
		const throwingSync = createLocalTraceSink({
			enabled: true,
			sink: {
				kind: "custom",
				write() {
					throw new Error("disk full");
				},
			},
			onFailure() {
				failureCallbacks++;
				throw new Error("callback boom");
			},
		});
		expect(await throwingSync.emit(samplePayload())).toBeNull();
		expect(throwingSync.failures()).toBe(1);
		expect(failureCallbacks).toBe(1);

		const rejectingAsync = createLocalTraceSink({
			enabled: true,
			sink: {
				kind: "custom",
				async write() {
					throw new Error("async write failed");
				},
			},
		});
		expect(await rejectingAsync.emit(samplePayload())).toBeNull();
		expect(rejectingAsync.failures()).toBe(1);

		const dir = mkdtempSync(join(tmpdir(), "mirla-evlog-badpath-"));
		const blockerFile = join(dir, "not-a-directory");
		writeFileSync(blockerFile, "locked");
		try {
			const brokenFs = createLocalTraceSink({
				enabled: true,
				sink: { kind: "fs", dir: blockerFile },
			});
			expect(await brokenFs.emit(samplePayload())).toBeNull();
			expect(brokenFs.failures()).toBe(1);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

const socket = process.env.MIRLA_TEST_SOCKET;
describe.skipIf(!socket)(
	"PA-11/12 evlog trace reconciliation with billing ledger",
	() => {
		if (socket && !socket.startsWith("/"))
			throw new Error("Expected local socket directory");
		const name = `evlog_${crypto.randomUUID().replaceAll("-", "")}`;
		const connection = {
			path: socket,
			username: "synthetic",
			database: name,
			port: 5432,
		};
		let admin: SQL, db: SQL, ledger: Billing, usage: Usage;
		let created = false;
		beforeAll(async () => {
			admin = new SQL({ ...connection, database: "postgres" });
			db = new SQL(connection);
			await admin`CREATE DATABASE ${admin(name)}`.simple();
			created = true;
			await db.file(`${import.meta.dir}/../billing/migrations/002_billing.sql`);
			await db.file(`${import.meta.dir}/migrations/006_observability.sql`);
			ledger = new Billing(db);
			usage = new Usage(db);
		});
		afterAll(async () => {
			await db.close();
			if (created) await admin`DROP DATABASE ${admin(name)}`.simple();
			await admin.close();
		});

		test("reopens fs traces against billing ledger for settled, unknown, missing-evidence and unlogged charges", async () => {
			const dir = mkdtempSync(join(tmpdir(), "mirla-evlog-ledger-"));
			try {
				const principal = {
					personId: "person-r",
					workspaceId: "space-r",
					goalId: "goal-r",
					grantRevision: "1",
				};
				await ledger.setLimit("person", principal.personId, "tokens", 100);
				await ledger.setLimit(
					"workspace",
					principal.workspaceId,
					"tokens",
					100,
				);

				// 1. Settled with verified evidence
				await ledger.reserve(principal, {
					resource: "tokens",
					operationId: "op-settled",
					maximum: 10,
				});
				await ledger.start(principal, "op-settled");
				await ledger.settle(principal, "op-settled", {
					resource: "tokens",
					actual: 4,
				});
				await usage.attach(principal, "op-settled", {
					workerId: "w1",
					slice: "s1",
					triggerId: "t1",
					permissionId: "p1",
					modelVersion: "m1",
					toolVersion: "none",
					skillVersion: "none",
					artifactVersion: null,
					delivery: "none",
					source: "provider",
					evidenceId: "ev-1",
					deadlineMs: Date.now() + 60000,
				});

				// 2. Pending / unknown usage and missing evidence
				await ledger.reserve(principal, {
					resource: "tokens",
					operationId: "op-pending",
					maximum: 12,
				});
				await ledger.start(principal, "op-pending");
				await ledger.settle(principal, "op-pending", {
					resource: "tokens",
					actual: null,
				});
				await usage.attach(principal, "op-pending", {
					workerId: "w1",
					slice: "s1",
					triggerId: "t1",
					permissionId: "p1",
					modelVersion: "m1",
					toolVersion: "none",
					skillVersion: "none",
					artifactVersion: null,
					delivery: "none",
					source: "provider",
					evidenceId: null,
					deadlineMs: Date.now() + 60000,
				});

				// 3. Unlogged ledger charge (missing in evlog traces)
				await ledger.reserve(principal, {
					resource: "tokens",
					operationId: "op-untraced",
					maximum: 8,
				});
				await ledger.start(principal, "op-untraced");
				await ledger.settle(principal, "op-untraced", {
					resource: "tokens",
					actual: 3,
				});

				const sink = createLocalTraceSink({
					enabled: true,
					sink: { kind: "fs", dir },
				});
				await sink.emit(
					samplePayload({
						lineage: {
							...samplePayload().lineage,
							personId: principal.personId,
							workspaceId: principal.workspaceId,
							goalId: principal.goalId,
							operationIds: ["op-settled", "op-pending"],
							parentOperations: [
								{ operationId: "op-settled", parentOperationId: null },
								{ operationId: "op-pending", parentOperationId: null },
							],
						},
						effects: {
							ledgerReadStatus: "verified",
							attempted: 2,
							verified: 1,
							undispatched: 0,
							deferred: 0,
							pendingUnknown: 1,
							cancelled: 0,
							invalid: 0,
							unreconciled: 0,
							missingEvidence: 1,
							operations: [
								{
									operationId: "op-settled",
									parentOperationId: null,
									kind: "model",
									attempted: true,
									guardPassed: "yes",
									reportedActual: 4,
									ledgerResource: "tokens",
									ledgerState: "settled",
									ledgerMaximum: 10,
									ledgerSpent: 4,
									ledgerHeld: 0,
									ledgerReleased: 6,
									ledgerInvalid: false,
									evidencePresent: true,
									effectStatus: "verified",
								},
								{
									operationId: "op-pending",
									parentOperationId: null,
									kind: "model",
									attempted: true,
									guardPassed: "yes",
									reportedActual: null,
									ledgerResource: "tokens",
									ledgerState: "pending",
									ledgerMaximum: 12,
									ledgerSpent: null,
									ledgerHeld: 12,
									ledgerReleased: 0,
									ledgerInvalid: false,
									evidencePresent: false,
									effectStatus: "pending_unknown",
								},
							],
						},
					}),
				);

				const reopened = await readLocalTraces({ dir });
				await ledger.reserve(principal, {
					resource: "tokens",
					operationId: "op-cancelled",
					maximum: 1,
				});
				await ledger.cancel(principal);
				const recovery = structuredClone(reopened[0]);
				recovery.effects.operations = [recovery.effects.operations[0]];
				const late = structuredClone(recovery);
				late.effects.operations[0].effectStatus = "pending_unknown";
				late.effects.operations[0].reportedActual = null;
				const conflict = structuredClone(recovery);
				conflict.effects.operations[0].reportedActual = 6;
				for (const events of [
					[late, recovery],
					[recovery, late],
				]) {
					const result = await reconcileTracesWithLedger(db, principal, events);
					expect(result.matched).toHaveLength(1);
					expect(result.matched[0].traceEffectStatus).toBe("verified");
					expect(result.mismatches).toEqual([]);
					for (const order of [
						[conflict, ...events],
						[...events, conflict],
					]) {
						const bad = await reconcileTracesWithLedger(db, principal, order);
						expect(bad.mismatches[0].traceEffectStatus).toBe("invalid");
						expect(bad.mismatches[0].traceReportedActual).toBeNull();
						expect(bad.mismatches.map((op) => op.operationId)).toEqual([
							"op-settled",
						]);
					}
				}
				const contradictory = structuredClone(reopened[0]);
				const [settled, pending] = contradictory.effects.operations;
				settled.effectStatus = "undispatched";
				settled.reportedActual = null;
				pending.effectStatus = "verified";
				pending.reportedActual = 4;
				const conflicts = await reconcileTracesWithLedger(db, principal, [
					contradictory,
				]);
				expect(conflicts.mismatches.map((op) => op.operationId)).toEqual([
					"op-settled",
					"op-pending",
				]);
				for (const [operationId, effectStatus, mismatch] of [
					["op-settled", "deferred", false],
					["op-settled", "invalid", true],
					["op-pending", "deferred", true],
					["op-untraced", "deferred", true],
					["op-untraced", "undispatched", true],
					["op-pending", "pending_unknown", false],
					["op-pending", "unreconciled", false],
				] as const) {
					const event = structuredClone(reopened[0]);
					event.effects.operations = [
						{
							...event.effects.operations[0],
							operationId,
							effectStatus,
							reportedActual: null,
						},
					];
					const checked = await reconcileTracesWithLedger(db, principal, [
						event,
					]);
					expect(checked.mismatches.map((row) => row.operationId)).toEqual(
						mismatch ? [operationId] : [],
					);
				}
				for (const [effectStatus, reportedActual, mismatch] of [
					["cancelled", null, false],
					["cancelled", 0, false],
					["verified", null, true],
					["cancelled", 1, true],
				] as const) {
					const event = structuredClone(reopened[0]);
					event.effects.operations = [
						{
							...event.effects.operations[0],
							operationId: "op-cancelled",
							ledgerState: "cancelled",
							ledgerSpent: null,
							ledgerHeld: 0,
							evidencePresent: false,
							effectStatus,
							reportedActual,
						},
					];
					const checked = await reconcileTracesWithLedger(db, principal, [
						event,
					]);
					expect(checked.mismatches.map((row) => row.operationId)).toEqual(
						mismatch ? ["op-cancelled"] : [],
					);
					expect(
						checked.unknownUsage.some(
							(row) => row.operationId === "op-cancelled",
						),
					).toBe(false);
				}
				const foreign = ["personId", "workspaceId", "goalId"].map((field) => ({
					...reopened[0],
					lineage: { ...reopened[0].lineage, [field]: "other" },
					effects: {
						...reopened[0].effects,
						operations: [
							{ ...reopened[0].effects.operations[0], operationId: "foreign" },
						],
					},
				}));
				const report = await reconcileTracesWithLedger(db, principal, [
					...reopened,
					...foreign,
				]);
				expect(report.matched).toHaveLength(2);
				expect(report.mismatches).toEqual([]);
				expect(report.missingInLedger).toEqual([]);
				expect(report.missingInTraces).toEqual(["op-cancelled", "op-untraced"]);
				expect(report.unknownUsage.map((u) => u.operationId)).toEqual([
					"op-pending",
					"op-untraced",
				]);
				expect(report.totals).toEqual({
					traceEvents: 1,
					traceOperations: 2,
					ledgerReceipts: 4,
					settledSpent: 7,
					held: 12,
					unknownCount: 2,
					missingEvidenceCount: 2,
				});
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	},
);

test("local sink failures stay private and emitted unknown usage differs from measured zero", async () => {
	const canary = crypto.randomUUID();
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"-e",
			`
 import {createLocalTraceSink} from "./evlog.ts";
 const payload=JSON.parse(await Bun.stdin.text());
 const observations=[];
 for(const mode of ["sync","async"]){
 const events=[];
 let fail=true;
 const sink=createLocalTraceSink({enabled:true,async onFailure(){throw Error(process.env.SYNTHETIC_FAILURE)},sink:{kind:"custom",write(event){
 if(fail){
 fail=false;
 const error=new Error(process.env.SYNTHETIC_FAILURE);
 if(mode==="sync")throw error;
 return Promise.reject(error);
 }
 if(JSON.stringify(event).includes(process.env.SYNTHETIC_FAILURE)) throw Error("unexpected environment metadata");
 events.push(event.model.usage);
 }}});
 await sink.emit(payload);
 await sink.emit({...payload,model:{...payload.model,usage:{status:"unknown",reportedActual:null,maximum:10,unknownOperations:1}}});
 await sink.emit({...payload,model:{...payload.model,usage:{status:"known",reportedActual:0,maximum:10,unknownOperations:0}}});
 observations.push({failures:sink.failures(),events});
 }
 console.log(JSON.stringify(observations));
 `,
		],
		{
			cwd: import.meta.dir,
			env: {
				SYNTHETIC_FAILURE: canary,
				NODE_ENV: canary,
				VERCEL_GIT_COMMIT_SHA: canary,
			},
			stdin: new Blob([JSON.stringify(samplePayload())]),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [code, out, err] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(code).toBe(0);
	expect(err).toBe("");
	expect(out).not.toContain(canary);
	const observations = JSON.parse(out);
	expect(observations).toHaveLength(2);
	for (const observation of observations) {
		expect(observation.failures).toBe(1);
		expect(observation.events).toHaveLength(2);
		expect(observation.events[0].status).toBe("unknown");
		expect(observation.events[0].reportedActual).toBeNull();
		expect(observation.events[1]).toMatchObject({
			status: "known",
			reportedActual: 0,
		});
	}
});

test("Mirla and host evlog sinks remain independent across host reconfiguration", async () => {
	const child = Bun.spawn(
		[
			process.execPath,
			"--no-env-file",
			"-e",
			`
 import {createLogger,initLogger} from "evlog";
 import {createLocalTraceSink} from "./evlog.ts";
 const payload=JSON.parse(await Bun.stdin.text());
 const local=createLocalTraceSink({enabled:true,sink:{kind:"memory"}});
 const host=[];
 for(const service of ["first","second"]){
 initLogger({silent:true,pretty:false,env:{service},drain:({event})=>host.push([event.service,event.operation])});
 createLogger({operation:"before"}).emit();
 await local.emit(payload);
 createLogger({operation:"after"}).emit();
 }
 await Bun.sleep(20);
 console.log(JSON.stringify({host,local:(await local.read()).map(e=>e.operation)}));
 `,
		],
		{
			cwd: import.meta.dir,
			env: {},
			stdin: new Blob([JSON.stringify(samplePayload())]),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [code, out, err] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(err).toBe("");
	expect(code).toBe(0);
	expect(JSON.parse(out)).toEqual({
		host: [
			["first", "before"],
			["first", "after"],
			["second", "before"],
			["second", "after"],
		],
		local: ["turn-001", "turn-001"],
	});
});

test("unresolved local writes retain capacity after timeout and never retry", async () => {
	const held = Promise.withResolvers<void>();
	let writes = 0;
	const sink = createLocalTraceSink({
		enabled: true,
		sink: {
			kind: "custom",
			write() {
				writes++;
				return held.promise;
			},
		},
	});
	try {
		const results = await Promise.all(
			Array.from({ length: 24 }, () => sink.emit(samplePayload())),
		);
		expect(results).toEqual(Array(24).fill(null));
		expect(writes).toBe(16);
		expect(await sink.emit(samplePayload())).toBeNull();
		expect(writes).toBe(16);
		expect(sink.failures()).toBe(25);
	} finally {
		held.reject(Error("Late local failure"));
	}
	await Bun.sleep(1);
	expect(writes).toBe(16);
	expect(sink.failures()).toBe(25);
	const healthy = createLocalTraceSink({
		enabled: true,
		sink: { kind: "memory" },
	});
	expect(await healthy.emit(samplePayload())).not.toBeNull();
});
