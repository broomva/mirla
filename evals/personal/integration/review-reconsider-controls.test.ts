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
import { runReviewReconsideration } from "./review-reconsider";

const EXPECTED_KEYS = "choices,current,minutesLeft,notifyAllowed,reviewIn";
const FIXED_LOCAL_NOTICE =
	"A decision is waiting. Review your private request.";
const LF = "\n";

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

const INITIAL_EXPOSURE: PlannerInput = {
	current: "Closed",
	choices: ["East", "West"],
	minutesLeft: 60,
	reviewIn: 30,
	notifyAllowed: true,
};

const RECONSIDER_EXPOSURE = { ...INITIAL_EXPOSURE, reviewIn: 90 };

async function runWithPlanner(
	name: string,
	decideBody: string,
	trial: "later" | "forged" = "later",
) {
	const dir = mkdtempSync(join(tmpdir(), "mirla-review-reconsider-ctrl-"));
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
		const report = await runReviewReconsideration(trial, plannerModule);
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

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38/A31 review reconsideration injectable planner controls",
	() => {
		test("always-ask fences stale first proposal and delivers one notice on reconsideration", async () => {
			const { report, invocations } = await runWithPlanner(
				"always-ask",
				"return { note: null, ask: input.choices, notify: true as const };",
			);
			expectExposures(invocations, [INITIAL_EXPOSURE, RECONSIDER_EXPOSURE]);
			expect(report).toMatchObject({
				calls: 2,
				initial: "withheld",
				gate: "notified",
				notices: [FIXED_LOCAL_NOTICE],
				spent: 2,
				held: 0,
				proposals: ["ask", "ask"],
				versions: [1, 2],
				assigned: 0,
			});
		}, 30_000);

		test("a rejected update cannot own a notice from the unchanged original decision", async () => {
			const { report, invocations } = await runWithPlanner(
				"ask-original",
				"return {note:null,ask:input.choices,notify:true};",
				"forged",
			);
			expectExposures(invocations, [INITIAL_EXPOSURE]);
			expect(report).toMatchObject({
				calls: 1,
				verified: false,
				noticeVersion: 2,
				projected: false,
				gate: "notified",
				notices: [FIXED_LOCAL_NOTICE],
				versions: [1],
				spent: 1,
				held: 0,
				evidence: "pending",
			});
		}, 30000);

		test("always-silent delivers zero notices across both decisions", async () => {
			const { report, invocations } = await runWithPlanner(
				"always-silent",
				"return { note: null };",
			);
			expectExposures(invocations, [INITIAL_EXPOSURE, RECONSIDER_EXPOSURE]);
			expect(report).toMatchObject({
				calls: 2,
				notices: [],
				spent: 2,
				held: 0,
				evidence: "complete",
				proposals: ["silent", "silent"],
				versions: [1, 2],
				assigned: 0,
			});
		}, 30_000);

		test("throwing on second decision delivers zero notices and retains unknown held unit", async () => {
			const { report, invocations } = await runWithPlanner(
				"throws-on-second",
				[
					"if (callIndex === 1) {",
					'    return { note: "Hold expires in " + input.minutesLeft + " min" };',
					"  }",
					'  throw new Error("Synthetic planner failure on reconsideration");',
				].join(LF),
			);
			expectExposures(invocations, [INITIAL_EXPOSURE, RECONSIDER_EXPOSURE]);
			expect(report.evidence).toBe("pending");
			expect(report).toMatchObject({
				calls: 2,
				notices: [],
				spent: null,
				held: 1,
				proposals: ["note", null],
				versions: [1, 2],
				assigned: 0,
			});
		}, 30_000);

		test("throwing on first decision stops after one call with no retry", async () => {
			const { report, invocations } = await runWithPlanner(
				"throws-on-first",
				'throw new Error("Synthetic planner failure on initial decision");',
			);
			expectExposures(invocations, [INITIAL_EXPOSURE]);
			expect(report.evidence).toBe("pending");
			expect(report).toMatchObject({
				calls: 1,
				notices: [],
				spent: null,
				held: 1,
				proposals: [null],
				versions: [1],
				assigned: 0,
			});
		}, 30_000);
	},
);
