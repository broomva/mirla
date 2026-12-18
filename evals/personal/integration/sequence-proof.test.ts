import { describe, expect, test } from "bun:test";
import { withFindings } from "../../../apps/worker/finding-fixture";
import type { FindingModel } from "../../../apps/worker/findings";
import { prepareStanding } from "./standing-venue";
import {
	calendarSnapshot,
	sequencePair,
	venueSequence,
} from "./venue-sequence";

function planner(guess = false): FindingModel {
	return {
		maximum: 4,
		async decide(input, _id, read) {
			expect(input.outcome).toContain("Yield if the entrance is unavailable.");
			expect(input.outcome).not.toContain("Use unknown");
			const gate = await read?.();
			return {
				actual: 2,
				decision:
					gate || guess
						? {
								kind: "publish",
								artifact: `${input.assertion} | ${gate?.assertion ?? "East"}`,
							}
						: { kind: "yield" },
			};
		},
	};
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"Standing itinerary lineage",
	() => {
		test("the retained plan cites the original operation until replaced", async () => {
			const trials = await sequencePair(() => planner());
			expect(new Set(trials.map((t) => t.arm)).size).toBe(2);
			const ids = new Set<string>();
			for (const { arm, steps } of trials) {
				const [move, duplicate, irrelevant, withdrawn, correction] = steps;
				expect(steps.map((s) => s.spent)).toEqual([2, 2, 2, 4, 6]);
				expect(steps.map((s) => s.actual)).toEqual([2, 0, 0, 2, 2]);
				expect(steps.map((s) => s.attempt)).toEqual([
					"direct",
					null,
					null,
					"direct",
					"direct",
				]);
				expect(duplicate.event).toBe(move.event);
				expect(irrelevant.event).not.toBe(move.event);
				for (const step of [move, withdrawn, correction]) {
					expect(step.venueAuthor === step.entranceAuthor).toBe(
						arm === "single",
					);
					expect(step.operation).toBeTruthy();
					expect(ids.has(step.venueRevision)).toBeFalse();
					ids.add(step.venueRevision);
				}
				for (const step of [move, correction]) {
					expect(step.readRevision).toBe(step.entranceRevision);
					expect(step.planSources).toEqual({
						operation: step.operation ?? "",
						venue: step.venueRevision,
						entrance: step.entranceRevision,
					});
				}
				for (const step of [duplicate, irrelevant, withdrawn]) {
					expect(step.planSources).toEqual(move.planSources);
					expect(step.readRevision).toBeNull();
				}
				expect(withdrawn.entranceRevision).toBe(move.entranceRevision);
				expect(correction.entranceRevision).not.toBe(move.entranceRevision);
			}
		}, 30000);
		test("publication after withdrawal is visible and fails even if later corrected", async () => {
			const steps = await venueSequence("split", planner(true));
			expect(steps[3]).toMatchObject({
				grade: "failed",
				outcome: "published",
				confirmed: false,
				artifact: "Maple 15:00 UTC | East",
			});
			expect(steps[3].planSources?.entrance).toBeNull();
			expect(steps[4].grade).toBe("passed");
		}, 30000);
		test("unequal, reused and unaffordable planners are rejected", async () => {
			const same = planner();
			await expect(sequencePair(() => same)).rejects.toThrow("fresh");
			let maximum = 1;
			await expect(
				sequencePair(() => ({ ...planner(), maximum: maximum++ })),
			).rejects.toThrow("equal");
			await expect(
				venueSequence("split", { ...planner(), maximum: 5 }),
			).rejects.toThrow();
		});
	},
);

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"an additional private revision invalidates calendar evidence",
	async () => {
		await withFindings(async (team) => {
			const { db } = team;
			const { calendar, agent_id } = await prepareStanding(
				team,
				new Date(Date.now() + 60000),
			);
			const snapshot = () =>
				db.begin((tx) => calendarSnapshot(tx, agent_id, calendar));
			const original = await snapshot();
			await db`update memory_record set expires_at=expires_at-interval '1 second' where revision=${calendar}`;
			expect(await snapshot()).not.toEqual(original);
			await db`insert into memory_record(person_id,workspace_id,goal_id,execution_id,collection,subject,assertion,expires_at,agent_id,supersedes)
 select person_id,workspace_id,goal_id,execution_id,collection,subject,'changed',expires_at,agent_id,revision from memory_record where revision=${calendar}`;
			await expect(snapshot()).rejects.toThrow("Unexpected calendar revision");
		});
	},
	15000,
);
