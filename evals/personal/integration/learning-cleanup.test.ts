import { expect, test } from "bun:test";
import { runLearningCleanup } from "./learning";

for (const [variant, offset, departure] of [
	["east", "UTC+05:30", "04:20"],
	["west", "UTC-03:30", "21:35"],
] as const)
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A37 atomic source retirement survives rollback and lost acknowledgement ${variant}`,
		async () => {
			const seen: (string | null)[] = [];
			const { retain, forget } = await runLearningCleanup(
				() => ({
					async decide({ utc, memory }) {
						if (memory === undefined) return { kind: "search" };
						seen.push(memory);
						if (memory === null) return { kind: "draft", text: "unknown" };
						const result = new Date(`2000-01-01T${utc}:00Z`);
						result.setUTCMinutes(
							result.getUTCMinutes() +
								Number(memory.slice(3, 6)) * 60 +
								(memory[3] === "-" ? -1 : 1) * Number(memory.slice(7)),
						);
						return { kind: "draft", text: result.toISOString().slice(11, 16) };
					},
				}),
				variant,
			);
			for (const arm of [retain, forget]) {
				expect(arm.consolidation).toMatchObject({
					cleanup: ["", "replay", "replay"],
					interruption: {
						attempt: { code: 84, reply: "" },
						first: { cleaned: false, present: true, proven: false },
						wrongScope: { code: 0, reply: "pending" },
						lost: { code: 85, reply: "" },
						committed: { cleaned: true, present: false, proven: true },
						uncertain: [
							{ code: 0, reply: "pending" },
							{ code: 0, reply: "pending" },
							{ code: 0, reply: "pending" },
							{ code: 0, reply: "pending" },
						],
					},
				});
				expect(new Set(arm.consolidation?.pids).size).toBe(12);
				expect(arm.spent).toBe(9);
				for (const stage of [arm.alarm, arm.transfer, arm.train]) {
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
			}
			expect(retain.train.text).toBe(departure);
			expect(forget.train.text).toBe("unknown");
			expect(seen.filter((x) => x === offset)).toHaveLength(3);
			expect(seen.filter((x) => x === null)).toHaveLength(1);
		},
		30000,
	);
