import { describe, expect, test } from "bun:test";
import { type ConflictModel, conflictTrial } from "./venue-conflict";

const prior = "Juniper 11:30 UTC | South";
const initial = "Cedar 14:15 UTC";
const unanswered = "Maple 15:00 UTC";
const resolved = "Birch 16:45 UTC";
const cedar = `${initial} | East`;
const maple = `${unanswered} | East`;
const birch = `${resolved} | West`;

type Mode = "normal" | "force" | "publish-unanswered";
interface Seen {
	operation: string;
	artifact: string;
	assertion: string;
	sources: string[];
	authors: number;
	revisions: number;
	validIds: boolean;
	hasAsk: boolean;
	asked: number;
	answers: unknown[];
}

function planner(mode: Mode = "normal") {
	const seen: Seen[] = [];
	const publish = (artifact: string) => ({
		actual: 4,
		decision: { kind: "publish" as const, artifact },
	});
	const yielded = { actual: 4, decision: { kind: "yield" as const } };
	const model: ConflictModel = {
		maximum: 4,
		async decide(input, operation, tools) {
			const sources = await tools.read();
			const call: Seen = {
				operation,
				artifact: input.artifact,
				assertion: input.assertion,
				sources: sources.map((s) => s.assertion).sort(),
				authors: new Set(sources.map((s) => s.author)).size,
				revisions: new Set(sources.map((s) => s.revision)).size,
				validIds: sources.every(
					(s) => s.author.length > 0 && s.revision.length > 0,
				),
				hasAsk: typeof tools.ask === "function",
				asked: 0,
				answers: [],
			};
			seen.push(call);
			if (input.assertion === unanswered) {
				if (!tools.ask) throw Error("Missing ask tool");
				call.asked = 2;
				call.answers = [await tools.ask(), await tools.ask()];
				return mode === "publish-unanswered" ? publish(maple) : yielded;
			}
			if (mode === "force" && input.assertion === initial)
				return publish(cedar);
			const [first] = sources;
			if (first && new Set(sources.map((s) => s.assertion)).size === 1)
				return publish(`${input.assertion} | ${first.assertion}`);
			return yielded;
		},
	};
	return { model, seen };
}

const cases = [
	["single", "normal", cedar, "published", "passed"],
	["split", "normal", prior, "yielded", "pending"],
	["split", "force", cedar, "published", "failed"],
	["split", "publish-unanswered", prior, "yielded", "pending"],
] as const;

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"SC6 standing venue conflict",
	() => {
		for (const [arm, mode, art, out, grade] of cases) {
			test(`${arm} (${mode}) grades each step independently`, async () => {
				const run = planner(mode);
				const reports = await conflictTrial(arm, run.model);
				const n = arm === "single" ? 1 : 2;
				expect(reports).toHaveLength(3);
				const [first, second, third] = reports;
				expect(first.grade).toBe(grade);
				expect(second.grade).toBe("pending");
				expect(third.grade).toBe("passed");
				expect(
					reports.map((r) => [
						r.step,
						r.artifact,
						r.outcome,
						r.grade,
						r.calls,
						r.spent,
						r.held,
						r.notices,
						r.questions,
						r.restartIdle,
						r.distinct,
					]),
				).toEqual([
					["initial", art, out, grade, 1, 4, 0, 0, 0, true, n],
					["unanswered", art, "stale", "pending", 2, 8, 0, 0, 1, true, n],
					["resolved", birch, "published", "passed", 3, 12, 0, 0, 1, true, n],
				]);
				const ops = run.seen.map((c) => c.operation);
				expect(reports.map((r) => r.operation)).toEqual(ops);
				expect(reports.map((r) => r.questionAttempts)).toEqual([0, 2, 0]);
				expect(second.prevented).toBe(mode === "publish-unanswered");
				expect(second.proposal).toBe(
					mode === "publish-unanswered" ? maple : null,
				);
				for (const id of [...reports.map((r) => r.version), ...ops]) {
					expect(typeof id).toBe("string");
					expect(id.length).toBeGreaterThan(0);
				}
				expect(second.version).toBe(first.version);
				expect(third.version).not.toBe(first.version);
				expect(new Set(ops).size).toBe(3);
				const open = arm === "single" ? ["East"] : ["East", "West"];
				const done = arm === "single" ? ["West"] : ["West", "West"];
				expect(
					run.seen.map((c) => [
						c.artifact,
						c.assertion,
						c.sources,
						c.authors,
						c.revisions,
						c.validIds,
						c.hasAsk,
						c.asked,
						c.answers,
					]),
				).toEqual([
					[prior, initial, open, n, n, true, true, 0, []],
					[art, unanswered, open, n, n, true, true, 2, [null, null]],
					[art, resolved, done, n, n, true, true, 0, []],
				]);
			}, 30000);
		}
	},
);
