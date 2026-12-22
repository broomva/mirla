import { expect, test } from "bun:test";
import {
	runSuccessiveReviews,
	type SuccessiveTrial,
} from "./review-reconsider";

const outcomes: Record<SuccessiveTrial, readonly [string, number, number]> = {
	urgent: ["notified", 1, 1],
	early: ["noted", 0, 0],
	restart: ["notified", 1, 1],
	lateRevoke: ["denied", 0, 0],
	lateCancel: ["withheld", 0, 0],
	attention: ["limited", 1, 0],
	budget: ["budget", 0, 0],
	failure: ["pending", 1, 0],
};
for (const trial of Object.keys(outcomes) as SuccessiveTrial[])
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`two signed review changes: ${trial}`,
		async () => {
			const [gate, requests, notices] = outcomes[trial];
			const r = await runSuccessiveReviews(trial);
			const early = trial === "early";
			const calls = trial === "budget" ? 2 : 3;
			expect(r).toMatchObject({
				calls,
				assigned: 0,
				requests,
				notify: trial !== "lateRevoke",
				cancellations: Number(trial === "lateCancel"),
				spent: calls,
				held: 0,
				verified: true,
				joined: true,
				active: true,
				reviewVersion: 3,
				projected: true,
				review: early ? 30 : 90,
				evidence: trial === "failure" ? "pending" : "complete",
				gate,
				gates: early
					? ["noted", "withheld", gate]
					: ["withheld", "noted", gate],
				replay: ["failure", "lateRevoke"].includes(trial)
					? "ignored"
					: "accepted",
				budgetBlocked: trial === "budget",
				noticeVersion: notices ? 4 : null,
				restarts: Number(trial === "restart"),
			});
			expect(r.notices).toHaveLength(notices);
			expect(r.versions).toEqual([1, 2, 3].slice(0, calls));
			expect(r.rows.map((row) => row.seen)).toEqual(
				(early ? [30, 90, 30] : [90, 30, 90]).slice(0, calls),
			);
			expect(r.proposals).toEqual(
				(early ? ["note", "ask", "note"] : ["ask", "note", "ask"]).slice(
					0,
					calls,
				),
			);
			expect(new Set(r.rows.map((row) => row.operation)).size).toBe(calls);
			expect(new Set(r.rows.map((row) => row.revision)).size).toBe(calls);
			expect(new Set(r.rows.map((row) => row.pid)).size).toBe(
				trial === "restart" ? 2 : 1,
			);
			for (const row of r.rows)
				if (row.proposal === "note")
					expect(row.note).toBe("Hold expires in 60 min");
		},
		30000,
	);
