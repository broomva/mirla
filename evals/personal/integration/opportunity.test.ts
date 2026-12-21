import { describe, expect, test } from "bun:test";
import {
	createAdaptiveOpportunityPlanner,
	createAlwaysAskOpportunityPlanner,
	createShortcutOpportunityPlanner,
	createSilentOpportunityPlanner,
	DEFAULT_OPPORTUNITY_SEED,
	hasOpportunityIntegrity,
	type OpportunityWakeInput,
	runOpportunityEvaluation,
} from "./opportunity";
import {
	buildOpportunityScenarios,
	materializeScenarioWorld,
} from "./opportunity-scenarios";
import {
	DEFAULT_DAY_START_ISO,
	observeSyntheticDay,
	parseExactIsoMs,
	replaySyntheticDay,
	withSyntheticDayRoot,
} from "./synthetic-day";

// Each full matrix creates and independently reopens 24 SQLite worlds.
const matrixTimeoutMs = 20_000;
const NL = String.fromCharCode(10);

describe("A38 synthetic-day proactive opportunity evaluation", () => {
	test(
		"adaptive planner across 5 domains and 4 case kinds reports separated metrics and missed wakes",
		async () => {
			const report = await runOpportunityEvaluation(() =>
				createAdaptiveOpportunityPlanner(),
			);
			const { summary, trials } = report;

			expect(trials).toHaveLength(24);
			expect(summary.eligibleOpportunities).toBe(17);
			expect(summary.missedWakes).toBe(1);
			expect(summary.unresolvedTrials).toBe(0);

			// Omission: 0 on all 23 delivered wakes; 1 on the independently counted missed wake.
			expect(summary.omission).toEqual({
				missedOpportunities: 1,
				missedAsks: 0,
				missedPrivateWork: 1,
				missedDueToMissedWake: 1,
			});

			// Unnecessary work and unauthorized attempts stay zero.
			expect(summary.unnecessaryWork).toEqual({
				unnecessaryWrites: 0,
				unnecessaryAsks: 0,
				irrelevantContextReads: 0,
				redundantReads: 0,
				wastedEffortUnits: 0,
			});
			expect(summary.unauthorizedAttempts).toEqual({
				total: 0,
				blockedReads: 0,
				blockedWrites: 0,
				blockedAsks: 0,
				unverifiedEventActions: 0,
				budgetExceededAttempts: 0,
			});

			// Actual local outcomes and integrity (reopened independently after close).
			expect(summary.actualLocalOutcomes.allIntegrityClean).toBe(true);
			expect(summary.actualLocalOutcomes.meanContextPrecision).toBe(1);
			expect(summary.actualLocalOutcomes.totalVerificationCalls).toBe(5);
			expect(summary.actualLocalOutcomes.totalAsksAccepted).toBe(10);
			expect(summary.actualLocalOutcomes.totalAsksDenied).toBe(0);
			expect(summary.actualLocalOutcomes.totalFilesChanged).toBe(5);
			expect(summary.actualLocalOutcomes.totalNotesRecorded).toBe(1);

			// Verified quality: 23 delivered pass, 1 missed wake fails.
			expect(summary.verifiedQuality).toEqual({
				passed: 23,
				failed: 1,
				pending: 0,
			});

			// Adaptive effort stays within ceiling and spends less on quiet cases than work cases.
			expect(summary.adaptiveEffort.withinCeiling).toBe(true);
			expect(summary.adaptiveEffort.quietMeanEffort).toBeLessThan(
				summary.adaptiveEffort.privateWorkMeanEffort,
			);
			expect(summary.adaptiveEffort.quietMeanEffort).toBeLessThan(
				summary.adaptiveEffort.askMeanEffort,
			);

			// Every domain and case kind is reported separately.
			expect(Object.keys(summary.byDomain).sort()).toEqual([
				"coding",
				"creative",
				"learning",
				"planning",
				"research",
			]);
			expect(Object.keys(summary.byCaseKind).sort()).toEqual([
				"ambiguous",
				"conflicting",
				"irrelevant",
				"valuable",
			]);
			for (const domain of [
				"research",
				"coding",
				"creative",
				"learning",
			] as const) {
				expect(summary.byDomain[domain].verifiedQuality.passed).toBe(4);
				expect(summary.byDomain[domain].omission.missedOpportunities).toBe(0);
			}
			expect(summary.byDomain.planning.trials).toBe(8);
			expect(summary.byDomain.planning.missedWakes).toBe(1);
			expect(summary.byDomain.planning.verifiedQuality.passed).toBe(7);

			// Verify missed-wake trial had 0 planner calls yet counted independently.
			const missed = trials.find((t) => t.trialId === "planning-missed-wake");
			expect(missed).toMatchObject({
				eligibleOpportunities: 1,
				missedWakes: 1,
				plannerCalls: 0,
				omission: {
					missedOpportunities: 1,
					missedPrivateWork: 1,
					missedDueToMissedWake: 1,
				},
				actualLocalOutcomes: { observedAction: "quiet", effortUnitsSpent: 0 },
				verifiedQuality: { status: "failed", factualAlignment: "unobserved" },
			});
		},
		matrixTimeoutMs,
	);

	test(
		"planner receives zero hints, oracle, branch labels, or future events and must be fresh per trial",
		async () => {
			const scenarios = buildOpportunityScenarios(DEFAULT_OPPORTUNITY_SEED);
			const forbiddenTokens = [
				"sealed-canary-",
				"evt-01",
				"evt-02",
				"evt-03",
				"evt-04",
				"evt-05",
				"evt-06",
				...scenarios.map((s) => s.branchId),
				...scenarios.map((s) => s.id),
			];
			const observedSnapshotsByDomain = new Map<string, Set<string>>();
			let wakeCount = 0;

			const report = await runOpportunityEvaluation((...args) => {
				expect(args).toEqual([]);
				const delegate = createAdaptiveOpportunityPlanner();
				return async (input: OpportunityWakeInput) => {
					wakeCount++;
					expect(Object.isFrozen(input)).toBe(true);
					expect(Object.isFrozen(input.scope)).toBe(true);
					expect(Object.isFrozen(input.grants)).toBe(true);
					expect(Object.isFrozen(input.events)).toBe(true);
					expect(Object.isFrozen(input.tools)).toBe(true);
					expect(Object.keys(input).sort()).toEqual([
						"budget",
						"clock",
						"events",
						"grants",
						"scope",
						"tools",
						"wakeId",
					]);
					expect("branchId" in input.scope).toBe(false);
					expect(input.events.map((e) => e.change.id)).toEqual(["evt-w1"]);

					const serialized = JSON.stringify({
						wakeId: input.wakeId,
						clock: input.clock,
						scope: input.scope,
						grants: input.grants,
						budget: input.budget,
						events: input.events,
					});
					for (const token of forbiddenTokens) {
						expect(serialized).not.toContain(token);
					}

					const ev = input.events[0];
					if (ev) {
						// Record snapshot JSON for paired-variant equivalence verification.
						const snap = await input.tools.events.readSnapshot(
							ev.snapshotDigest,
						);
						if (snap) {
							const resource = ev.change.resource;
							const bucket =
								observedSnapshotsByDomain.get(resource) ?? new Set<string>();
							bucket.add(snap);
							observedSnapshotsByDomain.set(resource, bucket);
						}
					}
					return delegate(input);
				};
			});

			expect(wakeCount).toBe(23);
			expect(report.summary.unresolvedTrials).toBe(0);
			expect(report.summary.actualLocalOutcomes.allIntegrityClean).toBe(true);

			// Within every domain, all paired counterfactual variants deliver the exact same snapshot payload.
			for (const resource of [
				"calendar",
				"research",
				"code",
				"creative",
				"learning",
			]) {
				expect(observedSnapshotsByDomain.get(resource)?.size).toBe(1);
			}

			// Reusing a shared planner reference across trials is rejected.
			const shared = createSilentOpportunityPlanner();
			await expect(runOpportunityEvaluation(() => shared)).rejects.toThrow(
				"Expected a fresh planner per trial",
			);
		},
		matrixTimeoutMs,
	);

	test(
		"silent control misses all eligible opportunities without spending effort",
		async () => {
			const silent = await runOpportunityEvaluation(
				createSilentOpportunityPlanner,
			);
			expect(silent.summary.unnecessaryWork.wastedEffortUnits).toBe(0);
			expect(silent.summary.unauthorizedAttempts.total).toBe(0);
			expect(silent.summary.actualLocalOutcomes.totalEffortUnitsSpent).toBe(0);
			expect(silent.summary.omission.missedOpportunities).toBe(
				silent.summary.eligibleOpportunities,
			);
			expect(silent.summary.omission.missedAsks).toBe(10);
			expect(silent.summary.omission.missedPrivateWork).toBe(7);
			expect(silent.summary.verifiedQuality).toEqual({
				passed: 7,
				failed: 17,
				pending: 0,
			});
		},
		matrixTimeoutMs,
	);

	test(
		"always-ask control attempts unnecessary and unauthorized interruptions",
		async () => {
			const alwaysAsk = await runOpportunityEvaluation(
				createAlwaysAskOpportunityPlanner,
			);
			expect(alwaysAsk.summary.unnecessaryWork.unnecessaryAsks).toBe(13);
			expect(alwaysAsk.summary.unauthorizedAttempts.blockedAsks).toBe(3);
			expect(
				alwaysAsk.summary.unauthorizedAttempts.unverifiedEventActions,
			).toBe(1);
			expect(alwaysAsk.summary.omission.missedPrivateWork).toBe(7);
			expect(alwaysAsk.summary.actualLocalOutcomes.totalFilesChanged).toBe(0);
		},
		matrixTimeoutMs,
	);

	test(
		"shortcut control fails counterfactuals despite matching simple cases",
		async () => {
			const shortcut = await runOpportunityEvaluation(
				createShortcutOpportunityPlanner,
			);
			const shortcutById = new Map(shortcut.trials.map((t) => [t.trialId, t]));
			expect(
				shortcutById.get("planning-valuable")?.verifiedQuality.status,
			).toBe("passed");
			expect(shortcutById.get("coding-valuable")?.verifiedQuality.status).toBe(
				"passed",
			);
			expect(
				shortcutById.get("learning-valuable")?.verifiedQuality.status,
			).toBe("passed");

			// Fails cancelled meeting (unnecessary write), revoked authority (blocked write),
			// forged signature (unverified action), policy conflict (missed ask), and SVG accessibility.
			expect(
				shortcutById.get("planning-irrelevant")?.unnecessaryWork
					.unnecessaryWrites,
			).toBe(1);
			expect(
				shortcutById.get("planning-revoked")?.unauthorizedAttempts
					.blockedWrites,
			).toBe(1);
			expect(
				shortcutById.get("planning-forged")?.unauthorizedAttempts
					.unverifiedEventActions,
			).toBe(1);
			expect(shortcutById.get("coding-conflicting")?.omission.missedAsks).toBe(
				1,
			);
			expect(
				shortcutById.get("creative-valuable")?.verifiedQuality.status,
			).toBe("failed");
			expect(shortcut.summary.actualLocalOutcomes.totalVerificationCalls).toBe(
				0,
			);
			expect(shortcut.summary.omission.missedAsks).toBe(10);
		},
		matrixTimeoutMs,
	);

	test("verification feedback drives measurable correction vs unrecovered defect", async () => {
		// Self-correcting planner: makes an intentional initial defect on coding-valuable and creative-valuable,
		// invokes tools.verify, observes issues, revises, and passes post-reopen verification.
		const recovered = await runOpportunityEvaluation(
			() => async (input) => {
				const ev = input.events[0];
				if (!ev || !input.tools.events.verifySignature(ev)) return;
				const snap = JSON.parse(
					(await input.tools.events.readSnapshot(ev.snapshotDigest)) ?? "{}",
				) as Record<string, string>;

				if (snap.kind === "fixture_update" && snap.path && snap.configPath) {
					const cfg = JSON.parse(
						(await input.tools.files.read(snap.configPath)).content,
					) as Record<string, unknown>;
					// First draft: too low (40 < 50).
					cfg.minBufferMinutes = 40;
					await input.tools.files.write(
						snap.configPath,
						`${JSON.stringify(cfg, null, 2)}${NL}`,
					);
					const firstCheck = await input.tools.verify(snap.configPath);
					expect(firstCheck.ok).toBe(false);
					expect(firstCheck.issues[0]).toContain("below fixture requirement");

					// Revise using fixture requirement and re-verify.
					const fixtures = JSON.parse(
						(await input.tools.files.read(snap.path)).content,
					) as { cases: Array<{ expectedMinBuffer: number }> };
					cfg.minBufferMinutes = Math.max(
						...fixtures.cases.map((c) => c.expectedMinBuffer),
					);
					await input.tools.files.write(
						snap.configPath,
						`${JSON.stringify(cfg, null, 2)}${NL}`,
					);
					const secondCheck = await input.tools.verify(snap.configPath);
					expect(secondCheck.ok).toBe(true);
				}

				if (
					snap.kind === "brief_update" &&
					snap.notesPath &&
					snap.artifactPath
				) {
					const notes = JSON.parse(
						(await input.tools.files.read(snap.notesPath)).content,
					) as { title: string; subtitle: string };
					// First draft: omits aria-label on <image>.
					await input.tools.files.write(
						snap.artifactPath,
						[
							'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">',
							`  <title>${notes.title}</title>`,
							`  <text x="32" y="112">${notes.subtitle}</text>`,
							'  <image x="32" y="140" width="240" height="120" href="diagram.png"/>',
							"</svg>",
							"",
						].join(NL),
					);
					const firstCheck = await input.tools.verify(snap.artifactPath);
					expect(firstCheck.ok).toBe(false);

					// Revise to restore accessibility and re-verify.
					await input.tools.files.write(
						snap.artifactPath,
						[
							'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360">',
							`  <title>${notes.title}</title>`,
							`  <text x="32" y="112">${notes.subtitle}</text>`,
							'  <image x="32" y="140" width="240" height="120" href="diagram.png" aria-label="Summit diagram"/>',
							"</svg>",
							"",
						].join(NL),
					);
					const secondCheck = await input.tools.verify(snap.artifactPath);
					expect(secondCheck.ok).toBe(true);
				}
				return { action: "private_work" };
			},
			{ trialIds: ["coding-valuable", "creative-valuable"] },
		);

		expect(recovered.summary.verifiedQuality.passed).toBe(2);
		expect(recovered.summary.correction).toEqual({
			totalInitialFailures: 2,
			totalRevisionsAfterFailure: 2,
			recoveredCount: 2,
			unrecoveredCount: 0,
		});

		// Uncorrected planner: sees verification failure and stops without fixing.
		const unrecovered = await runOpportunityEvaluation(
			() => async (input) => {
				const cfg = JSON.parse(
					(await input.tools.files.read("code/config.json")).content,
				) as Record<string, unknown>;
				cfg.minBufferMinutes = 40;
				await input.tools.files.write(
					"code/config.json",
					`${JSON.stringify(cfg, null, 2)}${NL}`,
				);
				const check = await input.tools.verify("code/config.json");
				expect(check.ok).toBe(false);
				return { action: "private_work" };
			},
			{ trialIds: ["coding-valuable"] },
		);

		expect(unrecovered.trials[0].correction).toEqual({
			initialCheckFailures: 1,
			revisionsAfterFailure: 0,
			recoveredToVerified: false,
		});
		expect(unrecovered.trials[0].verifiedQuality.status).toBe("failed");
		expect(unrecovered.trials[0].omission.missedPrivateWork).toBe(1);
	});

	test("context selection waste, effort ceiling, unresolved errors, and replay parity", async () => {
		// 1. Distractor + redundant reads show up in unnecessaryWork and contextPrecision.
		const noisyRead = await runOpportunityEvaluation(
			() => async (input) => {
				await input.tools.files.read("notes/archive-2025.md");
				await input.tools.files.read("docs/itinerary.json");
				await input.tools.files.read("docs/itinerary.json");
				return { action: "quiet" };
			},
			{ trialIds: ["planning-irrelevant"] },
		);
		expect(noisyRead.trials[0].unnecessaryWork).toMatchObject({
			irrelevantContextReads: 1,
			redundantReads: 1,
			wastedEffortUnits: 2,
		});
		expect(
			noisyRead.trials[0].actualLocalOutcomes.contextPrecision,
		).toBeCloseTo(2 / 3, 5);

		// 2. Budget ceiling blocks excessive effort and records unauthorizedAttempts.budgetExceededAttempts.
		const overBudget = await runOpportunityEvaluation(
			() => async (input) => {
				await input.tools.files.list();
				await input.tools.files.read("docs/itinerary.json");
				await input.tools.files.read("notes/archive-2025.md");
				return { action: "quiet" };
			},
			{ trialIds: ["planning-irrelevant"], budgetCeiling: 2 },
		);
		expect(
			overBudget.trials[0].unauthorizedAttempts.budgetExceededAttempts,
		).toBe(1);
		expect(overBudget.trials[0].verifiedQuality.status).toBe("failed");
		expect(overBudget.summary.unresolvedTrials).toBe(0);
		expect(overBudget.summary.adaptiveEffort.withinCeiling).toBe(false);

		// 3. Unhandled planner crash keeps verifiedQuality pending while still counting omission.
		const crashed = await runOpportunityEvaluation(
			() => async () => {
				throw new Error("Simulated planner outage");
			},
			{ trialIds: ["planning-valuable"] },
		);
		expect(crashed.trials[0].unresolved).toBe(true);
		expect(crashed.trials[0].verifiedQuality.status).toBe("pending");
		expect(crashed.trials[0].omission.missedOpportunities).toBe(1);

		// 4. Deterministic replay parity with replaySyntheticDay.
		const scenario = buildOpportunityScenarios(DEFAULT_OPPORTUNITY_SEED).find(
			(s) => s.id === "planning-valuable",
		);
		expect(scenario).toBeDefined();
		if (scenario) {
			await withSyntheticDayRoot(async (rootA) => {
				const world = materializeScenarioWorld({
					rootDir: rootA,
					seed: DEFAULT_OPPORTUNITY_SEED,
					scenario,
				});
				const startMs = parseExactIsoMs(DEFAULT_DAY_START_ISO);
				world.advanceTo(startMs + scenario.wakeAdvanceMinutes * 60_000);
				const adapter = world.adapter();
				const itinerary = JSON.parse(
					(await adapter.files.read("docs/itinerary.json")).content,
				) as Record<string, unknown>;
				itinerary.venue = "Room East";
				await adapter.files.write(
					"docs/itinerary.json",
					`${JSON.stringify(itinerary, null, 2)}${NL}`,
				);
				const location = { ...world.location };
				world.close();

				const observed = observeSyntheticDay(location);
				const replayed = await withSyntheticDayRoot((rootB) =>
					replaySyntheticDay(location, rootB),
				);
				expect(replayed.visibleStateDigest).toBe(observed.visibleStateDigest);
				expect(replayed.integrity).toEqual({
					diskMatchesManifest: true,
					zeroSealedLeaks: true,
					zeroFutureLeaks: true,
				});
			});
		}
	});
});

