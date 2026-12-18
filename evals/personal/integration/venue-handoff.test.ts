import { describe, expect, test } from "bun:test";
import { handoffEntrance } from "./venue-handoff";

describe("venue entrance handoff validation", () => {
	test("rejects malformed revision, assertion, or deadline fail-closed", async () => {
		const validRevision = crypto.randomUUID();
		const deadline = new Date(Date.now() + 60_000);
		await expect(
			handoffEntrance("not-a-uuid", "East", deadline),
		).rejects.toThrow("Invalid entrance revision");
		await expect(
			handoffEntrance(validRevision, "North", deadline),
		).rejects.toThrow("Invalid entrance assertion");
		await expect(
			handoffEntrance(validRevision, "East", new Date(Number.NaN)),
		).rejects.toThrow("Invalid deadline");
	});
});

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"SC6 venue entrance handoff",
	() => {
		for (const assertion of ["East", "West"] as const) {
			test(`reopens ${assertion} entrance citation via peer handoff without delivery`, async () => {
				const revision = crypto.randomUUID();
				const deadline = new Date(Date.now() + 60_000);
				const result = await handoffEntrance(revision, assertion, deadline);
				expect(result).toEqual({
					revision,
					assertion,
					spent: 5,
					held: 0,
					calls: 5,
				});
				expect(result.spent).toBeLessThanOrEqual(8);
			}, 15_000);
		}

		test("fails closed when the common deadline has already expired", async () => {
			const revision = crypto.randomUUID();
			const expired = new Date(Date.now() - 1_000);
			await expect(handoffEntrance(revision, "East", expired)).rejects.toThrow(
				"Handoff request failed: reassess",
			);
		}, 15_000);
	},
);
