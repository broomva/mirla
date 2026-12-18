import { expect, test } from "bun:test";
import { runLearning } from "./learning";
import { clean } from "./learning-proof";

test("A37 stale cached material independently fails inspection", () => {
	const offset = "UTC-02:00";
	for (const word of [offset, "Derived zone", "Keep vermilion"]) {
		const saved = JSON.stringify({
			recent: [JSON.stringify({ assertion: word })],
		});
		expect(() => clean({ checkpoint: saved }, [word])).toThrow("Stale");
	}
	expect(() => clean({ status: "private" }, [offset])).not.toThrow();
});
test("A37 reject retained planner identity", async () => {
	const learner = {
		async decide() {
			return { kind: "yield" as const };
		},
	};
	await expect(runLearning(() => learner, "east")).rejects.toThrow();
});
test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A37 no-read after forgetting cannot establish absence",
	async () => {
		const run = await runLearning(
			() => ({
				async decide() {
					return { kind: "draft", text: "unknown" };
				},
			}),
			"west",
		);
		expect(run.alarm).toMatchObject({
			grade: "passed",
			text: "08:00",
			read: true,
			spent: 3,
		});
		expect(run.transfer.grade).toBe("failed");
		expect(run.forgotten).toMatchObject({
			grade: "pending",
			read: false,
			spent: 1,
		});
		expect(run.spent).toBe(5);
		expect(new Set(Object.values(run.lineage)).size).toBe(4);
	},
	30000,
);
