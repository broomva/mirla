import { describe, expect, test } from "bun:test";
import { runEffortContinuation, sensitivity } from "./effort-continuation";
import { bindContinuation } from "./effort-continuation-model";

const path = `${import.meta.dir}/effort-continuation-model.ts`;

test("sensitivity needs two integer observations and ignores formatting", () => {
	expect(sensitivity(null, "+3")).toBe("pending");
	expect(sensitivity("3", "other")).toBe("pending");
	expect(sensitivity("003", "+3")).toBe("unchanged");
	expect(sensitivity("-3", "3")).toBe("changed");
});

test("bind only callable continuations and expose a frozen two-field input", async () => {
	for (const value of [null, undefined, {}])
		expect(() => bindContinuation(value)).toThrow(
			"Expected a continuation function",
		);
	const entries = [2, -4];
	const run = bindContinuation(async (...args: unknown[]) => {
		expect(args).toHaveLength(1);
		const input = args[0] as { draft: string; values: number[] };
		expect(Reflect.ownKeys(input).sort()).toEqual(["draft", "values"]);
		expect(Object.isFrozen(input)).toBeTrue();
		expect(Object.isFrozen(input.values)).toBeTrue();
		expect(input.values).not.toBe(entries);
		expect(input).toEqual({ draft: "12", values: entries });
		return { kind: "yield" };
	});
	await run(entries, "12");
	for (const decision of [
		{ kind: "draft", text: "12" },
		{ kind: "effort", level: "deep" },
		{ kind: "save", text: 12 },
	]) {
		await expect(
			bindContinuation(async () => decision)(entries, "12"),
		).rejects.toThrow("Expected save or yield");
	}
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
				// No planner module exists for the missing-proof trial.
				const pair = await runEffortContinuation(
					trial === "missing" ? `${path}.absent` : path,
					name,
					trial,
				);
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
