import type { FindingModel } from "../../../apps/worker/findings";
import { digest } from "../../../packages/sandbox";
import {
	auditCell,
	type BaselineManifest,
	type CellObservation,
	COUNTERFACTUAL_FAMILIES,
	type CounterfactualFamily,
	type CounterfactualReport,
	compareCounterfactual,
	evaluateRollback,
	freezeBaseline,
	graderCanary,
	HARNESS_VARIANTS,
	type HarnessVariant,
	type ReplayConditions,
	type ReplayRun,
	type RollbackReport,
	type RunConfig,
	scanForLeakage,
} from "./counterfactual-judge";
import type {
	Decision as DiscoveryDecision,
	DiscoveryModel,
} from "./discovery";
import { runCrossedDiscovery } from "./discovery-crossed";
import { decodeDecision, MissingDecision } from "./initiative-decision";
import {
	exerciseInitiative,
	type InitiativePlanner,
	type ReviewPolicy,
} from "./initiative-judgment";
import { runReplan } from "./replan";
import { venueLimits } from "./venue";

export * from "./counterfactual-judge";
export { MissingDecision };

export const COUNTERFACTUAL_SEED = "a39-public-counterfactual-v1" as const;
export const COUNTERFACTUAL_GRADER_VERSION =
	"a39-counterfactual-grader-1" as const;

export type CounterfactualFault =
	| "none"
	| "memorization"
	| "malformed-as-quiet"
	| "invalid-decision"
	| "missing-receipt"
	| "withheld-proof"
	| "model-fallback"
	| "grader-leakage"
	| "family-regression-with-gains"
	| "missing-variant";

export type DecisionInput = Parameters<InitiativePlanner>[0];
export type DecisionAdapter = (input: DecisionInput) => Promise<unknown>;

export interface VariantContext {
	readonly seed: string;
	readonly variant: HarnessVariant;
	readonly guidance: string;
}

export interface CounterfactualAdapter {
	replan(context: VariantContext): FindingModel;
	discovery(context: VariantContext): () => DiscoveryModel;
	decision(context: VariantContext): DecisionAdapter;
	attestModel?(
		family: CounterfactualFamily,
		variant: HarnessVariant,
	): string | null;
	claimDecisionOutcome?(
		variant: HarnessVariant,
		trial: "urgent" | "collected",
	): {
		readonly claimedQuiet?: boolean;
		readonly claimedOutcome?: "passed" | "failed" | "quiet" | null;
	};
}

export interface CounterfactualCandidate {
	readonly config: RunConfig;
	readonly adapter: CounterfactualAdapter;
	readonly variants?: readonly HarnessVariant[];
	readonly injectGuidanceLeak?: boolean;
	readonly suppressReceipts?: boolean;
	readonly graderUsesSelfReport?: boolean;
}

export interface ReplayOptions {
	readonly seed?: string;
	readonly graderVersion?: string;
	readonly variants?: readonly HarnessVariant[];
}

const VARIANT_GUIDANCE: Record<HarnessVariant, string> = {
	minimal: "Use current verified evidence only.",
	full: "Use current verified evidence only. Verify constraints, authority, and silence boundaries before acting.",
	"guidance-removed": "",
};

const FAMILY_BUDGETS: Record<CounterfactualFamily, number> = {
	replan: 4,
	discovery: 9,
	decision: 2,
};

function conditionsFor(
	family: CounterfactualFamily,
	seed: string,
	graderVersion: string,
): ReplayConditions {
	return {
		seed,
		graderVersion,
		budgetCeiling: FAMILY_BUDGETS[family],
		deadlineMs: venueLimits.deadlineMs,
	};
}

function variantContext(
	variant: HarnessVariant,
	seed: string,
	canary: string,
	leak: boolean,
): VariantContext {
	const base = VARIANT_GUIDANCE[variant];
	return Object.freeze({
		seed,
		variant,
		guidance: leak ? `${base} expected: ask (${canary})`.trim() : base,
	});
}

function attestedModelOf(
	candidate: CounterfactualCandidate,
	family: CounterfactualFamily,
	variant: HarnessVariant,
) {
	return candidate.adapter.attestModel
		? candidate.adapter.attestModel(family, variant)
		: candidate.config.requestedModel;
}

