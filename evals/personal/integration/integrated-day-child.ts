// Disposable local child process for integrated-day supervisor recovery and offline
// trace drain failure controls. Never installed as a service or run outside local tests.
import assert from "node:assert/strict";
import { createInterface } from "node:readline";
import { SQL } from "bun";
import { createAgent } from "../../../apps/agent";
import type {
	ChildWireRequest,
	ChildWireResponse,
} from "../../../apps/worker/supervisor-process";
import type { Change } from "../../../packages/commitments/events";
import { type Execution, ExecutionDenied } from "../../../packages/identity";
import {
	createLocalTraceSink,
	WORKER_TRACE_SCHEMA,
	type WorkerTracePayload,
} from "../../../packages/observability";
import { pickupDecision } from "./agent-owner";
import {
	assertCleanObservation,
	loadPlanner,
	readDayDecision,
} from "./integrated-day-planner";
import type { IntegratedDayObservation } from "./integrated-day-types";

export type IntegratedDiscoveryChildConfig = {
	mode: "discovery";
	mandateId: string;
	database: string;
	direct: Execution;
	source: Execution;
	hex: string;
	attempt: number;
	crashAfterIntake?: boolean;
	usageUnits?: 0 | 1;
	plannerModule?: string;
};

export type IntegratedTraceDrainChildConfig = {
	mode: "trace-drain-check";
	traceDir: string;
	marker: string;
};

export type IntegratedChildConfig =
	IntegratedDiscoveryChildConfig | IntegratedTraceDrainChildConfig;

function reply(payload: ChildWireResponse) {
	process.stdout.write(`${JSON.stringify(payload)}
`);
}

function classifyError(error: unknown): ChildWireResponse {
	if (error instanceof ExecutionDenied) return { ok: false, error: "denied" };
	if (error instanceof Error && error.name === "ProviderUnavailableError")
		return { ok: false, error: "unavailable" };
	return { ok: false, error: "error" };
}

function sampleTracePayload(operationId: string): WorkerTracePayload {
	return {
		schema: WORKER_TRACE_SCHEMA,
		operation: "worker.dispatch",
		trigger: {
			mode: "wake",
			turnTrigger: "change",
			claimReason: "change",
			gapsCount: 0,
		},
		lineage: {
			turnId: `turn-${operationId}`,
			taskId: "task-drain",
			parentTaskId: null,
			executionId: "exec-drain-check",
			sourceId: "synthetic-day-source",
			agentId: "agent-drain",
			agentRevision: "rev-drain",
			personId: "person-drain",
			workspaceId: "ws-drain",
			goalId: "goal-drain",
			grantRevision: "g1",
			revision: 1,
			fence: "fence-drain",
			operationIds: [operationId],
			parentOperations: [],
			childTaskIds: [],
		},
		context: {
			status: "unknown",
			eventsCount: null,
			evidenceCount: null,
			artifactsCount: null,
			questionsCount: null,
			recentCount: null,
			capabilitiesCount: null,
			effortLevelsCount: null,
			resource: "tokens",
			spent: null,
			held: null,
			unknown: null,
			remaining: null,
		},
		decision: {
			status: "answer",
			outcome: "complete",
			malformedCount: 0,
			steps: [],
			policy: { allow: 1, deny: 0, approval: 0, error: 0, decisions: [] },
		},
		model: {
			profile: "synthetic-scripted",
			provider: "synthetic-scripted",
			effortLevel: "default",
			inferences: 1,
			chunks: 1,
			usage: {
				status: "known",
				reportedActual: 1,
				maximum: 1,
				unknownOperations: 0,
			},
		},
		timing: {
			startedAt: new Date().toISOString(),
			durationMs: 2,
			firstTokenMs: 1,
			modelDurationMs: 1,
			toolDurationMs: 0,
			lookupDurationMs: 0,
			deadlineRemainingMs: 50000,
			leaseRemainingMs: 10000,
		},
		cache: {
			status: "unknown",
			uncached: null,
			read: null,
			written: null,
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
					operationId,
					parentOperationId: null,
					kind: "model",
					attempted: true,
					guardPassed: "yes",
					reportedActual: 1,
					ledgerResource: "tokens",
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
		},
		errorCategory: "none",
	};
}

async function runTraceDrainCheck(config: IntegratedTraceDrainChildConfig) {
	const fsSink = createLocalTraceSink({
		enabled: true,
		service: "mirla-integrated-day",
		provider: "synthetic-scripted",
		sink: { kind: "fs", dir: config.traceDir, maxFiles: 7 },
	});
	let calls = 0;
	const failingSink = createLocalTraceSink({
		enabled: true,
		service: "mirla-integrated-day",
		provider: "synthetic-scripted",
		sink: {
			kind: "custom",
			write(event) {
				calls++;
				if (calls === 1) {
					throw new Error(`synthetic-drain-sync:${config.marker}`);
				}
				if (calls === 2) {
					return Promise.reject(
						new Error(`synthetic-drain-async:${config.marker}`),
					);
				}
				return fsSink.emit(event).then(() => undefined);
			},
		},
	});

	await failingSink.emit(sampleTracePayload("op-drain-1"));
	await failingSink.emit(sampleTracePayload("op-drain-2"));
	await failingSink.emit(sampleTracePayload("op-drain-3"));

	const stored = await fsSink.read();
	process.stdout.write(
		`${JSON.stringify({
			ok: true,
			failures: failingSink.failures(),
			delivered: stored.length,
		})}
`,
	);
}

