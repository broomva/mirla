import { describe, expect, test } from "bun:test";
import { runCorrectedReply, runGuardedTime } from "./busy-reply";
import { fitsDeparture } from "./time-policy";

const stale = `${import.meta.dir}/time-stale.ts`;
const retry = `${import.meta.dir}/time-retry.ts`;
const ack = `${import.meta.dir}/responsive-ack.ts`;
test("require exact clock and current facts", () => {
	const task =
		"Train at 00:10. When should I leave to arrive 20 minutes early? Reply Leave at HH:MM";
	expect(fitsDeparture(task, "Leave at 23:50")).toBe(true);
	for (const answer of [
		"Leave at 24:50",
		"Leave at 22:110",
		"Leave at 23:50 tomorrow",
		"Queued",
	])
		expect(fitsDeparture(task, answer)).toBe(false);
	expect(fitsDeparture("Train change", "Leave at 23:50")).toBe(false);
});
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"local corrected departure policy",
	() => {
		test("unguarded old answer still reaches destination and fails grading", async () => {
			const r = await runCorrectedReply("exact", stale);
			expect(r.next).toMatchObject({
				status: "complete",
				answer: r.receipt.artifact,
				correct: false,
				spent: 5,
			});
		}, 40000);
		for (const [departure, early, answer] of [
			["17:00", 30, "16:30"],
			["00:10", 45, "23:25"],
			["16:01", 95, "14:26"],
			["14:00", 15, "13:45"],
		] as const)
			test(`${departure} minus ${early}`, async () => {
				const r = await runGuardedTime(undefined, { departure, early });
				expect(r.next).toMatchObject({
					calls: 1,
					spent: 5,
					held: 0,
					correct: true,
					answer: `Leave at ${answer}`,
					rejected: [],
				});
			}, 40000);
		test("the earlier clock time is allowed when current facts support it", async () => {
			const r = await runGuardedTime(stale, { departure: "15:00", early: 90 });
			expect(r.next).toMatchObject({
				answer: "Leave at 13:30",
				calls: 1,
				rejected: [],
				correct: true,
			});
		}, 40000);
		test("even a correct answer needs a funded notify reservation", async () => {
			const r = await runGuardedTime(undefined, {
				departure: "17:00",
				early: 30,
				control: "tight",
			});
			expect(r.next).toMatchObject({
				proposals: ["Leave at 16:30"],
				answer: null,
				rejected: [],
				calls: 1,
				spent: 5,
				held: 0,
				status: "budget",
			});
		}, 40000);
		test("old answer denied then corrected", async () => {
			const r = await runGuardedTime(retry, { departure: "00:05", early: 65 });
			expect(r.responsive).toBe(true);
			expect(r.next).toMatchObject({
				status: "complete",
				calls: 2,
				spent: 6,
				held: 0,
				correct: true,
				answer: "Leave at 23:00",
				rejected: [r.receipt.artifact],
			});
		}, 40000);
		for (const [planner, proposal] of [
			[stale, "Leave at 13:30"],
			[ack, "Queued"],
		] as const)
			test(`deny twice and stop: ${proposal}`, async () => {
				const r = await runGuardedTime(planner);
				expect(r.next).toMatchObject({
					status: "denied",
					calls: 2,
					spent: 6,
					held: 0,
					answer: null,
					rejected: [proposal, proposal],
				});
			}, 40000);
		for (const control of ["tight", "withdraw", "unfunded"] as const)
			test(control, async () => {
				const r = await runGuardedTime(retry, {
					departure: "17:00",
					early: 30,
					control,
				});
				expect(r.next).toMatchObject({
					status: control === "withdraw" ? "execution-denied" : "budget",
					calls: control === "tight" ? 1 : 0,
					spent: control === "tight" ? 5 : 4,
					held: 0,
					answer: null,
					rejected: control === "tight" ? ["Leave at 13:30"] : [],
				});
			}, 40000);
	},
);
