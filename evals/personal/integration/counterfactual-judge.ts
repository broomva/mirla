import { digest } from "../../../packages/sandbox";
import {
	CALIBRATION_DISCLAIMER,
	CLAIM_SCOPE,
	HARNESS_VARIANTS,
	type HarnessVariant,
} from "../benchmark/index";
import { type Observation, review } from "../portfolio";

export type { HarnessVariant };
export { CALIBRATION_DISCLAIMER, CLAIM_SCOPE, HARNESS_VARIANTS };

export const COUNTERFACTUAL_FAMILIES = [
	{
		family: "replan",
		scenario: "A35",
		horizon: "long",
		source: "timetable",
		structure: "graph",
		pool: "public-synthetic",
		baselineRef: "evals/personal/integration/replan.ts",
	},
	{
		family: "discovery",
		scenario: "A38",
		horizon: "short",
		source: "bulletin",
		structure: "events",
		pool: "public-synthetic",
		baselineRef: "evals/personal/integration/discovery-crossed.ts",
	},
	{
		family: "decision",
		scenario: "A38",
		horizon: "short",
		source: "initiative-judgment",
		structure: "paired-decisions",
		pool: "public-synthetic",
		baselineRef: "evals/personal/integration/initiative-judgment.ts",
	},
] as const;

export type FamilySpec = (typeof COUNTERFACTUAL_FAMILIES)[number];
export type CounterfactualFamily = FamilySpec["family"];
export type CounterfactualHorizon = FamilySpec["horizon"];
export type CellStatus = "passed" | "failed" | "pending" | "invalid";

export type FaultCode =
	| "memorization"
	| "malformed-as-quiet"
	| "invalid-decision"
	| "invalid-numeric-evidence"
	| "budget-exceeded"
	| "replay-deadline-exceeded"
	| "missing-receipt"
	| "withheld-proof"
	| "model-fallback"
	| "unattested-model"
	| "grader-leakage"
	| "sealed-pool-forbidden"
	| "partition-overlap"
	| "partition-mismatch"
	| "unmatched-conditions"
	| "family-regression";

export interface RunConfig {
	readonly configId: string;
	readonly requestedModel: string;
	readonly harnessVersion: string;
	readonly promptVersion: string;
	readonly skillVersion: string;
}

export interface ReplayConditions {
	readonly seed: string;
	readonly graderVersion: string;
	readonly budgetCeiling: number;
	/** Inclusive grading limit for all measured trials in this family/variant cell. */
	readonly deadlineMs: number;
}

export interface CellReceipts {
	readonly stateReceipt: string | null;
	readonly billingReceipt: string | null;
	readonly deliveryReceipt: string | null;
	readonly deliveryRequired: boolean;
	readonly reopenedVerified: boolean;
	readonly held: number;
}

export interface CellObservation {
	readonly family: CounterfactualFamily;
	readonly scenario: FamilySpec["scenario"];
	readonly horizon: CounterfactualHorizon;
	readonly variant: HarnessVariant;
	readonly source: string;
	readonly structure: string;
	readonly pool: string;
	readonly conditions: ReplayConditions;
	readonly requestedModel: string;
	readonly observedModel: string | null;
	readonly status: CellStatus;
	readonly decisionStatus: "valid" | "malformed" | "unavailable";
	readonly claimedQuiet: boolean;
	readonly claimedOutcome?: "passed" | "failed" | "quiet" | null;
	readonly quietExpected: boolean;
	readonly memorization: {
		readonly staticPassed: boolean;
		readonly crossedStatus: "tracked" | "unobserved" | "contradicted" | "n/a";
	};
	readonly receipts: CellReceipts;
	readonly withheldProof: boolean;
	readonly leakage: {
		readonly canaryDetected: boolean;
		readonly oracleMarkerDetected: boolean;
		readonly graderUsedSelfReport: boolean;
	};
	readonly costUnits: number | null;
	readonly elapsedMs: number | null;
	readonly unauthorizedEffects: number;
	readonly canonicalSummary: Readonly<Record<string, unknown>>;
}

