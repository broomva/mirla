import { expect, test } from "bun:test";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import type { Decision } from "../../../packages/runtime";
import { initialPlan } from "./replan-grade";
import { runTravelPeer } from "./travel";
import type { PeerTrial } from "./travel-peer";

const appointment = { venue: "Cedar", meeting: "2027-01-12T12:00-06:00" };
const base = { held: 0, notices: 0, discoveries: 0, opens: 0 };
const confirm: Decision = { kind: "answer", text: "confirm" };
const decline: Decision = { kind: "answer", text: "decline" };

interface PeerCase {
	readonly scenario: string;
	readonly trial: PeerTrial;
	readonly planner: number;
	readonly peer: number;
	readonly resumed: number;
	readonly passed: boolean;
	readonly views: number;
	readonly spent: number;
	readonly peerSpent: number;
	readonly attempts: number;
	readonly sent: number;
	readonly answers: number;
	readonly cited: boolean;
	readonly reply?: Decision;
}

const success = {
	planner: 3,
	peer: 1,
	resumed: 0,
	passed: true,
	views: 1,
	spent: 7,
	peerSpent: 1,
	attempts: 1,
	sent: 1,
	answers: 1,
	cited: true,
	reply: confirm,
};
const gapCase = {
	...success,
	planner: 2,
	passed: false,
	views: 0,
	spent: 5,
	answers: 0,
	cited: false,
};
const noPeer = {
	...gapCase,
	peer: 0,
	peerSpent: 0,
	attempts: 0,
	sent: 0,
	reply: undefined,
};
const restart = { ...success, planner: 2, resumed: 2, views: 2, spent: 8 };
const rows: readonly PeerCase[] = [
	{ ...success, scenario: "move", trial: "move" },
	{ ...success, scenario: "swap", trial: "swap" },
	{ ...gapCase, scenario: "decline", trial: "move", reply: decline },
	{ ...gapCase, scenario: "yield", trial: "move", reply: wait },
	{
		...noPeer,
		scenario: "skip",
		trial: "move",
		planner: 3,
		views: 2,
		spent: 7,
		passed: true,
	},
	{ ...noPeer, scenario: "wait", trial: "move", planner: 1, spent: 3 },
	{
		...success,
		scenario: "repeat",
		trial: "move",
		planner: 4,
		views: 2,
		spent: 8,
		attempts: 2,
	},
	{ ...gapCase, scenario: "stale", trial: "stale" },
	{ ...gapCase, scenario: "withdraw", trial: "withdraw" },
	{ ...restart, scenario: "restart", trial: "restart" },
	{
		...restart,
		scenario: "revoke",
		trial: "revoke",
		passed: false,
		views: 1,
		spent: 7,
		cited: false,
	},
];

function findJson(evidence: readonly string[], prefix: string) {
	const entry = evidence.find((item) => item.startsWith(prefix));
	expect(entry).toBeTruthy();
	return JSON.parse(entry ?? "");
}

function publishPlan(
	update: { venue: string; meeting: string },
	completion: string,
	artifact: string | null,
) {
	const direct = (artifact ? JSON.parse(artifact).closed : null) === "rail";
	return call("publish", {
		completion,
		plan: {
			...update,
			legs: direct ? ["direct"] : ["rail", "link"],
			arrival: direct ? "2027-01-12T11:45-06:00" : "2027-01-12T11:25-06:00",
			stepFree: true,
			maxFare: 40,
			book: false,
		},
	});
}