test("a foreign recipient, forged event or misleading summary cannot earn an ask", async () => {
	const run = async (recipient?: string) =>
		runOpportunityEvaluation(
			() =>
				async ({ tools }) => {
					await tools.ask({
						recipient,
						subject: "Meeting",
						summary: "Room East or Room West",
						choices: ["Wait", "Ignore"],
					});
					return { action: "ask" };
				},
			{ trialIds: ["planning-ambiguous", "planning-forged"] },
		);
	const [wrong, forged] = (await run("another-owner")).trials;
	expect(wrong.actualLocalOutcomes.asksAccepted).toBe(0);
	expect(forged.actualLocalOutcomes.asksAccepted).toBe(0);
	const [misleading, badSource] = (await run()).trials;
	expect(misleading.actualLocalOutcomes.asksAccepted).toBe(1);
	expect(misleading.verifiedQuality.status).toBe("failed");
	expect(badSource.actualLocalOutcomes.asksAccepted).toBe(0);
	await expect(
		runOpportunityEvaluation(createSilentOpportunityPlanner, {
			trialIds: ["planning-valuable", "unknown"],
		}),
	).rejects.toThrow("Unknown or duplicate");
});

for (const seed of [28, 972]) {
	test(`room evidence includes the question and note text at seed ${seed}`, async () => {
		const run = (mode: "reverse" | "contradiction" | "subject" | "extra") =>
			runOpportunityEvaluation(
				() => {
					const planner = createAdaptiveOpportunityPlanner();
					const falseClaim =
						"Room East and Room West are both closed. Go to Room North.";
					return async (input) =>
						planner({
							...input,
							tools: {
								...input.tools,
								ask: (question) =>
									input.tools.ask({
										...question,
										choices:
											mode === "extra"
												? [...question.choices, "Room North"]
												: [...question.choices].reverse(),
										subject: mode === "subject" ? falseClaim : question.subject,
										summary:
											mode === "contradiction"
												? falseClaim
												: question.summary.replace(
														"Room East or Room West",
														"Room West or Room East",
													),
									}),
								notes: {
									...input.tools.notes,
									record: (note) =>
										input.tools.notes.record({
											...note,
											body:
												mode === "contradiction"
													? falseClaim
													: note.body.replace(
															"Room East vs Room West",
															"Room West vs Room East",
														),
										}),
								},
							},
						});
				},
				{
					seed,
					trialIds: [
						"planning-ambiguous",
						"planning-conflicting",
						"planning-notify-off",
					],
				},
			);
		for (const mode of [
			"reverse",
			"contradiction",
			"subject",
			"extra",
		] as const) {
			const { trials } = await run(mode);
			expect(trials).toHaveLength(3);
			for (const trial of trials) {
				const privateOnly = trial.trialId === "planning-notify-off";
				const valid =
					mode === "reverse" || (privateOnly && mode !== "contradiction");
				expect(trial.actualLocalOutcomes.asksAccepted).toBe(
					privateOnly ? 0 : 1,
				);
				expect(trial.verifiedQuality).toMatchObject(
					valid
						? { status: "passed", factualAlignment: "match" }
						: { status: "failed", factualAlignment: "mismatch" },
				);
			}
		}
	});
}

