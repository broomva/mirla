import type { Observation } from "../portfolio";
import type { ConfigIdentity } from "./index";

export type Group = {
	fixtureId: string;
	scenario: Observation["scenario"];
	horizon: "short" | "long";
	config: Pick<ConfigIdentity, "label" | "variant" | "model">;
};
export type Planned = Group & { repeats: readonly number[] };
export type Evidence = Group & {
	trials: readonly { trial: number | null; validated: boolean }[];
	objections: readonly string[];
};

function key({ fixtureId, scenario, horizon, config }: Group) {
	return JSON.stringify([
		fixtureId,
		scenario,
		horizon,
		config.label,
		config.variant,
		config.model,
	]);
}

// Inputs are normalized by the benchmark. Coverage measures presence,
// independently of whether an observed outcome warrants an objection.
export function jointCoverage(
	plan: readonly Planned[],
	evidence: readonly Evidence[],
	unattributed = 0,
) {
	const planned = new Set(plan.map(key));
	if (!plan.length || planned.size !== plan.length)
		throw Error("Expected distinct planned groups");
	const grouped = new Map<string, Evidence[]>();
	const unexpected: Evidence[] = [];
	for (const row of evidence) {
		const id = key(row);
		if (!planned.has(id)) {
			unexpected.push(row);
			continue;
		}
		const rows = grouped.get(id) ?? [];
		rows.push(row);
		grouped.set(id, rows);
	}
	const groups = plan.map(({ repeats, ...group }) => {
		const required = new Set(repeats);
		if (
			!required.size ||
			required.size !== repeats.length ||
			repeats.some((n) => !Number.isSafeInteger(n) || n < 1)
		)
			throw Error("Expected distinct positive repeat IDs");
		const rows = grouped.get(key(group)) ?? [];
		const trials = rows.flatMap((r) => r.trials);
		const invalid = trials
			.filter(
				(t) =>
					t.trial === null || !required.has(t.trial) || t.validated !== true,
			)
			.map((t) => t.trial);
		const missing: number[] = [],
			duplicate: number[] = [],
			observed: number[] = [];
		for (const id of repeats) {
			const copies = trials.filter((t) => t.trial === id);
			if (!copies.length) missing.push(id);
			else if (copies.length > 1) duplicate.push(id);
			else if (copies[0].validated === true) observed.push(id);
		}
		return {
			...group,
			observed,
			missing,
			invalid,
			duplicate,
			complete: !invalid.length && observed.length === repeats.length,
			objections: [...new Set(rows.flatMap((r) => r.objections))],
		};
	});
	return {
		complete:
			unattributed === 0 &&
			!unexpected.length &&
			groups.every((g) => g.complete),
		groups,
		unexpected,
		unattributed,
	};
}
