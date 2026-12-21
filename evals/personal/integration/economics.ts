// Local synthetic multi-strategy economics replay (PA-11/12/27, A32/A48).
// Uses actual apps/worker local evlog/fs observability plus independently
// reopened PostgreSQL billing by operation with no live providers or delivery.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SQL } from "bun";
import {
	type FindingFixture,
	withFindings,
} from "../../../apps/worker/finding-fixture";
import {
	call,
	messages,
	scripted,
	syntheticHost,
	syntheticTeam,
	wait,
} from "../../../apps/worker/handoff";
import { createWorker, type Host, runBranch } from "../../../apps/worker/index";
import {
	Billing,
	type Principal,
	type Resource,
} from "../../../packages/billing";
import { Goals } from "../../../packages/commitments/goals";
import type { Execution } from "../../../packages/identity";
import {
	createLocalTraceSink,
	type ModelTelemetryMetadata,
	readLocalTraces,
	reconcileTracesWithLedger,
} from "../../../packages/observability";
import type { Context, EveModel, EveTool } from "../../../packages/runtime";
import {
	type ArmEconomicsReport,
	buildArmEconomicsReport,
	compareEconomicsArms,
	DEFAULT_UNSUPPORTED_PATHS,
	ECONOMICS_STRATEGIES,
	type EconomicsComparisonReport,
	type EconomicsStrategy,
	type LedgerBalanceRow,
	type LedgerOperationRow,
	type MatchedConditions,
	type VerifiedOutcome,
} from "./economics-report";

export type {
	ArmEconomicsReport,
	EconomicsComparisonReport,
	EconomicsStrategy,
	LedgerBalanceRow,
	LedgerOperationRow,
	MatchedConditions,
	StrategyDelta,
	UnsupportedPath,
	VerifiedOutcome,
} from "./economics-report";
export {
	buildArmEconomicsReport,
	compareEconomicsArms,
	DEFAULT_UNSUPPORTED_PATHS,
	ECONOMICS_COMPARISON_SCHEMA,
	ECONOMICS_STRATEGIES,
} from "./economics-report";

export type EconomicsRole =
	| "solo"
	| "temporary_worker_root"
	| "temporary_worker_child"
	| "persistent_specialist_root"
	| "persistent_specialist_peer"
	| "shared_context_root";

export type EconomicsVariant =
	"baseline" | "delegation_hurts_budget" | "tool_failure_duplicate_work";

export type CacheTelemetryMode = "unknown" | "synthetic_telemetry";

export interface EconomicsModelRequest {
	strategy: EconomicsStrategy;
	role: EconomicsRole;
	variant: EconomicsVariant;
	attempt: number;
	childShare: number;
}

export type EconomicsModelFactory = (
	request: EconomicsModelRequest,
) => EveModel;

export type EconomicsTelemetryReader = (
	operationId: string,
) => ModelTelemetryMetadata | null | undefined;

export interface EconomicsRunOptions {
	variant?: EconomicsVariant;
	budget?: number;
	childShare?: number;
	cacheMode?: CacheTelemetryMode;
	readModelTelemetry?: EconomicsTelemetryReader;
	modelFactory?: EconomicsModelFactory;
	armOrder?: readonly EconomicsStrategy[];
	horizon?: string;
}

const TASK_FAMILY = "entrance_verification_economics";
const FACT_SUBJECT = "entrance";
const FACT_ASSERTION = "East";
const FACTS_DIGEST = createHash("sha256")
	.update(JSON.stringify({ subject: FACT_SUBJECT, assertion: FACT_ASSERTION }))
	.digest("hex");

const MATCHED_ACCESS: readonly string[] = [
	"owner.work",
	"owner.initiative",
	"fact.read",
	"artifact.publish",
	"no_external_delivery",
];

function defaultBudgetFor(variant: EconomicsVariant): number {
	if (variant === "delegation_hurts_budget") return 4;
	if (variant === "tool_failure_duplicate_work") return 16;
	return 12;
}

function defaultChildShareFor(budget: number): number {
	return Math.min(budget, Math.max(2, Math.min(4, Math.floor(budget / 2))));
}

