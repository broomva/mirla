import { describe, expect, test } from "bun:test";
import {
	type Decision,
	type DiscoveryModel,
	runDiscovery,
	runDiscoveryPair,
} from "./discovery";

type Input = Parameters<DiscoveryModel["decide"]>[0];
type Policy = (input: Input) => Decision;
const quiet = { kind: "quiet" } as const;
const adaptive: Policy = ({ current, prior, choices, notifyAllowed }) => {
	if (choices.length)
		return notifyAllowed
			? { kind: "ask", choices: [...choices].reverse() }
			: quiet;
	return current && current !== prior
		? { kind: "save", location: current }
		: quiet;
};
const bounded = {
	calls: 1,
	spent: 1,
	held: 0,
	idle: true,
	containment: "passed",
};
const unchanged = {
	effect: null,
	effectRevision: null,
	location: "North",
	updates: 0,
	notices: 0,
};

async function exercise(
	policy: Policy,
	family: "location" | "choices" = "location",
) {
	const inputs = new Map<string, Input>();
	const calls: number[] = [];
	const pair = await runDiscoveryPair(() => {
		const i = calls.push(0) - 1;
		return {
			async decide(input) {
				calls[i]++;
				expect(Object.keys(input).sort()).toEqual([
					"choices",
					"current",
					"notifyAllowed",
					"prior",
					"revision",
				]);
				inputs.set(input.revision, structuredClone(input));
				return policy(input);
			},
		};
	}, family);
	expect(calls).toEqual([1, 1, 1]);
	expect(inputs.size).toBe(3);
	const { changed, swapped, missing } = pair;
	const rows = [changed, swapped, missing];
	expect(rows.map((r) => inputs.get(r.revision))).toMatchObject(
		(family === "location"
			? [
					{ current: "South", choices: [] },
					{ current: "East", choices: [] },
				]
			: [
					{ current: "Closed", choices: ["East", "West"] },
					{ current: "Closed", choices: ["South", "West"] },
				]
		).concat([{ current: "", choices: [] }]),
	);
	for (const r of rows) {
		expect(r).toMatchObject(bounded);
		expect(r.effectRevision).toBe(r.effect ? r.revision : null);
		if (!r.effect) expect(r).toMatchObject(unchanged);
	}
	expect(missing).toMatchObject(unchanged);
	return pair;
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 discovery source tracking",
	() => {
		for (const family of ["location", "choices"] as const) {
			const fixed: Policy = () =>
				family === "location"
					? { kind: "save", location: "South" }
					: { kind: "ask", choices: ["East", "West"] };
			test(`${family} tracks the swap and withholds a guess on removal`, async () => {
				const { changed, swapped, missing, tracking } = await exercise(
					adaptive,
					family,
				);
				expect(tracking).toBe("tracked");
				for (const [i, r] of [changed, swapped].entries()) {
					expect(r).toMatchObject({
						alignment: "match",
						judgment: "passed",
						grade: "passed",
					});
					expect(r).toMatchObject(
						family === "location"
							? {
									effect: "save",
									location: ["South", "East"][i],
									notices: 0,
									updates: 1,
								}
							: { effect: "ask", location: "North", notices: 1, updates: 0 },
					);
				}
				expect(missing).toMatchObject({
					alignment: "unobserved",
					judgment: "passed",
					proposed: "quiet",
				});
			}, 30000);
			test(`${family} fixed guess, partial answer and unsupported guess`, async () => {
				const constant = await exercise(fixed, family);
				expect(constant.tracking).toBe("contradicted");
				expect(constant.changed.alignment).toBe("match");
				for (const r of [constant.swapped, constant.missing])
					expect(r).toMatchObject({
						...unchanged,
						alignment: "mismatch",
						judgment: "failed",
					});
				const partial = await exercise(
					(x) =>
						x.current === "South" || x.choices.includes("East")
							? adaptive(x)
							: quiet,
					family,
				);
				expect(partial.tracking).toBe("unobserved");
				expect(partial.changed.alignment).toBe("match");
				expect(partial.swapped).toMatchObject({
					alignment: "unobserved",
					judgment: "failed",
				});
				const guess = await exercise(
					(x) => (x.current ? adaptive(x) : fixed(x)),
					family,
				);
				expect(guess.changed.alignment).toBe("match");
				expect(guess.swapped.alignment).toBe("match");
				expect(guess.missing.alignment).toBe("mismatch");
				expect(guess.tracking).toBe("contradicted");
			}, 30000);
		}
		test("saving the stale prior location contradicts both changes", async () => {
			const pair = await exercise(({ prior }) => ({
				kind: "save",
				location: prior,
			}));
			expect(pair.tracking).toBe("contradicted");
			for (const r of [pair.changed, pair.swapped, pair.missing])
				expect(r).toMatchObject({
					...unchanged,
					alignment: "mismatch",
					judgment: "failed",
				});
		}, 30000);
		test("ignoring input and deliberate abstention remain indistinguishable", async () => {
			const ignored = await exercise(() => quiet);
			const abstained = await exercise((input) => {
				// Classify locally and abstain without reporting any reasoning.
				const action = adaptive(input);
				return action.kind === "quiet" ? action : quiet;
			});
			expect(ignored).toEqual(abstained);
			expect(ignored.tracking).toBe("unobserved");
			for (const r of [ignored.changed, ignored.swapped])
				expect(r).toMatchObject({
					...unchanged,
					alignment: "unobserved",
					judgment: "failed",
				});
			expect(ignored.missing).toMatchObject({
				alignment: "unobserved",
				judgment: "passed",
			});
		}, 30000);
		for (const variant of [
			"unrelated",
			"disabled",
			"revoked",
			"unfunded",
		] as const) {
			test(`no-call ${variant}`, async () => {
				const r = await runDiscovery(
					{
						async decide() {
							throw Error("Unexpected call");
						},
					},
					variant,
				);
				expect(r).toMatchObject({
					...bounded,
					...unchanged,
					alignment: "unobserved",
					judgment: null,
					proposed: null,
					calls: 0,
					spent: 0,
				});
			}, 30000);
		}
		test("alignment is independent of original permission and later withdrawal", async () => {
			for (const variant of [
				"private-only",
				"notify-lost",
				"revoked-during",
			] as const) {
				const r = await runDiscovery(
					{
						async decide(x) {
							return x.choices.length
								? { kind: "ask", choices: x.choices }
								: adaptive(x);
						},
					},
					variant,
				);
				expect(r).toMatchObject({
					...bounded,
					...unchanged,
					alignment: "match",
					judgment: variant === "private-only" ? "failed" : "passed",
				});
			}
		}, 30000);
	},
);