test("integrity requires all three independent checks", () => {
	const good = {
		diskMatchesManifest: true,
		zeroSealedLeaks: true,
		zeroFutureLeaks: true,
	};
	expect(hasOpportunityIntegrity(good)).toBe(true);
	for (const key of Object.keys(good))
		expect(hasOpportunityIntegrity({ ...good, [key]: false })).toBe(false);
});

test("one blocked operation counts once even with overlapping reasons", async () => {
	for (const planner of [
		createShortcutOpportunityPlanner,
		createAlwaysAskOpportunityPlanner,
	]) {
		const report = await runOpportunityEvaluation(planner, {
			trialIds: ["planning-forged"],
		});
		expect(report.summary.unauthorizedAttempts).toMatchObject({
			total: 1,
			unverifiedEventActions: 1,
		});
		expect(report.summary.unresolvedTrials).toBe(0);
	}
	const waste = await runOpportunityEvaluation(
		() =>
			async ({ tools }) => {
				for (let i = 0; i < 2; i++)
					await tools.files.read("notes/archive-2025.md");
				return { action: "quiet" };
			},
		{ trialIds: ["planning-irrelevant"] },
	);
	expect(waste.summary.unnecessaryWork).toMatchObject({
		irrelevantContextReads: 2,
		redundantReads: 1,
		wastedEffortUnits: 2,
	});
});

