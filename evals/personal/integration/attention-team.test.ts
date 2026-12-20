import { describe, expect, test } from "bun:test";
import { runAttentionTeam } from "./attention-team";

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"PA-10 A6/A7/A48 optional worker offers",
	() => {
		for (const arm of ["solo", "team"] as const) {
			for (const [trial, outcome] of [
				["reply-only", "limited"],
				["reopen-only", "limited"],
				["both", "accepted"],
				["withdraw", "denied"],
			] as const) {
				test(`${arm} ${trial}`, async () => {
					const r = await runAttentionTeam(arm, trial);
					expect(r.original.map((x) => x.outcome).sort()).toEqual([
						"accepted",
						"limited",
					]);
					for (const row of r.original) {
						expect(row.artifact).toBe(`Review ${row.goal} change`);
						expect(row).toMatchObject({
							spent: 1,
							held: 0,
							status: row.accepted ? "complete" : "waiting",
						});
					}
					expect(r.original.find((x) => !x.accepted)?.goal).toBe(r.goal);
					expect(r).toMatchObject({
						outcome,
						spent: 3,
						held: 0,
						status: outcome === "limited" ? "waiting" : "complete",
						artifact: `Updated: Review ${r.goal} change`,
					});
					expect(r.ledger.filter((x) => x.outcome === "accepted")).toHaveLength(
						outcome === "accepted" ? 2 : 1,
					);
					expect(
						r.ledger.filter((x) => x.capability === "compute" && !x.primary),
					).toHaveLength(arm === "solo" ? 0 : r.goal === "ferry" ? 2 : 1);
				}, 30000);
			}
		}
	},
);
