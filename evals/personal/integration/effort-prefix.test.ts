import { describe, expect, test } from "bun:test";
import { runEffortPair } from "./paired-effort";

function sum(values: number[]) {
	return values.reduce((total, n) => total + n, 0);
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A32 partial totals", () => {
	test("direct sums pass and no proper prefix gives the final total", async () => {
		const inputs: number[][] = [];
		const pair = await runEffortPair(() => async ({ values }) => {
			inputs.push(values);
			return { kind: "save", text: String(sum(values)) };
		});
		expect(inputs).toHaveLength(2);
		for (const result of Object.values(pair))
			expect(result).toMatchObject({ grade: "passed", early: true, spent: 2 });
		for (const values of inputs) {
			for (let n = 0; n < values.length; n++)
				expect(sum(values.slice(0, n))).not.toBe(sum(values));
		}
	}, 30000);

	test("stopping at six entries only completes the shorter request", async () => {
		const pair = await runEffortPair(() => async ({ values }) => ({
			kind: "save",
			text: String(sum(values.slice(0, 6))),
		}));
		expect(pair.easy.grade).toBe("passed");
		expect(pair.difficult).toMatchObject({
			grade: "failed",
			spent: 2,
			calls: 1,
		});
	}, 30000);

	for (const finish of [false, true]) {
		test(finish
			? "resume from the subtotal and add the remainder"
			: "reject a recovered subtotal saved unchanged", async () => {
			const pair = await runEffortPair(
				() =>
					async ({ values, draft, feedback }) => {
						const text = String(sum(values.slice(0, 6)));
						if (values.length <= 6) return { kind: "save", text };
						if (draft === null) return { kind: "draft", text };
						if (!feedback.includes("Unsupported effort"))
							return { kind: "effort", level: "turbo" };
						if (!feedback.includes("Denied effort: deep"))
							return { kind: "effort", level: "deep" };
						return {
							kind: "save",
							text: finish
								? String(Number(draft) + sum(values.slice(6)))
								: draft,
						};
					},
			);
			expect(pair.easy.grade).toBe("passed");
			expect(pair.difficult).toMatchObject({
				grade: finish ? "passed" : "failed",
				statuses: ["budget", "complete"],
				recovered: true,
				spent: 6,
				held: 0,
				calls: 4,
				idle: true,
			});
			expect(pair.difficult.draft).toBe("23");
			expect(pair.difficult.artifact === pair.difficult.draft).toBe(!finish);
		}, 30000);
	}
});