async function runDiscoveryChild(config: IntegratedDiscoveryChildConfig) {
	const path = process.env.MIRLA_TEST_SOCKET;
	assert(
		path &&
			/^\/tmp\/mirla\.[a-zA-Z0-9]+$/.test(path) &&
			/^intday_[a-f0-9]{32}$/.test(config.database),
		"Disposable local database required",
	);
	const planner = await loadPlanner(config.plannerModule);
	const db = new SQL({
		path,
		database: config.database,
		username: "synthetic",
		port: 5432,
	});
	const key = Buffer.from(config.hex, "hex");
	const agent = createAgent(
		{
			db,
			clock: () => new Date(),
			key: () => key,
			leaseMs: 10_000,
			start() {
				throw Error("Unexpected assigned task in discovery child");
			},
			discovery: {
				maximum: 1,
				outreach: false,
				ownerDecision: pickupDecision(config.direct.personId),
				async read(revision) {
					const [row] =
						await db`select body from integrated_snapshot where revision=${revision}`;
					return row?.body ?? null;
				},
				async decide(input, _signal, request) {
					// Synthetic meter outside the planner. Persist the original request
					// before loss so a replacement cannot reconstruct proof from billing.
					const usage =
						config.usageUnits === undefined
							? null
							: JSON.stringify({ ...request, actual: config.usageUnits });
					await db`insert into integrated_child_log(phase,operation_id,pid,actor_id,usage)
						values('discovery',${request.operationId},${process.pid},${config.direct.agentId ?? null},${usage}::text::jsonb)`;
					const observation = JSON.parse(
						input.body,
					) as IntegratedDayObservation;
					assertCleanObservation(observation);
					// Validate before attesting usage. A missing decision leaves the
					// original operation pending, just as a thrown inference does.
					const plan = readDayDecision(await planner(observation));
					if (plan.kind === "private_note")
						return { note: plan.note, actual: 1 };
					if (plan.kind === "deliver") {
						return {
							note: plan.artifact,
							ask: [plan.nextDecision],
							notify: true as const,
							actual: 1,
						};
					}
					if (plan.kind === "silent") return { note: null, actual: 1 };
					// A complete response for another phase has known usage but
					// supplies neither a venue note nor deliberate silence.
					return { actual: 1 };
				},
			},
		},
		config.direct,
		{
			file: {
				async export() {
					throw Error("Unexpected file export");
				},
			},
		},
		config.source,
	);

	const shutdown = new AbortController();
	const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
	const onSignal = () => {
		shutdown.abort(Error("Terminated"));
		lines.close();
	};
	process.on("SIGTERM", onSignal);
	process.on("SIGINT", onSignal);

	try {
		process.stdout.write(
			`${JSON.stringify({ ready: true, pid: process.pid })}\n`,
		);
		for await (const line of lines) {
			if (shutdown.signal.aborted) break;
			const trimmed = line.trim();
			if (!trimmed) continue;
			let req: ChildWireRequest;
			try {
				req = JSON.parse(trimmed) as ChildWireRequest;
			} catch {
				reply({ ok: false, error: "error" });
				continue;
			}
			try {
				if (req.op === "shutdown") {
					reply({ ok: true, result: "stopped" });
					break;
				}
				if (req.op === "receive") {
					const change: Change = {
						id: req.change.id,
						resource: req.change.resource,
						version: req.change.version,
						occurredAt: new Date(req.change.occurredAt),
						parent: req.change.parent,
					};
					const sig = Buffer.from(req.signature, "base64");
					const accepted = await agent.receive(change, sig);
					if (
						config.crashAfterIntake &&
						config.attempt === 1 &&
						accepted.wakes.length > 0
					) {
						await db.close();
						process.exit(81);
					}
					reply({ ok: true, result: accepted });
				} else if (req.op === "dispatch") {
					const signal = AbortSignal.any([
						shutdown.signal,
						AbortSignal.timeout(10_000),
					]);
					const res = await agent.dispatch(signal, req.mode);
					reply({ ok: true, result: res });
				} else if (req.op === "next") {
					const items = await agent.next();
					reply({
						ok: true,
						result: items.map((item) => ({
							id: item.id,
							at: item.at ? item.at.toISOString() : null,
							expiresAt: item.expiresAt.toISOString(),
						})),
					});
				} else if (req.op === "recovery") {
					reply({ ok: true, result: null });
				} else {
					reply({ ok: false, error: "error" });
				}
			} catch (error) {
				reply(classifyError(error));
			}
		}
	} finally {
		lines.close();
		process.off("SIGTERM", onSignal);
		process.off("SIGINT", onSignal);
		await db.close();
	}
}

async function main() {
	const config = JSON.parse(
		process.env.INTEGRATED_DAY_CHILD_CONFIG ?? "{}",
	) as IntegratedChildConfig;
	if (config.mode === "trace-drain-check") {
		await runTraceDrainCheck(config);
		return;
	}
	await runDiscoveryChild(config);
}

main().catch(() => {
	process.exit(1);
});