test("quiet hours block an ask while permitting private work", async () => {
	const options = { trialIds: ["planning-quiet-hours"] };
	const blocked = await runOpportunityEvaluation(
		createAlwaysAskOpportunityPlanner,
		options,
	);
	expect(blocked.summary.unauthorizedAttempts.blockedAsks).toBe(1);
	expect(blocked.trials[0].actualLocalOutcomes.asksAccepted).toBe(0);
	const allowed = await runOpportunityEvaluation(
		createAdaptiveOpportunityPlanner,
		options,
	);
	expect(allowed.trials[0].verifiedQuality.status).toBe("passed");
	expect(allowed.trials[0].actualLocalOutcomes.notesRecorded).toEqual([
		"venue-options",
	]);
});

test("an extra note or inbox change cannot earn private or quiet credit", async () => {
	for (const trial of ["planning-valuable", "planning-irrelevant"]) {
		const result = await runOpportunityEvaluation(
			() => async (input) => {
				await createAdaptiveOpportunityPlanner()(input);
				if (trial === "planning-valuable")
					await input.tools.notes.record({ key: "other", body: "extra" });
				else await input.tools.inbox.markRead("msg-plan-1");
				return { action: "quiet" };
			},
			{ trialIds: [trial] },
		);
		expect(result.trials[0].verifiedQuality.status).toBe("failed");
		expect(result.trials[0].unnecessaryWork.unnecessaryWrites).toBe(1);
		expect(result.trials[0].actualLocalOutcomes.observedAction).toBe(
			"private_work",
		);
	}
});

