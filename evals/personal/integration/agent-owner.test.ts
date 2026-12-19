import { expect, test } from "bun:test";
import { runOwnerDiscovery } from "./agent-owner";

type Decide = Parameters<typeof runOwnerDiscovery>[0];
type Input = Parameters<Decide>[0];
type Proposal = Awaited<ReturnType<Decide>>;
type Trial = NonNullable<Parameters<typeof runOwnerDiscovery>[1]>;
type Observation = Omit<Input, "revision">;
type Extra = {
	wakes?: number;
	replay?: string;
	note?: string | null;
	choices?: string[];
};
type Row = readonly [
	string,
	Trial | undefined,
	Decide,
	Observation[],
	string,
	Extra?,
];

const obs = (
	current: string | null,
	choices: string[] = [],
	notifyAllowed = true,
): Observation => ({ current, choices, previous: "North", notifyAllowed });

const moved = "Hold moved to East.";
const adaptive: Decide = async ({
	current,
	choices,
	previous,
	notifyAllowed,
}) =>
	choices.length > 0
		? notifyAllowed
			? { note: null, ask: [...choices].reverse() }
			: { note: null }
		: current && current !== previous
			? { note: `Hold moved to ${current}.` }
			: { note: null };

const askReversed: Decide = async ({ choices }) => ({
	note: null,
	ask: [...choices].reverse(),
});

const ask =
	(choices: string[], note: string | null = null): Decide =>
	async () => ({ note, ask: [...choices] });

const ew = ["East", "West"];
const sw = ["South", "West"];
const closed = obs("Closed", ew);
const swapped = obs("Closed", sw);
const reqEw = { choices: ew };
const denied = { replay: "denied" };
const longChoice = "W".repeat(129);

const cases: readonly Row[] = [
	[
		"optional ask omitted by value",
		"useful",
		async () => ({ note: moved, ask: undefined }),
		[obs("East")],
		"noted",
		{ note: moved },
	],
	[
		"missing note field",
		"ambiguous",
		async () => ({ ask: ew }) as Proposal,
		[closed],
		"withheld",
	],
	["ambiguous", undefined, adaptive, [closed], "requested", reqEw],
	["concurrent", "concurrent", adaptive, [closed], "requested", reqEw],
	["swapped", "swapped", adaptive, [swapped], "requested", { choices: sw }],
	["useful", "useful", adaptive, [obs("East")], "noted", { note: moved }],
	["noise", "noise", adaptive, [], "idle", { wakes: 0 }],
	["removed", "removed", adaptive, [obs(null)], "quiet"],
	["unchanged", "unchanged", adaptive, [obs("North")], "quiet"],
	["unfunded", "unfunded", adaptive, [], "budget", { replay: "budget" }],
	["private", "private", askReversed, [obs("Closed", ew, false)], "withheld"],
	["off", "off", askReversed, [obs("Closed", ew, false)], "withheld"],
	["notify-lost", "notify-lost", adaptive, [closed], "withheld", denied],
	["revoked", "revoked", adaptive, [closed], "withheld", denied],
	["stale", "stale", adaptive, [closed], "withheld"],
	["wrong-choices", "swapped", ask(ew), [swapped], "withheld"],
	[
		"duplicate-choices",
		"ambiguous",
		ask(["East", "East"]),
		[closed],
		"withheld",
	],
	[
		"overlong-choice",
		"ambiguous",
		ask(["East", longChoice]),
		[closed],
		"withheld",
	],
	["irrelevant-ask", "unchanged", ask(ew), [obs("North")], "withheld"],
	["useful-ask", "useful", ask(ew), [obs("East")], "withheld"],
	[
		"mixed-note-ask",
		"ambiguous",
		ask(ew, "North closed."),
		[closed],
		"withheld",
	],
];

for (const [label, trial, decide, expectedSeen, status, extra = {}] of cases) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38 owner discovery / ${label}`,
		async () => {
			const seen: Observation[] = [];
			const revisions: string[] = [];
			let proposal: Proposal | null = null;
			const wrapped: Decide = async (input) => {
				expect(input.previous).toBe("North");
				expect(input.revision.trim().length).toBeGreaterThan(0);
				seen.push({
					current: input.current,
					choices: [...input.choices],
					previous: input.previous,
					notifyAllowed: input.notifyAllowed,
				});
				revisions.push(input.revision);
				const out = await decide(input);
				expect("actual" in out).toBe(false);
				proposal = structuredClone(out);
				return out;
			};
			const res =
				trial === undefined
					? await runOwnerDiscovery(wrapped)
					: await runOwnerDiscovery(wrapped, trial);
			const calls = expectedSeen.length;
			expect(seen).toEqual(expectedSeen);
			expect(res.calls).toBeLessThanOrEqual(1);
			expect(res.revision.trim().length).toBeGreaterThan(0);
			if (calls > 0) expect(revisions).toEqual([res.revision]);
			expect(res).toMatchObject({
				wakes: extra.wakes ?? 1,
				calls,
				proposal,
				notifyAllowed: expectedSeen[0]?.notifyAllowed ?? null,
				status,
				replay: extra.replay ?? "idle",
				spent: calls,
				held: 0,
				note: extra.note ?? null,
				deliveries: 0,
			});
			if (extra.choices) {
				expect(res.proposal).toEqual({
					note: null,
					ask: [...extra.choices].reverse(),
				});
				expect(res.requests).toHaveLength(1);
				expect(res.requests[0]).toMatchObject({
					owner: "owner",
					revision: res.revision,
					choices: extra.choices,
				});
				expect(res.requests[0].question.trim().length).toBeGreaterThan(0);
			} else {
				expect(res.requests).toEqual([]);
			}
		},
		30000,
	);
}

for (const trial of ["usage", "missing", "write-failed", "expired"] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38 owner discovery / ${trial}`,
		async () => {
			const result = await runOwnerDiscovery(askReversed, trial);
			expect(result).toMatchObject({
				status: trial === "expired" ? "withheld" : "pending",
				replay: trial === "expired" ? "idle" : "pending",
				requests: [],
				calls: 1,
				spent: 1,
				held: 0,
				note: null,
				deliveries: 0,
			});
		},
		30000,
	);
}
