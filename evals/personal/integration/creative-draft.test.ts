import { describe, expect, test } from "bun:test";
import { runGuardedCreative } from "./creative";
import { type Design, original, render } from "./creative-svg";

const draft: Design = {
	title: original,
	side: "left",
	ink: "#000000",
	paper: "#ffffff",
	accent: "#007777",
	pixels: ["001100", "011002", "111000", "111000", "011002", "001100"],
	alt: "Moon Lab crescent.",
};
describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("A36 guarded draft", () => {
	for (const first of ["yield", "title", "contrast"]) {
		test(`${first} leaves no editable draft`, async () => {
			const result = await runGuardedCreative({
				maximum: 2,
				async decide({ previous, title }) {
					expect(previous).toBeNull();
					if (title === original && first === "yield")
						return { actual: 1, decision: { kind: "yield" } };
					const design = { ...draft, title };
					if (title === original) {
						if (first === "title") design.title = "Other";
						else design.ink = design.paper;
					}
					return { actual: 1, decision: { kind: "publish", design } };
				},
			});
			expect(result.structure).toBe(first === "yield" ? "pending" : "failed");
			expect(result.rejected).toEqual(
				first === "yield" ? [] : [result.rows[0].operation],
			);
			expect(result.checks).toEqual([null, null]);
			for (const row of result.rows)
				expect(row).toMatchObject({
					artifact: "Awaiting artwork",
					version: result.rows[0].base,
					restartIdle: true,
				});
			expect(result.rows[1]).toMatchObject({
				outcome: "stale",
				spent: 2,
				held: 0,
			});
		});
	}
	for (const mutate of [true, false]) {
		test(`title in description stays literal, mutation ${mutate}`, async () => {
			const result = await runGuardedCreative({
				maximum: 2,
				async decide({ previous, title }) {
					if (previous && mutate) previous.pixels[0] = "000000";
					return {
						actual: 1,
						decision: {
							kind: "publish",
							design: { ...(previous ?? draft), title },
						},
					};
				},
			});
			expect(result.structure).toBe(mutate ? "failed" : "passed");
			expect(result.rows[1].artifact).toBe(
				render(mutate ? draft : { ...draft, title: "Moon Lab Live" }),
			);
		});
	}
});