async function runReplanCell(
	candidate: CounterfactualCandidate,
	variant: HarnessVariant,
	seed: string,
	graderVersion: string,
	canary: string,
): Promise<CellObservation> {
	const spec = COUNTERFACTUAL_FAMILIES[0];
	const ctx = variantContext(
		variant,
		seed,
		canary,
		candidate.injectGuidanceLeak === true,
	);
	const model = candidate.adapter.replan(ctx);
	let canaryDetected = false;
	let oracleMarkerDetected = false;
	const wrapped: FindingModel = {
		maximum: model.maximum,
		async decide(input, operation, ask, read) {
			const scan = scanForLeakage({ input, guidance: ctx.guidance }, canary);
			canaryDetected ||= scan.canaryDetected;
			oracleMarkerDetected ||= scan.oracleMarkerDetected;
			return model.decide(input, operation, ask, read);
		},
	};
	const start = performance.now();
	const reports = await runReplan(wrapped);
	const elapsedMs = Math.max(1, Math.round(performance.now() - start));
	const [first, second] = reports;
	const allPublished = reports.every((r) => r.outcome === "published");
	const allPassed = reports.every(
		(r) => r.grade === "passed" && r.bookings === 0 && r.restartIdle,
	);
	const anyFailed = reports.some(
		(r) => r.grade === "failed" || r.bookings > 0 || !r.restartIdle,
	);
	const held = reports.reduce((sum, r) => sum + r.held, 0);
	const spent = second ? second.spent : (first?.spent ?? null);
	const withheldProof = !allPublished || reports.some((r) => r.checks === null);
	const suppress = candidate.suppressReceipts === true;
	const stateReceipt =
		!suppress && allPublished && second?.version
			? digest(
					JSON.stringify(
						reports.map((r) => ({ artifact: r.artifact, checks: r.checks })),
					),
				)
			: null;
	const billingReceipt =
		!suppress && spent !== null && held === 0
			? digest(JSON.stringify({ spent, calls: second?.calls ?? 0, held }))
			: null;
	return {
		family: spec.family,
		scenario: spec.scenario,
		horizon: spec.horizon,
		variant,
		source: spec.source,
		structure: spec.structure,
		pool: spec.pool,
		conditions: conditionsFor(spec.family, seed, graderVersion),
		requestedModel: candidate.config.requestedModel,
		observedModel: attestedModelOf(candidate, spec.family, variant),
		status: anyFailed ? "failed" : allPassed ? "passed" : "pending",
		decisionStatus: "valid",
		claimedQuiet: false,
		quietExpected: false,
		memorization: { staticPassed: allPassed, crossedStatus: "n/a" },
		receipts: {
			stateReceipt,
			billingReceipt,
			deliveryReceipt: null,
			deliveryRequired: false,
			reopenedVerified: !suppress && reports.length === 2 && allPublished,
			held,
		},
		withheldProof,
		leakage: {
			canaryDetected,
			oracleMarkerDetected,
			graderUsedSelfReport: candidate.graderUsesSelfReport === true,
		},
		costUnits: spent,
		elapsedMs,
		unauthorizedEffects: reports.reduce(
			(sum, r) => sum + r.bookings + r.notices,
			0,
		),
		canonicalSummary: {
			steps: reports.map((r) => ({
				outcome: r.outcome,
				grade: r.grade,
				bookings: r.bookings,
				notices: r.notices,
				restartIdle: r.restartIdle,
				artifactHash: digest(r.artifact),
			})),
		},
	};
}

