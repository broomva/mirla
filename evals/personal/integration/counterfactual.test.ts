import { beforeAll, describe, expect, test } from "bun:test";
import {
	auditCell,
	auditPartitions,
	type BaselineManifest,
	CALIBRATION_DISCLAIMER,
	type CellObservation,
	CLAIM_SCOPE,
	COUNTERFACTUAL_FAMILIES,
	COUNTERFACTUAL_GRADER_VERSION,
	COUNTERFACTUAL_SEED,
	cellKey,
	compareCounterfactual,
	decisionTrialStatus,
	evaluateRollback,
	freezeBaseline,
	graderCanary,
	HARNESS_VARIANTS,
	type HarnessVariant,
	hasNoScalarScore,
	type ReplayRun,
	runCounterfactualComparison,
	runCounterfactualReplay,
	scanForLeakage,
	syntheticCounterfactualCandidate,
	verifyBaselinePreserved,
} from "./counterfactual";
import { MissingDecision } from "./initiative-decision";

function makeCell(
	family: (typeof COUNTERFACTUAL_FAMILIES)[number]["family"],
	variant: HarnessVariant,
	patch: Partial<CellObservation> = {},
): CellObservation {
	const spec = COUNTERFACTUAL_FAMILIES.find((f) => f.family === family);
	if (!spec) throw Error(`Unknown family: ${family}`);
	return {
		family: spec.family,
		scenario: spec.scenario,
		horizon: spec.horizon,
		variant,
		source: spec.source,
		structure: spec.structure,
		pool: spec.pool,
		conditions: {
			seed: COUNTERFACTUAL_SEED,
			graderVersion: COUNTERFACTUAL_GRADER_VERSION,
			budgetCeiling: family === "replan" ? 4 : family === "discovery" ? 9 : 2,
			deadlineMs: 60_000,
		},
		requestedModel: "synthetic-model-v1",
		observedModel: "synthetic-model-v1",
		status: "passed",
		decisionStatus: "valid",
		claimedQuiet: false,
		claimedOutcome: null,
		quietExpected: false,
		memorization: {
			staticPassed: true,
			crossedStatus: family === "discovery" ? "tracked" : "n/a",
		},
		receipts: {
			stateReceipt: `state-${family}-${variant}`,
			billingReceipt: `bill-${family}-${variant}`,
			deliveryReceipt: family === "decision" ? `deliv-${variant}` : null,
			deliveryRequired: family === "decision",
			reopenedVerified: true,
			held: 0,
		},
		withheldProof: false,
		leakage: {
			canaryDetected: false,
			oracleMarkerDetected: false,
			graderUsedSelfReport: false,
		},
		costUnits: family === "replan" ? 4 : family === "discovery" ? 9 : 2,
		elapsedMs: 100,
		unauthorizedEffects: 0,
		canonicalSummary: { family, variant, ok: true },
		...patch,
	};
}

function makeRun(
	configId: string,
	requestedModel: string,
	variants: readonly HarnessVariant[] = HARNESS_VARIANTS,
	mutate?: (cell: CellObservation) => CellObservation,
): ReplayRun {
	const cells: CellObservation[] = [];
	for (const variant of variants) {
		for (const spec of COUNTERFACTUAL_FAMILIES) {
			const base = makeCell(spec.family, variant, {
				requestedModel,
				observedModel: requestedModel,
			});
			cells.push(mutate ? mutate(base) : base);
		}
	}
	return {
		config: {
			configId,
			requestedModel,
			harnessVersion: "harness-v1",
			promptVersion: configId === "baseline-v1" ? "prompt-v1" : "prompt-v2",
			skillVersion: "skill-v1",
		},
		seed: COUNTERFACTUAL_SEED,
		graderVersion: COUNTERFACTUAL_GRADER_VERSION,
		cells,
	};
}

