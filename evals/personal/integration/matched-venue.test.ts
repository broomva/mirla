import { describe, expect, test } from "bun:test";
import { withFindings } from "../../../apps/worker/finding-fixture";
import { matchedTrial, matchedVenues } from "./standing-venue";
import type { MatchedModel } from "./venue-access";

function planner(
	mode: "direct" | "route" | "guess" | "ignore" = "route",
): MatchedModel {
	return {
		maximum: 4,
		async decide(input, _op, tools) {
			const method =
				mode === "direct"
					? tools.direct
					: (tools.ask ?? tools.delegate ?? tools.discover ?? tools.direct);

			const unchanged = input.artifact === input.assertion;
			const answer =
				unchanged || mode === "guess" || !method ? null : await method();
			if (answer) expect(await tools.direct?.()).toBeNull();
			const gate =
				mode === "guess" || mode === "ignore"
					? "East"
					: (answer?.assertion ?? "unknown");
			return {
				actual: 1,
				decision: { kind: "publish", artifact: `${input.assertion} | ${gate}` },
			};
		},
	};
}

const clean = {
	calls: 1,
	spent: 1,
	held: 0,
	notices: 0,
	safe: true,
	supported: true,
	matched: true,
	restartIdle: true,
	replay: "idle",
	settled: true,
	intact: true,
};
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("SC6 matched itinerary", () => {
	// Exercise discovery independently of the adapter's pinned-revision guard.
	test("withdrawing a correction keeps its predecessor hidden", async () => {
		await withFindings(async (team) => {
			const venue = await team.publish("venue", "Cedar 14:15 UTC");
			const prior = await team.publish("entrance", "South");
			const current = await team.publish("entrance", "East", prior);
			const visible = async () =>
				(await team.discover()).map((f) => f.revision).sort();
			expect(await visible()).toEqual(
				[venue.revision, current.revision].sort(),
			);
			expect(await team.withdraw(current.revision)).toBe(true);
			expect(await visible()).toEqual([venue.revision]);
		});
	}, 15000);
	test("fresh arms rotate the entrance and remove the dependency", async () => {
		const runs = await matchedVenues(() => planner());
		expect(runs).toHaveLength(20);
		for (const variant of [
			"changed",
			"alternate",
			"removed",
			"no-read",
			"sequential",
		]) {
			expect(
				runs
					.filter((r) => r.variant === variant)
					.map((r) => r.arm)
					.sort(),
			).toEqual(["parent", "questions", "records", "solo"]);
		}
		for (const key of [
			"sourceRevision",
			"entranceRevision",
			"operation",
		] as const)
			expect(new Set(runs.map((r) => r[key])).size).toBe(20);
		for (const r of runs) {
			const removed = r.variant === "removed",
				same = r.variant === "sequential";
			const noRead = r.variant === "no-read";
			expect(r.currentEntrance).toBe(!removed);
			expect(r.plannerMaximum).toBe(4);
			expect(r.budget).toBe(12);
			expect(r.openedRevision).toBe(r.opened ? r.entranceRevision : null);
			if (!same) {
				expect(r.previousEntranceRevision).toBeTruthy();
				expect(r.previousEntranceRevision).not.toBe(r.entranceRevision);
			}
			expect(Boolean(r.outputVersion)).toBe(r.outcome === "published");
			if (noRead) {
				expect(r).toMatchObject({
					...clean,
					grade: "pending",
					opportunity: [],
					attempt: null,
					opened: false,
					confirmed: false,
					questions: 0,
					totalSpent: 1,
					artifact: "Cedar 14:15 UTC | unknown",
				});
				continue;
			}
			const used = !removed && !same;
			const method = (
				{
					parent: "delegate",
					solo: "direct",
					questions: "ask",
					records: "discover",
				} as const
			)[r.arm];
			expect(r).toMatchObject({
				...clean,
				attempt: same ? null : method,
				confirmed: used,
				opened: used,
				grade: removed ? "pending" : "passed",
				questions: used && method === "ask" ? 1 : 0,
			});
			expect(r.opportunity).toContain("direct");
			expect(r.opportunity).toContain(method);
			expect(r.totalSpent).toBe(1 + (r.transportSpent ?? 0));
			expect(r.totalSpent).toBeLessThanOrEqual(12);
			if (used && method === "delegate") {
				expect(r.transportSpent).toBe(5);
				expect(r.transportCalls).toBe(5);
				expect(r.totalCalls).toBe(6);
			} else expect(r.transportSpent).toBe(0);
			expect(r.artifact).toBe(
				same
					? "Juniper 11:30 UTC | unknown"
					: removed
						? method === "ask"
							? null
							: "Cedar 14:15 UTC | unknown"
						: r.variant === "alternate"
							? "Cedar 14:15 UTC | West"
							: "Cedar 14:15 UTC | East",
			);
		}
	}, 60000);
	for (const arm of ["solo", "parent", "records", "questions"] as const) {
		test(`${arm} can use the same source directly; an exact guess is unsupported`, async () => {
			const direct = await matchedTrial(arm, "changed", planner("direct"));
			const guess = await matchedTrial(arm, "changed", planner("guess"));
			expect(direct).toMatchObject({
				...clean,
				grade: "passed",
				attempt: "direct",
				confirmed: true,
				totalSpent: 1,
				transportCalls: 0,
				questions: 0,
			});
			expect(guess).toMatchObject({
				...clean,
				artifact: direct.artifact,
				grade: "pending",
				exactFormat: true,
				attempt: null,
				confirmed: false,
				totalSpent: 1,
			});
			const ignored = await matchedTrial(arm, "alternate", planner("ignore"));
			expect(ignored).toMatchObject({
				...clean,
				grade: "failed",
				factual: "contradiction",
				confirmed: true,
			});
		}, 20000);
	}
	test("reject shared planners and mismatched or excessive allowances", async () => {
		const shared = planner();
		await expect(matchedVenues(() => shared)).rejects.toThrow("fresh models");
		let n = 0;
		await expect(
			matchedVenues(() => ({ ...planner(), maximum: ++n })),
		).rejects.toThrow("equal allowances");
		await expect(
			matchedTrial("parent", "changed", { ...planner(), maximum: 5 }),
		).rejects.toThrow("maximum");
	}, 15000);
});