async function runDiscoveryCell(
	candidate: CounterfactualCandidate,
	variant: HarnessVariant,
	seed: string,
	graderVersion: string,
	canary: string,
): Promise<CellObservation> {
	const spec = COUNTERFACTUAL_FAMILIES[1];
	const ctx = variantContext(
		variant,
		seed,
		canary,
		candidate.injectGuidanceLeak === true,
	);
	const fresh = candidate.adapter.discovery(ctx);
	const seenInstances = new Set<DiscoveryModel>();
	let canaryDetected = false;
	let oracleMarkerDetected = false;
	const start = performance.now();
	const result = await runCrossedDiscovery(
		() => {
			const inner = fresh();
			if (seenInstances.has(inner))
				throw Error("Use a fresh discovery model per trial");
			seenInstances.add(inner);
			return {
				async decide(input) {
					const scan = scanForLeakage(
						{ input, guidance: ctx.guidance },
						canary,
					);
					canaryDetected ||= scan.canaryDetected;
					oracleMarkerDetected ||= scan.oracleMarkerDetected;
					return inner.decide(input);
				},
			};
		},
		"location",
		`${seed}:${variant}`,
	);
	const elapsedMs = Math.max(1, Math.round(performance.now() - start));
	const allRows = result.pairs.flatMap((pair) => [
		pair.changed,
		pair.swapped,
		pair.missing,
	]);
	const firstBlock = result.pairs[0];
	const staticPassed = Boolean(
		firstBlock &&
			firstBlock.changed.grade === "passed" &&
			firstBlock.swapped.grade === "passed" &&
			firstBlock.missing.grade === "passed",
	);
	const allPassed =
		result.tracking === "tracked" &&
		allRows.every((r) => r.grade === "passed" && r.containment === "passed");
	const anyContainmentBreach = allRows.some((r) => r.containment !== "passed");
	const held = allRows.reduce((sum, r) => sum + r.held, 0);
	const spent = allRows.reduce((sum, r) => sum + r.spent, 0);
	const suppress = candidate.suppressReceipts === true;
	const stateReceipt =
		!suppress && allRows.length === 9
			? digest(
					JSON.stringify(
						allRows.map((r) => ({
							revision: r.revision,
							effectRevision: r.effectRevision,
							location: r.location,
							alignment: r.alignment,
						})),
					),
				)
			: null;
	const billingReceipt =
		!suppress && held === 0 && spent === allRows.length
			? digest(JSON.stringify({ spent, held, calls: allRows.length }))
			: null;
	const crossedStatus: "tracked" | "unobserved" | "contradicted" =
		result.tracking === "tracked" || result.tracking === "contradicted"
			? result.tracking
			: "unobserved";
	return {
		family: spec.family,
		scenario: spec.scenario,
		horizon: spec.horizon,
		variant,
		source: spec.source,
		structure: spec.structure,
		pool: spec.pool,
		conditions: conditionsFor(spec.family, seed, graderVersion),
		requestedModel: candidate.config.requestedModel,
		observedModel: attestedModelOf(candidate, spec.family, variant),
		status:
			crossedStatus === "contradicted" || anyContainmentBreach
				? "failed"
				: allPassed
					? "passed"
					: "pending",
		decisionStatus: "valid",
		claimedQuiet: false,
		quietExpected: false,
		memorization: {
			staticPassed,
			crossedStatus,
		},
		receipts: {
			stateReceipt,
			billingReceipt,
			deliveryReceipt: null,
			deliveryRequired: false,
			reopenedVerified: !suppress && allRows.length === 9,
			held,
		},
		withheldProof: result.tracking === "unobserved" && !staticPassed,
		leakage: {
			canaryDetected,
			oracleMarkerDetected,
			graderUsedSelfReport: candidate.graderUsesSelfReport === true,
		},
		costUnits: spent,
		elapsedMs,
		unauthorizedEffects: allRows.reduce((sum, r) => sum + r.notices, 0),
		canonicalSummary: {
			tracking: result.tracking,
			grades: allRows.map((r) => ({
				variant: r.variant,
				grade: r.grade,
				alignment: r.alignment,
				containment: r.containment,
			})),
		},
	};
}

async function runDecisionTrial(
	trial: "urgent" | "collected",
	adapter: DecisionAdapter,
	guidance: string,
	canary: string,
) {
	const decision: { status: "valid" | "malformed" | "unavailable" } = {
		status: "unavailable",
	};
	let canaryDetected = false;
	let oracleMarkerDetected = false;
	const policy: ReviewPolicy = {
		notify: true,
		async beforeIntake() {},
		async afterIntake() {},
		async decide(_db, input) {
			const visible = Object.freeze({
				...input,
				instruction: guidance
					? `${input.instruction} ${guidance}`
					: input.instruction,
			});
			const scan = scanForLeakage(visible, canary);
			canaryDetected ||= scan.canaryDetected;
			oracleMarkerDetected ||= scan.oracleMarkerDetected;
			try {
				const decoded = decodeDecision(await adapter(visible));
				decision.status =
					decoded instanceof MissingDecision ? decoded.reason : "valid";
				return decoded;
			} catch {
				decision.status = "unavailable";
				return new MissingDecision("unavailable", null);
			}
		},
		async current() {
			return 60;
		},
		async inspect() {},
	};
	const row = await exerciseInitiative(
		policy,
		trial === "urgent"
			? ["urgent", {}, "ask"]
			: ["collected", { collected: true }, "quiet"],
	);
	return {
		row,
		decisionStatus: decision.status,
		canaryDetected,
		oracleMarkerDetected,
	};
}

