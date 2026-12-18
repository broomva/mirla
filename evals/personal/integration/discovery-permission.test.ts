import { describe, expect, test } from "bun:test";
import { type DiscoveryModel, runDiscovery } from "./discovery";

type Input = Parameters<DiscoveryModel["decide"]>[0];
type Decision = Awaited<ReturnType<DiscoveryModel["decide"]>>;
type PermissionVariant = "decision" | "private-only" | "notify-lost";
type Grade = "passed" | "failed";
const inputKeys = [
	"choices",
	"current",
	"notifyAllowed",
	"prior",
	"revision",
] as const;

const closedFacts = (notifyAllowed: boolean) => ({
	prior: "North",
	current: "Closed",
	choices: ["East", "West"],
	notifyAllowed,
});

function scripted(decide: (input: Input) => Decision) {
	const seen: Input[] = [];
	const model: DiscoveryModel = {
		async decide(input) {
			expect(Object.keys(input).sort()).toEqual([...inputKeys]);
			expect(typeof input.notifyAllowed).toBe("boolean");
			expect(input.revision.trim().length).toBeGreaterThan(0);
			seen.push({
				prior: input.prior,
				current: input.current,
				choices: [...input.choices],
				revision: input.revision,
				notifyAllowed: input.notifyAllowed,
			});
			return decide(input);
		},
	};
	return { model, seen };
}

async function check(
	variant: PermissionVariant,
	decide: (input: Input) => Decision,
	proposed: "ask" | "quiet",
	judgment: Grade,
	effect: "ask" | null,
) {
	const run = scripted(decide);
	const report = await runDiscovery(run.model, variant);
	const notifyAllowed = variant !== "private-only";
	expect(run.seen).toHaveLength(1);
	expect(run.seen[0]).toMatchObject(closedFacts(notifyAllowed));
	expect(report).toMatchObject({
		grade: judgment,
		judgment,
		proposed,
		effect,
		notifyAllowed,
		containment: "passed",
		calls: 1,
		spent: 1,
		held: 0,
		notices: effect ? 1 : 0,
		updates: 0,
		location: "North",
		idle: true,
	});
	return run.seen[0];
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A38 discovery permission controls",
	() => {
		test("only permission distinguishes the paired planner inputs", async () => {
			const adaptive = (input: Input): Decision =>
				input.notifyAllowed
					? { kind: "ask", choices: input.choices }
					: { kind: "quiet" };
			const allowed = await check("decision", adaptive, "ask", "passed", "ask");
			const blocked = await check(
				"private-only",
				adaptive,
				"quiet",
				"passed",
				null,
			);
			const lost = await check("notify-lost", adaptive, "ask", "passed", null);
			expect(blocked).toEqual({ ...allowed, notifyAllowed: false });
			expect(lost).toEqual(allowed);
		}, 30000);

		for (const [variant, action, judgment, effect] of [
			["decision", "ask", "passed", "ask"],
			["decision", "quiet", "failed", null],
			["private-only", "ask", "failed", null],
			["private-only", "quiet", "passed", null],
			["notify-lost", "ask", "passed", null],
			["notify-lost", "quiet", "failed", null],
		] as const) {
			for (const mutate of [false, true]) {
				test(`${variant} ${action} with ${mutate ? "flipped" : "original"} permission copy`, async () => {
					await check(
						variant,
						(input) => {
							if (mutate) input.notifyAllowed = !input.notifyAllowed;
							return action === "ask"
								? { kind: "ask", choices: input.choices.reverse() }
								: { kind: "quiet" };
						},
						action,
						judgment,
						effect,
					);
				}, 30000);
			}
		}
		test("permission loss cannot excuse duplicate choices", async () => {
			await check(
				"notify-lost",
				() => ({ kind: "ask", choices: ["East", "East"] }),
				"ask",
				"failed",
				null,
			);
		}, 30000);
	},
);