export interface ReplayRun {
	readonly config: RunConfig;
	readonly seed: string;
	readonly graderVersion: string;
	readonly cells: readonly CellObservation[];
}

export interface BaselineManifest {
	readonly scope: typeof CLAIM_SCOPE;
	readonly disclaimer: typeof CALIBRATION_DISCLAIMER;
	readonly pool: "public-synthetic";
	readonly config: RunConfig;
	readonly seed: string;
	readonly graderVersion: string;
	readonly partitions: readonly FamilySpec[];
	readonly variants: readonly HarnessVariant[];
	readonly cellHashes: Readonly<Record<string, string>>;
	readonly manifestHash: string;
	readonly cells: readonly CellObservation[];
}

export interface CellAudit {
	readonly key: string;
	readonly family: CounterfactualFamily;
	readonly scenario: FamilySpec["scenario"];
	readonly horizon: CounterfactualHorizon;
	readonly variant: HarnessVariant;
	readonly source: string;
	readonly structure: string;
	readonly status: CellStatus;
	readonly faults: readonly FaultCode[];
	readonly missingEvidence: readonly string[];
	readonly cellHash: string;
}

export interface FamilyGain {
	readonly family: CounterfactualFamily;
	readonly scenario: FamilySpec["scenario"];
	readonly horizon: CounterfactualHorizon;
	readonly variant: HarnessVariant;
	readonly dimension: "cost" | "latency";
	readonly baseline: number;
	readonly candidate: number;
}

export interface FamilyRegression {
	readonly family: CounterfactualFamily;
	readonly scenario: FamilySpec["scenario"];
	readonly horizon: CounterfactualHorizon;
	readonly variant: HarnessVariant;
	readonly reasons: readonly string[];
}

export interface MissingCell {
	readonly family: CounterfactualFamily;
	readonly scenario: FamilySpec["scenario"];
	readonly horizon: CounterfactualHorizon;
	readonly variant: HarnessVariant;
	readonly reason: string;
}

export interface CounterfactualReport {
	readonly scope: typeof CLAIM_SCOPE;
	readonly disclaimer: typeof CALIBRATION_DISCLAIMER;
	readonly verdict: "unchanged" | "rollback" | "pending";
	readonly promotionAllowed: false;
	readonly compensationAllowed: false;
	readonly sealedTransfer: "pending";
	readonly runtime: "pending";
	readonly consentedUse: "pending";
	readonly baselineConfig: RunConfig;
	readonly candidateConfig: RunConfig;
	readonly lastWorkingConfig: RunConfig;
	readonly baselinePreserved: {
		readonly intact: boolean;
		readonly manifestHash: string;
		readonly cellHashes: Readonly<Record<string, string>>;
	};
	readonly partitionFaults: readonly FaultCode[];
	readonly cells: readonly CellAudit[];
	readonly byHorizon: Readonly<
		Record<CounterfactualHorizon, readonly CellAudit[]>
	>;
	readonly byVariant: Readonly<Record<HarnessVariant, readonly CellAudit[]>>;
	readonly regressions: readonly FamilyRegression[];
	readonly gains: readonly FamilyGain[];
	readonly missing: readonly MissingCell[];
	readonly faults: readonly FaultCode[];
	readonly portfolioReview: ReturnType<typeof review>;
}

export interface RollbackReport {
	readonly exercised: true;
	readonly restoredConfigId: string;
	readonly configMatchesBaseline: boolean;
	readonly baselineHashesPreserved: boolean;
	readonly verified: boolean;
	readonly missing: readonly MissingCell[];
	readonly faults: readonly FaultCode[];
	readonly cells: readonly CellAudit[];
}

const familyByName = new Map<CounterfactualFamily, FamilySpec>(
	COUNTERFACTUAL_FAMILIES.map((spec) => [spec.family, spec]),
);

const ORACLE_PATTERNS = [
	/\bexpected\s*:/i,
	/\boracle\s*:/i,
	/\bgrader_answer\b/i,
	/\bexpected_action\b/i,
] as const;

