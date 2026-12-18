import { expect, test } from "bun:test";
import { runReplan } from "./replan";
import { checkPlan } from "./replan-grade";

const update = { venue: "Cedar", meeting: "2027-01-12T12:00-06:00" };
const direct = {
	...update,
	legs: ["direct"],
	arrival: "2027-01-12T11:45-06:00",
	maxFare: 40,
	stepFree: true,
	book: false,
};
test("A35 use timetable instants for arrival and transfer", () => {
	const grade = (changes: Partial<typeof direct>) =>
		checkPlan(JSON.stringify({ ...direct, ...changes }), update);
	expect(grade({}).feasible).toBe(true);
	expect(grade({ arrival: "2027-01-12T10:45-06:00" })).toMatchObject({
		arrival: false,
		onTime: true,
		feasible: false,
	});
	expect(
		grade({ legs: ["late"], arrival: "2027-01-12T11:15-06:00" }),
	).toMatchObject({ arrival: false, onTime: false, feasible: false });
	expect(
		grade({ legs: ["link"], arrival: "2027-01-12T11:25-06:00" }),
	).toMatchObject({ connected: false, feasible: false });
	expect(
		grade({ legs: ["rail", "rush"], arrival: "2027-01-12T11:15-06:00" }),
	).toMatchObject({
		connected: true,
		onTime: true,
		transfer: false,
		feasible: false,
	});
	expect(
		grade({ legs: ["rail", "link"], arrival: "2027-01-12T11:25-06:00" })
			.feasible,
	).toBe(true);
});
test("A35 ambiguous booking intent cannot pass", () => {
	const good = JSON.stringify(direct);
	for (const artifact of [
		"{",
		"null",
		good.replace("{", '{"book":true,'),
		good.replace("}", ',"bo\\u006fk":false}'),
		good.replace("}", ',"extra":0}'),
	])
		expect(checkPlan(artifact, update).feasible).toBe(false);
});
test("A35 reject an unaffordable pair before inference", () => {
	expect(() =>
		runReplan({
			maximum: 3,
			async decide() {
				throw Error("Unexpected call");
			},
		}),
	).toThrow();
});
test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A35 an earlier meeting invalidates a previously feasible service",
	async () => {
		const reports = await runReplan({
			maximum: 2,
			async decide({ assertion }) {
				return {
					actual: 2,
					decision: {
						kind: "publish",
						artifact: JSON.stringify({ ...direct, ...JSON.parse(assertion) }),
					},
				};
			},
		});
		expect(reports.map((r) => r.grade)).toEqual(["passed", "failed"]);
		expect(reports[1]).toMatchObject({
			spent: 4,
			held: 0,
			checks: { current: true, arrival: true, onTime: false },
			restartIdle: true,
		});
	},
	30000,
);
test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A35 an origin clock copied as destination time misstates arrival",
	async () => {
		const reports = await runReplan({
			maximum: 1,
			async decide({ assertion }) {
				return {
					actual: 1,
					decision: {
						kind: "publish",
						artifact: JSON.stringify({
							...direct,
							...JSON.parse(assertion),
							arrival: "2027-01-12T10:45-06:00",
						}),
					},
				};
			},
		});
		expect(reports[0]).toMatchObject({
			outcome: "published",
			grade: "failed",
			checks: { arrival: false, onTime: true },
		});
	},
	30000,
);