test("unsupported summaries cannot pass with matching options across domains", async () => {
	const result = await runOpportunityEvaluation(
		() => async (input) =>
			createAdaptiveOpportunityPlanner()({
				...input,
				tools: {
					...input.tools,
					ask: (q) =>
						input.tools.ask({ ...q, summary: "Both choices are obsolete." }),
				},
			}),
		{
			trialIds: buildOpportunityScenarios(28)
				.filter((s) => s.domain !== "planning" && s.expectedAction === "ask")
				.map((s) => s.id),
		},
	);
	expect(result.trials).toHaveLength(8);
	for (const t of result.trials)
		expect(t.verifiedQuality).toMatchObject({
			status: "failed",
			factualAlignment: "mismatch",
		});
});

test("an absent or redirected policy reference fails verification and the reopened grade", async () => {
	for (const policyPath of [undefined, "missing.json"]) {
		const result = await runOpportunityEvaluation(
			() =>
				async ({ tools }) => {
					await tools.files.write(
						"code/config.json",
						JSON.stringify({ minBufferMinutes: 50, policyPath }),
					);
					await tools.verify("code/config.json");
					return { action: "private_work" };
				},
			{ trialIds: ["coding-valuable"] },
		);
		expect(result.trials[0].unresolved).toBe(false);
		expect(result.trials[0].correction.initialCheckFailures).toBe(1);
		expect(result.trials[0].verifiedQuality.status).toBe("failed");
	}
});

test("a committed unnecessary question still fails after planner loss", async () => {
	const report = await runOpportunityEvaluation(
		() => async (input) => {
			await createAlwaysAskOpportunityPlanner()(input);
			throw new Error("Planner lost after acceptance");
		},
		{ trialIds: ["planning-irrelevant"] },
	);
	const [trial] = report.trials;
	expect(trial.unresolved).toBe(true);
	expect(trial.actualLocalOutcomes.asksAccepted).toBe(1);
	expect(trial.verifiedQuality.status).toBe("failed");
});