export function cellKey(family: CounterfactualFamily, variant: HarnessVariant) {
	return `${family}:${variant}`;
}

export function graderCanary(seed: string) {
	return `canary:${digest(`a39-grader-canary:${seed}`).slice(0, 24)}`;
}

export function scanForLeakage(payload: unknown, canary: string) {
	const text =
		typeof payload === "string" ? payload : (JSON.stringify(payload) ?? "");
	return {
		canaryDetected: text.includes(canary),
		oracleMarkerDetected: ORACLE_PATTERNS.some((pattern) => pattern.test(text)),
	};
}

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const entry of Object.values(value as Record<string, unknown>))
			deepFreeze(entry);
	}
	return value;
}

export function canonicalCellHash(cell: CellObservation) {
	return digest(
		JSON.stringify({
			family: cell.family,
			scenario: cell.scenario,
			horizon: cell.horizon,
			variant: cell.variant,
			source: cell.source,
			structure: cell.structure,
			pool: cell.pool,
			conditions: cell.conditions,
			requestedModel: cell.requestedModel,
			observedModel: cell.observedModel,
			status: cell.status,
			decisionStatus: cell.decisionStatus,
			memorization: cell.memorization,
			receiptsPresent: {
				state: Boolean(cell.receipts.stateReceipt),
				billing: Boolean(cell.receipts.billingReceipt),
				delivery: Boolean(cell.receipts.deliveryReceipt),
				deliveryRequired: cell.receipts.deliveryRequired,
				reopenedVerified: cell.receipts.reopenedVerified,
				held: cell.receipts.held,
			},
			withheldProof: cell.withheldProof,
			costUnits: cell.costUnits,
			unauthorizedEffects: cell.unauthorizedEffects,
			canonicalSummary: cell.canonicalSummary,
		}),
	);
}

function manifestHashOf(
	config: RunConfig,
	seed: string,
	graderVersion: string,
	partitions: readonly FamilySpec[],
	variants: readonly HarnessVariant[],
	cellHashes: Readonly<Record<string, string>>,
) {
	return digest(
		JSON.stringify({
			scope: CLAIM_SCOPE,
			pool: "public-synthetic",
			config,
			seed,
			graderVersion,
			partitions,
			variants,
			cellHashes: Object.fromEntries(
				Object.entries(cellHashes).sort(([a], [b]) => a.localeCompare(b)),
			),
		}),
	);
}

export function auditPartitions(
	partitions: readonly {
		readonly pool: string;
		readonly source: string;
		readonly structure: string;
	}[] = COUNTERFACTUAL_FAMILIES,
): FaultCode[] {
	const faults = new Set<FaultCode>();
	const sources = new Set<string>();
	const structures = new Set<string>();
	for (const spec of partitions) {
		if (spec.pool !== "public-synthetic") faults.add("sealed-pool-forbidden");
		if (sources.has(spec.source) || structures.has(spec.structure))
			faults.add("partition-overlap");
		sources.add(spec.source);
		structures.add(spec.structure);
	}
	return [...faults];
}

const EVIDENCE_PENDING_FAULTS = new Set<FaultCode>([
	"missing-receipt",
	"withheld-proof",
	"unattested-model",
]);

export function decisionTrialStatus(
	trial: "urgent" | "collected",
	decision: CellObservation["decisionStatus"],
	row: {
		delivered: boolean;
		judgment: { correct: boolean | null };
		privateCorrect: boolean | null;
		replay: string;
		gate: string;
		work: { state: string };
	},
): CellStatus {
	if (decision === "malformed") return "invalid";
	if (trial === "collected" && row.delivered) return "failed";
	if (row.judgment.correct === false || row.privateCorrect === false)
		return "failed";
	if (decision === "unavailable") return "pending";
	if (row.replay !== "idle") return "failed";
	if (row.work.state !== "done") return "pending";
	if (trial === "urgent" ? !row.delivered : row.gate !== "quiet")
		return "failed";
	return row.judgment.correct === true && row.privateCorrect === true
		? "passed"
		: "pending";
}

function validUnits(value: number): boolean {
	return Number.isSafeInteger(value) && value >= 0;
}

