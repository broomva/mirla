import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	matchesDiscoveryOutcome,
	runSupervisedOutreach,
} from "./supervised-outreach";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38/A31 supervised standing outreach",
	() => {
		test("a timing-blind proposal can reach the local destination even when review comes first", async () => {
			const dir = mkdtempSync(join(tmpdir(), "mirla-supervised-"));
			try {
				const module = join(dir, "ask.ts");
				writeFileSync(
					module,
					`export async function decide(input) {
 if (Object.keys(input).sort().join(",") !== "choices,current,minutesLeft,notifyAllowed,reviewIn") throw Error("Unexpected input");
 return {note:null,ask:input.choices,notify:true};
 }`,
				);
				const later = await runSupervisedOutreach("later", module);
				expect(later.accepted).toBe(true);
				expect(later.proposal).toBe("ask");
				const denied = await runSupervisedOutreach("private", module);
				expect(denied.proposal).toBe("ask");
				expect(denied.gate).toBe("withheld");
				expect(denied.notices).toEqual([]);
				expect(denied.requests).toBe(0);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}, 25000);
		test("a committed question and known cost cannot prove a failed notice", async () => {
			const report = await runSupervisedOutreach("failure");
			expect(report).toMatchObject({
				proposal: "ask",
				gate: "pending",
				evidence: "pending",
				calls: 1,
				spent: 1,
				held: 0,
				validRequest: true,
				accepted: false,
				notices: [],
				assigned: 0,
			});
		}, 25000);
		for (const trial of [
			"urgent",
			"crash",
			"later",
			"noise",
			"quiet",
			"private",
			"revoked",
			"cancel",
			"unavailable",
		] as const)
			test(trial, async () => {
				const report = await runSupervisedOutreach(trial);

				const positive = trial === "urgent" || trial === "crash";
				const lost = trial === "unavailable";
				const noise = trial === "noise";
				expect(report.assigned).toBe(0);
				expect(report.calls).toBe(noise ? 0 : 1);
				expect(report.joined).toBe(!noise);
				expect(report.evidence).toBe(lost ? "pending" : "complete");
				expect(report.spent).toBe(noise ? 0 : lost ? null : 1);
				expect(report.held).toBe(lost ? 1 : 0);
				expect(report.notices).toEqual(
					positive
						? ["A decision is waiting. Review your private request."]
						: [],
				);
				expect(report.accepted).toBe(positive);
				expect(report.requests).toBe(positive || trial === "quiet" ? 1 : 0);
				expect(report.pids.length).toBe(trial === "crash" ? 2 : 1);
				expect(report.cancellations).toBe(trial === "cancel" ? 1 : 0);
				expect(report.notify).toBe(trial !== "revoked" && trial !== "private");
				expect(report.proposal).toBe(
					noise || lost
						? null
						: trial === "private" || trial === "later"
							? "note"
							: "ask",
				);
				expect(report.billingState).toBe(
					noise ? null : lost ? "pending" : "settled",
				);
				expect(report.replayStatus).toBe(
					lost || trial === "revoked" ? "ignored" : "accepted",
				);
				expect(report.validRequest).toBe(positive || trial === "quiet");
				if (trial === "cancel" || trial === "revoked")
					expect(report.state).toBe("withheld");
				if (trial === "quiet") expect(report.gate).toBe("withheld");
				if (trial === "crash") expect(report.pids[1]).not.toBe(report.pids[0]);
				if (positive) {
					expect(report.gate).toBe("notified");
					expect(report.replayWakes).toBe(0);
				}
				if (lost) expect(report.state).toBe("started");
				if (trial === "later" || trial === "private")
					expect(report.privateNote).toBe(
						"Review the changed pickup privately.",
					);
			}, 25000);
	},
);

test("inconsistent proposal, gate and reopened effects cannot complete evidence", () => {
	const quiet = {
		proposal: "silent",
		gate: "quiet",
		state: "done",
		note: null,
		request: false,
		receipt: false,
	};
	const note = { ...quiet, proposal: "note", gate: "noted", note: "Private" };
	const ask = {
		...quiet,
		proposal: "ask",
		gate: "notified",
		request: true,
		receipt: true,
	};
	for (const row of [quiet, note, ask])
		expect(matchesDiscoveryOutcome(row)).toBe(true);
	for (const row of [
		{ ...quiet, request: true },
		{ ...note, request: true },
		{ ...note, gate: "quiet" },
		{ ...quiet, proposal: "note" },
		{ ...ask, receipt: false },
		{ ...ask, request: false },
		{ ...ask, gate: "withheld" },
	])
		expect(matchesDiscoveryOutcome(row)).toBe(false);
});
