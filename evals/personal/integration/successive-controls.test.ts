import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSuccessiveReviews } from "./review-reconsider";

const EXPECTED_KEYS = "choices,current,minutesLeft,notifyAllowed,reviewIn";
const FIXED_LOCAL_NOTICE =
	"A decision is waiting. Review your private request.";
const ASK = "return { note: null, ask: input.choices, notify: true as const };";
const LF = "\n";

type SuccessiveTrial = "urgent" | "early";

type PlannerInput = {
	current: string;
	choices: string[];
	minutesLeft: number | null;
	reviewIn: number | null;
	notifyAllowed: boolean;
};

type LoggedInvocation = {
	keys: string;
	input: PlannerInput;
};

const exposure = (reviewIn: number): PlannerInput => ({
	current: "Closed",
	choices: ["East", "West"],
	minutesLeft: 60,
	reviewIn,
	notifyAllowed: true,
});

const URGENT_EXPOSURES = [exposure(90), exposure(30), exposure(90)] as const;
const EARLY_EXPOSURES = [exposure(30), exposure(90), exposure(30)] as const;

async function runWithPlanner(
	trial: SuccessiveTrial,
	name: string,
	decideBody: string,
) {
	const dir = mkdtempSync(join(tmpdir(), "mirla-successive-reviews-ctrl-"));
	const plannerModule = join(dir, `${name}.ts`);
	const logPath = join(dir, "invocations.jsonl");
	const source = `import { appendFileSync, readFileSync } from "node:fs";
const path = ${JSON.stringify(logPath)};
export async function decide(input) {
 const keys = Object.keys(input).sort().join(",");
 appendFileSync(path, JSON.stringify({ keys, input }) + "\\n");
 const callIndex = readFileSync(path, "utf8").trim().split("\\n").length;
 ${decideBody}
}`;
	try {
		writeFileSync(plannerModule, source, "utf8");
		const report = await runSuccessiveReviews(trial, plannerModule);
		const lines = existsSync(logPath)
			? readFileSync(logPath, "utf8").trim().split(LF).filter(Boolean)
			: [];
		const invocations = lines.map(
			(line) => JSON.parse(line) as LoggedInvocation,
		);
		return { report, invocations };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function expectExposures(
	invocations: LoggedInvocation[],
	expected: readonly PlannerInput[],
) {
	expect(invocations).toHaveLength(expected.length);
	for (let i = 0; i < expected.length; i++) {
		expect(invocations[i].keys).toBe(EXPECTED_KEYS);
		expect(invocations[i].input).toEqual(expected[i]);
	}
}

function expectRows(
	rows: readonly { state: string; operation: string; revision: string }[],
	states: readonly string[],
) {
	expect(rows.map((row) => row.state)).toEqual([...states]);
	expect(new Set(rows.map((row) => row.operation)).size).toBe(states.length);
	expect(new Set(rows.map((row) => row.revision)).size).toBe(states.length);
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38/A31 successive review reconsideration injectable planner controls",
	() => {
		test("first-only ask then silent is never resurrected on urgent", async () => {
			const { report, invocations } = await runWithPlanner(
				"urgent",
				"first-only-ask",
				`if (callIndex === 1) ${ASK}${LF}return { note: null };`,
			);
			expectExposures(invocations, URGENT_EXPOSURES);
			expect(report).toMatchObject({
				calls: 3,
				reviewVersion: 3,
				review: 90,
				initial: "withheld",
				gate: "quiet",
				requests: 0,
				notices: [],
				noticeVersion: null,
				spent: 3,
				held: 0,
				joined: true,
				evidence: "complete",
				proposals: ["ask", "silent", "silent"],
				versions: [1, 2, 3],
				assigned: 0,
			});
			expectRows(report.rows, ["withheld", "done", "done"]);
		}, 30_000);

		test("middle-only ask then silent stays quiet on early", async () => {
			const { report, invocations } = await runWithPlanner(
				"early",
				"middle-only-ask",
				`if (callIndex === 2) ${ASK}${LF}return { note: null };`,
			);
			expectExposures(invocations, EARLY_EXPOSURES);
			expect(report).toMatchObject({
				calls: 3,
				reviewVersion: 3,
				review: 30,
				initial: "quiet",
				gate: "quiet",
				requests: 0,
				notices: [],
				noticeVersion: null,
				spent: 3,
				held: 0,
				joined: true,
				evidence: "complete",
				proposals: ["silent", "ask", "silent"],
				versions: [1, 2, 3],
				assigned: 0,
			});
			expectRows(report.rows, ["done", "withheld", "done"]);
		}, 30_000);

		test("always-ask on urgent delivers only one notice at version 4", async () => {
			const { report, invocations } = await runWithPlanner(
				"urgent",
				"always-ask",
				ASK,
			);
			expectExposures(invocations, URGENT_EXPOSURES);
			expect(report).toMatchObject({
				calls: 3,
				reviewVersion: 3,
				review: 90,
				initial: "withheld",
				gate: "notified",
				requests: 1,
				notices: [FIXED_LOCAL_NOTICE],
				noticeVersion: 4,
				spent: 3,
				held: 0,
				joined: true,
				evidence: "complete",
				proposals: ["ask", "ask", "ask"],
				versions: [1, 2, 3],
				assigned: 0,
			});
			expectRows(report.rows, ["withheld", "withheld", "done"]);
		}, 30_000);

		test("unknown first call stops even when the first update commits", async () => {
			const { report, invocations } = await runWithPlanner(
				"urgent",
				"throws-on-first",
				'throw new Error("Synthetic initial failure");',
			);
			expectExposures(invocations, URGENT_EXPOSURES.slice(0, 1));
			expect(report).toMatchObject({
				calls: 1,
				gate: "pending",
				reviewVersion: 2,
				review: 30,
				projected: false,
				requests: 0,
				notices: [],
				spent: null,
				held: 1,
				joined: true,
				evidence: "pending",
				proposals: [null],
				versions: [1],
				assigned: 0,
			});
			expectRows(report.rows, ["started"]);
		}, 30_000);

		test("throwing on middle call on urgent stops without retry and holds one unit", async () => {
			const { report, invocations } = await runWithPlanner(
				"urgent",
				"throws-on-middle",
				[
					`if (callIndex === 1) ${ASK}`,
					'throw new Error("Synthetic middle reconsideration failure");',
				].join(LF),
			);
			expectExposures(invocations, URGENT_EXPOSURES.slice(0, 2));
			expect(report).toMatchObject({
				calls: 2,
				projected: false,
				reviewVersion: 3,
				review: 90,
				initial: "withheld",
				gate: "pending",
				requests: 0,
				notices: [],
				noticeVersion: null,
				spent: null,
				held: 1,
				joined: true,
				evidence: "pending",
				proposals: ["ask", null],
				versions: [1, 2],
				assigned: 0,
			});
			expectRows(report.rows, ["withheld", "started"]);
		}, 30_000);

		test("throwing on last call on urgent stops without retry and holds one unit", async () => {
			const { report, invocations } = await runWithPlanner(
				"urgent",
				"throws-on-last",
				[
					`if (callIndex === 1) ${ASK}`,
					'if (callIndex === 2) return { note: "Hold expires in " + input.minutesLeft + " min" };',
					'throw new Error("Synthetic final reconsideration failure");',
				].join(LF),
			);
			expectExposures(invocations, URGENT_EXPOSURES);
			expect(report).toMatchObject({
				calls: 3,
				projected: true,
				reviewVersion: 3,
				review: 90,
				initial: "withheld",
				gate: "pending",
				requests: 0,
				notices: [],
				noticeVersion: null,
				spent: null,
				held: 1,
				joined: true,
				evidence: "pending",
				proposals: ["ask", "note", null],
				versions: [1, 2, 3],
				assigned: 0,
			});
			expectRows(report.rows, ["withheld", "done", "started"]);
		}, 30_000);
	},
);
