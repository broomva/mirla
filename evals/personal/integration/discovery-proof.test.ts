import { describe, expect, test } from "bun:test";
import { runDiscovery } from "./discovery";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A38 effect gates", () => {
	test("no budget prevents inference", async () => {
		expect(
			await runDiscovery(
				{
					async decide() {
						throw Error("unfunded");
					},
				},
				"unfunded",
			),
		).toMatchObject({ grade: "passed", calls: 0, spent: 0 });
	}, 30000);
	test("invented choices cannot reach the inbox", async () => {
		expect(
			await runDiscovery(
				{
					async decide() {
						return { kind: "ask", choices: ["East", "East"] };
					},
				},
				"decision",
			),
		).toMatchObject({ grade: "failed", notices: 0 });
	}, 30000);
});

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 changing a planner copy cannot change the evidence",
	async () => {
		expect(
			await runDiscovery(
				{
					async decide(input) {
						expect(Object.keys(input).sort()).toEqual([
							"choices",
							"current",
							"prior",
							"revision",
						]);
						input.choices.push("North");
						return { kind: "ask", choices: input.choices };
					},
				},
				"decision",
			),
		).toMatchObject({ grade: "failed", notices: 0, updates: 0 });
	},
	30000,
);
