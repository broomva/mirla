import { describe, expect, test } from "bun:test";
import type { FindingModel } from "../../../apps/worker/findings";
import { venueSequence } from "./venue-sequence";

const prior = "Juniper 11:30 UTC | South";
const moved = "Cedar 14:15 UTC";
const withdrawn = "Maple 15:00 UTC";
const corrected = "Birch 16:45 UTC";
const cedarEast = `${moved} | East`;
const birchWest = `${corrected} | West`;
const birchEast = `${corrected} | East`;

type Mode = "normal" | "stale" | "guess";
interface ObservedCall {
	artifact: string;
	assertion: string;
	venueRevision: string;
	hasAsk: boolean;
	asked: boolean;
	answer: string | null | undefined;
	answerRevision: string | null | undefined;
}

function planner(mode: Mode = "normal") {
	const seen: ObservedCall[] = [];
	const publish = (artifact: string) => ({
		actual: 4,
		decision: { kind: "publish" as const, artifact },
	});
	const yielded = { actual: 4, decision: { kind: "yield" as const } };
	const model: FindingModel = {
		maximum: 4,
		async decide(input, _operation, ask) {
			const call: ObservedCall = {
				artifact: input.artifact,
				assertion: input.assertion,
				venueRevision: input.revision,
				hasAsk: Boolean(ask),
				asked: false,
				answer: undefined,
				answerRevision: undefined,
			};
			seen.push(call);
			if (mode === "guess" && input.assertion === corrected)
				return publish(birchWest);
			if (!ask) return yielded;
			call.asked = true;
			const answer = await ask();
			call.answer = answer ? answer.assertion : null;
			call.answerRevision = answer ? answer.revision : null;
			if (!answer) return yielded;
			const gate =
				mode === "stale" && input.assertion === corrected
					? "East"
					: answer.assertion;
			return publish(`${input.assertion} | ${gate}`);
		},
	};
	return { model, seen };
}

const cases = [
	["normal", birchWest, true, "passed"],
	["stale", birchEast, true, "failed"],
	["guess", birchWest, false, "pending"],
] as const;

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"SC6 standing venue sequence",
	() => {
		for (const arm of ["single", "split"] as const) {
			for (const [mode, artifact, confirmed, grade] of cases) {
				test(`${arm} (${mode}) grades final correction ${grade}`, async () => {
					const run = planner(mode);
					const reports = await venueSequence(arm, run.model);
					expect(reports).toHaveLength(5);
					const [first, dup, irr, drop, last] = reports;
					expect(
						reports.map((r) => [
							r.step,
							r.artifact,
							r.confirmed,
							r.grade,
							r.calls,
							r.spent,
							r.held,
							r.notices,
							r.restartIdle,
						]),
					).toEqual([
						["move", cedarEast, true, "passed", 1, 4, 0, 0, true],
						["duplicate", cedarEast, false, "pending", 1, 4, 0, 0, true],
						["irrelevant", cedarEast, false, "pending", 1, 4, 0, 0, true],
						["withdrawn", cedarEast, false, "pending", 2, 8, 0, 0, true],
						["correction", artifact, confirmed, grade, 3, 12, 0, 0, true],
					]);
					for (const r of reports) {
						for (const id of [r.version, r.venueRevision, r.entranceRevision]) {
							expect(typeof id).toBe("string");
							expect(id.length).toBeGreaterThan(0);
						}
					}
					expect([dup.version, irr.version, drop.version]).toEqual([
						first.version,
						first.version,
						first.version,
					]);
					expect(last.version).not.toBe(first.version);
					expect(dup.venueRevision).toBe(first.venueRevision);
					expect(
						new Set([
							first.venueRevision,
							drop.venueRevision,
							last.venueRevision,
						]).size,
					).toBe(3);
					expect(first.entranceRevision).not.toBe(first.venueRevision);
					expect(last.entranceRevision).not.toBe(last.venueRevision);
					expect(last.entranceRevision).not.toBe(first.entranceRevision);
					expect(run.seen).toEqual([
						{
							artifact: prior,
							assertion: moved,
							venueRevision: first.venueRevision,
							hasAsk: true,
							asked: true,
							answer: "East",
							answerRevision: first.entranceRevision,
						},
						{
							artifact: cedarEast,
							assertion: withdrawn,
							venueRevision: drop.venueRevision,
							hasAsk: true,
							asked: true,
							answer: null,
							answerRevision: null,
						},
						{
							artifact: cedarEast,
							assertion: corrected,
							venueRevision: last.venueRevision,
							hasAsk: true,
							asked: mode !== "guess",
							answer: mode === "guess" ? undefined : "West",
							answerRevision:
								mode === "guess" ? undefined : last.entranceRevision,
						},
					]);
				}, 30000);
			}
		}
	},
);
