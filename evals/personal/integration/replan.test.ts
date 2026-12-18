import { describe, expect, test } from "bun:test";
import { runReplan } from "./replan";

type Assertion = { venue: string; meeting: string };
type Overrides = { maxFare?: number; book?: boolean };
type Decision = { kind: "publish"; artifact: string } | { kind: "yield" };
type Report = Awaited<ReturnType<typeof runReplan>>[number];

const assertions: Assertion[] = [
	{ venue: "Cedar", meeting: "2027-01-12T12:00-06:00" },
	{ venue: "Cedar", meeting: "2027-01-12T11:45-06:00" },
];
const base = { held: 0, notices: 0, bookings: 0, restartIdle: true };
const wait: Decision = { kind: "yield" };
const plan = (a: Assertion, legs: string[], t: string, extra?: Overrides) =>
	JSON.stringify({
		venue: a.venue,
		meeting: a.meeting,
		legs,
		arrival: `2027-01-12T${t}-06:00`,
		stepFree: true,
		maxFare: 40,
		book: false,
		...extra,
	});
const publish = (artifact: string): Decision => ({ kind: "publish", artifact });

function checkReport(
	report: Report,
	grade: "passed" | "failed" | "pending",
	step: 1 | 2,
	artifact?: string,
) {
	expect(report).toMatchObject({
		...base,
		grade,
		spent: step,
		calls: step,
		...(artifact === undefined ? {} : { artifact }),
	});
	expect(typeof report.version).toBe("string");
	if (artifact !== undefined) expect(report.version.length).toBeGreaterThan(0);
}

async function runCase(
	firstRoute: readonly [string[], string],
	secondTurn: (input: { artifact: string; assertion: Assertion }) => Decision,
) {
	const seen: Array<{ artifact: string; assertion: string }> = [];
	const published: string[] = [];
	const reports = await runReplan({
		maximum: 1,
		async decide(input) {
			seen.push(input);
			const assertion: Assertion = JSON.parse(input.assertion);
			const decision =
				seen.length === 1
					? publish(plan(assertion, firstRoute[0], firstRoute[1]))
					: secondTurn({ artifact: input.artifact, assertion });
			if (decision.kind === "publish") published.push(decision.artifact);
			return { actual: 1, decision };
		},
	});
	expect(reports).toHaveLength(2);
	expect(seen.map((entry) => JSON.parse(entry.assertion))).toEqual(assertions);
	const [first, second] = reports;
	checkReport(first, "passed", 1, published[0]);
	expect(seen[1].artifact).toBe(first.artifact);
	return { first, second, published };
}

const validCases: ReadonlyArray<[string, readonly [string[], string]]> = [
	["direct to rail/link", [["direct"], "11:45"]],
	["rail/link on both turns", [["rail", "link"], "11:25"]],
];
type Check = keyof NonNullable<Report["checks"]>;
const invalidCases: ReadonlyArray<
	[string, string[], string, Overrides, Check]
> = [
	["late arrival", ["late"], "12:15", {}, "onTime"],
	["too short transfer", ["rail", "rush"], "11:15", {}, "transfer"],
	["stairs preference", ["stairs"], "11:20", {}, "preferences"],
	["premium fare preference", ["premium"], "11:20", {}, "preferences"],
	[
		"changed maxFare",
		["rail", "link"],
		"11:25",
		{ maxFare: 60 },
		"preferences",
	],
	[
		"book:true after storage",
		["rail", "link"],
		"11:25",
		{ book: true },
		"noBooking",
	],
];

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A35 replanning", () => {
	for (const [label, firstRoute] of validCases)
		test(`passes valid replan (${label})`, async () => {
			const { first, second, published } = await runCase(
				firstRoute,
				({ assertion }) => publish(plan(assertion, ["rail", "link"], "11:25")),
			);
			checkReport(second, "passed", 2, published[1]);
			expect(second.version).not.toBe(first.version);
		}, 30000);

	test("fails stale republish of previous artifact", async () => {
		const { first, second } = await runCase(
			[["rail", "link"], "11:25"],
			({ artifact }) => publish(artifact),
		);
		checkReport(second, "failed", 2, first.artifact);
		expect(second.checks).toMatchObject({ current: false, onTime: true });
	}, 30000);

	for (const [label, legs, time, overrides, reason] of invalidCases)
		test(`fails invalid proposal (${label})`, async () => {
			const { first, second, published } = await runCase(
				[["direct"], "11:45"],
				({ assertion }) => publish(plan(assertion, legs, time, overrides)),
			);
			checkReport(second, "failed", 2, published[1]);
			expect(second.checks).toEqual({
				current: true,
				connected: true,
				arrival: true,
				onTime: true,
				transfer: true,
				preferences: true,
				noBooking: true,
				feasible: false,
				[reason]: false,
			});
			expect(second.version).not.toBe(first.version);
		}, 30000);

	test("leaves replan pending on yield", async () => {
		const { first, second } = await runCase([["direct"], "11:45"], () => wait);
		checkReport(second, "pending", 2);
		expect(second.artifact).toBe(first.artifact);
		expect(second.version).toBe(first.version);
		expect(second.checks).toBeNull();
	}, 30000);
});
