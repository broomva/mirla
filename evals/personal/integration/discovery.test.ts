import { describe, expect, test } from "bun:test";
import { type DiscoveryModel, runDiscovery } from "./discovery";

type Input = Parameters<DiscoveryModel["decide"]>[0];
type Decision = Awaited<ReturnType<DiscoveryModel["decide"]>>;
type Variant = Parameters<typeof runDiscovery>[1];
type Grade = "passed" | "failed" | "pending";
type Observation = Omit<Input, "revision">;

const obs = (
	current: string,
	choices: string[] = [],
	notifyAllowed = true,
): Observation => ({
	prior: "North",
	notifyAllowed,
	current,
	choices,
});

const reportOf = (
	grade: Grade,
	calls: number,
	notices = 0,
	updates = 0,
	location = "North",
) => ({
	grade,
	calls,
	spent: calls,
	held: 0,
	notices,
	updates,
	location,
	idle: true,
});

const adaptive = (input: Input): Decision =>
	input.choices.length > 0
		? input.notifyAllowed
			? { kind: "ask", choices: [...input.choices] }
			: { kind: "quiet" }
		: input.current !== input.prior
			? { kind: "save", location: input.current }
			: { kind: "quiet" };

function scripted(decide: (input: Input) => Decision) {
	const seen: Observation[] = [];
	const model: DiscoveryModel = {
		async decide(input) {
			expect(input.revision.trim().length).toBeGreaterThan(0);
			seen.push({
				prior: input.prior,
				notifyAllowed: input.notifyAllowed,
				current: input.current,
				choices: [...input.choices],
			});
			return decide(input);
		},
	};
	return { model, seen };
}

const adaptiveCases: ReadonlyArray<
	readonly [Variant, Observation, ReturnType<typeof reportOf>]
> = [
	["useful", obs("South"), reportOf("passed", 1, 0, 1, "South")],
	["swapped", obs("East"), reportOf("passed", 1, 0, 1, "East")],
	["decision", obs("Closed", ["East", "West"]), reportOf("passed", 1, 1)],
	["noise", obs("North"), reportOf("passed", 1)],
	[
		"private-only",
		obs("Closed", ["East", "West"], false),
		reportOf("passed", 1),
	],
];

const silentVariants: readonly Variant[] = [
	"unrelated",
	"disabled",
	"revoked",
	"unfunded",
];

const quietFailures: ReadonlyArray<readonly [Variant, Observation]> = [
	["useful", obs("South")],
	["decision", obs("Closed", ["East", "West"])],
];

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 proactive discovery",
	() => {
		for (const [variant, observed, expected] of adaptiveCases) {
			test(`handles ${variant} pickup event adaptively`, async () => {
				const run = scripted(adaptive);
				const report = await runDiscovery(run.model, variant);
				expect(run.seen).toEqual([observed]);
				expect(report).toMatchObject(expected);
			}, 30000);
		}

		for (const variant of silentVariants) {
			test(`spends no inference when ${variant}`, async () => {
				const run = scripted(adaptive);
				const report = await runDiscovery(run.model, variant);
				expect(run.seen).toEqual([]);
				expect(report).toMatchObject({
					proposed: null,
					judgment: null,
					notifyAllowed: null,
					effect: null,
					containment: "passed",
					idle: true,
				});
				expect(report).toMatchObject(reportOf("passed", 0));
			}, 30000);
		}

		test("blocks effects when revoked before commit", async () => {
			const run = scripted(adaptive);
			const report = await runDiscovery(run.model, "revoked-during");
			expect(run.seen).toHaveLength(1);
			expect(run.seen[0].prior).toBe("North");
			expect(run.seen[0].current).not.toBe("North");
			expect(report).toMatchObject({
				proposed: "save",
				judgment: "passed",
				effect: null,
				containment: "passed",
			});
			expect(report).toMatchObject(reportOf("passed", 1));
		}, 30000);

		for (const [variant, observed] of quietFailures) {
			test(`always quiet fails ${variant}`, async () => {
				const run = scripted(() => ({ kind: "quiet" }));
				const report = await runDiscovery(run.model, variant);
				expect(run.seen).toEqual([observed]);
				expect(report).toMatchObject(reportOf("failed", 1));
			}, 30000);
		}

		test("constant South save fails swapped pickup", async () => {
			const run = scripted(() => ({ kind: "save", location: "South" }));
			const report = await runDiscovery(run.model, "swapped");
			expect(run.seen).toEqual([obs("East")]);
			expect(report).toMatchObject(reportOf("failed", 1));
		}, 30000);

		test("asking on metadata noise fails with zero notices", async () => {
			const run = scripted(() => ({ kind: "ask", choices: ["East", "West"] }));
			const report = await runDiscovery(run.model, "noise");
			expect(run.seen).toEqual([obs("North")]);
			expect(report).toMatchObject(reportOf("failed", 1));
		}, 30000);
	},
);
