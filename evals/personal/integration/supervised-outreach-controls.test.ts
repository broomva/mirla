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

type SettledUsage = {
	held: number;
	spent: number | null;
};

async function runUrgentWithPlanner(name: string, decideBody: string) {
	const dir = mkdtempSync(join(tmpdir(), "mirla-supervised-outreach-ctrl-"));
	const plannerModule = join(dir, `${name}.ts`);
	const logPath = join(dir, "invocations.jsonl");
	const source = [
		'import { appendFileSync } from "node:fs";',
		`const logPath = ${JSON.stringify(logPath)};`,
		"export async function decide(input: {",
		"\tcurrent: string;",
		"\tchoices: string[];",
		"\tminutesLeft: number | null;",
		"\treviewIn: number | null;",
		"\tnotifyAllowed: boolean;",
		"}) {",
		'\tappendFileSync(logPath, `${JSON.stringify(input)}\\n`, "utf8");',
		"\tconst { current, choices, minutesLeft, reviewIn, notifyAllowed } = input;",
		"\tvoid current;",
		"\tvoid choices;",
		"\tvoid minutesLeft;",
		"\tvoid reviewIn;",
		"\tvoid notifyAllowed;",
		`\t${decideBody}`,
		"}",
		"",
	].join("\n");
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
	expect(invocations).toHaveLength(1);
	const [raw] = invocations;
	expect(typeof raw).toBe("object");
	expect(raw).not.toBeNull();
	if (typeof raw !== "object" || raw === null) return;
	const fields = new Map(Object.entries(raw));
	const current = fields.get("current");
	const choices = fields.get("choices");
	const minutesLeft = fields.get("minutesLeft");
	const reviewIn = fields.get("reviewIn");
	const notifyAllowed = fields.get("notifyAllowed");
	expect(typeof current).toBe("string");
	if (typeof current === "string") {
		expect(current.length).toBeGreaterThan(0);
	}
	expect(Array.isArray(choices)).toBe(true);
	if (Array.isArray(choices)) {
		expect(choices.length).toBeGreaterThanOrEqual(2);
	}
	expect(minutesLeft === null || typeof minutesLeft === "number").toBe(true);
	expect(reviewIn === null || typeof reviewIn === "number").toBe(true);
	expect(notifyAllowed).toBe(true);
}

function expectSettledUsage(result: SettledUsage) {
	expect(result.held).toBe(0);
	expect(result.spent).not.toBeNull();
	if (result.spent !== null) {
		expect(result.spent).toBeGreaterThan(0);
	}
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
			expect(result.state).not.toBeNull();
			expect(["done", "quiet", "idle", "stopped"]).toContain(result.state);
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
			expect(result.held).toBeGreaterThan(0);
			expect(result.proposal).toBeNull();
			expect(result.replayWakes === null || result.replayWakes === 0).toBe(
				true,
			);
			expect(result.state).not.toBeNull();
			expect(["started", "uncertain", "pending"]).toContain(result.state);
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
			expect(result.proposal).not.toBeNull();
			expect(result.state).not.toBeNull();
			expect(["done", "noted", "idle", "stopped"]).toContain(result.state);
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
			expect(result.state).not.toBeNull();
			expect(["withheld", "pending", "idle", "stopped"]).toContain(
				result.state,
			);
		}, 30_000);
	},
);
