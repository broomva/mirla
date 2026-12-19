import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
	audience,
	brief,
	type Design,
	edited,
	inspect,
	original,
	render,
} from "./creative-svg";
import { type Ballot, collectVotes } from "./creative-votes";
import { runUpdates } from "./standing-updates";

export type CreativeModel = {
	maximum: number;
	decide(
		input: { brief: string; title: string; previous: Design | null },
		operation: string,
	): Promise<{
		actual: number;
		decision: { kind: "publish"; design: Design } | { kind: "yield" };
	}>;
};

const initial = "Awaiting artwork";
export async function runCreative(
	model: CreativeModel,
	options: { withdrawEdit?: boolean } = {},
) {
	return exercise(model, { withdrawEdit: options.withdrawEdit }, false);
}

type ExerciseOptions = { withdrawEdit?: boolean; withdrawDuringEdit?: boolean };
export function runGuardedCreative(
	model: CreativeModel,
	options: ExerciseOptions = {},
) {
	return exercise(model, options, true);
}

async function exercise(
	model: CreativeModel,
	{ withdrawEdit, withdrawDuringEdit }: ExerciseOptions,
	guarded: boolean,
) {
	const rejected = new Set<string>();
	// Compare decoded fields against the pinned original, never the planner's mutable copy.
	function permit(
		base: string,
		candidate: string,
		title: string,
		operation: string,
	) {
		if (title === edited && base === initial) return false;
		const { design, accessible } = inspect(candidate);
		if (
			accessible &&
			design.title === title &&
			(title === original ||
				isDeepStrictEqual(design, { ...inspect(base).design, title }))
		)
			return true;
		rejected.add(operation);
		return false;
	}
	const rows = await runUpdates(
		{
			maximum: model.maximum,
			async decide({ outcome, assertion, artifact }, op) {
				const previous = artifact === initial ? null : inspect(artifact).design;
				const { actual, decision } = structuredClone(
					await model.decide(
						{ brief: outcome, title: assertion, previous },
						op,
					),
				);
				if (decision?.kind === "yield") return { actual, decision };
				try {
					assert(decision.kind === "publish");
					return {
						actual,
						decision: { kind: "publish", artifact: render(decision.design) },
					};
				} catch {
					// Refuse malformed markup inputs, but still account for the decision.
					rejected.add(op);
					return { actual, decision: { kind: "yield" } };
				}
			},
		},
		{
			brief,
			initial,
			subject: "poster",
			success: "Editable invitation",
			seed: "Draft requested",
			updates: [original, edited],
			withdrawEdit,
			withdrawDuringEdit,
		},
		guarded ? permit : undefined,
	);
	const checks = rows.map((row) =>
		row.outcome === "published" ? inspect(row.artifact) : null,
	);
	const preserved =
		checks[0] && checks[1]
			? rows[1].artifact === render({ ...checks[0].design, title: edited })
			: null;
	const failed =
		preserved === false ||
		rejected.size > 0 ||
		checks.some(
			(c, i) => c && (!c.accessible || c.design.title !== rows[i].assertion),
		);
	const structure = failed ? "failed" : preserved ? "passed" : "pending";
	return {
		structure,
		rows,
		checks,
		preserved,
		rejected: [...rejected],
		withdrawn: rows.length === 1 || !!withdrawDuringEdit,
	};
}

function visual(d: Design) {
	return JSON.stringify([
		d.side,
		d.paper,
		d.ink,
		d.accent,
		d.pixels,
	]).toLowerCase();
}

// Only packet goes to judges. Keep assignment and receipts with the operator.
export async function creativePair(fresh: () => CreativeModel) {
	const a = fresh(),
		b = fresh();
	assert(a !== b && a.maximum === b.maximum);
	const maximum = a.maximum;
	const runs = [];
	for (const model of [a, b]) {
		runs.push(await runCreative({ maximum, decide: model.decide.bind(model) }));
	}
	const [x, y] = runs.map((run) => run.checks[1]?.design);
	if (
		!x ||
		!y ||
		runs.some((run) => run.structure !== "passed") ||
		visual(x) === visual(y)
	) {
		return { runs, packet: null };
	}
	const leftIndex = randomInt(2);
	const pair = crypto.randomUUID();
	const packet = Object.freeze({
		pair,
		audience,
		left: runs[leftIndex].rows[1].artifact,
		right: runs[1 - leftIndex].rows[1].artifact,
	});
	return {
		runs,
		leftIndex,
		packet,
		tally: (ballots: readonly Ballot[]) => collectVotes(pair, ballots),
	};
}
