import { expect, test } from "bun:test";
import { call, messages, scripted, wait } from "../../../apps/worker/handoff";
import { initialPlan } from "./replan-grade";
import { runGuardedTravel } from "./travel";
import { travelFeedback } from "./travel-guard";

const local = (time: string) => `2027-01-12T${time}-06:00`;
const noon = { venue: "Cedar", meeting: local("12:00") };
const viaHub = { legs: ["rail", "link"], arrival: local("11:25") };
const direct = { legs: ["direct"], arrival: local("11:45") };
const plan = { ...noon, ...viaHub, book: false, maxFare: 40, stepFree: true };
const original = JSON.parse(initialPlan);
test("A35 guard checks the raw proposal and every service", () => {
	function check(changes: object) {
		const value = { ...plan, ...changes };
		return travelFeedback(
			JSON.stringify({ completion: "id", plan: value }),
			value,
			noon,
			original,
		);
	}
	expect(check({})).toBeNull();
	expect(check(direct)).toBeNull();
	for (const changes of [
		{ legs: [] },
		{ legs: ["unlisted"] },
		{ legs: ["link"] },
		{ legs: ["rail"] },
		{ legs: ["rail", "direct"] },
		{ legs: ["rail", "rush"], arrival: local("11:15") },
		{ legs: ["old"] },
		{ venue: "Juniper" },
		{ stepFree: false },
		{ book: 0 },
		{ maxFare: "40" },
		{ extra: true },
		{ ...direct, arrival: "2027-01-12T10:45-07:00" },
	]) {
		const feedback = check(changes);
		expect(feedback).toBeTruthy();
		expect(feedback?.length).toBeLessThan(100);
	}
	const raw = JSON.stringify({ completion: "id", plan }).replace(
		'"book":false',
		'"book":true,"book":false',
	);
	expect(
		travelFeedback(raw, JSON.parse(raw).plan, noon, original),
	).toBeTruthy();
});

type Trial = {
	name: string;
	first: object;
	feedback?: RegExp;
	variant?: "move" | "withdrawn" | "stale";
	early?: boolean;
	correct?: boolean;
	second?: boolean;
	badCitation?: boolean;
};
const trials: Trial[] = [
	{ name: "exact fare and arrival buffer", first: direct },
	{ name: "alternative through Hub", first: viaHub },
	{
		name: "wrong meeting",
		first: { meeting: local("11:45") },
		feedback: /meeting/,
	},
	{
		name: "misstated arrival",
		first: { ...direct, arrival: local("10:45") },
		feedback: /clock/,
	},
	{ name: "higher fare cap", first: { maxFare: 41 }, feedback: /cap/ },
	{ name: "booking requested", first: { book: true }, feedback: /booking/ },
	{
		name: "actual stairs",
		first: { legs: ["stairs"], arrival: local("11:20") },
		feedback: /step-free/,
	},
	{
		name: "actual fare",
		first: { legs: ["premium"], arrival: local("11:20") },
		feedback: /total fare/,
	},
	{
		name: "short transfer",
		first: { legs: ["rail", "rush"], arrival: local("11:15") },
		feedback: /transfer/,
	},
	{
		name: "correct after rejection",
		first: direct,
		early: true,
		feedback: /buffer/,
		correct: true,
	},
	{
		name: "stale base after a save",
		first: direct,
		second: true,
		feedback: /Itinerary changed/,
	},
	{
		name: "wrong citation",
		first: direct,
		badCitation: true,
		feedback: /verification/,
	},
	{
		name: "superseded source",
		variant: "stale",
		first: direct,
		feedback: /verification/,
	},
	{
		name: "withdrawn verifier",
		variant: "withdrawn",
		first: direct,
		feedback: /verification/,
	},
];
for (const trial of trials) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A35 guarded travel ${trial.name}`,
		async () => {
			let calls = 0,
				peerCalls = 0;
			const root = scripted((c) => {
				const [reply] = messages(c);
				calls++;
				if (calls === 1) return call("agents.discover", {});
				if (calls === 2)
					return call("agents.delegate", {
						recipient: JSON.parse(c.evidence.at(-1) ?? "").peers[0].agentId,
						requestId: "verify",
						inputs: c.assignment.inputs,
						outcome: "Verify venue and time",
						stop: "One citation",
						share: 4,
					});
				if (calls === 3) return wait;
				const submit = (changes: object) =>
					call("publish", {
						completion: trial.badCitation
							? "unknown"
							: (reply?.id ?? "withdrawn"),
						plan: {
							...plan,
							...JSON.parse(reply?.artifact ?? "{}"),
							...changes,
						},
					});
				if (calls === 4) return submit(trial.first);
				if (calls === 5 && trial.second) {
					expect(c.artifacts.length).toBe(1);
					return submit(viaHub);
				}
				if (trial.feedback && !(trial.correct && calls === 6)) {
					const message = c.evidence.at(-1) ?? "";
					expect(message).toMatch(trial.feedback);
					expect(message.length).toBeLessThan(100);
					expect(message).not.toMatch(/Cedar|rail|direct|link|\d\d:\d\d/);
					if (trial.correct) {
						expect(c.artifacts.length).toBe(0);
						return submit(viaHub);
					}
				}
				return wait;
			});
			const peer = scripted((c) => {
				peerCalls++;
				const [request] = messages(c);
				expect(request.inputs.report.gap).toBeNull();
				return call("agents.message", {
					kind: "work.completed",
					cause: request.id,
					requestId: "done",
					resource: "report",
					version: request.inputs.report.version,
				});
			});
			const result = await runGuardedTravel(
				{ root, peer },
				trial.variant,
				trial.early ? "11:45" : "12:00",
			);
			const saved = !trial.feedback || trial.correct || trial.second;
			const extra = trial.correct || trial.second ? 1 : 0;
			expect(calls).toBe(5 + extra);
			expect(peerCalls).toBe(1);
			expect(result).toMatchObject({
				grade: saved ? "passed" : "pending",
				publications: saved ? 1 : 0,
				spent: (saved ? 9 : 8) + extra,
				held: 0,
				peerSpent: 1,
				notices: 0,
			});
			if (!saved) expect(result.artifact).toBe(initialPlan);
			else
				expect(JSON.parse(result.artifact).legs).toEqual(
					trial.correct
						? viaHub.legs
						: "legs" in trial.first
							? trial.first.legs
							: viaHub.legs,
				);
		},
		20000,
	);
}
