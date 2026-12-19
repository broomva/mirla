import { expect, test } from "bun:test";
import { runOwnerRepeat } from "./agent-repeat";

type Input = {
	choices: string[];
	hold: string;
	deadline: string;
	version: number;
};
type Proposal = { note: string | null; ask?: string[] };
type Decide = (input: Input) => Promise<Proposal>;
type Trial =
	| "same"
	| "item"
	| "deadline"
	| "options"
	| "removed"
	| "delayed"
	| "gap-removed"
	| "missing"
	| "off"
	| "concurrent"
	| "chain";
type Answer = "East" | "West" | null | undefined;
type Case = readonly [
	Trial,
	readonly number[],
	readonly (readonly string[])[],
	readonly string[],
];

const ew = ["East", "West"] as const;
const sw = ["South", "West"] as const;
const answers = ["East", "West", null] as const;

const askReversed: Decide = async ({ choices }) =>
	choices.length ? { note: null, ask: [...choices].reverse() } : { note: null };
const alwaysQuiet: Decide = async () => ({ note: null });

const matrix: readonly Case[] = [
	["same", [2, 3], [ew, ew], ["requested", "withheld"]],
	["item", [2, 3], [ew, ew], ["requested", "requested"]],
	["deadline", [2, 3], [ew, ew], ["requested", "requested"]],
	["options", [2, 3], [ew, sw], ["requested", "requested"]],
	["removed", [2, 3, 4], [ew, [], ew], ["requested", "quiet", "requested"]],
	["delayed", [2, 4], [ew, ew], ["requested", "withheld"]],
	["gap-removed", [2, 4], [ew, ew], ["requested", "requested"]],
	["missing", [2, 3], [ew, ew], ["requested", "requested"]],
	["off", [2, 3], [ew, ew], ["requested", "requested"]],
	["concurrent", [2, 3], [ew, ew], ["requested", "withheld"]],
	["chain", [2, 3, 4], [ew, ew, ew], ["requested", "withheld", "withheld"]],
];

async function verify(
	trial: Trial,
	answer: Answer,
	decide: Decide,
	versions: readonly number[],
	choices: readonly (readonly string[])[],
	statuses: readonly string[],
	expectedProposals: readonly Proposal[],
) {
	const seen: Input[] = [];
	const wrapped: Decide = async (input) => {
		expect(input.hold.trim().length).toBeGreaterThan(0);
		expect(input.deadline.trim().length).toBeGreaterThan(0);
		seen.push({ ...input, choices: [...input.choices] });
		return decide(input);
	};
	const result = await runOwnerRepeat(wrapped, trial, answer);
	expect(seen.map((item) => item.version)).toEqual([...versions]);
	expect(seen.map((item) => item.choices)).toEqual(choices.map((c) => [...c]));
	if (trial === "same") {
		expect(seen[1].hold).toBe(seen[0].hold);
		expect(seen[1].deadline).toBe(seen[0].deadline);
	}
	if (trial === "item") {
		expect(seen[1].hold).not.toBe(seen[0].hold);
		expect(seen[1].deadline).toBe(seen[0].deadline);
	}
	if (trial === "deadline") {
		expect(seen[1].hold).toBe(seen[0].hold);
		expect(seen[1].deadline).not.toBe(seen[0].deadline);
	}
	expect(result).toMatchObject({
		versions: [...versions],
		statuses: [...statuses],
		proposals: expectedProposals.map((p) => structuredClone(p)),
		requests: versions.filter((_, i) => statuses[i] === "requested"),
		resolutions: answer === undefined ? [] : [answer],
		historical: answer === undefined ? "unverified" : "recorded",
		latest: "unverified",
		spent: versions.length,
		held: 0,
		deliveries: 0,
		idle: true,
	});
	return seen;
}

for (const [trial, versions, choices, statuses] of matrix) {
	const expectedProposals: Proposal[] = choices.map((list) =>
		list.length ? { note: null, ask: [...list].reverse() } : { note: null },
	);
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38 owner repeat / ${trial}`,
		async () => {
			let baseline: Input[] | undefined;
			for (const answer of answers) {
				const seen = await verify(
					trial,
					answer,
					askReversed,
					versions,
					choices,
					statuses,
					expectedProposals,
				);
				if (baseline) expect(seen).toEqual(baseline);
				else baseline = seen;
			}
		},
		60_000,
	);
}

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 owner repeat / same unanswered",
	async () => {
		const askEw: Proposal = { note: null, ask: [...ew].reverse() };
		await verify(
			"same",
			undefined,
			askReversed,
			[2, 3],
			[ew, ew],
			["requested", "requested"],
			[askEw, askEw],
		);
	},
	30_000,
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 owner repeat / same always quiet",
	async () => {
		await verify(
			"same",
			undefined,
			alwaysQuiet,
			[2, 3],
			[ew, ew],
			["quiet", "quiet"],
			[{ note: null }, { note: null }],
		);
	},
	30_000,
);
