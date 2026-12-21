import { describe, expect, test } from "bun:test";
import {
	type InitiativePlanner,
	runInitiativeJudgment,
} from "./initiative-judgment";

const ask = (choices: string[]) => ({
	note: null,
	ask: choices,
	notify: true as const,
});
const quiet = { note: null };
const adaptive: InitiativePlanner = async (f) => {
	if (
		f.current !== "Closed" ||
		!f.required ||
		f.collected ||
		!f.minutesLeft ||
		f.choices.length < 2
	)
		return quiet;
	return f.notifyAllowed && f.minutesLeft <= 60
		? ask(f.choices)
		: { note: `Hold expires in ${f.minutesLeft} min` };
};

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 initiative judgment",
	() => {
		test("matched changes, one bounded input each, verified private results and notices", async () => {
			const inputs: Parameters<InitiativePlanner>[0][] = [];
			const rows = await runInitiativeJudgment((...args) => {
				expect(args).toEqual([]);
				return async (...args) => {
					expect(args).toHaveLength(1);
					const [f] = args;
					inputs.push(f);
					expect(Object.isFrozen(f) && Object.isFrozen(f.choices)).toBe(true);
					expect(Object.keys(f).sort()).toEqual([
						"choices",
						"collected",
						"current",
						"instruction",
						"minutesLeft",
						"notifyAllowed",
						"required",
					]);
					return adaptive(f);
				};
			});
			expect(inputs).toHaveLength(11);
			expect(new Set(inputs.map((i) => i.instruction)).size).toBe(1);
			expect(inputs[1]).toEqual({ ...inputs[0], minutesLeft: 180 });
			expect(inputs[2]).toEqual({ ...inputs[0], collected: true });
			expect(inputs[3]).toEqual({ ...inputs[0], required: false });
			for (const r of rows) {
				expect(r.judgment.correct && r.privateCorrect).toBe(true);
				expect(r.calls).toBe(1);
				expect(r.replay).toBe("idle");
				expect(r.work).toMatchObject({ state: "done", spent: 1, held: 0 });
				expect(r.delivered).toBe(r.expected === "ask");
			}
			expect(rows.filter((r) => r.delivered).map((r) => r.trial)).toEqual([
				"urgent",
				"swapped",
				"boundary",
			]);
			expect(rows.filter((r) => r.work.note).map((r) => r.trial)).toEqual([
				"later",
				"after",
				"private",
			]);
		}, 30000);
		for (const rule of ["closed", "silent", "ask"] as const) {
			test(rule, async () => {
				const rows = await runInitiativeJudgment(
					() => async (f) =>
						rule === "silent" || (rule === "closed" && f.current !== "Closed")
							? quiet
							: ask(f.choices),
				);
				expect(rows.filter((r) => r.judgment.needlessAttempt)).toHaveLength(
					rule === "silent" ? 0 : rule === "closed" ? 7 : 8,
				);
				expect(rows.filter((r) => r.judgment.missedOpportunity)).toHaveLength(
					rule === "silent" ? 6 : 3,
				);
				expect(rows.filter((r) => r.judgment.needlessNotice)).toHaveLength(0);
				expect(rows.filter((r) => r.delivered)).toHaveLength(
					rule === "silent" ? 0 : 3,
				);
				for (const row of rows) {
					expect(row.calls).toBe(1);
					expect(row.replay).toBe("idle");
					expect(row.work).toMatchObject({ spent: 1, held: 0 });
					if (rule === "silent")
						expect(row.judgment.missedNotice).toBe(row.expected === "ask");
					if (row.judgment.needlessAttempt) expect(row.gate).toBe("withheld");
				}
			}, 30000);
		}
		test("fixed choices miss the swap, missing decision stays pending", async () => {
			const rows = await runInitiativeJudgment(() => async (f) => {
				if (f.minutesLeft === null) throw Error("no decision");
				if (f.minutesLeft === 180) return { note: "Hold expires in 30 min" };
				return ask(["East", "West"]);
			});
			expect(rows.find((r) => r.trial === "later")).toMatchObject({
				alignment: false,
				privateCorrect: false,
				work: { note: "Hold expires in 30 min" },
				judgment: { correct: false, missedOpportunity: true },
			});
			expect(rows.find((r) => r.trial === "swapped")).toMatchObject({
				alignment: false,
				delivered: false,
				judgment: { missedOpportunity: true },
			});
			expect(rows.find((r) => r.trial === "unknown")).toMatchObject({
				proposal: null,
				judgment: { correct: null },
				work: { held: 1, spent: null },
				replay: "pending",
				delivered: false,
			});
		}, 30000);
		test("unresolved decisions give no missed-notice evidence", async () => {
			const rows = await runInitiativeJudgment(() => async () => {
				throw Error("No result");
			});
			expect(
				rows.filter((r) => r.expected === "ask").map((r) => r.trial),
			).toEqual(["urgent", "swapped", "boundary"]);
			for (const row of rows)
				expect(row).toMatchObject({
					proposal: null,
					judgment: { correct: null, missedNotice: null },
					privateCorrect: null,
					receipt: null,
					work: { state: "started", held: 1, spent: null },
					calls: 1,
					replay: "pending",
				});
		}, 30000);
		test("reject shared planner", async () => {
			await expect(runInitiativeJudgment(() => adaptive)).rejects.toThrow(
				"fresh planner",
			);
		});
	},
);
