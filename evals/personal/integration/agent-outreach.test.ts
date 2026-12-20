import { describe, expect, test } from "bun:test";
import { runAgentOutreach } from "./agent-outreach";

const ask = async ({ choices }: { choices: string[] }) => ({
	note: null,
	ask: choices,
	notify: true as const,
});
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 signed discovery and optional local outreach",
	() => {
		for (const trial of ["useful", "concurrent"] as const)
			test(trial, async () => {
				const result = await runAgentOutreach(ask, trial);
				expect(result.wakes).toBe(1);
				expect(result.proposals).toEqual([
					{ note: null, ask: ["East", "West"], notify: true },
				]);
				expect(result.statuses.filter((s) => s === "notified")).toHaveLength(1);
				expect(result.receipts).toHaveLength(1);
				expect(result.replay).toBe("idle");
			});
		for (const [trial, status, privateRequest, replay] of [
			["revoked", "withheld", false, "denied"],
			["changed", "withheld", false, "denied"],
			["stale", "withheld", false, "idle"],
			["unchanged", "withheld", false, "idle"],
			["default", "withheld", false, "idle"],
			["newer", "withheld", false, "idle"],
			["private", "withheld", false, "idle"],
			["route", "denied", true, "idle"],
			["link", "denied", true, "idle"],
			["incomplete", "attention_pending", true, "idle"],
			["declined", "limited", true, "idle"],
			["quiet", "withheld", true, "idle"],
			["failure", "pending", true, "idle"],
		] as const)
			test(trial, async () => {
				const result = await runAgentOutreach(ask, trial);
				expect(result.wakes).toBe(1);
				expect(result.proposals[0].notify).toBe(true);
				expect(result.statuses).toEqual([status]);
				expect(!!result.work[0].question).toBe(privateRequest);
				expect(result.receipts).toEqual([]);
				expect(result.replay).toBe(replay);
			});
		for (const trial of ["limited", "backoff"] as const)
			test(trial, async () => {
				const r = await runAgentOutreach(ask, trial);
				expect(r.statuses).toEqual([
					"notified",
					trial === "limited" ? "limited" : "withheld",
				]);
				expect(r.work.map((w) => w.choices)).toEqual([
					["East", "West"],
					["West", "South"],
				]);
				expect(r.receipts.map((row) => row.version)).toEqual([2]);
				expect(r.replay).toBe("idle");
			});
		for (const trial of ["noise", "invalid", "unfunded"] as const)
			test(trial, async () => {
				const r = await runAgentOutreach(ask, trial);
				expect(r.proposals).toEqual([]);
				expect(r.receipts).toEqual([]);
				expect(r.wakes).toBe(Number(trial === "unfunded"));
				expect(r.replay).toBe(trial === "unfunded" ? "budget" : "idle");
			});
		for (const trial of ["default", "useful"] as const)
			test(`${trial} private question`, async () => {
				const r = await runAgentOutreach(
					async ({ choices }) => ({ note: null, ask: choices }),
					trial,
				);
				expect(r.statuses).toEqual(["requested"]);
				expect(r.work[0].choices).toEqual(["East", "West"]);
				expect(r.receipts).toEqual([]);
			});
		test("private work without notify", async () => {
			const r = await runAgentOutreach(
				async ({ notifyAllowed }) => ({
					note: notifyAllowed ? null : "Review the change",
				}),
				"private",
			);
			expect(r.work[0].note).toBe("Review the change");
			expect(r.receipts).toEqual([]);
		});
		test("decide to stay quiet", async () => {
			const r = await runAgentOutreach(async () => ({ note: null }));
			expect(r.statuses).toEqual(["quiet"]);
			expect(r.receipts).toEqual([]);
		});
	},
);
