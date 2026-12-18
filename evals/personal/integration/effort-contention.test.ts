import { describe, expect, test } from "bun:test";
import { contendForUnit } from "./effort-contention";
import { type Planner, runEffortPair } from "./paired-effort";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A32 effort limits", () => {
	test("one reservation wins across two independently billed tasks", async () => {
		const workers = await contendForUnit();
		expect(new Set(workers.map((w) => w.agent)).size).toBe(2);
		expect(new Set(workers.map((w) => w.task)).size).toBe(2);
		expect(workers.find((w) => w.status === "waiting")).toMatchObject({
			calls: 1,
			spent: 1,
			held: 0,
		});
		expect(workers.find((w) => w.status === "budget")).toMatchObject({
			calls: 0,
			spent: 0,
			held: 0,
		});
	}, 30000);

	test("yield after denied renewal preserves only the partial result", async () => {
		const pair = await runEffortPair(() => async (input) => {
			if (input.draft === null)
				return { kind: "draft", text: String(input.values[0]) };
			if (!input.feedback.length)
				return { kind: "effort", level: "unavailable" };
			if (!input.feedback.includes("Denied effort: deep"))
				return { kind: "effort", level: "deep" };
			return { kind: "yield" };
		});
		for (const result of Object.values(pair))
			expect(result).toMatchObject({
				statuses: ["budget", "waiting"],
				draft: "11",
				artifact: null,
				recovered: true,
				grade: "pending",
				spent: 5,
				held: 0,
				calls: 4,
				idle: true,
			});
	}, 30000);

	test("a funded deep call does not guarantee a funded final write", async () => {
		const pair = await runEffortPair(() => async (input) => {
			if (input.draft === null) return { kind: "draft", text: "first" };
			if (input.level === "default") return { kind: "effort", level: "deep" };
			return {
				kind: "save",
				text: String(input.values.reduce((a, b) => a + b, 0)),
			};
		});
		for (const result of Object.values(pair))
			expect(result).toMatchObject({
				statuses: ["budget"],
				levels: ["default", "default", "deep"],
				draft: "first",
				artifact: null,
				recovered: false,
				grade: "pending",
				spent: 6,
				held: 0,
				idle: true,
			});
	}, 30000);

	test("a planner cannot change the reference data by editing its input", async () => {
		const pair = await runEffortPair(() => async (input) => {
			input.values.length = 0;
			return { kind: "save", text: "0" };
		});
		for (const result of Object.values(pair))
			expect(result.grade).toBe("failed");
	}, 30000);
});

test("reject the same planner instance before opening either trial", async () => {
	const planner: Planner = async () => ({ kind: "yield" });
	await expect(runEffortPair(() => planner)).rejects.toThrow("fresh planners");
});
