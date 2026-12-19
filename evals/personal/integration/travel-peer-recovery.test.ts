import { expect, test } from "bun:test";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import type { Decision } from "../../../packages/runtime";
import { initialPlan } from "./replan-grade";
import { runTravelPeerRecovery } from "./travel";
import { fresh } from "./travel-peer-exit-model";
import type { RecoveryTrial } from "./travel-peer-recovery";

type InterruptionResult = "answer" | "pending" | "gap";

interface RecoveryCase {
	readonly scenario: string;
	readonly trial: RecoveryTrial;
	readonly resumed: number;
	readonly passed: boolean;
	readonly views: number;
	readonly spent: number;
	readonly attempts: number;
	readonly answers: number;
	readonly cited: boolean;
	readonly interruption: InterruptionResult;
	readonly reply: Decision;
}

interface LedgerEntry {
	readonly operation_id: string;
	readonly task: string;
	readonly capability: string;
	readonly state: string;
	readonly invalid: boolean;
	readonly spent: number;
	readonly held: number;
	readonly evidence: string;
}

const appointment = { venue: "Cedar", meeting: "2027-01-12T12:00-06:00" };
const base = { held: 0, notices: 0, discoveries: 0, opens: 0 };
const confirm: Decision = { kind: "answer", text: "confirm" };
const decline: Decision = { kind: "answer", text: "decline" };

