import { describe, expect, test } from "bun:test";
import { runEffortContinuation, sensitivity } from "./effort-continuation";

const path = `${import.meta.dir}/effort-continuation-model.ts`;

test("sensitivity needs two integer observations and ignores formatting", () => {
	expect(sensitivity(null, "+3")).toBe("pending");
	expect(sensitivity("3", "other")).toBe("pending");
	expect(sensitivity("003", "+3")).toBe("unchanged");
	expect(sensitivity("-3", "3")).toBe("changed");
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A32 paired continuation",
	() => {
		test("restoration without a draft answer leaves sensitivity unobserved", async () => {
			const pair = await runEffortContinuation(path, "abstain");
			expect(pair.proposalSensitivity).toBe("pending");
			expect(pair.storedSensitivity).toBe("pending");
			for (const arm of [pair.left, pair.right]) {
				expect(arm).toMatchObject({
					recovered: true,
					grade: "pending",
					artifact: null,
					spent: 5,
					calls: 4,
					idle: true,
					held: 0,
					statuses: ["budget", "waiting"],
				});
			}
		}, 30000);
		for (const [name, trial, proposal, stored, grade, outputs] of [
			["add", "normal", "changed", "changed", "passed", ["18", "-22"]],
			["ignore", "normal", "unchanged", "unchanged", "failed", ["-5", "-5"]],
			["reuse", "normal", "changed", "changed", "failed", ["23", "-17"]],
			["add", "missing", "pending", "pending", "pending", [null, null]],
			["add", "tight", "changed", "pending", "pending", ["18", "-22"]],
		] as const) {
			test(`${name} / ${trial}`, async () => {
				const pair = await runEffortContinuation(path, name, trial);
				expect(pair.proposalSensitivity).toBe(proposal);
				expect(pair.storedSensitivity).toBe(stored);
				const missing = trial === "missing";
				for (const [i, arm] of [pair.left, pair.right].entries()) {
					const draft = i === 0 ? "23" : "-17";
					expect(arm.boundary).toEqual(
						missing ? null : { values: [6, -12, 14, -9, 3, -7], draft },
					);
					expect(arm).toMatchObject({
						grade,
						draft,
						proposedTotal: outputs[i],
						artifact: trial === "normal" ? outputs[i] : null,
						first: { code: 81 },
						recovered: !missing,
						idle: true,
						held: 0,
						spent: missing ? 4 : 6,
						calls: missing ? 3 : trial === "tight" ? 5 : 4,
						statuses: [
							"budget",
							missing ? "pending" : trial === "tight" ? "budget" : "complete",
						],
					});
					expect(arm.replacement).not.toBe(arm.first.pid);
					expect(new Set(arm.operationIds).size).toBe(arm.spent);
				}
				expect(pair.left.replacement).not.toBe(pair.right.replacement);
				expect(
					pair.left.operationIds.some((id) =>
						pair.right.operationIds.includes(id),
					),
				).toBeFalse();
			}, 30000);
		}
	},
);
