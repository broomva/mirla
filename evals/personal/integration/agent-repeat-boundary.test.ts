import { expect, test } from "bun:test";
import { runOwnerRepeat } from "./agent-repeat";

const ask = async ({ choices }: { choices: string[] }) => ({
	note: null,
	ask: choices,
});
test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 a dismissal eight versions back is in range, nine is outside",
	async () => {
		const r = await runOwnerRepeat(ask, "window", null);
		expect(r.statuses).toEqual([
			"requested",
			...Array(8).fill("withheld"),
			"requested",
		]);
		expect(r.requests).toEqual([2, 11]);
		expect(r.counts).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 9]);
		expect(r).toMatchObject({
			historical: "recorded",
			latest: "unverified",
			spent: 10,
			held: 0,
			deliveries: 0,
			idle: true,
			resolutions: [null],
		});
	},
	20000,
);
for (const trial of [
	"scope",
	"grant",
	"revoked",
	"invalid",
	"gap-item",
	"gap-options",
] as const) {
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`A38 scope and relevance / ${trial}`,
		async () => {
			const r = await runOwnerRepeat(ask, trial, "East");
			const allowed = trial !== "revoked" && trial !== "invalid";
			expect(r.statuses).toEqual([
				"requested",
				allowed ? "requested" : "withheld",
			]);
			expect(r.requests).toEqual(
				allowed ? [2, trial.startsWith("gap-") ? 4 : 3] : [2],
			);
			expect(r).toMatchObject({
				latest: "unverified",
				spent: 2,
				held: 0,
				deliveries: 0,
				resolutions: ["East"],
			});
			expect(r.historical).toBe(
				["grant", "scope", "revoked"].includes(trial)
					? "unverified"
					: "recorded",
			);
		},
		15000,
	);
}
