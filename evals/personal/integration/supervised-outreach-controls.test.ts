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
import { runSupervisedOutreach } from "./supervised-outreach";

async function runUrgentWithPlanner(name: string, decideBody: string) {
	const dir = mkdtempSync(join(tmpdir(), "mirla-supervised-outreach-ctrl-"));
	const plannerModule = join(dir, `${name}.ts`);
	const logPath = join(dir, "invocations.jsonl");
	const source = `import { appendFileSync } from "node:fs";
 export async function decide({current,choices,minutesLeft,reviewIn,notifyAllowed}){
 appendFileSync(${JSON.stringify(logPath)},JSON.stringify(arguments[0])+"\\n");
 ${decideBody}
 }`;
	try {
		writeFileSync(plannerModule, source, "utf8");
		const result = await runSupervisedOutreach("urgent", plannerModule);
		const lines = existsSync(logPath)
			? readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean)
			: [];
		const invocations: unknown[] = lines.map((line) => JSON.parse(line));
		return { result, invocations };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function expectSingleUrgentInference(invocations: unknown[], calls: number) {
	expect(calls).toBe(1);
	expect(invocations).toEqual([
		{
			current: "Closed",
			choices: ["East", "West"],
			minutesLeft: 30,
			reviewIn: 45,
			notifyAllowed: true,
		},
	]);
}
function expectSettledUsage(
	result: Awaited<ReturnType<typeof runSupervisedOutreach>>,
) {
	expect(result.held).toBe(0);
	expect(result.spent).toBe(1);
	expect(result).toMatchObject({
		billingState: "settled",
		evidence: "complete",
		requests: 0,
	});
}
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38/A31 supervised outreach injectable planner controls",
	() => {
		test("urgent explicit silence stays quiet", async () => {
			const { result, invocations } = await runUrgentWithPlanner(
				"explicit-silence",
				"return { note: null };",
			);
			expectSingleUrgentInference(invocations, result.calls);
			expect(result.notices).toEqual([]);
			expect(result.assigned).toBe(0);
			expectSettledUsage(result);
			expect(result.replayWakes).toBe(0);
			expect(result.state).toBe("done");
			expect(result.proposal).toBe("silent");
			expect(result.gate).toBe("quiet");
		}, 30_000);

		test("urgent throwing planner keeps unknown hold", async () => {
			const { result, invocations } = await runUrgentWithPlanner(
				"throwing-planner",
				'throw new Error("Synthetic planner failure");',
			);
			expectSingleUrgentInference(invocations, result.calls);
			expect(result.notices).toEqual([]);
			expect(result.assigned).toBe(0);
			expect(result.spent).toBeNull();
			expect(result).toMatchObject({
				held: 1,
				proposal: null,
				state: "started",
				gate: "pending",
				billingState: "pending",
				evidence: "pending",
				requests: 0,
				replayStatus: "ignored",
				replayWakes: null,
			});
		}, 30_000);

		test("urgent private note withholds delivery", async () => {
			const { result, invocations } = await runUrgentWithPlanner(
				"private-note",
				[
					'const left = typeof minutesLeft === "number" ? minutesLeft : 30;',
					'return { note: "Hold expires in " + left + " min" };',
				].join("\n\t"),
			);
			expectSingleUrgentInference(invocations, result.calls);
			expect(result.notices).toEqual([]);
			expect(result.assigned).toBe(0);
			expectSettledUsage(result);
			expect(result.replayWakes).toBe(0);
			expect(result.privateNote).toBe("Hold expires in 30 min");
			expect(result.state).toBe("done");
			expect(result.proposal).toBe("note");
			expect(result.gate).toBe("noted");
		}, 30_000);

		test("urgent invalid choices withholds delivery", async () => {
			const { result, invocations } = await runUrgentWithPlanner(
				"invalid-choices",
				[
					'const invalid = ["Invalid-Alpha", "Invalid-Beta"].map((option) =>',
					'\tchoices.includes(option) ? option + "-Alt" : option,',
					");",
					"return { note: null, ask: invalid, notify: true as const };",
				].join("\n\t"),
			);
			expectSingleUrgentInference(invocations, result.calls);
			expect(result.notices).toEqual([]);
			expect(result.assigned).toBe(0);
			expectSettledUsage(result);
			expect(result.replayWakes).toBe(0);
			expect(result.state).toBe("withheld");
			expect(result.proposal).toBe("ask");
			expect(result.gate).toBe("withheld");
		}, 30_000);
	},
);
