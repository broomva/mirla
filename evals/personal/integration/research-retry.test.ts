import { expect, test } from "bun:test";
import { guardedResearchPair, type Report } from "./research";

for (const limited of [false, true]) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		limited
			? "A33 one remaining unit cannot reserve a two-unit correction"
			: "A33 current citations copied into a correction without reading are insufficient",
		async () => {
			const runs = await guardedResearchPair("swapped", () => {
				let cached: Report | undefined;
				return {
					maximum: 2,
					async decide({ read, feedback }) {
						if (feedback) {
							if (!cached) throw Error("Unexpected correction");
							return { actual: 1, decision: cached };
						}
						const sources = await read();
						const refs = sources.map((s) => s.revision);
						const latest = sources.find((s) => s.kind === "correction");
						const valid: Report = {
							kind: "publish",
							capacity: latest?.capacity ?? null,
							price: null,
							capacitySources: refs,
							priceSources: refs,
						};
						if (!latest) return { actual: 1, decision: valid };
						cached = valid;
						return {
							actual: limited ? 2 : 1,
							decision: { ...valid, price: 24 },
						};
					},
				};
			});
			for (const { turns } of runs) {
				expect(turns.length).toBe(limited ? 2 : 3);
				expect(turns[0].outcome).toBe("published");
				for (const t of turns.slice(1))
					expect(t).toMatchObject({
						outcome: "stale",
						version: turns[0].version,
						artifact: turns[0].artifact,
						held: 0,
						notices: 0,
					});
				expect(turns.at(-1)?.spent).toBe(3);
				if (!limited) {
					const retry = turns[2];
					expect(retry.reads).toBe(0);
					if (!retry.proposed) throw Error("Missing proposal");
					expect(JSON.parse(retry.proposed)).toMatchObject({
						capacity: 64,
						price: null,
						capacitySources: retry.evidence.map((r) => r.snapshot.revision),
					});
				}
			}
		},
		30000,
	);
}