const recovered = {
	resumed: 2,
	passed: true,
	views: 1,
	spent: 7,
	attempts: 1,
	answers: 1,
	cited: true,
	interruption: "answer" as const,
	reply: confirm,
};
const blocked = {
	resumed: 1,
	passed: false,
	views: 0,
	spent: 5,
	attempts: 1,
	answers: 0,
	cited: false,
	interruption: "gap" as const,
	reply: confirm,
};
const rows: readonly RecoveryCase[] = [
	{ ...recovered, scenario: "recover", trial: "recover" },
	{
		...blocked,
		scenario: "missing",
		trial: "missing",
		interruption: "pending",
	},
	{ ...blocked, scenario: "withdraw", trial: "withdraw" },
	{ ...blocked, scenario: "permission", trial: "permission" },
	{ ...blocked, scenario: "expired", trial: "expired" },
	{ ...blocked, scenario: "decline", trial: "recover", reply: decline },
	{
		...recovered,
		scenario: "retry",
		trial: "recover",
		resumed: 3,
		views: 2,
		spent: 8,
		attempts: 2,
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
		resumed,
		passed,
		views,
		spent,
		attempts,
		answers,
		cited,
		interruption,
		reply,
	} = row;
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A31 A48 travel peer recovery ${scenario}`,
		async () => {
			const created = { planner: 0, peer: 0, resumed: 0 };
			const calls = { planner: 0, peer: 0, resumed: 0 };
			let peerRevision: string | undefined;
			let resumedCitation: string | undefined;
			const result = await runTravelPeerRecovery(
				(role) => {
					created[role]++;
					return scripted((c) => {
						const step = ++calls[role];
						if (role === "peer") {
							expect(step).toBe(1);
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
							expect(JSON.parse(item.assertion)).toEqual({ closed: "direct" });
							const serialized = JSON.stringify(c);
							expect(serialized).not.toContain(appointment.venue);
							expect(serialized).not.toContain(appointment.meeting);
							expect(serialized).not.toContain("Juniper");
							expect(serialized).not.toContain("itinerary");
							expect(serialized).not.toContain("appointment");
							peerRevision = item.revision;
							return reply;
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
						if (role === "planner") {
							expect(step).toBe(1);
							return call("records.ask", {});
						}
						if (!passed) {
							expect(step).toBe(1);
							expect(
								c.evidence.some((item) => item.startsWith('{"answered":')),
							).toBe(false);
							expect(c.evidence.at(-1)).toBe("No confirmed dependency.");
							return wait;
						}
						expect(step).toBeLessThanOrEqual(resumed);
						const rec = findJson(c.evidence, '{"answered":');
						expect(typeof rec.answered).toBe("string");
						if (scenario === "retry") {
							if (step === 1) {
								expect(rec.artifact).toBeTruthy();
								expect(JSON.parse(rec.artifact)).toEqual({ closed: "direct" });
								resumedCitation = rec.answered;
								return call("records.ask", {});
							}
							expect(rec.answered).toBe(resumedCitation);
							if (step === 2) {
								expect(
									c.evidence.filter((item) => item.startsWith('{"answered":')),
								).toHaveLength(1);
								expect(c.evidence.at(-1)).toBe("No confirmed dependency.");
								expect(rec.artifact).toBeTruthy();
								return publishPlan(update, rec.answered, rec.artifact);
							}
							expect(rec.artifact).toBeNull();
							return wait;
						}
						if (step === 1) {
							expect(rec.artifact).toBeTruthy();
							expect(JSON.parse(rec.artifact)).toEqual({ closed: "direct" });
							resumedCitation = rec.answered;
							return publishPlan(update, rec.answered, rec.artifact);
						}
						expect(rec.answered).toBe(resumedCitation);
						expect(rec.artifact).toBeNull();
						return wait;
					});
				},
				scenario === "recover" ? undefined : trial,
			);

			expect(created).toEqual({ planner: 1, peer: 1, resumed: 1 });
			expect(calls).toEqual({ planner: 1, peer: 1, resumed });
			expect(result).toMatchObject({
				...base,
				grade: passed ? "passed" : "pending",
				publications: passed ? 1 : 0,
				directReads: 0,
				plannerViews: views,
				spent,
				peerSpent: 1,
				resumed: true,
				question: {
					attempts,
					sent: 1,
					answers,
					views: answers ? views : 0,
					cited,
					scripted: false,
				},
				interruption: {
					spent: 1,
					result: interruption,
				},
			});
			expect(result.interruption.question.length).toBeGreaterThan(0);
			expect(result.interruption.request.length).toBeGreaterThan(0);
			expect(result.interruption.operation.length).toBeGreaterThan(0);
			expect(result.interruption.task.length).toBeGreaterThan(0);
			expect(result.branch).toBe(result.interruption.task);
			if (trial === "missing") {
				expect(result.peerDecision).toBeNull();
			} else {
				expect(result.peerDecision).toEqual({
					actor: expect.any(String),
					operation: result.interruption.operation,
					decision: reply,
					revision: peerRevision ?? "",
					spent: 1,
					task: result.interruption.task,
				});
				expect(result.peerDecision?.actor.length).toBeGreaterThan(0);
				expect(result.peerDecision?.revision).toBe(result.project?.revision);
			}
			if (answers) {
				expect(result.question.answer).toBe(result.interruption.request);
				expect(resumedCitation).toBe(result.interruption.request);
				expect(result.publishedCitation).toBe(result.interruption.request);
				expect(JSON.parse(result.artifact).legs).toEqual(["rail", "link"]);
			} else {
				expect(result.question.answer).toBeUndefined();
				expect(resumedCitation).toBeUndefined();
				expect(result.publishedCitation).toBeNull();
				expect(result.artifact).toBe(initialPlan);
			}
			expect(result.project?.metadataViews).toHaveLength(0);
			if (trial === "withdraw") {
				expect(result.project?.withdrawn).toBe(true);
				expect(result.project?.recordCurrent).toBe(false);
			} else if (trial === "recover" || trial === "missing") {
				expect(result.project?.withdrawn).toBe(false);
				expect(result.project?.recordCurrent).toBe(true);
			}

			const ledger: readonly LedgerEntry[] = result.ledger;
			const asks = ledger.filter((entry) => entry.capability === "records.ask");
			expect(asks).toHaveLength(attempts);
			for (const entry of asks) {
				expect(entry).toMatchObject({
					task: result.task,
					capability: "records.ask",
					state: "settled",
					invalid: false,
					spent: 0,
					held: 0,
				});
			}
			expect(
				asks.some(
					(entry) => entry.operation_id === result.interruption.request,
				),
			).toBe(true);

			const childEffects = ledger.filter(
				(entry) => entry.task === result.interruption.task,
			);
			expect(childEffects).toHaveLength(1);
			expect(childEffects[0]).toMatchObject({
				operation_id: result.interruption.operation,
				task: result.interruption.task,
				capability: "compute",
				state: "settled",
				invalid: false,
				spent: 1,
				held: 0,
			});
			expect(JSON.parse(childEffects[0].evidence).decision).toEqual(reply);

			const publishes = ledger.filter(
				(entry) => entry.capability === "publish",
			);
			expect(publishes).toHaveLength(passed ? 1 : 0);
			for (const entry of publishes) {
				expect(entry).toMatchObject({
					task: result.task,
					capability: "publish",
					state: "settled",
					invalid: false,
					spent: 1,
					held: 0,
				});
			}

			const plannerComputes = ledger.filter(
				(entry) => entry.task === result.task && entry.capability === "compute",
			);
			expect(plannerComputes).toHaveLength(3 + resumed);
			expect(ledger.reduce((total, entry) => total + entry.spent, 0)).toBe(
				spent,
			);
			expect(
				ledger.every(
					(entry) =>
						entry.held === 0 && entry.state === "settled" && !entry.invalid,
				),
			).toBe(true);
		},
		30000,
	);
}

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A31 mixed peer receipt stays pending after takeover",
	async () => {
		const mixed = {
			kind: "answer",
			text: "confirm",
			question: "Unavailable",
		} as const;
		const r = await runTravelPeerRecovery((role) =>
			role === "peer" ? scripted(() => mixed) : fresh(role),
		);
		expect(r.interruption.result).toBe("pending");
		expect(r.question).toMatchObject({
			attempts: 1,
			sent: 1,
			answers: 0,
			views: 0,
			cited: false,
		});
		expect(r).toMatchObject({
			spent: 5,
			peerSpent: 1,
			held: 0,
			publications: 0,
			artifact: initialPlan,
			notices: 0,
		});
	},
	30000,
);