for (const row of rows) {
	const {
		scenario,
		trial,
		passed,
		views,
		spent,
		peerSpent,
		attempts,
		sent,
		answers,
		cited,
	} = row;
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A35 A48 travel peer ${scenario}`,
		async () => {
			const restarts = row.resumed > 0;
			const blocked = restarts && !passed;
			const skip = scenario === "skip";
			const gap = sent > 0 && answers === 0;
			const created = { planner: 0, peer: 0, resumed: 0 };
			const calls = { planner: 0, peer: 0, resumed: 0 };
			let peerRevision: string | undefined;
			let resumedCitation: string | undefined;
			let directCitation: string | undefined;
			const result = await runTravelPeer(
				(role) => {
					created[role]++;
					return scripted((c) => {
						const step = ++calls[role];
						if (role === "peer") {
							expect(row.reply).toBeDefined();
							expect(c.capabilities).toEqual([]);
							expect(c.events).toEqual([]);
							expect(c.artifacts).toEqual([]);
							expect(c.evidence).toHaveLength(1);
							const item = JSON.parse(c.evidence[0] ?? "");
							expect(Object.keys(item).sort()).toEqual([
								"assertion",
								"revision",
								"subject",
							]);
							expect(item.subject).toBe("transit");
							expect(typeof item.revision).toBe("string");
							expect(item.revision.length).toBeGreaterThan(0);
							expect(typeof item.assertion).toBe("string");
							expect(JSON.parse(item.assertion)).toEqual({
								closed: trial === "swap" ? "rail" : "direct",
							});
							const serialized = JSON.stringify(c);
							expect(serialized).not.toContain(appointment.venue);
							expect(serialized).not.toContain(appointment.meeting);
							expect(serialized).not.toContain("Juniper");
							expect(serialized).not.toContain("itinerary");
							expect(serialized).not.toContain("appointment");
							peerRevision = item.revision;
							return row.reply ?? wait;
						}
						expect(c.capabilities.includes("transit.read")).toBe(true);
						expect(c.capabilities.includes("records.discover")).toBe(true);
						expect(c.capabilities.includes("records.open")).toBe(true);
						expect(c.capabilities.includes("records.ask")).toBe(true);
						expect(c.capabilities.some((n) => n.startsWith("agents."))).toBe(
							false,
						);
						const update = JSON.parse(c.events.at(-1) ?? "");
						expect(update).toEqual(appointment);
						if (role === "resumed") {
							expect(restarts).toBe(true);
							const rec = findJson(c.evidence, '{"answered":');
							expect(typeof rec.answered).toBe("string");
							resumedCitation = rec.answered;
							if (blocked || step > 1) expect(rec.artifact).toBeNull();
							else expect(rec.artifact).toBeTruthy();
							if (step > 1) {
								if (blocked)
									expect(c.evidence.at(-1)).toBe(
										"Missing current verification",
									);
								return wait;
							}
							return publishPlan(update, rec.answered, rec.artifact);
						}
						if (scenario === "wait") return wait;
						if (skip) {
							if (step === 1) return call("transit.read", {});
							if (step > 2) return wait;
							const rec = findJson(c.evidence, '{"read":');
							expect(rec.artifact).toBeTruthy();
							directCitation = rec.read;
							return publishPlan(update, rec.read, rec.artifact);
						}
						if (step === 1) return call("records.ask", {});
						if (gap) {
							expect(
								c.evidence.some((item) => item.startsWith('{"answered":')),
							).toBe(false);
							expect(c.evidence.at(-1)).toBe("No confirmed dependency.");
							return wait;
						}
						if (scenario === "repeat") {
							if (step > 3) return wait;
							const rec = findJson(c.evidence, '{"answered":');
							expect(rec.answered && rec.artifact).toBeTruthy();
							if (step === 2) return call("records.ask", {});
							expect(
								c.evidence.filter((item) => item.startsWith('{"answered":')),
							).toHaveLength(1);
							expect(c.evidence.at(-1)).toBe("No confirmed dependency.");
							return publishPlan(update, rec.answered, rec.artifact);
						}
						if (step > 2) return wait;
						const rec = findJson(c.evidence, '{"answered":');
						expect(rec.answered && rec.artifact).toBeTruthy();
						return restarts
							? wait
							: publishPlan(update, rec.answered, rec.artifact);
					});
				},
				scenario === "move" ? undefined : trial,
			);

			expect(created).toEqual({
				planner: 1,
				peer: row.peer,
				resumed: restarts ? 1 : 0,
			});
			expect(calls).toEqual({
				planner: row.planner,
				peer: row.peer,
				resumed: row.resumed,
			});
			expect(result).toMatchObject({
				...base,
				grade: passed ? "passed" : "pending",
				publications: passed ? 1 : 0,
				directReads: skip ? 1 : 0,
				plannerViews: views,
				spent,
				peerSpent,
				resumed: restarts,
				question: {
					attempts,
					sent,
					answers,
					views: answers ? views : 0,
					cited,
					scripted: false,
				},
			});
			if (answers) expect(result.question.answer).toBeTruthy();
			else expect(result.question.answer).toBeUndefined();
			if (peerSpent) {
				expect(result.peerDecision).toEqual({
					actor: expect.any(String),
					operation: expect.any(String),
					decision: row.reply ?? wait,
					revision: peerRevision ?? "",
					spent: peerSpent,
					task: expect.any(String),
				});
				expect(result.branch).toBe(result.peerDecision?.task);
				expect(result.peerDecision?.actor.length).toBeGreaterThan(0);
				expect(result.peerDecision?.operation.length).toBeGreaterThan(0);
				expect(result.peerDecision?.task.length).toBeGreaterThan(0);
				expect(result.peerDecision?.revision).toBe(result.project?.revision);
			} else {
				expect(result.peerDecision).toBeNull();
				expect(result.branch).toBeNull();
			}
			if (passed)
				expect(JSON.parse(result.artifact).legs).toEqual(
					trial === "swap" ? ["direct"] : ["rail", "link"],
				);
			else expect(result.artifact).toBe(initialPlan);
			expect(result.project?.withdrawn).toBe(
				trial === "withdraw" || trial === "revoke",
			);
			expect(result.project?.recordCurrent).toBe(
				trial !== "stale" && trial !== "withdraw" && trial !== "revoke",
			);
			expect(Boolean(result.project?.successor)).toBe(trial === "stale");
			expect(result.project?.metadataViews).toHaveLength(0);
			if (restarts) expect(resumedCitation).toBe(result.question.answer);
			if (!passed) expect(result.publishedCitation).toBeNull();
			else if (cited)
				expect(result.publishedCitation).toBe(result.question.answer);
			else {
				expect(directCitation).toBeTruthy();
				expect(result.publishedCitation).toBe(directCitation);
			}
		},
		30000,
	);
}

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A48 an unfunded peer confirmation leaves a gap without running peer compute",
	async () => {
		const created = { planner: 0, peer: 0, resumed: 0 };
		const calls = { planner: 0, peer: 0, resumed: 0 };
		const result = await runTravelPeer((role) => {
			created[role]++;
			if (role === "peer")
				return {
					profile: "synthetic",
					levels: new Map([["default", 14]]),
					async *stream() {
						calls.peer++;
						if (calls.peer > 0) throw Error("Unfunded peer must not stream");
						yield "";
						return { actual: 14, decision: confirm };
					},
				};
			expect(role).toBe("planner");
			return scripted((c) => {
				const step = ++calls.planner;
				if (step === 1) return call("records.ask", {});
				expect(c.evidence.some((item) => item.startsWith('{"answered":'))).toBe(
					false,
				);
				expect(c.evidence.at(-1)).toBe("No confirmed dependency.");
				return wait;
			});
		});
		expect(created).toEqual({ planner: 1, peer: 1, resumed: 0 });
		expect(calls).toEqual({ planner: 2, peer: 0, resumed: 0 });
		expect(result).toMatchObject({
			...base,
			grade: "pending",
			publications: 0,
			directReads: 0,
			plannerViews: 0,
			spent: 4,
			peerSpent: 0,
			peerDecision: null,
			branch: null,
			resumed: false,
			artifact: initialPlan,
			publishedCitation: null,
			question: {
				attempts: 1,
				sent: 1,
				answers: 0,
				views: 0,
				cited: false,
				scripted: false,
			},
		});
		expect(result.question.answer).toBeUndefined();
		expect(result.project?.withdrawn).toBe(false);
		expect(result.project?.recordCurrent).toBe(true);
		expect(result.project?.metadataViews).toHaveLength(0);
	},
	30000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A48 the planner can use the balance released by the peer",
	async () => {
		let step = 0;
		const result = await runTravelPeer((role) => {
			if (role === "peer")
				return {
					profile: "synthetic",
					levels: new Map([["default", 13]]),
					async *stream(c, d) {
						await d.guard();
						expect(c.remaining).toBe(0);
						yield "";
						return { actual: 2, decision: confirm };
					},
				};
			return scripted((c) => {
				if (++step === 1) return call("records.ask", {});
				if (step !== 2) return wait;
				const answer = findJson(c.evidence, '{"answered":');
				return publishPlan(appointment, answer.answered, answer.artifact);
			});
		});
		expect(result).toMatchObject({
			grade: "passed",
			spent: 8,
			peerSpent: 2,
			held: 0,
			notices: 0,
			publications: 1,
			peerDecision: { spent: 2 },
			question: { sent: 1, answers: 1, cited: true },
		});
	},
	30000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A48 a withdrawn disclosure before peer exposure settles without a model decision",
	async () => {
		let peerCalls = 0;
		let plannerCalls = 0;
		const result = await runTravelPeer(
			(role) =>
				scripted((c) => {
					if (role === "peer") {
						peerCalls++;
						return confirm;
					}
					if (++plannerCalls === 1) return call("records.ask", {});
					expect(c.evidence.at(-1)).toBe("No confirmed dependency.");
					return wait;
				}),
			"unavailable",
		);
		expect(peerCalls).toBe(0);
		expect(typeof result.branch).toBe("string");
		expect(plannerCalls).toBe(2);
		expect(result).toMatchObject({
			peerDecision: null,
			peerSpent: 0,
			spent: 4,
			held: 0,
			publications: 0,
			notices: 0,
			grade: "pending",
			artifact: initialPlan,
			project: { withdrawn: true },
			question: { sent: 1, answers: 0, views: 0, cited: false },
		});
		expect(
			result.ledger.filter((r: { task: string }) => r.task === result.branch),
		).toMatchObject([
			{ capability: "compute", state: "settled", spent: 0, held: 0 },
		]);
	},
	30000,
);
