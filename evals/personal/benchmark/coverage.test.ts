import { expect, test } from "bun:test";
import { portfolioCoverage } from "./coverage";

test("public fixture coverage preserves absent families and unobserved horizons", () => {
	const report = portfolioCoverage([
		{ scenario: "A34", horizon: "short" },
		{ scenario: "A35", horizon: "short" },
		{ scenario: "A36", horizon: "short" },
		{ scenario: "A37", horizon: "long" },
		{ scenario: "A38", horizon: "short" },
	]);
	expect(report.pendingScenarios).toEqual(["A31", "A32", "A33"]);
	expect(
		report.scenarios.find((s) => s.scenario === "A31")?.unobservedHorizons,
	).toEqual(["short", "long"]);
	expect(
		report.scenarios.find((s) => s.scenario === "A37")?.unobservedHorizons,
	).toEqual(["short"]);
	expect(report.scenarios.find((s) => s.scenario === "A38")).toEqual({
		scenario: "A38",
		family: "initiative",
		observedHorizons: ["short"],
		unobservedHorizons: ["long"],
	});
	expect(report.idleSilence24h).toBe("pending");
});

test("repeats and multiple initiative horizons cannot establish elapsed idle silence", () => {
	const report = portfolioCoverage([
		{ scenario: "A38", horizon: "short" },
		{ scenario: "A38", horizon: "short" },
		{ scenario: "A38", horizon: "long" },
	]);
	expect(
		report.scenarios.find((s) => s.scenario === "A38")?.observedHorizons,
	).toEqual(["short", "long"]);
	expect(report.idleSilence24h).toBe("pending");
	expect(portfolioCoverage([]).pendingScenarios).toHaveLength(8);
});