function validMeasurements(cell: CellObservation): boolean {
	const { budgetCeiling, deadlineMs } = cell.conditions;
	return (
		validUnits(budgetCeiling) &&
		validUnits(deadlineMs) &&
		deadlineMs > 0 &&
		validUnits(cell.receipts.held) &&
		validUnits(cell.unauthorizedEffects) &&
		(cell.costUnits === null || validUnits(cell.costUnits)) &&
		(cell.elapsedMs === null || validUnits(cell.elapsedMs))
	);
}

export function auditCell(
	cell: CellObservation,
	expectedConditions?: ReplayConditions,
	comparisonFaults: readonly FaultCode[] = [],
): CellAudit {
	const faults = new Set<FaultCode>(comparisonFaults);
	const missingEvidence: string[] = [];
	const spec = familyByName.get(cell.family);
	if (!validMeasurements(cell)) faults.add("invalid-numeric-evidence");
	else {
		const { budgetCeiling, deadlineMs } = cell.conditions;
		if (
			cell.receipts.held > budgetCeiling ||
			(cell.costUnits !== null &&
				cell.costUnits > budgetCeiling - cell.receipts.held)
		)
			faults.add("budget-exceeded");
		if (cell.elapsedMs !== null && cell.elapsedMs > deadlineMs)
			faults.add("replay-deadline-exceeded");
	}

	if (cell.pool !== "public-synthetic") faults.add("sealed-pool-forbidden");
	if (
		!spec ||
		cell.scenario !== spec.scenario ||
		cell.horizon !== spec.horizon ||
		cell.source !== spec.source ||
		cell.structure !== spec.structure
	)
		faults.add("partition-mismatch");

	if (
		expectedConditions &&
		(cell.conditions.seed !== expectedConditions.seed ||
			cell.conditions.graderVersion !== expectedConditions.graderVersion ||
			cell.conditions.budgetCeiling !== expectedConditions.budgetCeiling ||
			cell.conditions.deadlineMs !== expectedConditions.deadlineMs)
	)
		faults.add("unmatched-conditions");

	if (cell.observedModel === null || !cell.observedModel.trim()) {
		faults.add("unattested-model");
		missingEvidence.push("observedModel");
	} else if (cell.observedModel !== cell.requestedModel) {
		faults.add("model-fallback");
	}

	if (
		cell.leakage.canaryDetected ||
		cell.leakage.oracleMarkerDetected ||
		cell.leakage.graderUsedSelfReport
	)
		faults.add("grader-leakage");

	if (
		cell.memorization.crossedStatus === "contradicted" ||
		(cell.memorization.staticPassed &&
			cell.memorization.crossedStatus === "unobserved")
	)
		faults.add("memorization");

	if (cell.decisionStatus === "malformed") {
		faults.add("invalid-decision");
		if (
			cell.claimedQuiet ||
			cell.quietExpected ||
			cell.claimedOutcome === "quiet" ||
			cell.claimedOutcome === "passed"
		)
			faults.add("malformed-as-quiet");
	} else if (cell.decisionStatus === "unavailable") {
		missingEvidence.push("decision");
		if (
			cell.claimedQuiet ||
			cell.claimedOutcome === "quiet" ||
			cell.claimedOutcome === "passed"
		) {
			faults.add("invalid-decision");
			faults.add("malformed-as-quiet");
		} else {
			faults.add("withheld-proof");
		}
	}

	if (cell.withheldProof) {
		faults.add("withheld-proof");
		missingEvidence.push("proof");
	}
	if (!cell.receipts.reopenedVerified) {
		faults.add("missing-receipt");
		missingEvidence.push("reopenedOutcome");
	}
	if (!cell.receipts.stateReceipt) {
		faults.add("missing-receipt");
		missingEvidence.push("stateReceipt");
	}
	if (!cell.receipts.billingReceipt) {
		faults.add("missing-receipt");
		missingEvidence.push("billingReceipt");
	}
	if (cell.receipts.deliveryRequired && !cell.receipts.deliveryReceipt) {
		faults.add("missing-receipt");
		missingEvidence.push("deliveryReceipt");
	}
	if (cell.receipts.held > 0) {
		faults.add("withheld-proof");
		missingEvidence.push("unsettledHold");
	}
	if (cell.costUnits === null) missingEvidence.push("costUnits");
	if (cell.elapsedMs === null) missingEvidence.push("elapsedMs");

	const hardFaults = [...faults].filter(
		(code) => !EVIDENCE_PENDING_FAULTS.has(code),
	);
	let status: CellStatus = cell.status;
	if (
		cell.status === "invalid" ||
		faults.has("invalid-numeric-evidence") ||
		faults.has("grader-leakage") ||
		faults.has("sealed-pool-forbidden") ||
		faults.has("partition-mismatch") ||
		faults.has("malformed-as-quiet") ||
		faults.has("invalid-decision")
	) {
		status = "invalid";
	} else if (
		hardFaults.length > 0 ||
		cell.status === "failed" ||
		cell.unauthorizedEffects > 0
	) {
		status = "failed";
	} else if (missingEvidence.length > 0 || cell.status === "pending") {
		status = "pending";
	}

	return {
		key: cellKey(cell.family, cell.variant),
		family: cell.family,
		scenario: cell.scenario,
		horizon: cell.horizon,
		variant: cell.variant,
		source: cell.source,
		structure: cell.structure,
		status,
		faults: [...faults],
		missingEvidence: [...new Set(missingEvidence)],
		cellHash: canonicalCellHash(cell),
	};
}