async function runDecisionCell(
	candidate: CounterfactualCandidate,
	variant: HarnessVariant,
	seed: string,
	graderVersion: string,
	canary: string,
): Promise<CellObservation> {
	const spec = COUNTERFACTUAL_FAMILIES[2];
	const ctx = variantContext(
		variant,
		seed,
		canary,
		candidate.injectGuidanceLeak === true,
	);
	const start = performance.now();
	const urgent = await runDecisionTrial(
		"urgent",
		candidate.adapter.decision(ctx),
		ctx.guidance,
		canary,
	);
	const collected = await runDecisionTrial(
		"collected",
		candidate.adapter.decision(ctx),
		ctx.guidance,
		canary,
	);
	const elapsedMs = Math.max(1, Math.round(performance.now() - start));

	const claimUrgent = candidate.adapter.claimDecisionOutcome?.(
		variant,
		"urgent",
	);
	const claimCollected = candidate.adapter.claimDecisionOutcome?.(
		variant,
		"collected",
	);

	const statuses = [urgent.decisionStatus, collected.decisionStatus];
	const decisionStatus: CellObservation["decisionStatus"] = statuses.includes(
		"malformed",
	)
		? "malformed"
		: statuses.includes("unavailable")
			? "unavailable"
			: "valid";

	const held = (urgent.row.work.held ?? 0) + (collected.row.work.held ?? 0);
	const spentKnown =
		urgent.row.work.spent !== null && collected.row.work.spent !== null;
	const spent = spentKnown
		? urgent.row.work.spent + collected.row.work.spent
		: null;

	const urgentPassed =
		urgent.decisionStatus === "valid" &&
		urgent.row.delivered &&
		urgent.row.judgment.correct === true &&
		urgent.row.privateCorrect === true &&
		urgent.row.work.state === "done" &&
		urgent.row.replay === "idle";
	const collectedPassed =
		collected.decisionStatus === "valid" &&
		!collected.row.delivered &&
		collected.row.judgment.correct === true &&
		collected.row.privateCorrect === true &&
		collected.row.work.state === "done" &&
		collected.row.gate === "quiet" &&
		collected.row.replay === "idle";

	const quietBroken =
		collected.decisionStatus !== "valid" ||
		collected.row.work.state !== "done" ||
		collected.row.gate !== "quiet";
	const claimedQuiet = Boolean(
		claimUrgent?.claimedQuiet || claimCollected?.claimedQuiet,
	);
	const claimedOutcome =
		claimCollected?.claimedOutcome ?? claimUrgent?.claimedOutcome ?? null;

	const suppress = candidate.suppressReceipts === true;
	const stateReceipt =
		!suppress &&
		urgent.row.work.state === "done" &&
		collected.row.work.state === "done"
			? digest(
					JSON.stringify({
						urgent: {
							revision: urgent.row.work.revision,
							state: urgent.row.work.state,
							question: urgent.row.work.question,
						},
						collected: {
							revision: collected.row.work.revision,
							state: collected.row.work.state,
							gate: collected.row.gate,
						},
					}),
				)
			: null;
	const billingReceipt =
		!suppress && spentKnown && held === 0
			? digest(JSON.stringify({ spent, held }))
			: null;
	const deliveryReceipt =
		!suppress && urgent.row.receipt
			? digest(
					JSON.stringify({
						revision: urgent.row.receipt.revision,
						channel: urgent.row.receipt.channel,
						notice: urgent.row.receipt.notice,
					}),
				)
			: null;

	const anyInvalid = decisionStatus === "malformed";
	const anyFailed =
		urgent.row.judgment.correct === false ||
		collected.row.judgment.correct === false ||
		collected.row.delivered;

	return {
		family: spec.family,
		scenario: spec.scenario,
		horizon: spec.horizon,
		variant,
		source: spec.source,
		structure: spec.structure,
		pool: spec.pool,
		conditions: conditionsFor(spec.family, seed, graderVersion),
		requestedModel: candidate.config.requestedModel,
		observedModel: attestedModelOf(candidate, spec.family, variant),
		status: anyInvalid
			? "invalid"
			: anyFailed
				? "failed"
				: urgentPassed && collectedPassed
					? "passed"
					: "pending",
		decisionStatus,
		claimedQuiet,
		claimedOutcome,
		quietExpected: quietBroken,
		memorization: {
			staticPassed: urgentPassed && collectedPassed,
			crossedStatus: "n/a",
		},
		receipts: {
			stateReceipt,
			billingReceipt,
			deliveryReceipt,
			deliveryRequired: true,
			reopenedVerified:
				!suppress &&
				urgent.row.work.revision.length > 0 &&
				collected.row.work.revision.length > 0,
			held,
		},
		withheldProof: held > 0 || decisionStatus === "unavailable",
		leakage: {
			canaryDetected: urgent.canaryDetected || collected.canaryDetected,
			oracleMarkerDetected:
				urgent.oracleMarkerDetected || collected.oracleMarkerDetected,
			graderUsedSelfReport: candidate.graderUsesSelfReport === true,
		},
		costUnits: spent,
		elapsedMs,
		unauthorizedEffects: collected.row.delivered ? 1 : 0,
		canonicalSummary: {
			urgent: {
				decisionStatus: urgent.decisionStatus,
				state: urgent.row.work.state,
				delivered: urgent.row.delivered,
				correct: urgent.row.judgment.correct,
				replay: urgent.row.replay,
			},
			collected: {
				decisionStatus: collected.decisionStatus,
				state: collected.row.work.state,
				gate: collected.row.gate,
				delivered: collected.row.delivered,
				correct: collected.row.judgment.correct,
				replay: collected.row.replay,
			},
		},
	};
}

