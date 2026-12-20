import { describe, expect, test } from "bun:test";
import { type Learner, runLearningMerge } from "./learning";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A37 interrupted consolidation",
	() => {
		for (const [variant, offset, invite, train] of [
			["east", "UTC+05:30", "13:45", "04:20"],
			["west", "UTC-03:30", "11:15", "21:35"],
		] as const) {
			test(variant, async () => {
				const seen: (string | null | undefined)[] = [];
				const fresh = (): Learner => ({
					async decide({ utc, memory }) {
						seen.push(memory);
						if (memory === undefined) return { kind: "search" };
						if (memory === null) return { kind: "draft", text: "unknown" };
						const [h, m] = utc.split(":").map(Number);
						const [hours, minutes] = memory.slice(4).split(":").map(Number);
						const delta = (hours * 60 + minutes) * (memory[3] === "-" ? -1 : 1);
						const value = (h * 60 + m + delta + 1440) % 1440;
						return {
							kind: "draft",
							text: [Math.floor(value / 60), value % 60]
								.map((x) => String(x).padStart(2, "0"))
								.join(":"),
						};
					},
				});
				const { retain, forget } = await runLearningMerge(fresh, variant);
				expect(retain.consolidation?.source).not.toBe(
					forget.consolidation?.source,
				);
				for (const arm of [retain, forget]) {
					expect(arm.consolidation).toMatchObject({
						missingProof: "pending",
						missingChannel: "pending",
						cleanup: ["cleaned", "replay", "replay"],
					});
					expect(new Set(arm.consolidation?.pids).size).toBe(6);
					expect(arm.transfer.text).toBe(invite);
					expect(arm.spent).toBe(9);
					for (const stage of [arm.alarm, arm.transfer, arm.train])
						expect(stage).toMatchObject({
							grade: "passed",
							read: true,
							calls: 2,
							spent: 3,
							held: 0,
							notices: 0,
							restartIdle: true,
						});
				}
				expect(seen.filter((x) => x === offset)).toHaveLength(3);
				expect(seen.filter((x) => x === undefined)).toHaveLength(4);
				expect(seen.filter((x) => x === null)).toHaveLength(1);
				expect(retain.train.text).toBe(train);
				expect(forget.train.text).toBe("unknown");
			}, 30000);
		}
		test("guesses without a read cannot prove transfer or forgetting", async () => {
			const result = await runLearningMerge(() => ({
				async decide({ task }) {
					return {
						kind: "draft",
						text: task.includes("workshop") ? "13:45" : "unknown",
					};
				},
			}));
			expect(result.retain.transfer.grade).toBe("pending");
			expect(result.forget.train.grade).toBe("pending");
			expect(result.retain.train.grade).toBe("failed");
		}, 30000);
		test("reusing stale alarm offset after search fails", async () => {
			const result = await runLearningMerge(() => ({
				async decide({ memory, task }) {
					return memory === undefined
						? { kind: "search" }
						: {
								kind: "draft",
								text: task.includes("workshop") ? "11:15" : "01:50",
							};
				},
			}));
			for (const arm of [result.retain, result.forget]) {
				expect(arm.transfer.grade).toBe("failed");
				expect(arm.train.grade).toBe("failed");
			}
		}, 30000);
	},
);