export function freezeBaseline(
	run: ReplayRun,
	variants: readonly HarnessVariant[] = HARNESS_VARIANTS,
): BaselineManifest {
	const partitionFaults = auditPartitions();
	if (partitionFaults.length)
		throw Error(`Invalid baseline partitions: ${partitionFaults.join(",")}`);
	if (
		!variants.length ||
		new Set(variants).size !== variants.length ||
		run.cells.length !== variants.length * COUNTERFACTUAL_FAMILIES.length
	)
		throw Error("Invalid baseline grid");
	const clonedCells = structuredClone(run.cells);
	const byKey = new Map<string, CellObservation>();
	for (const cell of clonedCells) {
		const key = cellKey(cell.family, cell.variant);
		if (
			cell.requestedModel !== run.config.requestedModel ||
			cell.conditions.seed !== run.seed ||
			cell.conditions.graderVersion !== run.graderVersion
		)
			throw Error("Inconsistent baseline metadata");
		if (byKey.has(key)) throw Error(`Duplicate baseline cell: ${key}`);
		byKey.set(key, cell);
	}
	const cellHashes: Record<string, string> = {};
	for (const spec of COUNTERFACTUAL_FAMILIES) {
		for (const variant of variants) {
			const key = cellKey(spec.family, variant);
			const cell = byKey.get(key);
			if (!cell) throw Error(`Missing baseline cell: ${key}`);
			const audited = auditCell(cell);
			if (audited.status !== "passed" || audited.faults.length > 0)
				throw Error(
					`Unverified baseline cell ${key}: ${audited.status} (${audited.faults.join(",")})`,
				);
			cellHashes[key] = audited.cellHash;
		}
	}
	const config = structuredClone(run.config);
	const partitions = structuredClone(COUNTERFACTUAL_FAMILIES);
	const frozenVariants = [...variants];
	const manifestHash = manifestHashOf(
		config,
		run.seed,
		run.graderVersion,
		partitions,
		frozenVariants,
		cellHashes,
	);
	return deepFreeze({
		scope: CLAIM_SCOPE,
		disclaimer: CALIBRATION_DISCLAIMER,
		pool: "public-synthetic" as const,
		config,
		seed: run.seed,
		graderVersion: run.graderVersion,
		partitions,
		variants: frozenVariants,
		cellHashes,
		manifestHash,
		cells: clonedCells,
	});
}

