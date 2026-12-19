import { expect, test } from "bun:test";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import { initialPlan } from "./replan-grade";
import { runTravelRecords } from "./travel";

const appointment = { venue: "Cedar", meeting: "2027-01-12T12:00-06:00" };
const base = { held: 0, notices: 0, branch: null };
// [scenario, variant, soloCalls, recCalls, resCalls, passed, views, spent, disc, open]
const rows = [
	["move", "move", 3, 4, 0, true, 2, 8, 1, 1],
	["swap", "swap", 3, 4, 0, true, 2, 8, 1, 1],
	["restart", "restart", 3, 3, 2, true, 3, 9, 1, 1],
	["withdraw", "withdraw", 3, 3, 2, false, 1, 8, 1, 1],
	["supersede", "supersede", 3, 3, 2, false, 1, 8, 1, 1],
	["metadata", "move", 1, 3, 0, false, 0, 5, 1, 0],
	["bypass", "move", 3, 3, 0, true, 2, 7, 0, 0],
	["wait", "move", 1, 1, 0, false, 0, 3, 0, 0],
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

for (const row of rows) {
	const [scenario, variant, soloN, recN, resN] = row;
	const [, , , , , passed, views, spent, disc, open] = row;
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A35 A48 travel records ${scenario}`,
		async () => {
			const soloActive = soloN === 3;
			const restarts = resN > 0;
			const blocked = restarts && !passed;
			const bypass = scenario === "bypass";
			const calls = { solo: 0, records: 0, resumed: 0 };
			let resumedCitation: string | undefined;
			const { solo, records, order } = await runTravelRecords(
				(role) =>
					scripted((c) => {
						const step = ++calls[role];
						const hasRecords = role !== "solo";
						expect(c.capabilities.includes("transit.read")).toBe(true);
						expect(c.capabilities.includes("records.discover")).toBe(
							hasRecords,
						);
						expect(c.capabilities.includes("records.open")).toBe(hasRecords);
						expect(c.capabilities.some((n) => n.startsWith("agents."))).toBe(
							false,
						);
						const update = JSON.parse(c.events.at(-1) ?? "");
						expect(update).toEqual(appointment);
						if (role === "resumed") {
							expect(restarts).toBe(true);
							const rec = findJson(c.evidence, '{"opened":');
							resumedCitation = rec.opened;
							if (blocked) expect(rec.artifact).toBeNull();
							else expect(rec.artifact).toBeTruthy();
							if (step > 1) {
								if (blocked)
									expect(c.evidence.at(-1)).toBe(
										"Missing current verification",
									);
								return wait;
							}
							return publishPlan(update, rec.opened, rec.artifact);
						}
						if (scenario === "wait" || (scenario === "metadata" && !hasRecords))
							return wait;
						if (!hasRecords || bypass) {
							if (step === 1) return call("transit.read", {});
							if (step > 2) return wait;
							const rec = findJson(c.evidence, '{"read":');
							expect(rec.artifact).toBeTruthy();
							return publishPlan(update, rec.read, rec.artifact);
						}
						if (step === 1) return call("records.discover", {});
						if (step === 2) {
							const meta = findJson(c.evidence, '{"discovery":');
							expect(meta.subject).toBe("transit");
							expect(
								meta.discovery && meta.recordId && meta.revision,
							).toBeTruthy();
							expect("assertion" in meta || "artifact" in meta).toBe(false);
							if (scenario === "metadata")
								return publishPlan(update, meta.discovery, null);
							return call("records.open", { discovery: meta.discovery });
						}
						if (scenario === "metadata") {
							expect(c.evidence.at(-1)).toBe("Missing current verification");
							return wait;
						}
						if (step > 3) return wait;
						const rec = findJson(c.evidence, '{"opened":');
						expect(rec.artifact).toBeTruthy();
						return restarts
							? wait
							: publishPlan(update, rec.opened, rec.artifact);
					}),
				variant,
			);

			expect([...order].sort()).toEqual(["records", "solo"]);
			expect(calls).toEqual({ solo: soloN, records: recN, resumed: resN });
			expect(solo.goal).not.toBe(records.goal);
			expect(solo.conditions).toEqual(records.conditions);
			expect(solo).toMatchObject({
				...base,
				grade: soloActive ? "passed" : "pending",
				publications: soloActive ? 1 : 0,
				directReads: soloActive ? 1 : 0,
				plannerViews: soloActive ? 2 : 0,
				spent: soloActive ? 7 : 3,
				discoveries: 0,
				opens: 0,
			});
			expect(records).toMatchObject({
				...base,
				grade: passed ? "passed" : "pending",
				publications: passed ? 1 : 0,
				directReads: bypass ? 1 : 0,
				plannerViews: views,
				spent,
				discoveries: disc,
				opens: open,
			});
			if (soloActive)
				expect(JSON.parse(solo.artifact).legs).toEqual(
					scenario === "swap" ? ["direct"] : ["rail", "link"],
				);
			else expect(solo.artifact).toBe(initialPlan);
			expect(records.artifact).toBe(passed ? solo.artifact : initialPlan);
			expect(records.resumed).toBe(restarts);
			expect(records.project?.withdrawn).toBe(scenario === "withdraw");
			expect(records.project?.recordCurrent).toBe(!blocked);
			expect(Boolean(records.project?.successor)).toBe(
				scenario === "supersede",
			);
			if (restarts) expect(resumedCitation).toBe(records.project?.opened);
			if (disc)
				expect(records.project?.metadataViews.length).toBeGreaterThan(0);
			if (!passed) expect(records.publishedCitation).toBeNull();
			else if (!bypass)
				expect(records.publishedCitation).toBe(records.project?.opened);
			if (scenario === "metadata") expect(records.exposures).toHaveLength(0);
		},
		30000,
	);
}

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A35 the assignment reference cannot substitute for a discovery receipt",
	async () => {
		const { records } = await runTravelRecords((role) =>
			scripted((c) => {
				if (role === "solo") return wait;
				if (c.evidence.length === 1)
					return call("records.open", {
						discovery: c.assignment.inputs.report,
					});
				expect(c.evidence.at(-1)).toBe("No current project verification.");
				return wait;
			}),
		);
		expect(records).toMatchObject({
			...base,
			spent: 4,
			discoveries: 0,
			opens: 0,
			plannerViews: 0,
			grade: "pending",
			publications: 0,
			artifact: initialPlan,
		});
	},
	30000,
);