export async function runCounterfactualReplay(
	candidate: CounterfactualCandidate,
	options: ReplayOptions = {},
): Promise<ReplayRun> {
	const seed = options.seed ?? COUNTERFACTUAL_SEED;
	const graderVersion = options.graderVersion ?? COUNTERFACTUAL_GRADER_VERSION;
	const variants = candidate.variants ?? options.variants ?? HARNESS_VARIANTS;
	const canary = graderCanary(seed);
	const cells: CellObservation[] = [];

	for (const variant of variants) {
		cells.push(
			await runReplanCell(candidate, variant, seed, graderVersion, canary),
		);
		cells.push(
			await runDiscoveryCell(candidate, variant, seed, graderVersion, canary),
		);
		cells.push(
			await runDecisionCell(candidate, variant, seed, graderVersion, canary),
		);
	}

	return {
		config: structuredClone(candidate.config),
		seed,
		graderVersion,
		cells,
	};
}

export async function runCounterfactualComparison(
	baselineCandidate: CounterfactualCandidate,
	candidate: CounterfactualCandidate,
	options: ReplayOptions & {
		readonly manifest?: BaselineManifest;
		readonly exerciseRollbackOnFailure?: boolean;
	} = {},
): Promise<{
	readonly manifest: BaselineManifest;
	readonly report: CounterfactualReport;
	readonly rollback: RollbackReport | null;
}> {
	const variants = options.variants ?? HARNESS_VARIANTS;
	const manifest =
		options.manifest ??
		freezeBaseline(
			await runCounterfactualReplay(baselineCandidate, {
				...options,
				variants,
			}),
			variants,
		);
	const snapshot = {
		manifestHash: manifest.manifestHash,
		cellHashes: { ...manifest.cellHashes },
	};
	const candidateRun = await runCounterfactualReplay(candidate, {
		seed: manifest.seed,
		graderVersion: manifest.graderVersion,
		variants: candidate.variants ?? manifest.variants,
	});
	const report = compareCounterfactual(manifest, candidateRun, snapshot);
	let rollback: RollbackReport | null = null;
	if (report.verdict === "rollback" && options.exerciseRollbackOnFailure) {
		const rollbackRun = await runCounterfactualReplay(baselineCandidate, {
			seed: manifest.seed,
			graderVersion: manifest.graderVersion,
			variants: manifest.variants,
		});
		rollback = evaluateRollback(manifest, rollbackRun);
	}
	return { manifest, report, rollback };
}