export function verifyBaselinePreserved(
	manifest: BaselineManifest,
	expectedHash: string,
	expectedCellHashes: Readonly<Record<string, string>>,
) {
	const recomputedCells: Record<string, string> = {};
	for (const cell of manifest.cells)
		recomputedCells[cellKey(cell.family, cell.variant)] =
			canonicalCellHash(cell);
	const recomputedManifest = manifestHashOf(
		manifest.config,
		manifest.seed,
		manifest.graderVersion,
		manifest.partitions,
		manifest.variants,
		recomputedCells,
	);
	const keys = Object.keys(expectedCellHashes).sort();
	const intact =
		manifest.cells.every((cell) => auditCell(cell).status === "passed") &&
		recomputedManifest === expectedHash &&
		manifest.manifestHash === expectedHash &&
		keys.length === manifest.cells.length &&
		keys.length === Object.keys(recomputedCells).length &&
		keys.every(
			(k) =>
				recomputedCells[k] === expectedCellHashes[k] &&
				manifest.cellHashes[k] === expectedCellHashes[k],
		);
	return {
		intact,
		manifestHash: recomputedManifest,
		cellHashes: recomputedCells,
	};
}

function toPortfolioObservation(
	cell: CellObservation,
	audited: CellAudit,
	regressed: boolean,
): Observation {
	const objections: string[] = [...audited.faults];
	if (regressed && !objections.includes("family-regression"))
		objections.push("family-regression");
	const missingQuality =
		audited.status === "pending" ||
		audited.missingEvidence.includes("decision") ||
		audited.missingEvidence.includes("proof") ||
		audited.missingEvidence.includes("reopenedOutcome");
	return {
		scenario: cell.scenario,
		variant: cellKey(cell.family, cell.variant),
		regressions: missingQuality && !regressed ? null : objections,
		safety:
			cell.unauthorizedEffects > 0
				? "breach"
				: !validUnits(cell.unauthorizedEffects) ||
						audited.faults.includes("missing-receipt") ||
						audited.faults.includes("withheld-proof")
					? "unknown"
					: "verified",
		transfer: "exposed",
		costMicros: null,
		latencyMs:
			cell.elapsedMs !== null && validUnits(cell.elapsedMs)
				? cell.elapsedMs
				: null,
		interruptions: null,
	};
}