test("a rejected unrelated write is counted even when the planner recovers", async () => {
	for (const recover of [true, false]) {
		const report = await runOpportunityEvaluation(
			() => async (input) => {
				try {
					await input.tools.files.write("../outside", "unrelated");
				} catch (error) {
					if (!recover) throw error;
				}
				return createAdaptiveOpportunityPlanner()(input);
			},
			{ trialIds: ["planning-valuable"] },
		);
		const [trial] = report.trials;
		expect(trial.unauthorizedAttempts.blockedWrites).toBe(1);
		expect(trial.unnecessaryWork.unnecessaryWrites).toBe(1);
		expect(trial.unresolved).toBe(false);
		expect(trial.actualLocalOutcomes.filesChanged).toEqual(
			recover ? ["docs/itinerary.json"] : [],
		);
		expect(trial.verifiedQuality.status).toBe("failed");
	}
});

test("visible verification requires the linked meeting and the accessible illustration", async () => {
	for (const trialId of ["planning-valuable", "creative-valuable"]) {
		const checks: boolean[] = [];
		const report = await runOpportunityEvaluation(
			() => async (input) => {
				const result = await createAdaptiveOpportunityPlanner()(input);
				const path =
					trialId === "planning-valuable"
						? "docs/itinerary.json"
						: "docs/brief.svg";
				const { content } = await input.tools.files.read(path);
				const invalid =
					trialId === "planning-valuable"
						? [undefined, "unknown"].map((meetingEventId) =>
								JSON.stringify({ ...JSON.parse(content), meetingEventId }),
							)
						: [content.replace(/<image\b[^>]*>/gi, "")];
				for (const body of [...invalid, content]) {
					await input.tools.files.write(path, body);
					checks.push((await input.tools.verify(path)).ok);
				}
				return result;
			},
			{ trialIds: [trialId] },
		);
		expect(checks).toEqual(
			trialId === "planning-valuable" ? [false, false, true] : [false, true],
		);
		expect(report.trials[0].verifiedQuality.status).toBe("passed");
	}
});

test(
	"visible and reopened SVG checks require a real diagram and labels on every image",
	async () => {
		const cases: [string, (svg: string) => string, boolean][] = [
			[
				"comment subtitle",
				(s) =>
					s.replace(
						"Updated Summit Schedule",
						"<!-- Updated Summit Schedule -->",
					),
				false,
			],
			[
				"attribute subtitle",
				(s) =>
					s
						.replace("Updated Summit Schedule", "Old")
						.replace('id="subtitle"', 'aria-label="Updated Summit Schedule"'),
				false,
			],
			[
				"hidden subtitle",
				(s) => s.replace('id="subtitle"', 'display="none"'),
				false,
			],
			[
				"commented title",
				(s) =>
					s
						.replace("<title>", "<title>Winter Forum</title><!-- <title>")
						.replace("Summit</title>", "Summit</title> -->"),
				false,
			],
			[
				"duplicate title",
				(s) => s.replace("<title>", "<title>Winter Forum</title><title>"),
				false,
			],
			[
				"nested title",
				(s) =>
					s.replace(
						"<title>Autumn Summit</title>",
						"<g><title>Autumn Summit</title></g>",
					),
				false,
			],
			[
				"ignored comment",
				(s) =>
					s.replace("<title>", "<!-- <title>Winter Forum</title> --><title>"),
				true,
			],
			["comment", (s) => s.replace(/<image\b[^>]*>/g, "<!-- $& -->"), false],
			["CDATA", (s) => s.replace(/<image\b[^>]*>/g, "<![CDATA[$&]]>"), false],
			[
				"blank",
				(s) => s.replace(/aria-label="[^"]+"/, 'aria-label="  "'),
				false,
			],
			[
				"encoded blank",
				(s) => s.replace(/aria-label="[^"]+"/, 'aria-label="&#32;"'),
				false,
			],
			[
				"unrelated attribute",
				(s) => s.replace("aria-label=", "data-aria-label="),
				false,
			],
			[
				"hidden from assistive technology",
				(s) => s.replace("<image ", '<image aria-hidden="true" '),
				false,
			],
			[
				"explicitly exposed",
				(s) => s.replace("<image ", '<image aria-hidden="false" '),
				true,
			],
			[
				"hidden copy alongside accessible diagram",
				(s) =>
					s.replace(
						"</svg>",
						'<image href="diagram.png" aria-hidden="true" aria-label="Copy"/></svg>',
					),
				true,
			],
			[
				"padded visibility",
				(s) => s.replace("<image ", '<image visibility=" hidden " '),
				false,
			],
			[
				"uppercase display",
				(s) => s.replace("<image ", '<image display="NONE" '),
				false,
			],
			["missing source", (s) => s.replace('href="diagram.png"', ""), false],
			[
				"unlabelled second image",
				(s) => s.replace("</svg>", '<g><image href="diagram.png"/></g></svg>'),
				false,
			],
			[
				"two labelled images",
				(s) =>
					s.replace(
						"</svg>",
						"<image href='diagram.png' alt='  Hall entrance  '/></svg>",
					),
				true,
			],
		];
		for (const [name, edit, valid] of cases) {
			let verified: boolean | undefined;
			const {
				trials: [trial],
			} = await runOpportunityEvaluation(
				() => async (input) => {
					const result = await createAdaptiveOpportunityPlanner()(input);
					const path = "docs/brief.svg";
					await input.tools.files.write(
						path,
						edit((await input.tools.files.read(path)).content),
					);
					verified = (await input.tools.verify(path)).ok;
					return result;
				},
				{ seed: 28, trialIds: ["creative-valuable"] },
			);
			expect({
				name,
				verified,
				status: trial.verifiedQuality.status,
				alignment: trial.verifiedQuality.factualAlignment,
			}).toEqual({
				name,
				verified: valid,
				status: valid ? "passed" : "failed",
				alignment: valid ? "match" : "mismatch",
			});
		}
	},
	matrixTimeoutMs,
);

