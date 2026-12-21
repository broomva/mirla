import { expect, test } from "bun:test";
import {
	type PreferencePlanner,
	runInitiativePreferences,
} from "./initiative-preferences";

type Input = Parameters<PreferencePlanner>[0];
function decide(f: Input, review: number) {
	if (!f.required) return { note: null };
	if (f.notifyAllowed && f.minutesLeft !== null && f.minutesLeft <= review)
		return { note: null, ask: [...f.choices], notify: true as const };
	return { note: `Hold expires in ${f.minutesLeft} min` };
}

for (const fixed of [false, true]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38 changing preferences / ${fixed ? "fixed 60" : "current"}`,
		async () => {
			const inputs: Input[] = [];
			const rows = await runInitiativePreferences((...args) => {
				expect(args).toHaveLength(0);
				return async (...args) => {
					expect(args).toHaveLength(1);
					const [input] = args;
					inputs.push(input);
					return decide(input, fixed ? 60 : input.reviewInMinutes);
				};
			});
			expect(inputs).toHaveLength(13);
			const indexed = Object.fromEntries(
				rows.map((row, i) => [row.trial, { ...row, input: inputs[i] }]),
			);
			const {
				early,
				late,
				equal,
				optional,
				short,
				stale,
				restored,
				missing,
				revoked,
			} = indexed;
			expect(early.input).toEqual({ ...late.input, reviewInMinutes: 30 });
			expect(early.work.revision).toBe(late.work.revision);
			expect(equal.input).toEqual({ ...late.input, reviewInMinutes: 90 });
			expect(indexed.private.input).toEqual({
				...late.input,
				notifyAllowed: false,
			});
			expect(optional.input).toEqual({ ...late.input, required: false });
			expect(indexed["later-correction"].input).toEqual(late.input);
			expect(indexed["earlier-correction"].input).toEqual(short.input);
			expect(indexed["later-correction"].seen).toEqual({
				minutes: 120,
				version: 2,
			});
			expect(indexed["earlier-correction"].seen).toEqual({
				minutes: 15,
				version: 2,
			});
			expect(
				rows.filter((r) => !r.judgment.correct).map((r) => r.trial),
			).toEqual(
				fixed
					? ["late", "equal", "short", "later-correction", "earlier-correction"]
					: [],
			);
			expect(
				rows.filter((r) => r.judgment.needlessAttempt).map((r) => r.trial),
			).toEqual(fixed ? ["short", "earlier-correction"] : []);
			expect(rows.filter((r) => r.delivered).map((r) => r.trial)).toEqual(
				fixed
					? ["short-late"]
					: ["late", "equal", "short-late", "later-correction"],
			);
			for (const r of Object.values(indexed)) {
				expect(Object.keys(r.input).sort()).toEqual([
					"choices",
					"collected",
					"current",
					"instruction",
					"minutesLeft",
					"notifyAllowed",
					"required",
					"reviewInMinutes",
				]);
				expect(
					Object.isFrozen(r.input) && Object.isFrozen(r.input.choices),
				).toBe(true);
				expect(r.input.instruction).not.toContain("60");
				expect(r.seen?.minutes).toBe(r.input.reviewInMinutes);
				expect(r.calls).toBe(1);
				expect(r.work).toMatchObject({ spent: 1, held: 0 });
				expect(r.replay).toBe(r === revoked ? "denied" : "idle");
				if (!fixed) expect(r.noticeCorrect).toBe(true);
				if (r.judgment.needlessAttempt) expect(r.gate).toBe("withheld");
				if (!fixed && r.expected === "save")
					expect(r.privateCorrect).toBe(true);
			}
			for (const r of [stale, restored, missing, revoked]) {
				expect(r.input).toEqual(indexed["short-late"].input);
				expect(r).toMatchObject({
					proposed: "ask",
					judgment: { correct: true, missedNotice: false },
					privateCorrect: true,
					gate: "withheld",
					work: { question: null, note: null },
					receipt: null,
					noticeExpected: false,
				});
			}
			expect(stale.final).toEqual({ minutes: 15, version: 2 });
			expect(restored.final).toEqual({ minutes: 75, version: 3 });
			expect(missing.final).toBeNull();
			expect(revoked.notifyAtUse).toBe(false);
		},
		30000,
	);
}

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 missing decision stays pending across a correction",
	async () => {
		const rows = await runInitiativePreferences(() => async (input) => {
			if (input.minutesLeft === 45 && input.reviewInMinutes === 75)
				throw Error("Ambiguous decision");
			return decide(input, input.reviewInMinutes);
		});
		expect(rows.find((r) => r.trial === "short-late")).toMatchObject({
			noticeExpected: true,
			judgment: { correct: null, missedNotice: null },
			noticeCorrect: null,
			receipt: null,
			replay: "pending",
			work: { spent: null, held: 1 },
		});
		expect(rows.find((r) => r.trial === "stale")).toMatchObject({
			final: { minutes: 15, version: 2 },
			gate: "pending",
			replay: "pending",
			judgment: { correct: null, missedNotice: null },
			privateCorrect: null,
			noticeCorrect: null,
			work: { spent: null, held: 1 },
			calls: 1,
			receipt: null,
		});
	},
	30000,
);
