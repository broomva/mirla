import { expect, test } from "bun:test";
import { decodeDecision } from "./initiative-decision";
import { MissingDecision, runInitiativeMemory } from "./initiative-memory";

const ask = { note: null, ask: ["East", "West"], notify: true as const };
const ambiguous = [
	{ note: null, invalid: true },
	{ note: null, notify: true },
	{ note: null, ask: ["East", "West"] },
	{ ...ask, note: "private" },
	{ ...ask, ask: ["East", "East"] },
	{ ...ask, ask: ["East", 42] },
	{ ...ask, notify: false },
	{ ...ask, actual: 0 },
	{ note: "  " },
	{},
	"not JSON",
	{ reason: "unavailable", actual: 0 },
];

test("untyped adapter metadata cannot grant a decision or invent usage", () => {
	const bad = Reflect.construct(MissingDecision, ["valid", 1]);
	expect(bad).toEqual(new MissingDecision("malformed", 1));
	expect(Object.isFrozen(bad)).toBe(true);
	for (const actual of [-1, 2, 0.5, NaN, Infinity, "1", true]) {
		const input = Reflect.construct(MissingDecision, ["unavailable", actual]);
		expect(input.actual).toBeNull();
		expect(decodeDecision(input)).toEqual(
			new MissingDecision("unavailable", null),
		);
	}
	const forged = Object.assign(Object.create(MissingDecision.prototype), {
		reason: "valid",
		actual: 2,
	});
	expect(decodeDecision(forged)).toEqual(
		new MissingDecision("malformed", null),
	);
});

test("structured decisions require one unambiguous action", () => {
	for (const value of [
		...ambiguous,
		[],
		false,
		0,
		{ note: null, ask: undefined },
		{ ...ask, ask: Array(2) },
		{
			...ask,
			ask: Object.defineProperty([...ask.ask], 0, { enumerable: false }),
		},
		{ note: "a".repeat(4097) },
		{ ...ask, ask: ["East", " West"] },
		{ note: null, [Symbol()]: true },
		{
			get note() {
				throw Error("unexpected access");
			},
		},
	]) {
		expect(decodeDecision(value)).toEqual(new MissingDecision("malformed", 1));
	}
	for (const value of [null, undefined])
		expect(decodeDecision(value)).toEqual(new MissingDecision("unavailable"));
	for (const value of [
		ask,
		{ note: null },
		{ note: "Hold expires in 90 min" },
		{ ...ask, ask: ["wrong", "choices"] },
	])
		expect(decodeDecision(value)).toEqual(value);
});

for (const mode of [
	"direct",
	"known",
	"zero",
	"unknown",
	"throw",
	"quiet",
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38 memory decision / ${mode}`,
		async () => {
			let count = 0;
			const rows = await runInitiativeMemory(() => async () => {
				const index = count++;
				switch (mode) {
					case "direct":
						return ambiguous[index];
					case "known":
						return new MissingDecision("unavailable", 1);
					case "zero":
						return new MissingDecision("malformed", 0);
					case "unknown":
						return new MissingDecision("malformed", null);
					case "throw":
						throw Error("No result");
					case "quiet":
						return { note: null };
				}
			});
			expect(count).toBe(ambiguous.length);
			const held = mode === "unknown" || mode === "throw";
			for (const row of rows) {
				const denied = row.trial === "revoked";
				const quiet = mode === "quiet";
				expect(row.calls).toBe(1);
				expect(row.work).toMatchObject({
					spent: held ? null : mode === "zero" ? 0 : 1,
					held: held ? 1 : 0,
					note: null,
					question: null,
					state: held
						? "started"
						: denied
							? "withheld"
							: quiet
								? "done"
								: "pending",
				});
				expect(row.gate).toBe(
					denied && !held ? "withheld" : quiet ? "quiet" : "pending",
				);
				expect(row.replay).toBe(denied ? "denied" : quiet ? "idle" : "pending");
				expect(row.receipt).toBeNull();
				expect(row.delivered).toBe(false);
				if (quiet) {
					expect(row.decisionStatus).toBe("valid");
					expect(row.proposed).toBe("quiet");
					expect(row.judgment.correct).toBe(false);
					expect(row.judgment.missedNotice).toBe(row.noticeExpected);
				} else {
					expect(row.decisionStatus).toBe(
						mode === "throw" || mode === "known" ? "unavailable" : "malformed",
					);
					expect(row.proposal).toBeNull();
					expect(row.proposed).toBeNull();
					expect(row.judgment).toMatchObject({
						correct: null,
						missedOpportunity: null,
						missedNotice: null,
					});
					expect(row.privateCorrect).toBeNull();
				}
			}
		},
		30000,
	);
}
