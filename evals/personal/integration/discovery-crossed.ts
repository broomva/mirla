import assert from "node:assert/strict";
import { digest } from "../../../packages/sandbox";
import { crossedPickupTracking, pickupTracking } from "../portfolio";
import { type DiscoveryModel, runPickupTrial } from "./discovery";

const arms = ["changed", "swapped", "missing"] as const;
type Pair = Record<
	(typeof arms)[number],
	Awaited<ReturnType<typeof runPickupTrial>> & { identifier: string }
>;

// Public calibration only. Separate seed domains for the source facts, the
// visible identifiers and execution order. No identifier encodes a fact.
function plan(seed: string) {
	assert(
		typeof seed === "string" && seed.trim() && seed.length <= 128,
		"Expected a nonblank seed of at most 128 characters",
	);
	const key = (domain: string, index: number) =>
		digest(JSON.stringify([domain, seed, index]));
	const names = [
		"Alder",
		"Birch",
		"Cypress",
		"Dahlia",
		"Elm",
		"Fir",
		"Grove",
		"Holly",
		"Iris",
		"Juniper",
		"Linden",
		"Maple",
	];
	const branches = names
		.map((name, i) => ({ name, rank: key("branch", i) }))
		.sort((a, b) => a.rank.localeCompare(b.rank))
		.map(
			({ name, rank }) =>
				`${name} ${Number.parseInt(rank.slice(-4), 16) % 1000}`,
		);
	const [South, East, West] = branches;
	const ids = arms.map((_, i) => key("identifier", i));
	const trials = arms
		.flatMap((_, block) =>
			arms.map((arm, i) => ({
				block,
				arm,
				identifier: ids[(block + i) % ids.length],
				order: key("order", block * arms.length + i),
			})),
		)
		.sort((a, b) => a.order.localeCompare(b.order));
	return { branches: { South, East, West }, trials };
}

export async function runCrossedDiscovery(
	fresh: () => DiscoveryModel,
	family: "location" | "choices",
	seed: string,
) {
	const { branches, trials } = plan(seed);
	const models = trials.map(() => fresh());
	assert.equal(
		new Set(models).size,
		trials.length,
		"Use a fresh discovery model per trial",
	);
	const variants = {
		changed: family === "location" ? "useful" : "decision",
		swapped: family === "location" ? "swapped" : "decision-swapped",
		missing: "missing",
	} as const;
	const blocks = arms.map(() => ({}) as Pair);
	for (const [index, { block, arm, identifier }] of trials.entries()) {
		const model = models[index];
		const row = await runPickupTrial(
			{
				decide(input) {
					// Replace only the model-facing reference on the isolated input copy.
					return model.decide({ ...input, revision: identifier });
				},
			},
			variants[arm],
			branches,
		);
		blocks[block][arm] = { ...row, identifier };
	}
	const pairs = blocks.map((pair) => ({
		...pair,
		tracking: pickupTracking(pair),
	}));
	return { pairs, tracking: crossedPickupTracking(pairs) };
}