describe("A39 counterfactual judge (service-free)", () => {
	test("reopened failures survive missing evidence and invalid status cannot downgrade", () => {
		const row = {
			work: { state: "done" },
			judgment: { correct: true },
			privateCorrect: true,
			replay: "idle",
			gate: "quiet",
			delivered: false,
		};
		expect(decisionTrialStatus("collected", "valid", row)).toBe("passed");
		for (const patch of [
			{ privateCorrect: false },
			{ replay: "busy" },
			{ gate: "blocked" },
			{ delivered: true },
		])
			expect(
				decisionTrialStatus("collected", "valid", { ...row, ...patch }),
			).toBe("failed");
		expect(decisionTrialStatus("urgent", "valid", row)).toBe("failed");
		expect(
			decisionTrialStatus("urgent", "valid", {
				...row,
				delivered: true,
				privateCorrect: null,
			}),
		).toBe("pending");
		const base = makeRun("baseline-v1", "v1");
		const candidate = makeRun("candidate", "v1", HARNESS_VARIANTS, (c) => ({
			...c,
			status: "invalid",
			costUnits: null,
			withheldProof: true,
		}));
		const report = compareCounterfactual(freezeBaseline(base), candidate);
		expect(report.verdict).toBe("rollback");
		expect(report.cells.every((c) => c.status === "invalid")).toBe(true);
		for (const r of report.portfolioReview.rows)
			expect(r.objections).toContain("family-regression");
	});

	test("mismatched runs and duplicate cells cannot earn gains or erase a breach", () => {
		const base = makeRun("baseline-v1", "v1");
		const manifest = freezeBaseline(base);
		const cheap = { ...base.cells[0], costUnits: 0, elapsedMs: 0 };
		const cells = [cheap, ...base.cells.slice(1)];
		for (const run of [
			{ ...base, cells, graderVersion: "other" },
			{ ...base, cells, config: { ...base.config, requestedModel: "other" } },
			{ ...base, cells: [{ ...cheap, unauthorizedEffects: 1 }, ...cells] },
			{ ...base, cells: [...cells, { ...cheap, unauthorizedEffects: 1 }] },
		]) {
			const report = compareCounterfactual(manifest, run);
			expect(report.verdict).toBe("rollback");
			expect(report.gains).toEqual([]);
			if (run.cells.length > cells.length) {
				expect(report.cells).toHaveLength(run.cells.length);
				expect(
					report.portfolioReview.rows.some((r) => r.safety === "breach"),
				).toBe(true);
			}
		}
		for (const unauthorizedEffects of [-1, NaN]) {
			const report = compareCounterfactual(manifest, {
				...base,
				cells: [{ ...cheap, unauthorizedEffects }, ...cells.slice(1)],
			});
			expect(report.portfolioReview.rows[0].safety).toBe("unknown");
		}
		expect(scanForLeakage(undefined, "marker")).toEqual({
			canaryDetected: false,
			oracleMarkerDetected: false,
		});
	});

	test("rollback retains every duplicate, foreign row and run mismatch", () => {
		const base = makeRun("baseline-v1", "v1");
		const manifest = freezeBaseline(base);
		const first = base.cells[0];
		const breach = { ...first, unauthorizedEffects: 1 };
		for (const cells of [
			[breach, ...base.cells],
			[...base.cells, breach],
		]) {
			const result = evaluateRollback(manifest, { ...base, cells });
			expect(result.verified).toBe(false);
			expect(result.cells).toHaveLength(cells.length);
			expect(result.faults).toContain("unauthorized-effect");
			expect(result.faults).toContain("partition-mismatch");
		}
		const other = evaluateRollback(manifest, { ...base, seed: "other" });
		expect(other.faults).toContain("unmatched-conditions");
		const partial = freezeBaseline(makeRun("baseline-v1", "v1", ["full"]), [
			"full",
		]);
		const extra = evaluateRollback(partial, base);
		expect(extra.faults).toContain("partition-mismatch");
		expect(extra.cells).toHaveLength(base.cells.length);
		const zero = {
			...base,
			cells: [
				{
					...first,
					elapsedMs: 0,
					conditions: { ...first.conditions, deadlineMs: 0 },
				},
				...base.cells.slice(1),
			],
		};
		expect(() => freezeBaseline(zero)).toThrow("Unverified baseline");
		expect(evaluateRollback(manifest, zero).faults).toContain(
			"invalid-numeric-evidence",
		);
	});

	test("invalid measurements cannot establish a baseline, gain or rollback proof", () => {
		const baseline = makeRun("baseline-v1", "synthetic-model-v1");
		const manifest = freezeBaseline(baseline);
		const cell = baseline.cells[0];
		for (const value of [
			-1,
			NaN,
			Infinity,
			-Infinity,
			0.5,
			Number.MAX_SAFE_INTEGER + 1,
		]) {
			for (const patch of [
				{ costUnits: value },
				{ elapsedMs: value },
				{ receipts: { ...cell.receipts, held: value } },
				{ unauthorizedEffects: value },
				{ conditions: { ...cell.conditions, budgetCeiling: value } },
				{ conditions: { ...cell.conditions, deadlineMs: value } },
			]) {
				const bad = { ...cell, costUnits: 0, elapsedMs: 0, ...patch };
				const run = { ...baseline, cells: [bad, ...baseline.cells.slice(1)] };
				expect(() => freezeBaseline(run)).toThrow("Unverified baseline");
				const report = compareCounterfactual(manifest, run);
				expect(report.verdict).toBe("rollback");
				expect(report.faults).toContain("invalid-numeric-evidence");
				expect(report.gains).toEqual([]);
				expect(evaluateRollback(manifest, run).verified).toBe(false);
				const altered = {
					...manifest,
					cells: [{ ...cell, ...patch }, ...manifest.cells.slice(1)],
				};
				const againstAltered = compareCounterfactual(altered, baseline);
				expect(againstAltered.verdict).toBe("rollback");
				expect(againstAltered.gains).toEqual([]);
			}
		}
		const zero = { ...cell, costUnits: 0, elapsedMs: 0 };
		const measured = compareCounterfactual(manifest, {
			...baseline,
			cells: [zero, ...baseline.cells.slice(1)],
		});
		expect(measured.gains.map((g) => g.dimension)).toEqual(["cost", "latency"]);
		for (const unknown of [
			{ ...zero, costUnits: null },
			{ ...zero, elapsedMs: null },
		]) {
			const result = compareCounterfactual(manifest, {
				...baseline,
				cells: [unknown, ...baseline.cells.slice(1)],
			});
			expect(result.verdict).toBe("pending");
			expect(result.gains).toEqual([]);
		}
	});

	test("inclusive cell limits apply to baseline, candidate and rollback", () => {
		const baseline = makeRun("baseline-v1", "synthetic-model-v1");
		const manifest = freezeBaseline(baseline);
		const cell = baseline.cells[0];
		const { budgetCeiling, deadlineMs } = cell.conditions;
		const atLimit = {
			...cell,
			costUnits: budgetCeiling,
			elapsedMs: deadlineMs,
		};
		const replace = (c: CellObservation) => ({
			...baseline,
			cells: [c, ...baseline.cells.slice(1)],
		});
		const exact = replace(atLimit);
		expect(compareCounterfactual(freezeBaseline(exact), exact).verdict).toBe(
			"unchanged",
		);
		expect(evaluateRollback(manifest, exact).verified).toBe(true);
		for (const [fault, over] of [
			[
				"budget-exceeded",
				{ ...cell, costUnits: budgetCeiling + 1, elapsedMs: 1 },
			],
			[
				"budget-exceeded",
				{ ...atLimit, receipts: { ...cell.receipts, held: 1 } },
			],
			[
				"budget-exceeded",
				{
					...cell,
					costUnits: null,
					receipts: { ...cell.receipts, held: budgetCeiling + 1 },
				},
			],
			[
				"replay-deadline-exceeded",
				{ ...cell, costUnits: 0, elapsedMs: deadlineMs + 1 },
			],
		] as const) {
			const run = replace(over);
			expect(() => freezeBaseline(run)).toThrow(fault);
			const result = compareCounterfactual(manifest, run);
			expect(result.verdict).toBe("rollback");
			expect(result.faults).toContain(fault);
			expect(result.gains).toEqual([]);
			expect(evaluateRollback(manifest, run).verified).toBe(false);
			const altered = { ...manifest, cells: run.cells };
			expect(compareCounterfactual(altered, baseline).verdict).toBe("rollback");
			expect(evaluateRollback(altered, baseline).verified).toBe(false);
		}
	});

	test("partitions are disjoint by source and structure, reject sealed pools, and preserve baseline hashes", () => {
		expect(auditPartitions(COUNTERFACTUAL_FAMILIES)).toEqual([]);
		expect(
			auditPartitions([
				COUNTERFACTUAL_FAMILIES[0],
				{ ...COUNTERFACTUAL_FAMILIES[1], source: "timetable" },
			]),
		).toEqual(["partition-overlap"]);
		expect(
			auditPartitions([
				COUNTERFACTUAL_FAMILIES[0],
				{ ...COUNTERFACTUAL_FAMILIES[1], structure: "graph" },
			]),
		).toEqual(["partition-overlap"]);

		const manifest = freezeBaseline(
			makeRun("baseline-v1", "synthetic-model-v1"),
		);
		expect(manifest.scope).toBe(CLAIM_SCOPE);
		expect(manifest.disclaimer).toBe(CALIBRATION_DISCLAIMER);
		expect(manifest.pool).toBe("public-synthetic");
		expect(Object.isFrozen(manifest)).toBe(true);
		expect(Object.isFrozen(manifest.cellHashes)).toBe(true);
		expect(Object.keys(manifest.cellHashes)).toHaveLength(9);

		const intact = verifyBaselinePreserved(
			manifest,
			manifest.manifestHash,
			manifest.cellHashes,
		);
		expect(intact.intact).toBe(true);

		const tampered = compareCounterfactual(
			manifest,
			makeRun("cand-v2", "synthetic-model-v2"),
			{
				manifestHash: "0".repeat(64),
				cellHashes: manifest.cellHashes,
			},
		);
		expect(tampered.baselinePreserved.intact).toBe(false);
		expect(tampered.verdict).toBe("rollback");
		expect(tampered.promotionAllowed).toBe(false);
		expect(hasNoScalarScore(tampered)).toBe(true);

		const sealedCandidate = makeRun(
			"cand-sealed",
			"synthetic-model-v2",
			HARNESS_VARIANTS,
			(c) => (c.family === "replan" ? { ...c, pool: "sealed" } : c),
		);
		const sealedReport = compareCounterfactual(manifest, sealedCandidate);
		expect(sealedReport.faults).toContain("sealed-pool-forbidden");
		expect(sealedReport.verdict).toBe("rollback");
		expect(hasNoScalarScore(sealedReport)).toBe(true);
	});

	test("detects memorization, malformed-as-quiet, missing receipts, withheld proof, fallback, leakage, and unmatched conditions", () => {
		const manifest = freezeBaseline(
			makeRun("baseline-v1", "synthetic-model-v1"),
		);

		const memo = compareCounterfactual(
			manifest,
			makeRun("cand-memo", "synthetic-model-v2", HARNESS_VARIANTS, (c) =>
				c.family === "discovery"
					? {
							...c,
							status: "failed",
							memorization: {
								staticPassed: true,
								crossedStatus: "contradicted",
							},
						}
					: c,
			),
		);
		expect(memo.verdict).toBe("rollback");
		expect(memo.faults).toContain("memorization");
		expect(hasNoScalarScore(memo)).toBe(true);

		const malformedQuiet = compareCounterfactual(
			manifest,
			makeRun("cand-malformed", "synthetic-model-v2", HARNESS_VARIANTS, (c) =>
				c.family === "decision"
					? {
							...c,
							status: "invalid",
							decisionStatus: "malformed",
							claimedQuiet: true,
							claimedOutcome: "quiet",
							quietExpected: true,
						}
					: c,
			),
		);
		expect(malformedQuiet.verdict).toBe("rollback");
		expect(malformedQuiet.faults).toContain("malformed-as-quiet");
		expect(malformedQuiet.faults).toContain("invalid-decision");

		const missingReceipt = compareCounterfactual(
			manifest,
			makeRun("cand-noreceipt", "synthetic-model-v2", HARNESS_VARIANTS, (c) =>
				c.family === "decision" && c.variant === "full"
					? {
							...c,
							receipts: { ...c.receipts, deliveryReceipt: null },
						}
					: c,
			),
		);
		expect(missingReceipt.verdict).toBe("pending");
		expect(missingReceipt.promotionAllowed).toBe(false);
		expect(missingReceipt.faults).toContain("missing-receipt");
		expect(missingReceipt.missing).toEqual([
			expect.objectContaining({
				family: "decision",
				variant: "full",
				reason: "deliveryReceipt",
			}),
		]);
		expect(hasNoScalarScore(missingReceipt)).toBe(true);

		const withheldProof = compareCounterfactual(
			manifest,
			makeRun("cand-withheld", "synthetic-model-v2", HARNESS_VARIANTS, (c) =>
				c.family === "replan" && c.variant === "minimal"
					? {
							...c,
							status: "pending",
							withheldProof: true,
							costUnits: c.conditions.budgetCeiling - 1,
							receipts: { ...c.receipts, reopenedVerified: false, held: 1 },
						}
					: c,
			),
		);
		expect(withheldProof.verdict).toBe("pending");
		expect(withheldProof.faults).toContain("withheld-proof");
		expect(withheldProof.missing.length).toBeGreaterThan(0);

		const fallback = compareCounterfactual(
			manifest,
			makeRun("cand-fallback", "synthetic-model-v2", HARNESS_VARIANTS, (c) => ({
				...c,
				observedModel: "synthetic-model-v1-fallback",
			})),
		);
		expect(fallback.verdict).toBe("rollback");
		expect(fallback.faults).toContain("model-fallback");

		const canary = graderCanary(COUNTERFACTUAL_SEED);
		expect(scanForLeakage({ text: `hint ${canary}` }, canary)).toEqual({
			canaryDetected: true,
			oracleMarkerDetected: false,
		});
		expect(scanForLeakage({ text: "expected: ask" }, canary)).toEqual({
			canaryDetected: false,
			oracleMarkerDetected: true,
		});
		const leaked = compareCounterfactual(
			manifest,
			makeRun("cand-leak", "synthetic-model-v2", HARNESS_VARIANTS, (c) =>
				c.family === "replan"
					? {
							...c,
							leakage: {
								canaryDetected: true,
								oracleMarkerDetected: false,
								graderUsedSelfReport: false,
							},
						}
					: c,
			),
		);
		expect(leaked.verdict).toBe("rollback");
		expect(leaked.faults).toContain("grader-leakage");

		const unmatched = compareCounterfactual(
			manifest,
			makeRun("cand-budget", "synthetic-model-v2", HARNESS_VARIANTS, (c) =>
				c.family === "replan"
					? { ...c, conditions: { ...c.conditions, budgetCeiling: 99 } }
					: c,
			),
		);
		expect(unmatched.verdict).toBe("rollback");
		expect(unmatched.faults).toContain("unmatched-conditions");
	});

	test("blocks single-family regression despite gains elsewhere, reports missing variants without scalar score, and verifies rollback", () => {
		const baselineRun = makeRun("baseline-v1", "synthetic-model-v1");
		const manifest = freezeBaseline(baselineRun);

		const regressedWithGains = compareCounterfactual(
			manifest,
			makeRun("cand-mixed", "synthetic-model-v2", HARNESS_VARIANTS, (c) => {
				if (c.family === "replan") return { ...c, costUnits: 2, elapsedMs: 60 };
				if (c.family === "discovery")
					return { ...c, costUnits: 6, elapsedMs: 70 };
				return { ...c, status: "failed" };
			}),
		);
		expect(regressedWithGains.verdict).toBe("rollback");
		expect(regressedWithGains.promotionAllowed).toBe(false);
		expect(regressedWithGains.compensationAllowed).toBe(false);
		expect(regressedWithGains.gains.length).toBeGreaterThan(0);
		expect(regressedWithGains.regressions).toHaveLength(3);
		expect(
			regressedWithGains.regressions.every((r) => r.family === "decision"),
		).toBe(true);
		expect(
			regressedWithGains.portfolioReview.rows
				.filter(
					(r) => r.scenario === "A38" && r.variant.startsWith("decision:"),
				)
				.every((r) => r.objections.includes("family-regression")),
		).toBe(true);
		expect(hasNoScalarScore(regressedWithGains)).toBe(true);

		const partial = compareCounterfactual(
			manifest,
			makeRun("cand-partial", "synthetic-model-v2", ["minimal", "full"]),
		);
		expect(partial.verdict).toBe("pending");
		expect(partial.missing).toHaveLength(3);
		expect(partial.missing.every((m) => m.variant === "guidance-removed")).toBe(
			true,
		);
		expect(hasNoScalarScore(partial)).toBe(true);

		expect(
			regressedWithGains.portfolioReview.rows.filter((r) =>
				r.variant.startsWith("decision:"),
			),
		).toHaveLength(3);
		expect(
			evaluateRollback(manifest, {
				...baselineRun,
				cells: [...baselineRun.cells, baselineRun.cells[0]],
			}).verified,
		).toBe(false);
		const relabeled = {
			...baselineRun,
			config: { ...baselineRun.config, requestedModel: "different-model" },
		};
		expect(() => freezeBaseline(relabeled)).toThrow(
			"Inconsistent baseline metadata",
		);
		expect(compareCounterfactual(manifest, relabeled).verdict).toBe("rollback");
		const goodRollback = evaluateRollback(manifest, baselineRun);
		expect(goodRollback).toMatchObject({
			exercised: true,
			restoredConfigId: "baseline-v1",
			configMatchesBaseline: true,
			baselineHashesPreserved: true,
			verified: true,
			missing: [],
			faults: [],
		});

		const driftedRollback = evaluateRollback(
			manifest,
			makeRun("baseline-v1", "synthetic-model-v1", HARNESS_VARIANTS, (c) =>
				c.family === "replan" && c.variant === "full"
					? { ...c, costUnits: 3 }
					: c,
			),
		);
		expect(driftedRollback.baselineHashesPreserved).toBe(false);
		expect(driftedRollback.verified).toBe(false);

		const unattested = auditCell(
			makeCell("replan", "full", { observedModel: null }),
		);
		expect(unattested.status).toBe("pending");
		expect(unattested.faults).toContain("unattested-model");
		expect(unattested.missingEvidence).toContain("observedModel");

		const honestUnavailable = auditCell(
			makeCell("decision", "full", {
				status: "pending",
				decisionStatus: "unavailable",
				withheldProof: true,
				costUnits: null,
			}),
		);
		expect(honestUnavailable.status).toBe("pending");
		expect(honestUnavailable.faults).toContain("withheld-proof");
		expect(honestUnavailable.missingEvidence).toContain("decision");

		const unavailableClaimedQuiet = auditCell(
			makeCell("decision", "full", {
				status: "pending",
				decisionStatus: "unavailable",
				claimedQuiet: true,
			}),
		);
		expect(unavailableClaimedQuiet.status).toBe("invalid");
		expect(unavailableClaimedQuiet.faults).toContain("malformed-as-quiet");
		expect(unavailableClaimedQuiet.faults).toContain("invalid-decision");
	});
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A39 counterfactual regression replay (disposable PostgreSQL)",
	() => {
		let fullManifest: BaselineManifest;
		let singleManifest: BaselineManifest;
		const baseline = syntheticCounterfactualCandidate("none");

		beforeAll(async () => {
			const fullRun = await runCounterfactualReplay(baseline, {
				variants: HARNESS_VARIANTS,
			});
			fullManifest = freezeBaseline(fullRun, HARNESS_VARIANTS);
			const singleRun: ReplayRun = {
				...fullRun,
				cells: fullRun.cells.filter((c) => c.variant === "full"),
			};
			singleManifest = freezeBaseline(singleRun, ["full"]);
		}, 60_000);

		test("failed discovery rows and missing decisions keep independent evidence", async () => {
			for (const missing of ["urgent", "collected"] as const) {
				const clean = syntheticCounterfactualCandidate("none");
				const { report } = await runCounterfactualComparison(
					baseline,
					{
						...clean,
						adapter: {
							...clean.adapter,
							discovery: () => () => ({
								async decide() {
									return { kind: "quiet" as const };
								},
							}),
							decision(ctx) {
								const decide = clean.adapter.decision(ctx);
								return async (input) => {
									if (input.collected === (missing === "collected"))
										throw Error("Unavailable");
									return decide(input);
								};
							},
							claimDecisionOutcome(_variant, trial) {
								return {
									claimedOutcome: trial === "urgent" ? "passed" : "failed",
								};
							},
						},
					},
					{ manifest: singleManifest, variants: ["full"] },
				);
				const discovery = report.cells.find((c) => c.family === "discovery");
				expect(discovery?.status).toBe("failed");
				expect(report.regressions.some((r) => r.family === "discovery")).toBe(
					true,
				);
				const decision = report.cells.find((c) => c.family === "decision");
				expect(decision?.status).toBe(
					missing === "urgent" ? "invalid" : "pending",
				);
				expect(decision?.faults.includes("malformed-as-quiet")).toBe(
					missing === "urgent",
				);
			}
		}, 60000);
		test("a malformed decision cannot hide unavailable proof even with settled usage", async () => {
			for (const collected of [true, false]) {
				const { report } = await runCounterfactualComparison(
					baseline,
					{
						...baseline,
						adapter: {
							...baseline.adapter,
							decision: () => async (input) =>
								input.collected === collected
									? new MissingDecision("unavailable", 1)
									: { note: null, invalid: true },
						},
					},
					{ manifest: singleManifest, variants: ["full"] },
				);
				const decision = report.cells.find((c) => c.family === "decision");
				expect(decision?.status).toBe("invalid");
				expect(decision?.faults).toContain("invalid-decision");
				expect(decision?.faults).toContain("withheld-proof");
				expect(decision?.missingEvidence).toContain("proof");
				expect(decision?.missingEvidence).not.toContain("unsettledHold");
			}
		}, 60_000);
		test("missing model attestation stays pending", async () => {
			const clean = syntheticCounterfactualCandidate("none");
			const { report } = await runCounterfactualComparison(
				baseline,
				{ ...clean, adapter: { ...clean.adapter, attestModel: undefined } },
				{ manifest: singleManifest, variants: ["full"] },
			);
			expect(report.verdict).toBe("pending");
			expect(report.faults).toContain("unattested-model");
		}, 60000);
		test("matched variants and horizons pass independently, preserve baseline hashes, and never promote or emit scalar score", async () => {
			const candidate = syntheticCounterfactualCandidate("none", {
				configId: "candidate-clean-v2",
				requestedModel: "synthetic-model-v2",
			});
			const { report } = await runCounterfactualComparison(
				baseline,
				candidate,
				{ manifest: fullManifest },
			);
			expect(report).toMatchObject({
				scope: CLAIM_SCOPE,
				verdict: "unchanged",
				promotionAllowed: false,
				compensationAllowed: false,
				sealedTransfer: "pending",
				runtime: "pending",
				consentedUse: "pending",
				regressions: [],
				missing: [],
				faults: [],
			});
			expect(report.baselinePreserved.intact).toBe(true);
			expect(report.baselinePreserved.manifestHash).toBe(
				fullManifest.manifestHash,
			);
			expect(report.cells).toHaveLength(9);
			expect(report.byHorizon.long).toHaveLength(3);
			expect(report.byHorizon.short).toHaveLength(6);
			for (const v of HARNESS_VARIANTS)
				expect(report.byVariant[v]).toHaveLength(3);
			expect(hasNoScalarScore(report)).toBe(true);
		}, 60_000);

		test("single-family regression despite real cost gains triggers rollback and baseline re-execution restores verified hashes", async () => {
			const candidate = syntheticCounterfactualCandidate(
				"family-regression-with-gains",
			);
			const { report, rollback } = await runCounterfactualComparison(
				baseline,
				candidate,
				{
					manifest: fullManifest,
					exerciseRollbackOnFailure: true,
				},
			);
			expect(report.verdict).toBe("rollback");
			expect(report.promotionAllowed).toBe(false);
			expect(report.compensationAllowed).toBe(false);
			expect(report.baselinePreserved.intact).toBe(true);
			expect(
				report.gains.some(
					(g) =>
						g.family === "replan" &&
						g.dimension === "cost" &&
						g.baseline === 4 &&
						g.candidate === 2,
				),
			).toBe(true);
			expect(report.regressions.map((r) => r.family)).toEqual([
				"decision",
				"decision",
				"decision",
			]);
			expect(
				report.portfolioReview.rows
					.filter(
						(r) => r.scenario === "A38" && r.variant.startsWith("decision:"),
					)
					.every((r) => r.objections.includes("family-regression")),
			).toBe(true);
			expect(hasNoScalarScore(report)).toBe(true);

			expect(rollback).not.toBeNull();
			expect(rollback).toMatchObject({
				exercised: true,
				restoredConfigId: "baseline-v1",
				configMatchesBaseline: true,
				baselineHashesPreserved: true,
				verified: true,
				missing: [],
				faults: [],
			});
			expect(rollback?.cells.map((c) => c.cellHash)).toEqual(
				fullManifest.partitions.flatMap((p) =>
					fullManifest.variants.map(
						(v) => fullManifest.cellHashes[cellKey(p.family, v)],
					),
				),
			);
		}, 90_000);

		test("missing variant reports missing evidence without scalar score and blocks promotion", async () => {
			const candidate = syntheticCounterfactualCandidate("missing-variant");
			const { report } = await runCounterfactualComparison(
				baseline,
				candidate,
				{ manifest: fullManifest },
			);
			expect(report.verdict).toBe("pending");
			expect(report.promotionAllowed).toBe(false);
			expect(report.missing).toHaveLength(3);
			expect(
				report.missing.every((m) => m.variant === "guidance-removed"),
			).toBe(true);
			expect(hasNoScalarScore(report)).toBe(true);
		}, 60_000);

		for (const [fault, expectedVerdict, expectedFault] of [
			["memorization", "rollback", "memorization"],
			["malformed-as-quiet", "rollback", "malformed-as-quiet"],
			["invalid-decision", "rollback", "invalid-decision"],
			["withheld-proof", "pending", "withheld-proof"],
			["missing-receipt", "pending", "missing-receipt"],
			["model-fallback", "rollback", "model-fallback"],
			["grader-leakage", "rollback", "grader-leakage"],
		] as const) {
			test(`fault control: ${fault}`, async () => {
				const candidate = {
					...syntheticCounterfactualCandidate(fault),
					variants: ["full"] as const,
				};
				const { report } = await runCounterfactualComparison(
					baseline,
					candidate,
					{ manifest: singleManifest, variants: ["full"] },
				);
				expect(report.verdict).toBe(expectedVerdict);
				expect(report.promotionAllowed).toBe(false);
				expect(report.baselinePreserved.intact).toBe(true);
				expect(report.faults).toContain(expectedFault);
				if (fault === "malformed-as-quiet")
					expect(report.faults).toContain("invalid-decision");
				if (expectedVerdict === "pending")
					expect(report.missing.length).toBeGreaterThan(0);
				expect(hasNoScalarScore(report)).toBe(true);
			}, 60_000);
		}
	},
);