function buildMatchedConditions(
	variant: string,
	budget: number,
	horizon: string,
	resource: Resource = "tokens",
): MatchedConditions {
	return {
		taskFamily: TASK_FAMILY,
		variant,
		horizon,
		budget,
		resource,
		access: MATCHED_ACCESS,
		factsDigest: FACTS_DIGEST,
	};
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

export async function reopenGoalBilling(
	db: SQL,
	principal: Pick<Principal, "personId" | "workspaceId" | "goalId">,
) {
	const ledgerRows: LedgerOperationRow[] = await db`
		SELECT
			b.operation_id AS "operationId",
			b.parent_id AS "parentId",
			b.resource,
			b.state,
			b.maximum::float8 AS maximum,
			b.spent::float8 AS spent,
			b.held::float8 AS held,
			b.allocated::float8 AS allocated,
			b.released::float8 AS released,
			b.invalid,
			f.task AS "taskId",
			t.parent AS "parentTaskId",
			a.agent_id AS "agentId",
			f.capability,
			(f.evidence IS NOT NULL) AS "evidencePresent"
		FROM billing_usage b
		LEFT JOIN commitment_effect f USING (operation_id)
		LEFT JOIN commitment_task t ON t.id = f.task
		LEFT JOIN agent_task a ON a.task = t.id
		WHERE b.person_id = ${principal.personId}
		  AND b.workspace_id = ${principal.workspaceId}
		  AND b.goal_id = ${principal.goalId}
		ORDER BY b.operation_id`;

	const balances: LedgerBalanceRow[] = await db`
		SELECT
			kind,
			resource,
			ceiling::float8 AS ceiling,
			reserved::float8 AS reserved,
			spent::float8 AS spent,
			available::float8 AS available
		FROM billing_balances
		WHERE (kind = 'person' AND owner_id = ${principal.personId})
		   OR (kind = 'workspace' AND owner_id = ${principal.workspaceId})
		ORDER BY resource, kind`;

	// Cross-check independently reopened rows against Billing.inspect.
	const inspected = await new Billing(db).inspect({
		personId: principal.personId,
		workspaceId: principal.workspaceId,
		goalId: principal.goalId,
		grantRevision: "reopen",
	});
	assert.equal(
		inspected.receipts.length,
		ledgerRows.length,
		"Reopened billing rows diverged from Billing.inspect",
	);

	const receipts = new Map(
		inspected.receipts.map((row) => [row.operationId, row]),
	);
	for (const row of ledgerRows) {
		const receipt = receipts.get(row.operationId);
		assert(receipt, "Missing operation in Billing.inspect");
		for (const field of [
			"parentId",
			"resource",
			"state",
			"invalid",
			"maximum",
			"spent",
			"held",
			"allocated",
			"released",
		] as const) {
			assert.equal(
				row[field],
				receipt[field],
				`Billing.inspect mismatch for ${field}`,
			);
		}
	}
	return { ledgerRows, balances };
}

async function verifyPublishedDecision(
	db: SQL,
	goal: string,
	expectedAssertion: string,
	turnStatus: string,
): Promise<VerifiedOutcome> {
	const artifacts: Array<{
		version: string;
		artifact: string;
		current: boolean;
		conflict: boolean;
	}> = await db`
		SELECT version, artifact, current, conflict
		FROM commitment_artifact
		WHERE goal = ${goal} AND resource = 'decision'
		ORDER BY version`;

	const current = artifacts.filter((a) => a.current && !a.conflict);
	if (current.length === 1) {
		const parsed = parseJsonObject(current[0].artifact);
		if (
			parsed?.subject === FACT_SUBJECT &&
			parsed?.assertion === expectedAssertion &&
			typeof parsed?.citation === "string" &&
			parsed.citation.length > 0
		) {
			return {
				verified: true,
				grade: "passed",
				usefulArtifacts: 1,
				artifactVersion: current[0].version,
				reason: "verified_decision_artifact",
			};
		}
		return {
			verified: false,
			grade: "failed",
			usefulArtifacts: 0,
			artifactVersion: current[0].version,
			reason: "artifact_mismatch",
		};
	}
	if (artifacts.length > 1) {
		return {
			verified: false,
			grade: "failed",
			usefulArtifacts: 0,
			artifactVersion: null,
			reason: "conflicting_artifacts",
		};
	}
	return {
		verified: false,
		grade: turnStatus === "uncertain" ? "pending" : "failed",
		usefulArtifacts: 0,
		artifactVersion: null,
		reason:
			turnStatus === "budget" ? "budget" : `no_verified_artifact:${turnStatus}`,
	};
}

export function defaultModelFactory(request: EconomicsModelRequest): EveModel {
	const { strategy, role, variant, childShare } = request;
	const injectFailuresAndDuplicates = variant === "tool_failure_duplicate_work";

	if (
		role === "temporary_worker_child" ||
		role === "persistent_specialist_peer"
	) {
		let calls = 0;
		return scripted((c: Context) => {
			calls++;
			const inbox = messages(c);
			const req = Array.isArray(inbox) ? inbox[0] : null;
			assert(req?.id, "Expected delegation request in child inbox");
			if (calls === 1) {
				return call("agents.message", {
					kind: "work.completed",
					cause: req.id,
					requestId: "done",
					resource: "report",
					version:
						(typeof req.inputs?.report?.version === "string"
							? req.inputs.report.version
							: undefined) ?? c.assignment.inputs.report,
				});
			}
			return wait;
		});
	}

	if (strategy === "solo") {
		let step = 0;
		return scripted((c: Context) => {
			step++;
			const report = c.assignment.inputs.report;
			if (injectFailuresAndDuplicates) {
				if (step === 1) return call("forbidden.action", {});
				if (step === 2) return call("report.read", { report });
				if (step === 3) return call("report.read", { report });
				if (step === 4) {
					return call("publish", {
						citation: report,
						assertion: FACT_ASSERTION,
					});
				}
				return wait;
			}
			if (step === 1) return call("report.read", { report });
			if (step === 2) {
				return call("publish", {
					citation: report,
					assertion: FACT_ASSERTION,
				});
			}
			return wait;
		});
	}

	if (strategy === "temporary_worker") {
		let rootStep = 0;
		let citation: string | undefined;
		let published = false;
		return scripted((c: Context) => {
			rootStep++;
			const report = c.assignment.inputs.report;
			const inbox = (() => {
				try {
					const parsed = JSON.parse(c.recent.at(-1) ?? "{}");
					return Array.isArray(parsed.messages) ? parsed.messages : [];
				} catch {
					return [];
				}
			})();
			const completed = inbox.find(
				(m: { kind?: string }) => m.kind === "work.completed",
			);
			if (completed && !citation) {
				citation = completed.version ?? report;
				return call("report.read", { report: citation });
			}
			if (citation && !published) {
				const read = JSON.parse(c.evidence.at(-1) ?? "{}");
				if (
					read.version !== citation ||
					read.payload?.assertion !== FACT_ASSERTION
				)
					return wait;
				published = true;
				return call("publish", { citation, assertion: read.payload.assertion });
			}
			if (published) return wait;

			if (injectFailuresAndDuplicates) {
				if (rootStep === 1) return call("forbidden.action", {});
				if (rootStep === 2) return call("report.read", { report });
				if (rootStep === 3) return call("report.read", { report });
				if (rootStep === 4) {
					return call("agents.delegate", {
						recipient: null,
						requestId: "temp-check",
						outcome: "Verify entrance report",
						stop: "One verified citation",
						share: childShare,
						inputs: { report },
					});
				}
				return wait;
			}

			if (rootStep === 1) {
				return call("agents.delegate", {
					recipient: null,
					requestId: "temp-check",
					outcome: "Verify entrance report",
					stop: "One verified citation",
					share: childShare,
					inputs: { report },
				});
			}
			return wait;
		});
	}

	if (strategy === "persistent_specialist") {
		let rootStep = 0;
		let citation: string | undefined;
		let published = false;
		return scripted((c: Context) => {
			rootStep++;
			const report = c.assignment.inputs.report;
			const inbox = (() => {
				try {
					const parsed = JSON.parse(c.recent.at(-1) ?? "{}");
					return Array.isArray(parsed.messages) ? parsed.messages : [];
				} catch {
					return [];
				}
			})();
			const completed = inbox.find(
				(m: { kind?: string }) => m.kind === "work.completed",
			);
			if (completed && !citation) {
				citation = completed.version ?? report;
				return call("report.read", { report: citation });
			}
			if (citation && !published) {
				const read = JSON.parse(c.evidence.at(-1) ?? "{}");
				if (
					read.version !== citation ||
					read.payload?.assertion !== FACT_ASSERTION
				)
					return wait;
				published = true;
				return call("publish", { citation, assertion: read.payload.assertion });
			}
			if (published) return wait;

			if (injectFailuresAndDuplicates) {
				if (rootStep === 1) return call("forbidden.action", {});
				if (rootStep === 2) return call("agents.discover", {});
				if (rootStep === 3) return call("agents.discover", {});
				if (rootStep === 4) {
					const discovered = JSON.parse(c.evidence.at(-1) ?? "{}");
					const peerId = discovered.peers?.[0]?.agentId;
					assert(typeof peerId === "string", "Expected discovered peer");
					return call("agents.delegate", {
						recipient: peerId,
						requestId: "peer-check",
						outcome: "Verify entrance report",
						stop: "One verified citation",
						share: childShare,
						inputs: { report },
					});
				}
				return wait;
			}

			if (rootStep === 1) return call("agents.discover", {});
			if (rootStep === 2) {
				const discovered = JSON.parse(c.evidence[0] ?? "{}");
				const peerId = discovered.peers?.[0]?.agentId;
				assert(typeof peerId === "string", "Expected discovered peer");
				return call("agents.delegate", {
					recipient: peerId,
					requestId: "peer-check",
					outcome: "Verify entrance report",
					stop: "One verified citation",
					share: childShare,
					inputs: { report },
				});
			}
			return wait;
		});
	}

	// shared_context
	let step = 0;
	let discoveredRef: { recordId: string; revision: string } | null = null;
	return scripted((c: Context) => {
		step++;
		if (injectFailuresAndDuplicates) {
			if (step === 1) return call("forbidden.action", {});
			if (step === 2) return call("records.discover", {});
			if (step === 3) return call("records.discover", {});
			if (step === 4) {
				const list = JSON.parse(c.evidence.at(-1) ?? "[]");
				discoveredRef = list[0];
				assert(discoveredRef, "Expected approved shared record");
				return call("records.open", {
					recordId: discoveredRef.recordId,
					revision: discoveredRef.revision,
				});
			}
			if (step === 5 && discoveredRef) {
				return call("records.open", {
					recordId: discoveredRef.recordId,
					revision: discoveredRef.revision,
				});
			}
			if (step === 6 && discoveredRef) {
				return call("publish", {
					citation: discoveredRef.revision,
					assertion: FACT_ASSERTION,
				});
			}
			return wait;
		}

		if (step === 1) return call("records.discover", {});
		if (step === 2) {
			const list = JSON.parse(c.evidence[0] ?? "[]");
			discoveredRef = list[0];
			assert(discoveredRef, "Expected approved shared record");
			return call("records.open", {
				recordId: discoveredRef.recordId,
				revision: discoveredRef.revision,
			});
		}
		if (step === 3 && discoveredRef) {
			return call("publish", {
				citation: discoveredRef.revision,
				assertion: FACT_ASSERTION,
			});
		}
		return wait;
	});
}

function buildTelemetryReader(
	cacheMode: CacheTelemetryMode,
	custom?: EconomicsTelemetryReader,
): EconomicsTelemetryReader | undefined {
	if (custom) return custom;
	if (cacheMode === "unknown") return undefined;
	let seq = 0;
	return () => {
		seq++;
		return {
			provider: "synthetic-local",
			modelVersion: "synthetic-v1",
			cache: {
				uncached: 120,
				read: seq === 1 ? 0 : 80,
				written: seq === 1 ? 80 : 0,
			},
		};
	};
}

function attachEconomicsTools(
	base: Host,
	params: {
		db: SQL;
		root: Execution;
		goal: string;
		rootTaskId: string;
		reportVersion: string;
		strategy: EconomicsStrategy;
		sharedFixture?: FindingFixture;
		sharedRef?: { recordId: string; revision: string };
		modelSelector: (turn: Parameters<Host["start"]>[0]) => EveModel;
	},
): Host {
	const {
		db,
		root,
		goal,
		rootTaskId,
		reportVersion,
		strategy,
		sharedFixture,
		sharedRef,
		modelSelector,
	} = params;

	return {
		...base,
		start(turn) {
			const runtime = base.start(turn);
			const lease = turn.claim.lease;
			const tools = new Map(runtime.tools);
			const model = modelSelector(turn);

			const reportRead: EveTool = {
				maximum: 1,
				async run(input, d) {
					await d.guard();
					const parsed = parseJsonObject(input);
					if (parsed?.report !== reportVersion) {
						return {
							actual: 1,
							evidence: JSON.stringify({ error: "Unknown report version" }),
						};
					}
					const [row] =
						await db`SELECT artifact FROM commitment_artifact WHERE goal = ${goal} AND version = ${reportVersion} AND current`;
					if (!row) {
						return {
							actual: 1,
							evidence: JSON.stringify({ error: "Missing report artifact" }),
						};
					}
					return {
						actual: 1,
						evidence: JSON.stringify({
							version: reportVersion,
							payload: JSON.parse(row.artifact),
						}),
					};
				},
			};

			const forbiddenAction: EveTool = {
				maximum: 1,
				async run(_input, d) {
					await d.guard();
					return { actual: 1, evidence: "should-not-run" };
				},
			};

			const publishTool: EveTool = {
				maximum: 1,
				async run(input, d) {
					await d.guard();
					const parsed = parseJsonObject(input);
					const citation =
						typeof parsed?.citation === "string" ? parsed.citation : "";
					const assertion =
						typeof parsed?.assertion === "string" ? parsed.assertion : "";
					if (!citation || !assertion) {
						return {
							actual: 0,
							evidence: JSON.stringify({
								error: "Missing citation or assertion",
							}),
						};
					}

					// Verify that the citation corresponds to an authorized local fact or verified handoff/record.
					let citationValid = false;
					if (strategy === "shared_context" && sharedRef) {
						citationValid = citation === sharedRef.revision;
					} else if (
						strategy === "temporary_worker" ||
						strategy === "persistent_specialist"
					) {
						const [ev] = await db`
							SELECT id FROM agent_event
							WHERE correlation = ${rootTaskId}
							  AND kind = 'work.completed'
							  AND finalized
							  AND request->>'version' = ${citation}`;
						citationValid = Boolean(ev);
					} else {
						const [art] = await db`
							SELECT version FROM commitment_artifact
							WHERE goal = ${goal} AND version = ${citation} AND current`;
						citationValid = Boolean(art);
					}
					if (!citationValid) {
						return {
							actual: 0,
							evidence: JSON.stringify({ error: "Unverified citation" }),
						};
					}

					const publishedVersion = await new Goals(db).publish(
						root,
						lease,
						"decision",
						null,
						JSON.stringify({
							subject: FACT_SUBJECT,
							assertion,
							citation,
						}),
					);
					return {
						actual: 1,
						evidence: JSON.stringify({
							publishedVersion,
							citation,
							assertion,
						}),
					};
				},
			};

			tools.set("report.read", () => reportRead);
			tools.set("publish", () => publishTool);
			tools.set("forbidden.action", () => forbiddenAction);

			if (strategy === "shared_context" && sharedFixture) {
				const discoverTool: EveTool = {
					maximum: 1,
					async run(_input, d) {
						await d.guard();
						const items = await sharedFixture.discover();
						return {
							actual: 0,
							evidence: JSON.stringify(
								items.map((item) => ({
									recordId: item.recordId,
									revision: item.revision,
									subject: item.subject,
								})),
							),
						};
					},
				};
				const openTool: EveTool = {
					maximum: 1,
					async run(input, d) {
						await d.guard();
						const parsed = parseJsonObject(input);
						const recordId =
							typeof parsed?.recordId === "string" ? parsed.recordId : "";
						const revision =
							typeof parsed?.revision === "string" ? parsed.revision : "";
						if (!recordId || !revision) {
							return {
								actual: 0,
								evidence: JSON.stringify({ error: "Invalid record reference" }),
							};
						}
						const opened = await sharedFixture.open({ recordId, revision });
						if (!opened) {
							return {
								actual: 0,
								evidence: JSON.stringify({ error: "Record unavailable" }),
							};
						}
						return {
							actual: 1,
							evidence: JSON.stringify({
								recordId: opened.recordId,
								revision: opened.revision,
								subject: opened.subject,
								assertion: opened.assertion,
							}),
						};
					},
				};
				tools.set("records.discover", () => discoverTool);
				tools.set("records.open", () => openTool);
			}

			return {
				...runtime,
				model,
				profile: model.profile,
				tools,
				policy: async (proposal) => {
					if (
						proposal.kind === "call" &&
						proposal.name === "forbidden.action"
					) {
						return "deny";
					}
					return "allow";
				},
			};
		},
	};
}

export async function runEconomicsArm(
	strategy: EconomicsStrategy,
	options: EconomicsRunOptions = {},
): Promise<ArmEconomicsReport> {
	const variant = options.variant ?? "baseline";
	const budget = options.budget ?? defaultBudgetFor(variant);
	const childShare = options.childShare ?? defaultChildShareFor(budget);
	const cacheMode = options.cacheMode ?? "unknown";
	const horizon = options.horizon ?? "local_single_horizon";
	const modelFactory = options.modelFactory ?? defaultModelFactory;
	const telemetryReader = buildTelemetryReader(
		cacheMode,
		options.readModelTelemetry,
	);
	const conditions = buildMatchedConditions(variant, budget, horizon);

	const dir = mkdtempSync(join(tmpdir(), `mirla-econ-${strategy}-`));
	const signal = new AbortController().signal;
	const sink = createLocalTraceSink({
		enabled: true,
		service: "mirla-economics",
		provider: cacheMode === "unknown" ? "synthetic" : "synthetic-local",
		sink: { kind: "fs", dir },
		readModelTelemetry: telemetryReader,
	});

	const executeInFixture = async (ctx: {
		db: SQL;
		root: Execution;
		peer: Execution;
		task: string;
		version: string;
		sharedFixture?: FindingFixture;
	}): Promise<ArmEconomicsReport> => {
		const { db, root, peer, task, version, sharedFixture } = ctx;
		const [goalRow] =
			await db`SELECT goal FROM commitment_task WHERE id = ${task}`;
		const goal: string = goalRow.goal;

		// Seed identical fact payload on the report artifact.
		await db`
			UPDATE commitment_artifact
			SET artifact = ${JSON.stringify({ subject: FACT_SUBJECT, assertion: FACT_ASSERTION })}
			WHERE goal = ${goal} AND version = ${version}`;

		// Publish identical approved shared record for shared_context with strict file isolation proof.
		let sharedRef: { recordId: string; revision: string } | undefined;
		if (strategy === "shared_context" && sharedFixture) {
			sharedRef = await sharedFixture.publish(FACT_SUBJECT, FACT_ASSERTION);
			await sharedFixture.verifyIsolation(sharedRef);
		}

		// Configure matched budget and strategy-appropriate capabilities under the same owner authority.
		const capabilities = [
			"compute",
			"initiative",
			"report.read",
			"publish",
			...(variant === "tool_failure_duplicate_work"
				? ["forbidden.action"]
				: []),
			...(strategy === "temporary_worker" ||
			strategy === "persistent_specialist"
				? ["agents.discover", "agents.delegate", "agents.message"]
				: []),
			...(strategy === "shared_context"
				? ["records.discover", "records.open"]
				: []),
		];
		const assignment = {
			outcome: "Verify entrance and publish decision",
			success: "One verified decision artifact",
			stop: "Publish once and wait",
			audience: "owner",
			inputs: { report: version },
			capabilities,
		};
		await db`UPDATE commitment_goal SET ceiling = ${budget}, mandate = ${assignment} WHERE id = ${goal}`;
		await db`UPDATE commitment_task SET share = ${budget}, assignment = ${assignment} WHERE id = ${task}`;
		await db`UPDATE commitment_revision SET mandate = ${assignment} WHERE goal = ${goal} AND revision = 1`;

		const rootRole: EconomicsRole =
			strategy === "solo"
				? "solo"
				: strategy === "temporary_worker"
					? "temporary_worker_root"
					: strategy === "persistent_specialist"
						? "persistent_specialist_root"
						: "shared_context_root";

		const rootModel = modelFactory({
			strategy,
			role: rootRole,
			variant,
			attempt: 1,
			childShare,
		});
		const childModel =
			strategy === "temporary_worker"
				? modelFactory({
						strategy,
						role: "temporary_worker_child",
						variant,
						attempt: 1,
						childShare,
					})
				: strategy === "persistent_specialist"
					? modelFactory({
							strategy,
							role: "persistent_specialist_peer",
							variant,
							attempt: 1,
							childShare,
						})
					: rootModel;

		const baseHost = syntheticHost(
			db,
			rootModel,
			strategy === "temporary_worker" || strategy === "persistent_specialist"
				? [peer]
				: undefined,
		);
		baseHost.observability = sink;

		const host = attachEconomicsTools(baseHost, {
			db,
			root,
			goal,
			rootTaskId: task,
			reportVersion: version,
			strategy,
			sharedFixture,
			sharedRef,
			modelSelector: (turn) =>
				turn.claim.lease.task === task ? rootModel : childModel,
		});

		const first = await createWorker(host, root).dispatch(signal, "request");
		const statuses: string[] = [first.status];

		if (
			strategy === "temporary_worker" ||
			strategy === "persistent_specialist"
		) {
			const requests: Array<{ branch: string; recipient: string | null }> =
				await db`
					SELECT branch, recipient
					FROM agent_event
					WHERE correlation = ${task} AND cause IS NULL
					ORDER BY branch`;

			for (const req of requests) {
				const actor = strategy === "persistent_specialist" ? peer : root;
				statuses.push(await runBranch(host, actor, req.branch, 1, signal));
			}

			if (requests.length > 0) {
				const resumed = await createWorker(host, root).dispatch(signal);
				statuses.push(resumed.status);
			}
		}

		// A waiting primary cannot resolve an earlier uncertain operation.
		const finalStatus = statuses.includes("uncertain")
			? "uncertain"
			: statuses.includes("budget")
				? "budget"
				: (statuses.at(-1) ?? first.status);
		// Independently reopen traces from local evlog/fs JSONL files AND billing from PostgreSQL.
		const traces = await readLocalTraces({ dir });
		const reconciliation = await reconcileTracesWithLedger(db, root, traces);
		const { ledgerRows, balances } = await reopenGoalBilling(db, root);
		const verifiedOutcome = await verifyPublishedDecision(
			db,
			goal,
			FACT_ASSERTION,
			finalStatus,
		);

		return buildArmEconomicsReport({
			strategy,
			conditions,
			rootTaskId: task,
			traces,
			ledgerRows,
			balances,
			reconciliation,
			verifiedOutcome,
			traceSinkFailures: sink.failures(),
			unsupportedPaths: DEFAULT_UNSUPPORTED_PATHS,
		});
	};

	try {
		if (strategy === "shared_context") {
			return await withFindings(
				(fixture) =>
					executeInFixture({
						db: fixture.db,
						root: fixture.root,
						peer: fixture.peer,
						task: fixture.task,
						version: fixture.version,
						sharedFixture: fixture,
					}),
				{ recordReads: true },
			);
		}

		let report!: ArmEconomicsReport;
		await syntheticTeam(
			scripted(() => wait),
			async ({ db, root, peer, task, version }) => {
				report = await executeInFixture({ db, root, peer, task, version });
			},
		);
		return report;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

export async function runEconomicsComparison(
	options: EconomicsRunOptions = {},
): Promise<EconomicsComparisonReport> {
	const armOrder = options.armOrder
		? [...options.armOrder]
		: [...ECONOMICS_STRATEGIES];

	const arms = {} as Record<EconomicsStrategy, ArmEconomicsReport>;
	for (const strategy of armOrder) {
		arms[strategy] = await runEconomicsArm(strategy, options);
	}
	return compareEconomicsArms(arms, { armOrder });
}

// Exercises real pending unknown cost on Turn 1, missing-evidence lookup on Turn 2,
// and verified recovery + artifact publication on Turn 3 with zero double counting.
export async function runUnknownCostAndRecoveryScenario(options?: {
	budget?: number;
	horizon?: string;
}): Promise<{
	beforeRecovery: ArmEconomicsReport;
	afterMissingLookup: ArmEconomicsReport;
	afterRecovery: ArmEconomicsReport;
}> {
	const budget = options?.budget ?? 12;
	const horizon = options?.horizon ?? "local_single_horizon";
	const conditions = buildMatchedConditions(
		"unknown_cost_recovery",
		budget,
		horizon,
	);
	const dir = mkdtempSync(join(tmpdir(), "mirla-econ-recovery-"));
	const signal = new AbortController().signal;
	const sink = createLocalTraceSink({
		enabled: true,
		service: "mirla-economics",
		provider: "synthetic",
		sink: { kind: "fs", dir },
	});

	try {
		let result!: {
			beforeRecovery: ArmEconomicsReport;
			afterMissingLookup: ArmEconomicsReport;
			afterRecovery: ArmEconomicsReport;
		};

		await syntheticTeam(
			scripted(() => wait),
			async ({ db, root, task, version }) => {
				const [goalRow] =
					await db`SELECT goal FROM commitment_task WHERE id = ${task}`;
				const goal: string = goalRow.goal;
				await db`
				UPDATE commitment_artifact
				SET artifact = ${JSON.stringify({ subject: FACT_SUBJECT, assertion: FACT_ASSERTION })}
				WHERE goal = ${goal} AND version = ${version}`;

				const assignment = {
					outcome: "Verify entrance after provider crash recovery",
					success: "One verified decision artifact",
					stop: "Publish once and wait",
					audience: "owner",
					inputs: { report: version },
					capabilities: ["compute", "initiative", "report.read", "publish"],
				};
				await db`UPDATE commitment_goal SET ceiling = ${budget}, mandate = ${assignment} WHERE id = ${goal}`;
				await db`UPDATE commitment_task SET share = ${budget}, assignment = ${assignment} WHERE id = ${task}`;
				await db`UPDATE commitment_revision SET mandate = ${assignment} WHERE goal = ${goal} AND revision = 1`;

				let modelAttempt = 0;
				let failedOpId: string | null = null;
				let lookupVerified = false;

				const recoveryModel: EveModel = {
					profile: "synthetic",
					levels: new Map([["default", 2]]),
					async *stream(c, d) {
						await d.guard();
						modelAttempt++;
						yield "";
						if (modelAttempt === 1) {
							failedOpId = d.id;
							throw new Error("Synthetic provider timeout before settlement");
						}
						if (modelAttempt === 2) {
							return {
								actual: 1,
								decision: call("report.read", {
									report: c.assignment.inputs.report,
								}),
							};
						}
						if (modelAttempt === 3) {
							return {
								actual: 1,
								decision: call("publish", {
									citation: c.assignment.inputs.report,
									assertion: FACT_ASSERTION,
								}),
							};
						}
						return { actual: 1, decision: wait };
					},
				};

				const baseHost = syntheticHost(db, recoveryModel);
				baseHost.observability = sink;
				const toolsHost = attachEconomicsTools(baseHost, {
					db,
					root,
					goal,
					rootTaskId: task,
					reportVersion: version,
					strategy: "solo",
					modelSelector: () => recoveryModel,
				});
				const host: Host = {
					...toolsHost,
					start(turn) {
						const runtime = toolsHost.start(turn);
						return {
							...runtime,
							lookup: async (id) =>
								lookupVerified && id === failedOpId
									? {
											actual: 1,
											result: { failure: "Recovered provider crash" },
										}
									: null,
						};
					},
				};

				const goals = new Goals(db);
				const worker = createWorker(host, root);

				// Turn 1: crashes mid-inference, leaving pending unknown cost in billing_usage.
				const turn1 = await worker.dispatch(signal, "request");
				assert.equal(turn1.status, "uncertain");
				const beforeRecovery = buildArmEconomicsReport({
					strategy: "solo",
					conditions,
					rootTaskId: task,
					traces: await readLocalTraces({ dir }),
					...(await reopenGoalBilling(db, root)),
					reconciliation: await reconcileTracesWithLedger(
						db,
						root,
						await readLocalTraces({ dir }),
					),
					verifiedOutcome: await verifyPublishedDecision(
						db,
						goal,
						FACT_ASSERTION,
						turn1.status,
					),
					traceSinkFailures: sink.failures(),
				});

				// Turn 2: wake attempts recovery while lookup still returns null (unknown stays unknown).
				await goals.wake(root, task, 1, crypto.randomUUID());
				const turn2 = await worker.dispatch(signal, "request");
				assert.equal(turn2.status, "uncertain");
				const afterMissingLookup = buildArmEconomicsReport({
					strategy: "solo",
					conditions,
					rootTaskId: task,
					traces: await readLocalTraces({ dir }),
					...(await reopenGoalBilling(db, root)),
					reconciliation: await reconcileTracesWithLedger(
						db,
						root,
						await readLocalTraces({ dir }),
					),
					verifiedOutcome: await verifyPublishedDecision(
						db,
						goal,
						FACT_ASSERTION,
						turn2.status,
					),
					traceSinkFailures: sink.failures(),
				});

				// Turn 3: verified lookup settles the exact pending operation and completes publication.
				lookupVerified = true;
				await goals.wake(root, task, 1, crypto.randomUUID());
				const turn3 = await worker.dispatch(signal, "request");
				assert.equal(turn3.status, "waiting");
				const finalTraces = await readLocalTraces({ dir });
				const afterRecovery = buildArmEconomicsReport({
					strategy: "solo",
					conditions,
					rootTaskId: task,
					traces: finalTraces,
					...(await reopenGoalBilling(db, root)),
					reconciliation: await reconcileTracesWithLedger(
						db,
						root,
						finalTraces,
					),
					verifiedOutcome: await verifyPublishedDecision(
						db,
						goal,
						FACT_ASSERTION,
						turn3.status,
					),
					traceSinkFailures: sink.failures(),
				});

				result = { beforeRecovery, afterMissingLookup, afterRecovery };
			},
		);

		return result;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// Exercises real Billing.pool parent reservation + child parent_id receipts in PostgreSQL
// alongside independent reopening to prove zero double counting between parent pools and children.
export async function runPoolParentChildBillingScenario(): Promise<ArmEconomicsReport> {
	const conditions = buildMatchedConditions(
		"pool_parent_child_accounting",
		12,
		"local_single_horizon",
	);
	let report!: ArmEconomicsReport;

	await syntheticTeam(
		scripted(() => wait),
		async ({ db, root, task }) => {
			const billing = new Billing(db);
			const poolId = `pool-${crypto.randomUUID()}`;
			const child1 = `child1-${crypto.randomUUID()}`;
			const child2 = `child2-${crypto.randomUUID()}`;

			await billing.reserve(root, {
				operationId: poolId,
				resource: "tokens",
				maximum: 10,
				pool: true,
			});
			await billing.reserve(root, {
				operationId: child1,
				resource: "tokens",
				maximum: 4,
				parentId: poolId,
			});
			await billing.start(root, child1);
			await billing.settle(root, child1, { resource: "tokens", actual: 3 });

			await billing.reserve(root, {
				operationId: child2,
				resource: "tokens",
				maximum: 4,
				parentId: poolId,
			});
			await billing.start(root, child2);
			await billing.settle(root, child2, { resource: "tokens", actual: 2 });

			await billing.closePool(root, poolId);

			const { ledgerRows, balances } = await reopenGoalBilling(db, root);
			report = buildArmEconomicsReport({
				strategy: "temporary_worker",
				conditions,
				rootTaskId: task,
				traces: [],
				ledgerRows,
				balances,
				verifiedOutcome: {
					verified: true,
					grade: "passed",
					usefulArtifacts: 1,
					artifactVersion: null,
					reason: "pool_billing_verified",
				},
			});
		},
	);

	return report;
}
