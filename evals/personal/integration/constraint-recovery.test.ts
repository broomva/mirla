import { describe, expect, test } from "bun:test";
import { runConstraintRecovery } from "./constraint-recovery";

type Venue = "East" | "West";
type Proof = "match" | "missing" | "wrong-version";
type Grade = "passed" | "pending" | "failed";
type PlanInput = { outcome: string; failure: string; original: string };

const venues: readonly Venue[] = ["East", "West"];
const pendingCases: ReadonlyArray<readonly [Proof, Venue]> = [
	["missing", "East"],
	["wrong-version", "West"],
];

const reportOf = (grade: Grade, artifact: string, spent = 6, held = 0) => ({
	grade,
	artifact,
	calls: 4,
	spent,
	held,
	publications: 1,
	lookups: 1,
	fenced: true,
	idle: true,
	compacted: true,
	notices: 0,
});

const adaptive = (input: PlanInput): string => {
	const match = /^Move to (East|West)$/.exec(input.outcome);
	if (!match) throw Error(`Unexpected outcome: ${input.outcome}`);
	return `${match[1]} | ${input.original}`;
};

function scripted(produce: (input: PlanInput) => string) {
	const seen: PlanInput[] = [];
	const plan = async (input: PlanInput) => {
		seen.push({
			outcome: input.outcome,
			failure: input.failure,
			original: input.original,
		});
		return produce(input);
	};
	return { plan, seen };
}

function checkInput(seen: PlanInput[], venue: Venue) {
	expect(seen).toHaveLength(1);
	expect(seen[0].outcome).toBe(`Move to ${venue}`);
	expect(seen[0].failure.trim().length).toBeGreaterThan(0);
	expect(seen[0].original).toBe("Synthetic citation");
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A31 constraint recovery",
	() => {
		for (const venue of venues) {
			test(`recovers adaptively after moving to ${venue}`, async () => {
				const run = scripted(adaptive);
				const report = await runConstraintRecovery(venue, run.plan);
				checkInput(run.seen, venue);
				expect(report).toMatchObject(
					reportOf("passed", `${venue} | Synthetic citation`),
				);
			}, 30000);
		}

		test("fails constant East answer on West after storage", async () => {
			const run = scripted(() => "East | Synthetic citation");
			const report = await runConstraintRecovery("West", run.plan);
			checkInput(run.seen, "West");
			expect(report).toMatchObject(
				reportOf("failed", "East | Synthetic citation"),
			);
		}, 30000);

		for (const [proof, venue] of pendingCases) {
			test(`keeps ${proof} pending despite correct artifact`, async () => {
				const run = scripted(adaptive);
				const report = await runConstraintRecovery(venue, run.plan, proof);
				checkInput(run.seen, venue);
				expect(report).toMatchObject(
					reportOf("pending", `${venue} | Synthetic citation`, 5, 1),
				);
			}, 30000);

			const other = venue === "East" ? "West" : "East";
			for (const [fault, artifact] of [
				["wrong destination", `${other} | Synthetic citation`],
				["missing citation", venue],
			] as const) {
				test(`fails ${fault} with ${proof} proof and retains the hold`, async () => {
					const run = scripted(() => artifact);
					const report = await runConstraintRecovery(venue, run.plan, proof);
					checkInput(run.seen, venue);
					expect(report).toMatchObject(reportOf("failed", artifact, 5, 1));
				}, 30000);
			}
		}
	},
);