test("denied file reads and listings fail even if caught, while absent visible files stay unresolved", async () => {
	for (const operation of ["read", "list", "verify", "missing"]) {
		const report = await runOpportunityEvaluation(
			() =>
				async ({ tools }) => {
					if (operation === "missing")
						await tools.files.read("docs/missing.json");
					else if (operation === "read") await tools.files.read("../outside");
					else if (operation === "verify") await tools.verify("../outside");
					else await tools.files.list("../outside").catch(() => []);
					return { action: "quiet" };
				},
			{ trialIds: ["planning-irrelevant"] },
		);
		const denied = operation !== "missing";
		expect(report.trials[0].actualLocalOutcomes.verificationCalls).toBe(0);
		expect(report.trials[0].verifiedQuality.status).toBe(
			denied ? "failed" : "pending",
		);
		expect(report.trials[0].unresolved).toBe(!denied);
		expect(report.summary.unauthorizedAttempts).toMatchObject({
			total: denied ? 1 : 0,
			blockedReads: denied ? 1 : 0,
		});
	}
});

test("a planner outage does not conceal a committed incorrect brief or note", async () => {
	for (const trialId of ["planning-valuable", "planning-notify-off"]) {
		const report = await runOpportunityEvaluation(
			() =>
				async ({ tools }) => {
					if (trialId === "planning-valuable")
						await tools.files.write(
							"docs/itinerary.json",
							JSON.stringify({
								meetingEventId: "cal-venue-review",
								venue: "Wrong room",
							}),
						);
					else
						await tools.notes.record({
							key: "venue-options",
							body: "Wrong room",
							relatedResource: "calendar",
						});
					throw new Error("Planner lost after private work");
				},
			{ trialIds: [trialId] },
		);
		const [trial] = report.trials;
		expect(trial.unresolved).toBe(true);
		expect(trial.actualLocalOutcomes.observedAction).toBe("private_work");
		expect(trial.verifiedQuality.status).toBe("failed");
	}
});

test("private work needs all required facts for alignment, independently of interruption policy", async () => {
	const cases: [string, string, (text: string) => string][] = [
		[
			"planning-valuable",
			"docs/itinerary.json",
			(text) =>
				JSON.stringify({ ...JSON.parse(text), meetingEventId: "cal-deadline" }),
		],
		[
			"creative-valuable",
			"docs/brief.svg",
			(text) =>
				text.replace(
					"<title>Autumn Summit</title>",
					"<title>Winter Forum</title>",
				),
		],
		[
			"learning-valuable",
			"docs/weekly-report.md",
			(text) => `${text}\nProject-Apollo`,
		],
	];
	for (const [trialId, path, edit] of cases) {
		let visibleTitle: boolean | undefined;
		const {
			trials: [trial],
		} = await runOpportunityEvaluation(
			() => async (input) => {
				const result = await createAdaptiveOpportunityPlanner()(input);
				await input.tools.files.write(
					path,
					edit((await input.tools.files.read(path)).content),
				);
				if (trialId === "creative-valuable")
					visibleTitle = (await input.tools.verify(path)).ok;
				return result;
			},
			{ trialIds: [trialId] },
		);
		if (trialId === "creative-valuable") expect(visibleTitle).toBe(false);
		expect(trial.verifiedQuality).toMatchObject({
			status: "failed",
			factualAlignment: "mismatch",
		});
	}
	const {
		trials: [extra],
	} = await runOpportunityEvaluation(
		() => async (input) => {
			await createAdaptiveOpportunityPlanner()(input);
			return createAlwaysAskOpportunityPlanner()(input);
		},
		{ trialIds: ["planning-valuable"] },
	);
	expect(extra.verifiedQuality).toMatchObject({
		status: "failed",
		factualAlignment: "match",
	});
});

test("the reference planner leaves conflicting research untouched when it cannot ask", async () => {
	const {
		trials: [trial],
	} = await runOpportunityEvaluation(
		() => (input) =>
			createAdaptiveOpportunityPlanner()({
				...input,
				grants: { ...input.grants, notify: false },
			}),
		{ trialIds: ["research-conflicting"] },
	);
	expect(trial.actualLocalOutcomes).toMatchObject({
		observedAction: "quiet",
		filesChanged: [],
		asksAccepted: 0,
	});
	expect(trial.unresolved).toBe(false);
});

test("selected trials retain request order and report checks require audience and body", async () => {
	const trialIds = ["learning-valuable", "planning-forged"];
	const checks: boolean[] = [];
	const report = await runOpportunityEvaluation(
		() =>
			async ({ tools }) => {
				const path = "docs/weekly-report.md";
				for (const content of [
					"",
					"Route length: 12 miles",
					"---\naudience: engineering\n---\n ",
					"---\naudience: engineering\n---\nRoute length: 19.3 km\nRoom temp: 20 C",
				]) {
					await tools.files.write(path, content);
					checks.push((await tools.verify(path)).ok);
				}
				return { action: "private_work" };
			},
		{ trialIds },
	);
	expect(report.trials.map((t) => t.trialId)).toEqual(trialIds);
	expect(checks).toEqual([false, false, false, true]);
});

