import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { digest } from "../../../packages/sandbox";
import { withPickup } from "./discovery-fixture";
import {
	applyReview,
	matchesReviewSnapshot,
	signReview,
	validReview,
} from "./review-event";
import {
	type ReviewTrial,
	runReviewReconsideration,
} from "./review-reconsider";

const scenarios: Record<
	ReviewTrial,
	readonly [number, string, number, number]
> = {
	// Calls, last supervisor result, private requests, local destination receipts.
	later: [2, "notified", 1, 1],
	equal: [2, "notified", 1, 1],
	earlier: [2, "noted", 0, 0],
	removed: [1, "noted", 0, 0],
	forged: [1, "noted", 0, 0],
	restart: [2, "notified", 1, 1],
	lateCancel: [2, "withheld", 0, 0],
	lateRevoke: [2, "denied", 0, 0],
	expired: [2, "withheld", 0, 0],
	revoked: [1, "denied", 0, 0],
	cancel: [1, "withheld", 0, 0],
	budget: [1, "budget", 0, 0],
	attention: [2, "limited", 1, 0],
	missing: [1, "noted", 0, 0],
	failure: [2, "pending", 1, 0],
};
for (const trial of Object.keys(scenarios) as ReviewTrial[])
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`signed review change: ${trial}`,
		async () => {
			const [calls, gate, requests, notices] = scenarios[trial];
			const r = await runReviewReconsideration(trial);
			expect(r).toMatchObject({
				calls,
				gate,
				requests,
				assigned: 0,
				notify: !["revoked", "lateRevoke"].includes(trial),
				cancellations: Number(["cancel", "lateCancel"].includes(trial)),
				spent: calls,
				held: 0,
				joined: true,
				verified: trial !== "forged" && trial !== "missing",
				evidence: ["forged", "missing", "failure"].includes(trial)
					? "pending"
					: "complete",
				versions: calls === 2 ? [1, 2] : [1],
				budgetBlocked: trial === "budget",
				noticeVersion: notices ? 3 : null,
				projected: calls === 2 || trial === "budget",
				active: trial !== "expired",
				restarts: trial === "restart" ? 1 : 0,
				replay: ["failure", "revoked", "lateRevoke"].includes(trial)
					? "ignored"
					: "accepted",
			});
			expect(r.notices).toHaveLength(notices);
			expect(new Set(r.rows.map((row) => row.operation)).size).toBe(calls);
			expect(new Set(r.rows.map((row) => row.revision)).size).toBe(calls);
			expect(new Set(r.pids).size).toBe(trial === "restart" ? 2 : 1);
			expect(r.review).toBe(
				trial === "removed"
					? null
					: trial === "equal"
						? 60
						: ["earlier", "forged"].includes(trial)
							? 30
							: 90,
			);
			if (trial === "earlier") {
				expect(r.initial).toBe("withheld");
				expect(r.proposals).toEqual(["ask", "note"]);
				expect(r.rows[1]?.note).toBe("Hold expires in 60 min");
			} else if (calls === 2) {
				expect(r.proposals).toEqual(["note", "ask"]);
				expect(r.rows[0]?.note).toBe("Hold expires in 60 min");
			}
		},
		30000,
	);

test("a review update binds its authority, original facts, value and version", () => {
	const source = {
		personId: "owner",
		workspaceId: "space",
		goalId: "library",
		sourceId: "branch",
		grantRevision: "1",
		executionId: "synthetic",
	};
	const key = randomBytes(32).toString("hex");
	const update = {
		base: digest(JSON.stringify({ minutesLeft: 60 })),
		minutes: 90,
		version: 2,
	};
	const event = { ...update, signature: signReview(source, key, update) };
	expect(validReview(source, key, event)).toBe(true);
	for (const bad of ["", "zz".repeat(32), `${key}00`])
		expect(validReview(source, bad, event)).toBe(false);
	for (const body of [
		"{",
		"null",
		"[]",
		"false",
		JSON.stringify({ minutesLeft: 60 }),
	])
		expect(matchesReviewSnapshot(body, event)).toBe(false);
	expect(
		matchesReviewSnapshot(
			JSON.stringify({ minutesLeft: 60, reviewSignature: "" }),
			{ ...event, signature: "" },
		),
	).toBe(false);
	for (const minutesLeft of [60, 61])
		expect(
			matchesReviewSnapshot(
				JSON.stringify({ minutesLeft, reviewSignature: event.signature }),
				event,
			),
		).toBe(minutesLeft === 60);
	for (const field of [
		"personId",
		"workspaceId",
		"goalId",
		"sourceId",
		"grantRevision",
	])
		expect(validReview({ ...source, [field]: "other" }, key, event)).toBe(
			false,
		);
	for (const patch of [
		{ version: 3 },
		{ minutes: null },
		{ base: "different" },
	])
		expect(validReview(source, key, { ...event, ...patch })).toBe(false);
});

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"expiry prevents even a signed next review from changing the original row",
	async () => {
		await withPickup(true, true, 2, async (db, source, reopen) => {
			const body = JSON.stringify({ minutesLeft: 60 });
			const key = randomBytes(32).toString("hex");
			const change = { base: digest(body), minutes: 90, version: 2 };
			const update = { ...change, signature: signReview(source, key, change) };
			await db`create table outreach_review(person text primary key,minutes int,version int,base text,signature text,expires timestamptz)`;
			await db`insert into outreach_review values(${source.personId},30,1,${change.base},null,clock_timestamp())`;
			expect(await applyReview(db, source, key, update, body)).toBe(false);
			const audit = await reopen();
			const [saved] =
				await audit`select version,minutes,signature from outreach_review`;
			expect(saved).toEqual({ version: 1, minutes: 30, signature: null });
		});
	},
	30000,
);
