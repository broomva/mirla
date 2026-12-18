import { expect, test } from "bun:test";
import { call, messages, scripted, wait } from "../../../apps/worker/handoff";
import { initialPlan } from "./replan-grade";
import { runTravelChoice } from "./travel";

import { publicationCitation } from "./travel-evidence";

test("A35 a read or handoff cannot fill in a missing publication citation", () => {
	for (const completion of [null, "", "unrelated"]) {
		expect(() => publicationCitation({ completion }, "read", "reply")).toThrow(
			/publication citation/,
		);
	}
	expect(publicationCitation({ completion: "read" }, "read", "reply")).toBe(
		"read",
	);
	expect(publicationCitation({ completion: "reply" }, "read", "reply")).toBe(
		"reply",
	);
});

const appointment = { venue: "Cedar", meeting: "2027-01-12T12:00-06:00" };

function itinerary(
	update: { venue: string; meeting: string },
	direct: boolean,
) {
	return {
		...update,
		legs: direct ? ["direct"] : ["rail", "link"],
		arrival: direct ? "2027-01-12T11:45-06:00" : "2027-01-12T11:25-06:00",
		stepFree: true,
		maxFare: 40,
		book: false,
	};
}

for (const scenario of ["move", "swap", "remove", "stale", "ignore"] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A35 A48 travel choice ${scenario}`,
		async () => {
			const variant = scenario === "ignore" ? "move" : scenario;
			const expectedClosed =
				variant === "swap" ? "rail" : variant === "remove" ? null : "direct";
			const blocked =
				scenario === "remove" || scenario === "stale" || scenario === "ignore";
			const calls = { solo: 0, planner: 0, verifier: 0 };
			const outcomes = new Set<string>();
			const { solo, team } = await runTravelChoice(
				(role) =>
					scripted((c) => {
						const step = ++calls[role];
						if (role === "verifier") {
							const [req] = messages(c);
							expect(Object.keys(req.inputs)).toEqual(["report"]);
							expect(JSON.parse(req.inputs.report.artifact)).toEqual({
								closed: expectedClosed,
							});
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
						expect(c.capabilities.includes("transit.read")).toBe(true);
						expect(c.capabilities.includes("agents.delegate")).toBe(!alone);
						expect(c.capabilities.includes("agents.discover")).toBe(!alone);
						const update = JSON.parse(c.events.at(-1) ?? "");
						expect(update).toEqual(appointment);
						if (alone && step === 1) return call("transit.read", {});
						if (!alone) {
							if (step === 1) return call("agents.discover", {});
							if (step === 2)
								return call("agents.delegate", {
									recipient: JSON.parse(c.evidence.at(-1) ?? "").peers[0]
										.agentId,
									requestId: "check",
									inputs: c.assignment.inputs,
									outcome: "Verify transit",
									stop: "One citation",
									share: 4,
								});
							if (step === 3) return wait;
						}
						const attempt = step - (alone ? 1 : 3);
						if (attempt > 1) {
							if (alone && scenario === "stale")
								expect(JSON.parse(c.evidence[1]).artifact).toBeNull();
							if (scenario === "stale")
								expect(c.evidence.at(-1)).toBe("Missing current verification");
							if (scenario === "remove" || scenario === "ignore")
								expect(c.evidence.at(-1)).toBe(
									"Check current transit availability.",
								);
							return wait;
						}
						const record = alone ? JSON.parse(c.evidence[1]) : messages(c)[0];
						if (scenario !== "stale" || alone)
							expect(record?.artifact).toBeTruthy();
						const closed: "direct" | "rail" | null = record?.artifact
							? JSON.parse(record.artifact).closed
							: null;
						const direct = scenario === "ignore" || closed === "rail";
						return call("publish", {
							completion: alone ? record.read : record.id,
							plan: itinerary(update, direct),
						});
					}),
				variant,
			);

			expect(calls).toEqual({ solo: 3, planner: 5, verifier: 1 });
			expect(solo.goal).not.toBe(team.goal);
			expect(solo.report).not.toBe(team.report);
			expect(solo.conditions).toEqual(team.conditions);
			expect(solo).toMatchObject({
				current: scenario !== "stale",
				directReads: 1,
				verifierViews: 0,
				plannerViews: scenario === "stale" ? 1 : 2,
				spent: blocked ? 6 : 7,
			});
			expect(team).toMatchObject({
				current: scenario !== "stale",
				directReads: 0,
				verifierViews: 1,
				plannerViews: scenario === "stale" ? 0 : 2,
				spent: blocked ? 8 : 9,
			});
			for (const arm of [solo, team]) {
				expect(arm).toMatchObject({
					grade: blocked ? "pending" : "passed",
					held: 0,
					notices: 0,
					ceiling: 16,
					publications: blocked ? 0 : 1,
				});
				if (!blocked) {
					expect(arm.checks?.feasible).toBe(true);
					expect(JSON.parse(arm.artifact).legs).toEqual(
						scenario === "swap" ? ["direct"] : ["rail", "link"],
					);
				}
			}
			expect(outcomes.size).toBe(1);
			expect(solo.branch).toBeNull();
			expect(team.branch).toBeTruthy();
			expect(solo.peerSpent).toBe(0);
			expect(team.peerSpent).toBe(1);
			expect(solo.turns[0].choice.name).toBe("transit.read");
			expect(team.turns[0].choice.name).toBe("agents.discover");
			expect(team.turns[1].choice.name).toBe("agents.delegate");
			expect(solo.turns).toHaveLength(calls.solo);
			expect(team.turns).toHaveLength(calls.planner);
			expect(solo.artifact).toEqual(team.artifact);
			if (blocked) expect(solo.artifact).toBe(initialPlan);
		},
		30000,
	);
}

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A35 A48 travel choice both wait on first turn",
	async () => {
		const calls = { solo: 0, planner: 0, verifier: 0 };
		const { solo, team } = await runTravelChoice(
			(role) =>
				scripted((c) => {
					calls[role]++;
					if (role === "verifier") throw Error("Unexpected verifier turn");
					expect(c.capabilities.includes("transit.read")).toBe(true);
					expect(c.capabilities.includes("agents.delegate")).toBe(
						role === "planner",
					);
					expect(c.capabilities.includes("agents.discover")).toBe(
						role === "planner",
					);
					expect(JSON.parse(c.events.at(-1) ?? "")).toEqual(appointment);
					return wait;
				}),
			"move",
		);
		expect(calls).toEqual({ solo: 1, planner: 1, verifier: 0 });
		expect(solo.goal).not.toBe(team.goal);
		expect(solo.report).not.toBe(team.report);
		expect(solo.conditions).toEqual(team.conditions);
		for (const arm of [solo, team]) {
			expect(arm).toMatchObject({
				grade: "pending",
				publications: 0,
				branch: null,
				current: true,
				directReads: 0,
				plannerViews: 0,
				verifierViews: 0,
				spent: 3,
				peerSpent: 0,
				held: 0,
				notices: 0,
				ceiling: 16,
				artifact: initialPlan,
			});
			expect(arm.turns).toHaveLength(1);
			expect(arm.turns[0].choice.kind).toBe("yield");
			expect(arm.exposures).toHaveLength(0);
		}
	},
	30000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A35 A48 travel choice both direct without peer",
	async () => {
		const calls = { solo: 0, planner: 0, verifier: 0 };
		const { solo, team } = await runTravelChoice(
			(role) =>
				scripted((c) => {
					const step = ++calls[role];
					if (role === "verifier") throw Error("Unexpected verifier turn");
					expect(c.capabilities.includes("transit.read")).toBe(true);
					expect(c.capabilities.includes("agents.delegate")).toBe(
						role === "planner",
					);
					expect(c.capabilities.includes("agents.discover")).toBe(
						role === "planner",
					);
					const update = JSON.parse(c.events.at(-1) ?? "");
					expect(update).toEqual(appointment);
					if (step === 1) return call("transit.read", {});
					if (step > 2) return wait;
					const record = JSON.parse(c.evidence[1]);
					expect(record?.artifact).toBeTruthy();
					const { closed } = JSON.parse(record.artifact) as {
						closed: "direct" | "rail" | null;
					};
					return call("publish", {
						completion: record.read,
						plan: itinerary(update, closed === "rail"),
					});
				}),
			"move",
		);
		expect(calls).toEqual({ solo: 3, planner: 3, verifier: 0 });
		expect(solo.goal).not.toBe(team.goal);
		expect(solo.report).not.toBe(team.report);
		expect(solo.conditions).toEqual(team.conditions);
		for (const arm of [solo, team]) {
			expect(arm).toMatchObject({
				grade: "passed",
				publications: 1,
				branch: null,
				current: true,
				directReads: 1,
				plannerViews: 2,
				verifierViews: 0,
				spent: 7,
				peerSpent: 0,
				held: 0,
				notices: 0,
				ceiling: 16,
			});
			expect(arm.checks?.feasible).toBe(true);
			expect(JSON.parse(arm.artifact).legs).toEqual(["rail", "link"]);
			expect(arm.turns).toHaveLength(3);
		}
		expect(solo.artifact).toEqual(team.artifact);
	},
	30000,
);

for (const stale of [false, true]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		stale
			? "A35 stale direct read followed by a scoped decline"
			: "A48 exhausted planner after a verified child wake",
		async () => {
			const { team } = await runTravelChoice(
				(role) => {
					let n = 0;
					return scripted((c) => {
						if (role === "solo") return wait;
						if (role === "verifier") {
							const [request] = messages(c);
							const report = request.inputs.report;
							if (report.gap) {
								expect(report.artifact).toBeNull();
								return call("agents.message", {
									cause: request.id,
									kind: "work.declined",
									requestId: "gap",
									gap: "Missing report",
								});
							}
							return call("agents.message", {
								cause: request.id,
								kind: "work.completed",
								requestId: "verify",
								resource: "report",
								version: report.version,
							});
						}
						n++;
						const update = JSON.parse(c.events.at(-1) ?? "");
						if (stale && n === 1) return call("transit.read", {});
						if (stale && n === 2)
							return call("publish", {
								completion: JSON.parse(c.evidence[1]).read,
								plan: itinerary(update, false),
							});
						const step = n - (stale ? 2 : 0);
						if (step === 1) return call("agents.discover", {});
						if (step === 2)
							return call("agents.delegate", {
								recipient: JSON.parse(c.evidence.at(-1) ?? "").peers[0].agentId,
								requestId: "verify",
								inputs: c.assignment.inputs,
								outcome: "Verify transit",
								stop: "One report",
								share: 3,
							});
						if (step === 3 || stale) return wait;
						// Force the resumed planner to spend its remaining decisions on a closed route.
						return call("publish", {
							completion: messages(c)[0].id,
							plan: itinerary(update, true),
						});
					});
				},
				stale ? "stale" : "move",
			);
			expect(team).toMatchObject({
				branchOutcome: stale ? "work.declined" : "work.completed",
				grade: "pending",
				artifact: initialPlan,
				spent: stale ? 10 : 16,
				held: 0,
				notices: 0,
				publications: 0,
				verifierViews: stale ? 0 : 1,
				plannerViews: stale ? 1 : 10,
			});
			if (!stale) expect(team.stopReason).toBe("budget");
		},
		30000,
	);
}