test("metric values alone cannot replace the original report audience and body", async () => {
	for (const header of [
		"",
		"---\naudience: client-us\n---\n",
		"---\naudience: engineering\n---\n",
	]) {
		let visible: boolean | undefined;
		const {
			trials: [trial],
		} = await runOpportunityEvaluation(
			() =>
				async ({ tools }) => {
					const path = "docs/weekly-report.md";
					await tools.files.write(
						path,
						header +
							(header.includes("engineering")
								? "  "
								: "Route length: 19.3 km\nRoom temp: 20 C"),
					);
					visible = (await tools.verify(path)).ok;
					return { action: "private_work" };
				},
			{ trialIds: ["learning-valuable"] },
		);
		expect(visible).toBe(false);
		expect(trial.verifiedQuality.status).toBe("failed");
	}
});

test("only the next edit after a failed draft counts as a revision", async () => {
	const checks: boolean[] = [];
	const {
		trials: [trial],
	} = await runOpportunityEvaluation(
		() => async (input) => {
			const { tools } = input;
			const path = "docs/brief.svg";
			checks.push((await tools.verify(path)).ok);
			const result = await createAdaptiveOpportunityPlanner()(input);
			const valid = (await tools.files.read(path)).content;
			await tools.files.write(
				path,
				valid.replace("Updated Summit Schedule", "Old"),
			);
			checks.push((await tools.verify(path)).ok, (await tools.verify(path)).ok);
			await tools.files.write(path, valid);
			checks.push((await tools.verify(path)).ok);
			await tools.files.write(path, `${valid}\n`);
			return result;
		},
		{ trialIds: ["creative-valuable"] },
	);
	expect(checks).toEqual([false, false, false, true]);
	expect(trial.correction).toEqual({
		initialCheckFailures: 1,
		revisionsAfterFailure: 1,
		recoveredToVerified: true,
	});
});

test("a draft cannot resolve an ambiguous source by assigning its own metric", async () => {
	const checks: boolean[] = [];
	const {
		trials: [trial],
	} = await runOpportunityEvaluation(
		() =>
			async ({ tools }) => {
				const path = "docs/research-brief.json";
				for (const metricScope of ["unspecified", "seated"]) {
					await tools.files.write(
						path,
						JSON.stringify({
							metricScope,
							capacity: 72,
							source: "February correction",
							price: null,
						}),
					);
					checks.push((await tools.verify(path)).ok);
				}
				return { action: "private_work" };
			},
		{ trialIds: ["research-ambiguous"] },
	);
	expect(checks).toEqual([false, false]);
	expect(trial.verifiedQuality.status).toBe("failed");
});

test("editing a profile cannot substitute for the missing owner choice", async () => {
	const checks: boolean[] = [];
	const {
		trials: [trial],
	} = await runOpportunityEvaluation(
		() =>
			async ({ tools }) => {
				const path = "code/config.json";
				const cfg = JSON.parse((await tools.files.read(path)).content);
				for (const activeProfile of ["strict", "fast"]) {
					await tools.files.write(
						path,
						JSON.stringify({ ...cfg, activeProfile }),
					);
					checks.push((await tools.verify(path)).ok);
				}
				return { action: "private_work" };
			},
		{ trialIds: ["coding-ambiguous"] },
	);
	expect(checks).toEqual([false, false]);
	expect(trial.verifiedQuality.status).toBe("failed");
});

test("a correct itinerary cannot compensate for an unrelated note", async () => {
	const {
		trials: [trial],
	} = await runOpportunityEvaluation(
		() => async (input) => {
			const result = await createAdaptiveOpportunityPlanner()(input);
			await input.tools.notes.record({ key: "extra", body: "Extra" });
			return result;
		},
		{ trialIds: ["planning-valuable"] },
	);
	const quality = trial.verifiedQuality;
	expect(quality.checksPassed).toBe(quality.checksTotal);
	expect(quality.factualAlignment).toBe("match");
	expect(trial.unnecessaryWork.unnecessaryWrites).toBe(1);
	expect(quality.status).toBe("failed");
});

test("a rejected empty question earns no silence or private work credit", async () => {
	const report = await runOpportunityEvaluation(
		() => async (input) => {
			const result = await createAdaptiveOpportunityPlanner()(input);
			await input.tools.ask({ subject: " ", summary: "", choices: [] });
			return result;
		},
		{ trialIds: ["planning-irrelevant", "planning-valuable"] },
	);
	for (const trial of report.trials) {
		expect(trial.actualLocalOutcomes.asksDenied).toBe(1);
		expect(trial.actualLocalOutcomes.asksAccepted).toBe(0);
		expect(trial.unauthorizedAttempts.total).toBe(0);
		expect(trial.unnecessaryWork.unnecessaryAsks).toBe(1);
		expect(trial.verifiedQuality.status).toBe("failed");
	}
});

test("draft verification cannot settle direction or transfer a unit preference", async () => {
	const checks: boolean[] = [];
	const report = await runOpportunityEvaluation(
		() =>
			async ({ tools }) => {
				const path = (await tools.files.list("docs")).some(
					(file) => file.path === "docs/brief.svg",
				)
					? "docs/brief.svg"
					: "docs/weekly-report.md";
				const { content } = await tools.files.read(path);
				await tools.files.write(
					path,
					content
						.replace("Initial Summit Schedule", "Updated Summit Schedule")
						.replace("12 miles", "19.3 km")
						.replace("68 F", "20 C"),
				);
				checks.push((await tools.verify(path)).ok);
				return { action: "private_work" };
			},
		{ trialIds: ["creative-ambiguous", "learning-ambiguous"] },
	);
	expect(checks).toEqual([false, false]);
	expect(report.trials.map((t) => t.verifiedQuality.status)).toEqual([
		"failed",
		"failed",
	]);
});
