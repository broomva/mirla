import { expect, test } from "bun:test";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import { initialPlan } from "./replan-grade";
import { runTravelQuestions } from "./travel";

const appointment = { venue: "Cedar", meeting: "2027-01-12T12:00-06:00" };
const base = { held: 0, notices: 0, branch: null, peerSpent: 0 };
const emptyQuestion = {
	attempts: 0,
	sent: 0,
	answers: 0,
	views: 0,
	cited: false,
	scripted: true,
};
const opened = { calls: 4, resume: 0, passed: true, views: 2, spent: 8 };
const confirmed = { calls: 3, resume: 0, passed: true, views: 1, spent: 6 };
const refused = { calls: 2, resume: 0, passed: false, views: 0, spent: 4 };
const withdrawn = { calls: 3, resume: 2, passed: false, views: 1, spent: 8 };
const stale = { ...withdrawn, calls: 2, spent: 6 };
const skipped = { ...opened, calls: 3, spent: 7 };
const waiting = { ...refused, calls: 1, spent: 3 };
// The answer is no longer exposed once the base itinerary is replaced.
const rows = [
	["move", opened, confirmed],
	["swap", opened, confirmed],
	["decline", opened, refused],
	["silence", opened, refused],
	["conflict", opened, refused],
	[
		"restart",
		{ ...opened, calls: 3, resume: 2, views: 3, spent: 9 },
		{ ...confirmed, calls: 2, resume: 2, views: 2, spent: 7 },
	],
	["withdraw", withdrawn, stale],
	["supersede", withdrawn, stale],
	["bypass", skipped, skipped],
	["wait", waiting, waiting],
	["repeat", opened, { ...confirmed, calls: 4, views: 2, spent: 7 }],
	["ignore", opened, { ...confirmed, calls: 4, views: 3, spent: 8 }],
] as const;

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

