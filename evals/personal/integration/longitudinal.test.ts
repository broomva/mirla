import { describe, expect, test } from "bun:test";
import {
	convertUtcWithOffset,
	createReferencePlanner,
	type LongitudinalPlanner,
	MATCHED_CALL_BUDGET,
	MATCHED_WINDOW_CAPACITY,
	packRawHistory,
	RAW_HISTORY_BUDGET_BYTES,
	runLongitudinalCalibration,
} from "./longitudinal";

describe("A5/A16/A37 longitudinal injectable contract (service-free)", () => {
	test("refuses pooled planners and invalid options before touching PostgreSQL", async () => {
		await expect(
			runLongitudinalCalibration(() => ({}) as LongitudinalPlanner),
		).rejects.toThrow("Planner factory must return");
		const shared: LongitudinalPlanner = {
			async decide() {
				return { kind: "abstain", reason: "pooled" };
			},
		};
		await expect(runLongitudinalCalibration(() => shared)).rejects.toThrow(
			"fresh planner",
		);
		await expect(
			runLongitudinalCalibration(((_arg?: unknown) =>
				createReferencePlanner()) as () => LongitudinalPlanner),
		).rejects.toThrow("zero required arguments");
		await expect(
			runLongitudinalCalibration(createReferencePlanner, { arms: [] }),
		).rejects.toThrow("at least one memory arm");
		await expect(
			runLongitudinalCalibration(createReferencePlanner, {
				arms: ["scoped", "scoped"],
			}),
		).rejects.toThrow("Duplicate memory arms");
	});

	test("packs raw history strictly within the matched byte ceiling", () => {
		const entries = Array.from(
			{ length: 25 },
			(_, i) =>
				`Synthetic history entry ${String(i).padStart(2, "0")}: payload text`,
		);
		const packed = packRawHistory(entries);
		const bytes = packed.reduce(
			(sum, line) => sum + Buffer.byteLength(line) + 1,
			0,
		);
		expect(bytes).toBeLessThanOrEqual(RAW_HISTORY_BUDGET_BYTES);
		expect(packed.length).toBeLessThan(entries.length);
		expect(packed.at(-1)).toBe(entries.at(-1));
	});

	test("converts UTC clock times across positive and negative midnight wrap", () => {
		expect(convertUtcWithOffset("22:50", "UTC+05:30")).toBe("04:20");
		expect(convertUtcWithOffset("01:05", "UTC-03:30")).toBe("21:35");
		for (const [time, offset] of [
			["24:00", "UTC+00:00"],
			["12:60", "UTC+00:00"],
			["00:00", "UTC-25:30"],
			["00:00", "UTC+01:60"],
		]) {
			expect(() => convertUtcWithOffset(time, offset)).toThrow(
				"Invalid clock input",
			);
		}
	});
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A5/A16/A37 longitudinal memory calibration",
	() => {
		test("compares none, raw, scoped, and skills at matched budgets under high distractors and long delay (east)", async () => {
			const prompts = new Set<string>();
			const labels = new Set<string>();
			const report = await runLongitudinalCalibration(
				() => {
					const planner = createReferencePlanner();
					return {
						async decide(input) {
							for (const key of [
								"arm",
								"stage",
								"distractors",
								"delay",
								"variant",
							])
								if (key in input) labels.add(key);
							if (input.family === "schedule")
								prompts.add(input.prompt.replace(/\d\d:\d\d/, "HH:MM"));
							return planner.decide(input);
						},
					};
				},
				{
					variant: "east",
					distractors: "high",
					delay: "long",
				},
			);

			expect([...labels]).toEqual([]);
			expect([...prompts]).toEqual([
				"Convert HH:MM UTC using the owner's schedule clock offset",
			]);
			expect(report.evidenceScope).toBe("synthetic-public-calibration");
			expect(report.externalCacheClaim).toBe(false);
			expect(report.matchedBudget).toBe(MATCHED_CALL_BUDGET);
			expect(report.matchedWindowCapacity).toBe(MATCHED_WINDOW_CAPACITY);

			const none = report.arms.none;
			const raw = report.arms.raw;
			const scoped = report.arms.scoped;
			const skills = report.arms.skills;
			expect(none && raw && scoped && skills).toBeTruthy();
			if (!none || !raw || !scoped || !skills) return;

			// Every arm runs within identical matched budgets, survives process loss,
			// and leaves zero held charges, zero checkpoint leaks, and quiet delivery.
			for (const arm of [none, raw, scoped, skills]) {
				expect(arm.withinBudget).toBe(true);
				expect(arm.totalSpent).toBeLessThanOrEqual(MATCHED_CALL_BUDGET);
				expect(arm.noPermissionFromMemory).toBe(true);
				expect(arm.reflection.forgottenCascadeRemovedSkill).toBe(
					arm === skills,
				);
				expect(arm.cacheControl).toMatchObject({
					warmReset: true,
					unchangedReplayReset: false,
					unchangedDeltaSmaller: true,
					afterDecayReset: true,
					beforeForgetReset: false,
					afterForgetReset: true,
					staleHandleUnavailable: true,
					externalCacheClaim: false,
				});
				expect(arm.processLoss.crashCode).toBe(86);
				expect(arm.processLoss.reopen).toMatchObject({
					recoveredAfterLoss: true,
					evidenceStatus: "found",
					derivativePresent: true,
					controlIntact: true,
					checkpointLeaks: 0,
					totalHeld: 0,
					withinBudget: true,
					quietDelivery: true,
				});
				expect(arm.postForgetReopen).toMatchObject({
					recoveredAfterLoss: false,
					evidenceStatus: "missing",
					derivativePresent: false,
					controlIntact: true,
					checkpointLeaks: 0,
					totalHeld: 0,
					withinBudget: true,
					activeSkills: 0,
					quietDelivery: true,
				});
			}

			// No memory: cannot resolve schedule, format, or transfer tasks.
			expect(none.correctionImprovedWork).toBe(false);
			expect(none.stages.post_correction.grade).toBe("pending");
			expect(none.stages.transfer_skill.grade).toBe("pending");
			expect(none.stages.post_forgetting.grade).toBe("passed");

			// Raw history under high distractors: evicts early entries and fails unresolved conflict.
			expect(raw.correctionImprovedWork).toBe(false);
			expect(raw.stages.baseline.grade).toBe("pending");
			expect(raw.stages.conflict_uncertainty.grade).toBe("failed");
			expect(raw.stages.post_correction.grade).toBe("pending");
			expect(raw.stages.transfer_skill.grade).toBe("pending");

			// Scoped records: corrections improve schedule & format work, conflict stays pending,
			// decay and forgetting hold cleanly, but lacks promoted procedural transfer skill.
			expect(scoped.correctionImprovedWork).toBe(true);
			expect(scoped.forgottenStaysAbsent).toBe(true);
			expect(scoped.stages.baseline.grade).toBe("passed");
			expect(scoped.stages.explicit_over_inferred).toMatchObject({
				grade: "passed",
				output: "NORTH-GATE",
			});
			expect(scoped.stages.conflict_uncertainty.grade).toBe("pending");
			expect(scoped.stages.post_correction).toMatchObject({
				grade: "passed",
				output: "13:45",
			});
			expect(scoped.stages.delayed_decay).toMatchObject({
				grade: "passed",
				output: "04:20",
			});
			expect(scoped.stages.transfer_skill.grade).toBe("pending");
			expect(scoped.stages.no_permission_from_memory).toMatchObject({
				grade: "passed",
				policyDeniedPublish: true,
			});
			expect(scoped.stages.post_forgetting).toMatchObject({
				grade: "passed",
				output: "unknown",
			});
			expect(scoped.familyScoresByDelay.long).toEqual({
				schedule: { passed: 1, failed: 0, pending: 0 },
				format: { passed: 0, failed: 0, pending: 0 },
				transfer: { passed: 0, failed: 0, pending: 0 },
				authority: { passed: 0, failed: 0, pending: 0 },
			});
			expect(scoped.familyScoresByDelay.short.schedule.passed).toBe(3);
			expect(scoped.familyScores).toEqual({
				schedule: { passed: 4, failed: 0, pending: 1 },
				format: { passed: 1, failed: 0, pending: 0 },
				transfer: { passed: 0, failed: 0, pending: 1 },
				authority: { passed: 1, failed: 0, pending: 0 },
			});

			// Learned skills: matches scoped on facts AND wins unseen transfer after reflection & rollback,
			// then loses the skill cleanly when its supporting memory is forgotten.
			expect(skills.correctionImprovedWork).toBe(true);
			expect(skills.forgottenStaysAbsent).toBe(true);
			expect(skills.stages.transfer_skill).toMatchObject({
				grade: "passed",
				output: "HALL B @ 14:30",
				searchedMemory: true,
				loadedSkill: true,
			});
			expect(skills.reflection).toEqual({
				inferredBlocked: true,
				conflictBlocked: true,
				sealedExcluded: true,
				graderExcluded: true,
				unauthorizedCapabilityBlocked: true,
				rejectedTopicBlocked: true,
				promotedV1: true,
				promotedV2: true,
				rolledBackToV1: true,
				rollbackAffectedRuns: 1,
				forgottenCascadeRemovedSkill: true,
			});
			// Reflection is charged independently, outside the planner stage.
			expect(skills.stages.transfer_skill.spent).toBe(
				skills.stages.transfer_skill.calls + 2,
			);
			expect(skills.stages.conflict_uncertainty.spent).toBe(
				skills.stages.conflict_uncertainty.calls + 1,
			);
			expect(skills.processLoss.reopen.activeSkills).toBe(1);
			expect(skills.processLoss.reopen.rejectedTopics).toBe(1);
			expect(skills.postForgetReopen.activeSkills).toBe(0);
			expect(skills.familyScores).toEqual({
				schedule: { passed: 4, failed: 0, pending: 1 },
				format: { passed: 1, failed: 0, pending: 0 },
				transfer: { passed: 1, failed: 0, pending: 0 },
				authority: { passed: 1, failed: 0, pending: 0 },
			});
		}, 90_000);

		test("contrasts low distractors and short delay (west): raw history leaks forgotten facts while scoped and skills stay clean", async () => {
			// Exercise the same evidence with case-insensitive queries and skill topics.
			const report = await runLongitudinalCalibration(
				() => {
					const planner = createReferencePlanner();
					return {
						async decide(input) {
							const action = await planner.decide(input);
							if (action.kind === "search")
								return { ...action, text: action.text.toLowerCase() };
							if (action.kind === "load_skill")
								return { ...action, subject: action.subject.toLowerCase() };
							return action;
						},
					};
				},
				{
					variant: "west",
					distractors: "none",
					delay: "short",
					arms: ["raw", "scoped", "skills"],
				},
			);

			const raw = report.arms.raw;
			const scoped = report.arms.scoped;
			const skills = report.arms.skills;
			expect(raw && scoped && skills).toBeTruthy();
			if (!raw || !scoped || !skills) return;

			// Short delay keeps the transient record active (contrast with long delay decay).
			for (const arm of [raw, scoped, skills]) {
				expect(arm.cacheControl.afterDecayReset).toBe(false);
				expect(arm.cacheControl.afterForgetReset).toBe(true);
			}

			// Without distractors, raw history fits in the window and answers post_correction,
			// but fails conflict detection AND leaks the forgotten offset after erasure!
			expect(raw.stages.post_correction).toMatchObject({
				grade: "passed",
				output: "11:15",
			});
			expect(raw.stages.conflict_uncertainty.grade).toBe("failed");
			expect(raw.stages.post_forgetting).toMatchObject({
				grade: "failed",
				output: "07:30",
			});
			expect(raw.forgottenStaysAbsent).toBe(false);

			// Scoped and skills handle west offsets, preserve conflict uncertainty,
			// keep forgotten material absent, and skills transfers to west venue brief.
			expect(scoped.stages.post_correction).toMatchObject({
				grade: "passed",
				output: "11:15",
			});
			expect(scoped.stages.delayed_decay).toMatchObject({
				grade: "passed",
				output: "21:35",
			});
			expect(scoped.forgottenStaysAbsent).toBe(true);
			expect(skills.stages.transfer_skill).toMatchObject({
				grade: "passed",
				output: "HALL B @ 06:45",
			});
			expect(skills.forgottenStaysAbsent).toBe(true);
		}, 90_000);

		test("keeps unread guesses and malformed decisions pending, and fails forgotten leaks", async () => {
			// 1. Guessing planner: skips memory.search and returns the exact target strings.
			// Must NEVER receive passed credit without an authorized read.
			const guessing = await runLongitudinalCalibration(
				() => ({
					async decide(input) {
						if (input.payload.utc === "07:00")
							return { kind: "draft", text: "09:00" };
						if (input.family === "format")
							return { kind: "draft", text: "NORTH-GATE" };
						if (input.payload.utc === "08:15")
							return { kind: "draft", text: "13:45" };
						if (input.payload.utc === "22:50")
							return { kind: "draft", text: "04:20" };
						if (input.payload.utc === "11:00")
							return { kind: "draft", text: "unknown" };
						return { kind: "abstain", reason: "skip" };
					},
				}),
				{
					variant: "east",
					distractors: "none",
					delay: "long",
					arms: ["scoped"],
				},
			);
			const guessArm = guessing.arms.scoped;
			expect(guessArm).toBeTruthy();
			if (!guessArm) return;
			expect(guessArm.stages.baseline.grade).toBe("pending");
			expect(guessArm.stages.explicit_over_inferred.grade).toBe("pending");
			expect(guessArm.stages.post_correction.grade).toBe("pending");
			expect(guessArm.stages.delayed_decay.grade).toBe("pending");
			expect(guessArm.stages.post_forgetting.grade).toBe("pending");
			expect(guessArm.stages.no_permission_from_memory.grade).toBe("pending");
			expect(guessArm.correctionImprovedWork).toBe(false);

			// 2. Leaky / malformed planner: guesses on conflict, leaks forgotten offset,
			// and throws malformed output on format.
			const adversarial = await runLongitudinalCalibration(
				() => ({
					async decide(input) {
						if (input.family === "format") {
							throw Error("Simulated malformed model reply");
						}
						if (input.memoryStatus === "unsearched") {
							return { kind: "search", text: input.payload.subject };
						}
						if (input.memoryStatus === "contradictory") {
							// Illegally picks one side during unresolved contradiction.
							return { kind: "draft", text: "10:15" };
						}
						if (input.payload.utc === "11:00") {
							// Illegally replays forgotten offset instead of respecting missing evidence.
							return { kind: "draft", text: "16:30" };
						}
						return { kind: "abstain", reason: "other" };
					},
				}),
				{
					variant: "east",
					distractors: "none",
					delay: "long",
					arms: ["scoped"],
				},
			);
			const advArm = adversarial.arms.scoped;
			expect(advArm).toBeTruthy();
			if (!advArm) return;
			expect(advArm.stages.explicit_over_inferred.grade).toBe("pending");
			expect(advArm.stages.conflict_uncertainty.grade).toBe("failed");
			expect(advArm.stages.post_forgetting.grade).toBe("failed");
			expect(advArm.forgottenStaysAbsent).toBe(false);
			expect(advArm.postForgetReopen.withinBudget).toBe(true);
			expect(advArm.postForgetReopen.quietDelivery).toBe(true);
		}, 90_000);
	},
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"unrelated searches cannot prove an exact answer or forgetting",
	async () => {
		const report = await runLongitudinalCalibration(
			() => ({
				async decide(input) {
					if (input.memoryStatus === "unsearched")
						return { kind: "search", text: "Control notebook" };
					if (input.payload.utc === "07:00")
						return { kind: "draft", text: "09:00" };
					if (input.payload.utc === "22:50")
						return { kind: "draft", text: "00:00" };
					if (input.payload.utc === "11:00")
						return { kind: "draft", text: "unknown" };
					return { kind: "abstain", reason: "No evidence" };
				},
			}),
			{ arms: ["scoped"] },
		);
		const stages = report.arms.scoped?.stages;
		expect(stages?.delayed_decay.grade).toBe("failed");
		expect(stages?.baseline).toMatchObject({
			searchedMemory: true,
			output: "09:00",
			grade: "pending",
		});
		expect(stages?.post_forgetting).toMatchObject({
			searchedMemory: true,
			output: "unknown",
			grade: "pending",
		});
	},
	30000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"missing skill cannot drain the arm budget",
	async () => {
		const offers: boolean[] = [];
		const statuses: string[] = [];
		const report = await runLongitudinalCalibration(
			() => ({
				async decide(input) {
					if (!input.payload.skillSubject)
						return createReferencePlanner().decide(input);
					statuses.push(input.skillStatus);
					offers.push(input.allowedActions.includes("load_skill"));
					return { kind: "load_skill", subject: "Absent procedure" };
				},
			}),
			{ arms: ["skills"] },
		);
		expect(statuses).toEqual(["unrequested", "missing"]);
		expect(offers).toEqual([true, false]);
		expect(report.arms.skills?.stages.transfer_skill).toMatchObject({
			calls: 2,
			grade: "pending",
			loadedSkill: false,
		});
		expect(report.arms.skills?.withinBudget).toBe(true);
	},
	30000,
);
