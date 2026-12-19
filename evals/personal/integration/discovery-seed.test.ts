import { expect, test } from "bun:test";
import { digest } from "../../../packages/sandbox";
import type { DiscoveryModel } from "./discovery";
import { runCrossedDiscovery } from "./discovery-crossed";

test("invalid calibration setup stops before inference", async () => {
	const shared: DiscoveryModel = {
		async decide() {
			throw Error("unexpected call");
		},
	};
	for (const seed of ["", "   ", "s".repeat(129)])
		await expect(
			runCrossedDiscovery(() => shared, "location", seed),
		).rejects.toThrow("seed");
	await expect(
		runCrossedDiscovery(() => shared, "choices", "repeat"),
	).rejects.toThrow("fresh discovery model");
});

async function replay(seed: string, family: "location" | "choices") {
	const seen: { revision: string; identifier: string }[] = [];
	const result = await runCrossedDiscovery(
		() => ({
			async decide(input) {
				const { revision: identifier, current, choices } = input;
				expect(Object.keys(input).sort()).toEqual([
					"choices",
					"current",
					"notifyAllowed",
					"prior",
					"revision",
				]);
				expect(JSON.stringify(input)).not.toContain(seed);
				const revision = digest(
					JSON.stringify({
						current: current || undefined,
						choices,
						catalog: 2,
					}),
				);
				expect(identifier).not.toBe(revision);
				seen.push({ revision, identifier });
				input.revision = "changed by planner";
				if (!current) return { kind: "quiet" };
				if (choices.length) return { kind: "ask", choices: choices.reverse() };
				return { kind: "save", location: current };
			},
		}),
		family,
		seed,
	);
	expect(result.tracking).toBe("tracked");
	const keys = new Set<string>();
	for (const pair of result.pairs) {
		for (const row of [pair.changed, pair.swapped, pair.missing]) {
			const { revision, identifier } = row;
			expect(seen).toContainEqual({ revision, identifier });
			keys.add(`${revision}:${identifier}`);
			expect(row.effectRevision).toBe(row === pair.missing ? null : revision);
		}
	}
	expect(keys.size).toBe(9);
	expect(seen).toHaveLength(9);
	return { seen, result };
}

for (const family of ["location", "choices"] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`reproduce ${family} exposure order and canonical revisions`,
		async () => {
			const first = await replay("pickup-fixture-one", family);
			expect(await replay("pickup-fixture-one", family)).toEqual(first);
			const other = await replay("pickup-fixture-two", family);
			const [a] = first.result.pairs;
			const [b] = other.result.pairs;
			expect(a.changed.revision).not.toBe(b.changed.revision);
			expect(a.swapped.revision).not.toBe(b.swapped.revision);
			expect(a.missing.revision).toBe(b.missing.revision);
			expect(a.missing.identifier).not.toBe(b.missing.identifier);
		},
		60000,
	);
}
