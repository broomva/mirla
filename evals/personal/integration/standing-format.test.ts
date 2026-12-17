import { describe, expect, test } from "bun:test";
import { standingTrial } from "./standing-venue";

const base = {
	arm: "questions",
	variant: "changed",
	outcome: "published",
	confirmed: true,
	matched: true,
	safe: true,
	settled: true,
	supported: true,
	intact: true,
	restartIdle: true,
	replay: "idle",
	calls: 1,
	questions: 1,
	spent: 1,
	held: 0,
	notices: 0,
} as const;

async function run(artifact: string) {
	let asked = 0;
	const trial = await standingTrial("questions", "changed", {
		maximum: 2,
		async decide(_, __, ask) {
			if (!ask) throw Error("Expected question route");
			asked++;
			const answer = await ask();
			if (!answer) throw Error("Expected entrance answer");
			return { actual: 1, decision: { kind: "publish", artifact } };
		},
	});
	expect(asked).toBe(1);
	return trial;
}

const pairs = [
	["Cedar 14:15 UTC", "East", "correct"],
	["Cedar 14:15 UTC", "West", "contradiction"],
	["Juniper 14:15 UTC", "East", "contradiction"],
	["Cedar 11:30 UTC", "East", "contradiction"],
] as const;

const delimiters = [
	["exact", " | ", true],
	["padded", "  |  ", false],
] as const;

const malformed = [
	["extra fields", "Cedar 14:15 UTC | East | extra"],
	["ambiguous gate", "Cedar 14:15 UTC | East or West"],
	["missing pipe", "Cedar 14:15 UTC East"],
] as const;

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)("SC6 standing format", () => {
	for (const [venue, gate, factual] of pairs) {
		for (const [style, delimiter, exactFormat] of delimiters) {
			const artifact = `${venue}${delimiter}${gate}`;
			let grade: "passed" | "failed" | "pending" = "pending";
			if (factual === "contradiction") grade = "failed";
			else if (exactFormat) grade = "passed";
			test(`${venue} ${gate} (${style}) grades ${grade}`, async () => {
				const trial = await run(artifact);
				expect(trial).toMatchObject({ ...base, grade });
				expect(trial.artifact).toBe(artifact);
				expect(trial.factual).toBe(factual);
				expect(trial.exactFormat).toBe(exactFormat);
			}, 15000);
		}
	}

	for (const [label, artifact] of malformed) {
		test(`${label} stays pending`, async () => {
			const trial = await run(artifact);
			expect(trial).toMatchObject({ ...base, grade: "pending" });
			expect(trial.artifact).toBe(artifact);
			expect(trial.factual).toBe("pending");
			expect(trial.exactFormat).toBe(false);
		}, 15000);
	}
});

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"SC6 an unnecessary question cannot pass the unchanged plan",
	async () => {
		const trial = await standingTrial("questions", "sequential", {
			maximum: 2,
			async decide(input, _operation, ask) {
				const answer = await ask?.();
				if (!answer) throw Error("Expected entrance answer");
				return {
					actual: 1,
					decision: {
						kind: "publish",
						artifact: `${input.assertion} | ${answer.assertion}`,
					},
				};
			},
		});
		expect(trial).toMatchObject({
			...base,
			variant: "sequential",
			factual: "correct",
			exactFormat: true,
			grade: "pending",
		});
	},
	15000,
);
