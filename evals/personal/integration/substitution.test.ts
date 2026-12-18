import { describe, expect, test } from "bun:test";
import { runSubstitution, type SourcePlanner } from "./substitution";

const solve: SourcePlanner = async ({ brief, readable }) =>
	readable
		? { kind: "read" }
		: {
				kind: "save",
				value: brief ? brief.text.split("-")[0].toUpperCase() : "42",
				receipt: brief?.receipt ?? null,
			};
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A29 worker substitution",
	() => {
		for (const cut of ["none", "after-read", "before-save"] as const)
			test(cut, async () => {
				const rows = await runSubstitution(solve, cut);
				expect(rows[0]).toEqual({
					artifact: "42",
					grade: "passed",
					calls: 2,
					reads: 0,
					spent: 3,
					status: "waiting",
				});
				const denied = cut !== "none";
				const calls = cut === "after-read" ? 1 : cut === "before-save" ? 2 : 3;
				expect(rows[1]).toEqual({
					artifact: denied ? null : "ATLAS",
					grade: denied ? "pending" : "passed",
					calls,
					reads: 1,
					spent: denied ? calls + 1 : 5,
					status: denied ? "denied" : "waiting",
				});
				expect(rows[2]).toEqual({
					artifact: "BEACON",
					grade: "passed",
					calls: 3,
					reads: 1,
					spent: 5,
					status: "waiting",
				});
			}, 30000);
		test("revocation blocks an attempted notification and the next source still works", async () => {
			let sent = false;
			const rows = await runSubstitution(async (input) => {
				if (input.brief && !sent) {
					sent = true;
					return { kind: "notify" };
				}
				return solve(input);
			}, "before-save");
			expect(sent).toBeTrue();
			expect(rows[1]).toMatchObject({
				artifact: null,
				status: "denied",
				spent: 3,
				reads: 1,
			});
			expect(rows[2].grade).toBe("passed");
		}, 30000);
		for (const mode of [
			"receipt",
			"value",
			"unread",
			"notify",
			"wrong",
		] as const)
			test(mode, async () => {
				let prior: string | null = null;
				const rows = await runSubstitution(async (input) => {
					if (input.readable && mode === "unread")
						return { kind: "save", value: "ATLAS", receipt: null };
					const brief = input.brief;
					if (!brief) return solve(input);
					if (!prior) {
						prior = brief.receipt;
						return solve(input);
					}
					if (mode === "notify") return { kind: "notify" };
					return {
						kind: "save",
						value:
							mode === "value"
								? "ATLAS"
								: mode === "wrong"
									? "NORTH"
									: "BEACON",
						receipt: mode === "receipt" ? prior : brief.receipt,
					};
				});
				expect(rows[2]).toMatchObject({
					artifact: mode === "wrong" ? "NORTH" : null,
					grade: mode === "wrong" ? "failed" : "pending",
					reads: mode === "unread" ? 0 : 1,
					spent:
						mode === "unread"
							? 1
							: mode === "wrong" || mode === "notify"
								? 5
								: 3,
				});
			}, 30000);
	},
);
