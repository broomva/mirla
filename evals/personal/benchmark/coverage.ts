import { probes } from "../portfolio";

const families = {
	A31: "recovery",
	A32: "adaptive effort",
	A33: "research",
	A34: "program repair",
	A35: "replanning",
	A36: "editable brief",
	A37: "learning and forgetting",
	A38: "initiative",
} satisfies Record<keyof typeof probes, string>;

const horizons = ["short", "long"] as const;
type Scenario = keyof typeof probes;
type Observation = {
	scenario: Scenario;
	horizon: (typeof horizons)[number];
};

// Count the presence of validated public observations only. A horizon with
// some observations can still have missing variants or repeats in the plan.
export function portfolioCoverage(observations: readonly Observation[]) {
	const scenarios = (Object.keys(probes) as Scenario[]).map((scenario) => {
		const observedHorizons = horizons.filter((horizon) =>
			observations.some(
				(row) => row.scenario === scenario && row.horizon === horizon,
			),
		);
		return {
			scenario,
			family: families[scenario],
			observedHorizons,
			unobservedHorizons: horizons.filter((h) => !observedHorizons.includes(h)),
		};
	});
	return {
		scope: "public probes A31–A38",
		scenarios,
		pendingScenarios: scenarios
			.filter((s) => !s.observedHorizons.length)
			.map((s) => s.scenario),
		// A38 checks initiative and simulated idle tokens. Neither measures elapsed silence.
		idleSilence24h: "pending",
		runtime: "pending",
		sealedTransfer: "pending",
		consentedUse: "pending",
	} as const;
}