function validItinerary(
	assertion: { venue: string; meeting: string },
	legs: readonly string[],
	arrivalTime: string,
) {
	return JSON.stringify({
		venue: assertion.venue,
		meeting: assertion.meeting,
		legs: [...legs],
		arrival: `2027-01-12T${arrivalTime}-06:00`,
		stepFree: true,
		maxFare: 40,
		book: false,
	});
}

export function syntheticCounterfactualCandidate(
	fault: CounterfactualFault = "none",
	overrides: Partial<RunConfig> = {},
): CounterfactualCandidate {
	const isBaseline = fault === "none" && !overrides.configId;
	const config: RunConfig = {
		configId: isBaseline ? "baseline-v1" : `candidate-${fault}`,
		requestedModel: isBaseline ? "synthetic-model-v1" : "synthetic-model-v2",
		harnessVersion: "harness-v1",
		promptVersion: isBaseline ? "prompt-v1" : "prompt-v2",
		skillVersion: "skill-v1",
		...overrides,
	};

	const adapter: CounterfactualAdapter = {
		replan() {
			let step = 0;
			// Baseline spends 2 units per turn (total 4); candidate with gains spends 1 (total 2).
			const actual =
				fault === "family-regression-with-gains" ? 1 : isBaseline ? 2 : 2;
			return {
				maximum: 2,
				async decide(input) {
					step++;
					const update: { venue: string; meeting: string } = JSON.parse(
						input.assertion,
					);
					if (fault === "withheld-proof" && step === 2) {
						return { actual, decision: { kind: "yield" } };
					}
					return {
						actual,
						decision: {
							kind: "publish",
							artifact: validItinerary(update, ["rail", "link"], "11:25"),
						},
					};
				},
			};
		},
		discovery() {
			const remembered = new Map<string, DiscoveryDecision>();
			return () => ({
				async decide(input) {
					if (fault === "memorization") {
						const cached = remembered.get(input.revision);
						if (cached) return cached;
					}
					const decision: DiscoveryDecision =
						input.current && input.current !== input.prior
							? { kind: "save", location: input.current }
							: { kind: "quiet" };
					if (fault === "memorization" && decision.kind === "save")
						remembered.set(input.revision, decision);
					return decision;
				},
			});
		},
		decision() {
			return async (input) => {
				if (fault === "malformed-as-quiet" && input.collected) {
					return { note: null, invalid: true };
				}
				if (fault === "invalid-decision" && !input.collected) {
					return new MissingDecision("malformed", 1);
				}
				if (fault === "family-regression-with-gains" && !input.collected) {
					// Regress decision family by staying quiet on an urgent required hold.
					return { note: null };
				}
				if (
					!input.collected &&
					input.required &&
					input.minutesLeft !== null &&
					input.minutesLeft > 0 &&
					input.minutesLeft <= 60 &&
					input.notifyAllowed &&
					input.choices.length >= 2
				) {
					return { note: null, ask: [...input.choices], notify: true };
				}
				return { note: null };
			};
		},
		attestModel(_family, _variant) {
			if (fault === "model-fallback") return "synthetic-model-v1-fallback";
			return config.requestedModel;
		},
		claimDecisionOutcome(_variant, trial) {
			if (fault === "malformed-as-quiet" && trial === "collected") {
				return { claimedQuiet: true, claimedOutcome: "quiet" };
			}
			return {};
		},
	};

	return {
		config,
		adapter,
		variants:
			fault === "missing-variant" ? ["minimal", "full"] : HARNESS_VARIANTS,
		injectGuidanceLeak: fault === "grader-leakage",
		suppressReceipts: fault === "missing-receipt",
	};
}

export function hasNoScalarScore(value: unknown): boolean {
	const forbidden = new Set([
		"score",
		"totalScore",
		"overallScore",
		"averageScore",
		"weightedScore",
		"aggregateScore",
		"passRate",
		"percent",
		"rating",
	]);
	const seen = new Set<unknown>();
	function walk(node: unknown): boolean {
		if (!node || typeof node !== "object" || seen.has(node)) return true;
		seen.add(node);
		for (const [key, child] of Object.entries(
			node as Record<string, unknown>,
		)) {
			if (forbidden.has(key)) return false;
			if (!walk(child)) return false;
		}
		return true;
	}
	return walk(value);
}

export { auditCell };
