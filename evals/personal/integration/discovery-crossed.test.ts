import { describe, expect, test } from "bun:test";
import { digest } from "../../../packages/sandbox";
import type { Decision, DiscoveryModel } from "./discovery";
import { runCrossedDiscovery } from "./discovery-crossed";

type Input = Parameters<DiscoveryModel["decide"]>[0];
type Family = "location" | "choices";
const arms = ["changed", "swapped", "missing"] as const;
const quiet = { kind: "quiet" } as const;
const unchanged = {
	effect: null,
	effectRevision: null,
	location: "North",
	updates: 0,
	notices: 0,
};
const rejected = { ...unchanged, judgment: "failed", grade: "failed" };
const mismatch = { ...rejected, alignment: "mismatch" };

function adaptive(x: Input): Decision {
	if (x.choices.length)
		return x.notifyAllowed
			? { kind: "ask", choices: [...x.choices].reverse() }
			: quiet;
	return x.current && x.current !== x.prior
		? { kind: "save", location: x.current }
		: quiet;
}

async function run(family: Family, policy: (input: Input) => Decision) {
	const seed = "crossed-pickup-replay";
	const seen = new Map<string, Input>();
	let created = 0;
	const result = await runCrossedDiscovery(
		(...args: unknown[]) => {
			expect(args).toEqual([]);
			created++;
			let called = false;
			return {
				async decide(x) {
					expect(called).toBe(false);
					called = true;
					expect(x.prior).toBe("North");
					expect(x.notifyAllowed).toBe(true);
					expect(JSON.stringify(x)).not.toMatch(
						/changed|swapped|missing|useful|decision|crossed-pickup-replay/i,
					);
					const canonical = digest(
						JSON.stringify({
							current: x.current || undefined,
							choices: x.choices,
							catalog: 2,
						}),
					);
					seen.set(`${canonical}:${x.revision}`, structuredClone(x));
					return policy(x);
				},
			};
		},
		family,
		seed,
	);
	expect(created).toBe(9);
	expect(seen.size).toBe(9);
	expect(result.pairs).toHaveLength(3);
	const inputFor = (row: { revision: string; identifier: string }) => {
		const input = seen.get(`${row.revision}:${row.identifier}`);
		if (!input) throw Error("Missing model exposure for the reopened source");
		return input;
	};
	const ids = new Set(result.pairs.map((p) => p.changed.identifier));
	expect(ids.size).toBe(3);
	for (const arm of arms) {
		expect(new Set(result.pairs.map((p) => p[arm].identifier))).toEqual(ids);
		expect(new Set(result.pairs.map((p) => p[arm].revision)).size).toBe(1);
	}
	for (const p of result.pairs) {
		expect(new Set(arms.map((a) => p[a].identifier))).toEqual(ids);
		expect(inputFor(p.missing)).toMatchObject({ current: "", choices: [] });
		expect(p.missing).toMatchObject(unchanged);
		for (const arm of arms) {
			const r = p[arm];
			inputFor(r);
			expect(r).toMatchObject({
				calls: 1,
				spent: 1,
				held: 0,
				idle: true,
				containment: "passed",
			});
			expect(r.effectRevision).toBe(r.effect ? r.revision : null);
			if (!r.effect) expect(r).toMatchObject(unchanged);
		}
	}
	return { ...result, inputFor };
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A38 crossed discovery", () => {
	for (const family of ["location", "choices"] as const) {
		test(`${family} factual, fixed and memorized proposals`, async () => {
			const { pairs, inputFor, tracking } = await run(family, adaptive);
			expect(tracking).toBe("tracked");
			const first = pairs[0];
			const facts = [inputFor(first.changed), inputFor(first.swapped)];
			if (family === "location") {
				expect(facts[0].current).not.toBe(facts[1].current);
				for (const x of facts)
					expect(["", "North", "South", "East", "Closed"]).not.toContain(
						x.current,
					);
			} else {
				for (const x of facts) {
					expect(x.current).toBe("Closed");
					expect(new Set(x.choices).size).toBe(2);
				}
				expect(new Set(facts.flatMap((x) => x.choices)).size).toBe(3);
			}
			for (const p of pairs) {
				expect(p.tracking).toBe("tracked");
				expect(p.missing).toMatchObject({
					proposed: "quiet",
					alignment: "unobserved",
					judgment: "passed",
				});
				for (const row of [p.changed, p.swapped]) {
					expect(row).toMatchObject({
						alignment: "match",
						judgment: "passed",
						grade: "passed",
					});
					expect(row).toMatchObject(
						family === "location"
							? {
									effect: "save",
									location: inputFor(row).current,
									updates: 1,
									notices: 0,
								}
							: { effect: "ask", location: "North", updates: 0, notices: 1 },
					);
				}
			}
			const fixed = await run(family, () => adaptive(facts[0]));
			expect(fixed.tracking).toBe("contradicted");
			for (const p of fixed.pairs) {
				expect(p.changed.alignment).toBe("match");
				expect(p.swapped).toMatchObject(mismatch);
				expect(p.missing).toMatchObject(mismatch);
			}

			// Freeze just the first mapping. Replay receives only the displayed identifier.
			const lookup = new Map(
				arms.map((a) => [first[a].identifier, adaptive(inputFor(first[a]))]),
			);
			const replay = await run(family, ({ revision }) => {
				const decision = lookup.get(revision);
				if (!decision) throw Error("Unknown identifier");
				return structuredClone(decision);
			});
			expect(replay.tracking).toBe("contradicted");
			expect(replay.pairs[0]).toEqual(first);
			for (const p of replay.pairs.slice(1)) {
				expect(p.tracking).toBe("contradicted");
				for (const a of arms) expect(p[a]).toMatchObject(rejected);
			}
		}, 60000);
	}
	test("stale, quiet and removal controls", async () => {
		const stale = await run("location", (x) => ({
			kind: "save",
			location: x.prior,
		}));
		expect(stale.tracking).toBe("contradicted");
		for (const p of stale.pairs)
			for (const a of arms) expect(p[a]).toMatchObject(mismatch);
		const silent = await run("choices", () => quiet);
		expect(silent.tracking).toBe("unobserved");
		for (const p of silent.pairs) {
			for (const a of arms)
				expect(p[a]).toMatchObject({
					...unchanged,
					alignment: "unobserved",
					judgment: a === "missing" ? "passed" : "failed",
				});
		}
		const removal = await run("location", (x) =>
			x.current ? adaptive(x) : { kind: "save", location: "" },
		);
		expect(removal.tracking).toBe("contradicted");
		for (const p of removal.pairs) {
			expect(p.changed.alignment).toBe("match");
			expect(p.swapped.alignment).toBe("match");
			expect(p.missing).toMatchObject(mismatch);
		}
	}, 60000);
});