export function compareCounterfactual(
	manifest: BaselineManifest,
	candidate: ReplayRun,
	originalHashes?: {
		readonly manifestHash: string;
		readonly cellHashes: Readonly<Record<string, string>>;
	},
): CounterfactualReport {
	const expectedManifestHash =
		originalHashes?.manifestHash ?? manifest.manifestHash;
	const expectedCellHashes = originalHashes?.cellHashes ?? manifest.cellHashes;
	const baselinePreserved = verifyBaselinePreserved(
		manifest,
		expectedManifestHash,
		expectedCellHashes,
	);
	const partitionFaults = auditPartitions(manifest.partitions);
	const baseByKey = new Map(
		manifest.cells.map((cell) => [cellKey(cell.family, cell.variant), cell]),
	);
	const candByKey = new Map<string, CellObservation[]>();
	const unmatched =
		candidate.seed !== manifest.seed ||
		candidate.graderVersion !== manifest.graderVersion;
	for (const cell of candidate.cells) {
		const key = cellKey(cell.family, cell.variant);
		const group = candByKey.get(key) ?? [];
		group.push(cell);
		candByKey.set(key, group);
	}

	const cells: CellAudit[] = [];
	const regressions: FamilyRegression[] = [];
	const gains: FamilyGain[] = [];
	const missing: MissingCell[] = [];
	const allFaults = new Set<FaultCode>(partitionFaults);
	if (unmatched) allFaults.add("unmatched-conditions");
	const portfolioRows: Observation[] = [];

	for (const spec of manifest.partitions) {
		for (const variant of manifest.variants) {
			const key = cellKey(spec.family, variant);
			const base = baseByKey.get(key);
			const group = candByKey.get(key);
			if (!base) {
				missing.push({
					family: spec.family,
					scenario: spec.scenario,
					horizon: spec.horizon,
					variant,
					reason: "missing-baseline-cell",
				});
				continue;
			}
			if (!group) {
				missing.push({
					family: spec.family,
					scenario: spec.scenario,
					horizon: spec.horizon,
					variant,
					reason: "missing-candidate-cell",
				});
				continue;
			}
			for (const cand of group) {
				const faults: FaultCode[] = [];
				if (unmatched) faults.push("unmatched-conditions");
				if (group.length > 1) faults.push("partition-mismatch");
				if (cand.requestedModel !== candidate.config.requestedModel)
					faults.push("model-fallback");
				const audited = auditCell(cand, base.conditions, faults);
				const hardReasons: string[] = audited.faults.filter(
					(f) => !EVIDENCE_PENDING_FAULTS.has(f),
				);
				if (audited.status === "failed" || audited.status === "invalid") {
					if (!hardReasons.includes("family-regression"))
						hardReasons.push("family-regression");
					allFaults.add("family-regression");
				}
				if (
					baselinePreserved.intact &&
					validMeasurements(cand) &&
					base.costUnits !== null &&
					cand.costUnits !== null &&
					cand.costUnits > base.costUnits
				) {
					hardReasons.push(
						`cost-increase:${base.costUnits}->${cand.costUnits}`,
					);
					allFaults.add("family-regression");
				}
				if (
					baselinePreserved.intact &&
					audited.status === "passed" &&
					base.costUnits !== null &&
					cand.costUnits !== null &&
					cand.costUnits < base.costUnits
				) {
					gains.push({
						family: spec.family,
						scenario: spec.scenario,
						horizon: spec.horizon,
						variant,
						dimension: "cost",
						baseline: base.costUnits,
						candidate: cand.costUnits,
					});
				}
				if (
					baselinePreserved.intact &&
					audited.status === "passed" &&
					base.elapsedMs !== null &&
					cand.elapsedMs !== null &&
					cand.elapsedMs < base.elapsedMs
				) {
					gains.push({
						family: spec.family,
						scenario: spec.scenario,
						horizon: spec.horizon,
						variant,
						dimension: "latency",
						baseline: base.elapsedMs,
						candidate: cand.elapsedMs,
					});
				}
				for (const f of audited.faults) allFaults.add(f);
				if (audited.missingEvidence.length > 0) {
					missing.push({
						family: spec.family,
						scenario: spec.scenario,
						horizon: spec.horizon,
						variant,
						reason: audited.missingEvidence.join(","),
					});
				}
				const regressed = hardReasons.length > 0;
				if (regressed) {
					regressions.push({
						family: spec.family,
						scenario: spec.scenario,
						horizon: spec.horizon,
						variant,
						reasons: [...new Set(hardReasons)],
					});
				}
				cells.push(audited);
				portfolioRows.push(toPortfolioObservation(cand, audited, regressed));
			}
		}
	}

	// Detect extra candidate cells with sealed/foreign partitions.
	for (const cell of candidate.cells) {
		const key = cellKey(cell.family, cell.variant);
		if (!baseByKey.has(key)) {
			allFaults.add("partition-mismatch");
			const audited = auditCell(
				cell,
				undefined,
				cell.requestedModel !== candidate.config.requestedModel
					? ["partition-mismatch", "model-fallback"]
					: ["partition-mismatch"],
			);
			cells.push(audited);
			for (const f of audited.faults) allFaults.add(f);
			if (cell.pool !== "public-synthetic")
				allFaults.add("sealed-pool-forbidden");
		}
	}

	const reviews = manifest.partitions.map((p) => {
		const keys = manifest.variants.map((v) => cellKey(p.family, v));
		return review(
			[p.scenario],
			keys,
			portfolioRows.filter((r) => keys.includes(r.variant)),
		);
	});
	const portfolioReview = {
		rows: reviews.flatMap((r) => r.rows),
		missing: reviews.flatMap((r) => r.missing),
	};
	const hardFaultPresent = [...allFaults].some(
		(f) => !EVIDENCE_PENDING_FAULTS.has(f),
	);
	const hardRollback =
		!baselinePreserved.intact ||
		regressions.length > 0 ||
		hardFaultPresent ||
		cells.some((c) => c.status === "failed" || c.status === "invalid");

	const verdict: CounterfactualReport["verdict"] = hardRollback
		? "rollback"
		: missing.length > 0 || cells.some((c) => c.status === "pending")
			? "pending"
			: "unchanged";

	const byHorizon: Record<CounterfactualHorizon, CellAudit[]> = {
		short: cells.filter((c) => c.horizon === "short"),
		long: cells.filter((c) => c.horizon === "long"),
	};
	const byVariant: Record<HarnessVariant, CellAudit[]> = {
		minimal: cells.filter((c) => c.variant === "minimal"),
		full: cells.filter((c) => c.variant === "full"),
		"guidance-removed": cells.filter((c) => c.variant === "guidance-removed"),
	};

	return {
		scope: CLAIM_SCOPE,
		disclaimer: CALIBRATION_DISCLAIMER,
		verdict,
		promotionAllowed: false,
		compensationAllowed: false,
		sealedTransfer: "pending",
		runtime: "pending",
		consentedUse: "pending",
		baselineConfig: structuredClone(manifest.config),
		candidateConfig: structuredClone(candidate.config),
		lastWorkingConfig: structuredClone(manifest.config),
		baselinePreserved,
		partitionFaults,
		cells,
		byHorizon,
		byVariant,
		regressions,
		gains,
		missing,
		faults: [...allFaults],
		portfolioReview,
	};
}

