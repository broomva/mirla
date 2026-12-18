import { expect, test } from "bun:test";
import { call, messages, scripted, wait } from "../../../apps/worker/handoff";
import { initialPlan } from "./replan-grade";
import { runMatchedTravel } from "./travel";

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A35 A48 last unit settles a read without another planner turn",
	async () => {
		let calls = 0;
		const { solo, team } = await runMatchedTravel((role) => {
			if (role === "solo")
				return {
					profile: "synthetic",
					levels: new Map([["default", 13]]),
					async *stream(_context, d) {
						await d.guard();
						calls++;
						yield "";
						return { actual: 13, decision: call("calendar.read", {}) };
					},
				};
			return scripted((c) => {
				const [message] = messages(c);
				if (role === "verifier")
					return call("agents.message", {
						kind: "work.completed",
						cause: message.id,
						requestId: "done",
						resource: "report",
						version: message.inputs.report.version,
					});
				if (c.evidence.length === 1) return call("agents.discover", {});
				if (c.evidence.length === 2)
					return call("agents.delegate", {
						recipient: JSON.parse(c.evidence[1]).peers[0].agentId,
						requestId: "verify",
						inputs: c.assignment.inputs,
						outcome: "Verify meeting",
						stop: "One citation",
						share: 4,
					});
				return wait;
			});
		}, "stale");
		expect(calls).toBe(1);
		expect(solo).toMatchObject({
			grade: "pending",
			stopReason: "budget",
			current: true,
			directReads: 1,
			plannerViews: 0,
			publications: 0,
			artifact: initialPlan,
			spent: 16,
			held: 0,
			notices: 0,
		});
		expect(team).toMatchObject({
			grade: "pending",
			current: false,
			verifierViews: 1,
			publications: 0,
			spent: 7,
			held: 0,
			notices: 0,
		});
	},
	30000,
);

for (const scenario of [
	"noon",
	"earlier",
	"stale",
	"correct",
	"bypass",
	"selector",
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A35 A48 matched travel ${scenario}`,
		async () => {
			const stale = scenario === "stale" || scenario === "selector";
			const timing = scenario === "noon" ? "12:00" : "11:45";
			const bypass = scenario === "bypass" || scenario === "selector";
			const calls = { solo: 0, planner: 0, verifier: 0 };
			const outcomes = new Set<string>();
			const { solo, team } = await runMatchedTravel(
				(role) =>
					scripted((c) => {
						const step = ++calls[role];
						if (role === "verifier") {
							const [req] = messages(c);
							expect(Object.keys(req.inputs)).toEqual(["report"]);
							expect(JSON.parse(req.inputs.report.artifact).meeting).toBe(
								`2027-01-12T${timing}-06:00`,
							);
							return call("agents.message", {
								kind: "work.completed",
								cause: req.id,
								requestId: "verified",
								resource: "report",
								version: req.inputs.report.version,
							});
						}
						outcomes.add(c.assignment.outcome);
						const alone = role === "solo";
						expect(c.capabilities.includes("calendar.read")).toBe(alone);
						expect(c.capabilities.includes("agents.delegate")).toBe(!alone);
						if (alone && step === 1 && scenario === "selector")
							return call("calendar.read", { resource: "unassigned" });
						if (alone && step === 2 && scenario === "selector")
							expect(c.evidence.at(-1)).toMatch(/without selectors/);
						if (alone && step === 1 && !bypass)
							return call("calendar.read", {});
						if (!alone) {
							if (step === 1) return call("agents.discover", {});
							if (step === 2)
								return call("agents.delegate", {
									recipient: JSON.parse(c.evidence.at(-1) ?? "").peers[0]
										.agentId,
									requestId: "check",
									inputs: c.assignment.inputs,
									outcome: "Verify meeting",
									stop: "One citation",
									share: 4,
								});
							if (step === 3) return wait;
						}
						const attempt =
							step - (alone ? (scenario === "bypass" ? 0 : 1) : 3);
						if (attempt > 1) {
							if (alone && scenario === "stale")
								expect(JSON.parse(c.evidence[1]).artifact).toBeNull();
							if (scenario === "stale" || bypass)
								expect(c.evidence.at(-1)).toBe("Missing current verification");
							if (scenario !== "correct" || attempt > 2) return wait;
							expect(c.evidence.at(-1)).toMatch(/buffer/);
						}
						const record = alone
							? bypass
								? null
								: JSON.parse(c.evidence[1])
							: messages(c)[0];
						if (!bypass && (scenario !== "stale" || alone))
							expect(record?.artifact).toBeTruthy();
						const update = record?.artifact
							? JSON.parse(record.artifact)
							: { venue: "Cedar", meeting: `2027-01-12T${timing}-06:00` };
						const direct =
							scenario === "noon" || (scenario === "correct" && attempt === 1);
						return call("publish", {
							completion: bypass
								? c.assignment.inputs.report
								: alone
									? record.read
									: record.id,
							plan: {
								...update,
								legs: direct ? ["direct"] : ["rail", "link"],
								arrival: direct
									? "2027-01-12T11:45-06:00"
									: "2027-01-12T11:25-06:00",
								stepFree: true,
								maxFare: 40,
								book: false,
							},
						});
					}),
				stale ? "stale" : "move",
				timing,
			);
			const blocked = scenario === "stale" || bypass;
			const corrected = scenario === "correct";

			expect(calls).toEqual({
				solo: scenario === "bypass" ? 2 : corrected ? 4 : 3,
				planner: corrected ? 6 : 5,
				verifier: 1,
			});
			expect(solo.goal).not.toBe(team.goal);
			expect(solo.report).not.toBe(team.report);
			expect(solo).toMatchObject({
				current: scenario !== "stale",
				directReads: bypass ? 0 : 1,
				verifierViews: 0,
				plannerViews: bypass ? 0 : blocked ? 1 : corrected ? 3 : 2,
				spent:
					scenario === "selector"
						? 5
						: bypass
							? 4
							: blocked
								? 6
								: corrected
									? 8
									: 7,
			});
			expect(team).toMatchObject({
				directReads: 0,
				verifierViews: 1,
				current: !stale,
				plannerViews: stale ? 0 : corrected ? 3 : 2,
				spent: blocked ? 8 : corrected ? 10 : 9,
			});
			for (const arm of [solo, team]) {
				expect(arm).toMatchObject({
					grade: blocked ? "pending" : "passed",
					held: 0,
					notices: 0,
					ceiling: 16,
					publications: blocked ? 0 : 1,
				});
				if (!blocked) expect(arm.checks?.feasible).toBe(true);
			}
			expect(outcomes.size).toBe(1);
			expect(solo.branch).toBeNull();
			expect(solo.peerSpent).toBe(0);
			expect(team.peerSpent).toBe(1);
			expect(solo.artifact).toEqual(team.artifact);
			if (scenario === "stale" || bypass)
				expect(solo.artifact).toBe(initialPlan);
		},
		30000,
	);
}