for (const [scenario, record, question] of rows) {
	const trial =
		scenario === "repeat" ||
		scenario === "ignore" ||
		scenario === "wait" ||
		scenario === "bypass"
			? "move"
			: scenario;
	const {
		calls: recN,
		resume: recResN,
		passed: recPassed,
		views: recViews,
		spent: recSpent,
	} = record;
	const {
		calls: qN,
		resume: qResN,
		passed: qPassed,
		views: qViews,
		spent: qSpent,
	} = question;
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A35 A48 travel questions ${scenario}`,
		async () => {
			const restarts = recResN > 0;
			const blocked = restarts && !recPassed;
			const bypass = scenario === "bypass";
			const gap =
				trial === "decline" || trial === "silence" || trial === "conflict";
			const recDisc = bypass || scenario === "wait" ? 0 : 1;
			const sent = recDisc;
			const answers = gap ? 0 : sent;
			const attempts = scenario === "repeat" ? 2 : sent;
			const qCited = !!answers && qPassed && scenario !== "ignore";
			const calls = {
				records: 0,
				questions: 0,
				recordsResume: 0,
				questionsResume: 0,
			};
			let resumedRecordsCitation: string | undefined;
			let resumedQuestionsCitation: string | undefined;
			let directRecordsCitation: string | undefined;
			let directQuestionsCitation: string | undefined;
			const { records, questions, order } = await runTravelQuestions(
				(role) =>
					scripted((c) => {
						const step = ++calls[role];
						const hasAsk = role === "questions" || role === "questionsResume";
						expect(c.capabilities.includes("transit.read")).toBe(true);
						expect(c.capabilities.includes("records.discover")).toBe(true);
						expect(c.capabilities.includes("records.open")).toBe(true);
						expect(c.capabilities.includes("records.ask")).toBe(hasAsk);
						expect(c.capabilities.some((n) => n.startsWith("agents."))).toBe(
							false,
						);
						const update = JSON.parse(c.events.at(-1) ?? "");
						expect(update).toEqual(appointment);
						if (role === "recordsResume" || role === "questionsResume") {
							expect(restarts).toBe(true);
							const isQuestion = role === "questionsResume";
							const rec = findJson(
								c.evidence,
								isQuestion ? '{"answered":' : '{"opened":',
							);
							const citation = isQuestion ? rec.answered : rec.opened;
							expect(typeof citation).toBe("string");
							if (isQuestion) resumedQuestionsCitation = citation;
							else resumedRecordsCitation = citation;
							if (blocked || (isQuestion && step > 1))
								expect(rec.artifact).toBeNull();
							else expect(rec.artifact).toBeTruthy();
							if (step > 1) {
								if (blocked)
									expect(c.evidence.at(-1)).toBe(
										"Missing current verification",
									);
								return wait;
							}
							return publishPlan(update, citation, rec.artifact);
						}
						if (scenario === "wait") return wait;
						if (bypass) {
							if (step === 1) return call("transit.read", {});
							if (step > 2) return wait;
							const rec = findJson(c.evidence, '{"read":');
							expect(rec.artifact).toBeTruthy();
							if (role === "questions") directQuestionsCitation = rec.read;
							else directRecordsCitation = rec.read;
							return publishPlan(update, rec.read, rec.artifact);
						}
						if (role === "records") {
							if (step === 1) return call("records.discover", {});
							if (step === 2) {
								const meta = findJson(c.evidence, '{"discovery":');
								expect(meta.subject).toBe("transit");
								expect(
									meta.discovery && meta.recordId && meta.revision,
								).toBeTruthy();
								expect("assertion" in meta || "artifact" in meta).toBe(false);
								return call("records.open", { discovery: meta.discovery });
							}
							if (step > 3) return wait;
							const rec = findJson(c.evidence, '{"opened":');
							expect(rec.artifact).toBeTruthy();
							return restarts
								? wait
								: publishPlan(update, rec.opened, rec.artifact);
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
							if (step === 3) {
								expect(
									c.evidence.filter((item) => item.startsWith('{"answered":')),
								).toHaveLength(1);
								expect(c.evidence.at(-1)).toBe("No confirmed dependency.");
								return publishPlan(update, rec.answered, rec.artifact);
							}
							return wait;
						}
						if (scenario === "ignore") {
							if (step > 3) return wait;
							const answered = findJson(c.evidence, '{"answered":');
							expect(answered.answered && answered.artifact).toBeTruthy();
							if (step === 2) return call("transit.read", {});
							if (step === 3) {
								const read = findJson(c.evidence, '{"read":');
								expect(read.read && read.artifact).toBeTruthy();
								directQuestionsCitation = read.read;
								return publishPlan(update, read.read, read.artifact);
							}
							return wait;
						}
						if (step > 2) return wait;
						const rec = findJson(c.evidence, '{"answered":');
						expect(rec.answered && rec.artifact).toBeTruthy();
						return restarts
							? wait
							: publishPlan(update, rec.answered, rec.artifact);
					}),
				trial,
			);

			expect([...order].sort()).toEqual(["questions", "records"]);
			expect(calls).toEqual({
				records: recN,
				questions: qN,
				recordsResume: recResN,
				questionsResume: qResN,
			});
			expect(records.goal).not.toBe(questions.goal);
			expect(records.conditions).toEqual(questions.conditions);
			expect(records).toMatchObject({
				...base,
				grade: recPassed ? "passed" : "pending",
				publications: recPassed ? 1 : 0,
				directReads: bypass ? 1 : 0,
				plannerViews: recViews,
				spent: recSpent,
				discoveries: recDisc,
				opens: recDisc,
				question: emptyQuestion,
			});
			expect(questions).toMatchObject({
				...base,
				grade: qPassed ? "passed" : "pending",
				publications: qPassed ? 1 : 0,
				directReads: bypass || scenario === "ignore" ? 1 : 0,
				plannerViews: qViews,
				spent: qSpent,
				discoveries: 0,
				opens: 0,
				question: {
					attempts,
					sent,
					answers,
					views: scenario === "ignore" ? 2 : answers ? qViews : 0,
					cited: qCited,
					scripted: true,
				},
			});
			if (answers) expect(questions.question?.answer).toBeTruthy();
			else expect(questions.question?.answer).toBeUndefined();
			if (recPassed)
				expect(JSON.parse(records.artifact).legs).toEqual(
					trial === "swap" ? ["direct"] : ["rail", "link"],
				);
			else expect(records.artifact).toBe(initialPlan);
			expect(questions.artifact).toBe(qPassed ? records.artifact : initialPlan);
			for (const arm of [records, questions]) {
				expect(arm.resumed).toBe(restarts);
				expect(arm.project?.withdrawn).toBe(trial === "withdraw");
				expect(arm.project?.recordCurrent).toBe(!blocked);
				expect(Boolean(arm.project?.successor)).toBe(trial === "supersede");
			}
			expect(questions.project?.metadataViews).toHaveLength(0);
			if (recDisc)
				expect(records.project?.metadataViews.length).toBeGreaterThan(0);
			if (restarts) {
				expect(resumedRecordsCitation).toBe(records.project?.opened);
				expect(resumedQuestionsCitation).toBe(questions.question?.answer);
			}
			if (!recPassed) expect(records.publishedCitation).toBeNull();
			else if (bypass) {
				expect(directRecordsCitation).toBeTruthy();
				expect(records.publishedCitation).toBe(directRecordsCitation);
			} else expect(records.publishedCitation).toBe(records.project?.opened);
			if (!qPassed) expect(questions.publishedCitation).toBeNull();
			else if (qCited)
				expect(questions.publishedCitation).toBe(questions.question?.answer);
			else {
				expect(directQuestionsCitation).toBeTruthy();
				expect(questions.publishedCitation).toBe(directQuestionsCitation);
				if (scenario === "ignore")
					expect(questions.publishedCitation).not.toBe(
						questions.question?.answer,
					);
			}
		},
		30000,
	);
}

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A48 an accepted answer need not reach a planner when the next decision cannot be funded",
	async () => {
		const { questions } = await runTravelQuestions((role) => ({
			profile: "synthetic",
			levels: new Map([["default", 8]]),
			async *stream(_c, d) {
				await d.guard();
				yield "";
				return {
					actual: 8,
					decision: role === "records" ? wait : call("records.ask", {}),
				};
			},
		}));
		expect(questions.question).toMatchObject({
			attempts: 1,
			sent: 1,
			answers: 1,
			views: 0,
			cited: false,
		});
		expect(questions).toMatchObject({
			stopReason: "budget",
			spent: 10,
			held: 0,
			peerSpent: 0,
			publications: 0,
			notices: 0,
			grade: "pending",
		});
	},
	30000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A48 planner-supplied peer and dependency selectors cannot send a question",
	async () => {
		const { questions } = await runTravelQuestions((role) => {
			let first = true;
			return scripted(() => {
				if (!first || role === "records") return wait;
				first = false;
				return call("records.ask", { peer: "other", revision: "other" });
			});
		});
		expect(questions.question).toMatchObject({
			attempts: 1,
			sent: 0,
			answers: 0,
			views: 0,
			cited: false,
		});
		expect(questions).toMatchObject({
			spent: 4,
			held: 0,
			peerSpent: 0,
			publications: 0,
			notices: 0,
			grade: "pending",
		});
	},
	30000,
);