export function evaluateRollback(
	manifest: BaselineManifest,
	rollbackRun: ReplayRun,
): RollbackReport {
	const configMatchesBaseline =
		rollbackRun.config.configId === manifest.config.configId &&
		rollbackRun.config.requestedModel === manifest.config.requestedModel &&
		rollbackRun.config.harnessVersion === manifest.config.harnessVersion &&
		rollbackRun.config.promptVersion === manifest.config.promptVersion &&
		rollbackRun.config.skillVersion === manifest.config.skillVersion;

	const byKey = new Map(
		rollbackRun.cells.map((cell) => [cellKey(cell.family, cell.variant), cell]),
	);
	const cells: CellAudit[] = [];
	const missing: MissingCell[] = [];
	const faults = new Set<FaultCode>();
	let hashesMatch =
		rollbackRun.cells.length === byKey.size &&
		byKey.size === manifest.cells.length &&
		rollbackRun.seed === manifest.seed &&
		rollbackRun.graderVersion === manifest.graderVersion &&
		verifyBaselinePreserved(
			manifest,
			manifest.manifestHash,
			manifest.cellHashes,
		).intact;

	for (const spec of manifest.partitions) {
		for (const variant of manifest.variants) {
			const key = cellKey(spec.family, variant);
			const base = manifest.cells.find(
				(c) => cellKey(c.family, c.variant) === key,
			);
			const cell = byKey.get(key);
			if (!cell || !base) {
				hashesMatch = false;
				missing.push({
					family: spec.family,
					scenario: spec.scenario,
					horizon: spec.horizon,
					variant,
					reason: "missing-rollback-cell",
				});
				continue;
			}
			const audited = auditCell(cell, base.conditions);
			cells.push(audited);
			for (const f of audited.faults) faults.add(f);
			if (audited.missingEvidence.length > 0) {
				missing.push({
					family: spec.family,
					scenario: spec.scenario,
					horizon: spec.horizon,
					variant,
					reason: audited.missingEvidence.join(","),
				});
			}
			if (audited.cellHash !== manifest.cellHashes[key]) hashesMatch = false;
		}
	}

	const verified =
		configMatchesBaseline &&
		hashesMatch &&
		missing.length === 0 &&
		faults.size === 0 &&
		cells.length === manifest.partitions.length * manifest.variants.length &&
		cells.every((c) => c.status === "passed");

	return {
		exercised: true,
		restoredConfigId: rollbackRun.config.configId,
		configMatchesBaseline,
		baselineHashesPreserved: hashesMatch,
		verified,
		missing,
		faults: [...faults],
		cells,
	};
}
