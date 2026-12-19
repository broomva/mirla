import { expect, test } from "bun:test";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import type { Context } from "../../../packages/runtime";
import { digest } from "../../../packages/sandbox";
import { runSeededRepair } from "./repair";
import { broken, repaired } from "./repair-examples";
import { generatedCases } from "./repair-generated";
import { fixedCases } from "./repair-grade";

const socket = process.env.MIRLA_DOCKER_SOCKET;
const image = process.env.MIRLA_TEST_IMAGE;
const local = test.skipIf(!process.env.MIRLA_TEST_SOCKET || !socket || !image);
const seed = 482719351;
const generatedFamilies = ["boundary", "changed", "regression"] as const;
const pendingFamily = { status: "pending" as const, checked: 0, failures: [] };

const fixedEntries = [
	...fixedCases.visible,
	...fixedCases.boundary,
	...fixedCases.changed,
	...fixedCases.regression,
];

const tailored = `const known = new Map(${JSON.stringify(fixedEntries)});
module.exports = function parse(text) {
  return typeof text === "string" && known.has(text) ? known.get(text) : null;
};
`;

function computer() {
	if (!socket || !image) throw Error("Local Docker required");
	return { socket, image, seconds: 15, bytes: 16384 };
}

async function replay(
	source: string,
	options: Parameters<typeof runSeededRepair>[3] = {},
) {
	const seen: Context[] = [];
	const model = scripted((ctx) => {
		seen.push(structuredClone(ctx));
		if (ctx.evidence.length) return wait;
		const code = `test -s /input/0 && printf %s '${Buffer.from(source).toString("base64")}' | base64 -d > /stage/0`;
		return call("computer.run", {
			code,
			inputs: JSON.parse(ctx.assignment.inputs.pins),
		});
	});
	const result = await runSeededRepair(computer(), model, seed, options);
	expect(seen.length).toBe(result.calls);
	const examples = Object.values(generatedCases(seed)).flat();
	for (const ctx of seen) {
		const { pins, visible, source: input } = ctx.assignment.inputs;
		expect(Object.keys(ctx.assignment.inputs).sort()).toEqual([
			"pins",
			"source",
			"visible",
		]);
		expect(input).toBe(broken);
		expect(JSON.parse(visible)).toEqual(fixedCases.visible);
		expect(JSON.parse(pins)).toEqual([
			{ revisionId: expect.any(String), sha256: digest(broken) },
		]);
		const context = JSON.stringify(ctx);
		expect(context).not.toContain(String(seed));
		for (const [text] of examples)
			expect(context).not.toContain(JSON.stringify(text));
	}
	return result;
}

for (const [name, source] of [
	["general", repaired],
	["fixed lookup", tailored],
] as const) {
	local(
		`A34 seeded repair: ${name}`,
		async () => {
			expect(fixedEntries).toHaveLength(31);
			const result = await replay(source);
			expect(result).toMatchObject({
				status: "passed",
				calls: 2,
				spent: 3,
				held: 0,
				budget: 5,
				sha256: digest(source),
				grade: { checked: 31, failures: [] },
				generated: { seed },
			});
			if (result.status === "stopped") throw Error("No stored repair");
			expect(result.revisionId).not.toBe(result.source.revisionId);
			const examples = generatedCases(seed);
			for (const family of generatedFamilies) {
				// The lookup falls back to null on every unfamiliar input.
				const failures =
					source === tailored
						? examples[family].flatMap(([, n], i) => (n === null ? [] : [i]))
						: [];
				if (source === tailored) expect(failures).toHaveLength(16);
				expect(result.generated[family]).toEqual({
					status: source === tailored ? "failed" : "passed",
					checked: examples[family].length,
					failures,
				});
			}
		},
		60000,
	);
}

for (const [mode, options, expected] of [
	[
		"withdraw",
		{ budget: 3, withdrawBeforePublish: true },
		{ reason: "withdrawn", calls: 2, spent: 3, budget: 3 },
	],
	[
		"budget",
		{ budget: 2 },
		{ reason: "budget", calls: 1, spent: 1, budget: 2 },
	],
] as const) {
	local(
		`A34 seeded repair pending without publication: ${mode}`,
		async () => {
			const result = await replay(repaired, options);
			expect(result).toMatchObject({
				status: "stopped",
				...expected,
				held: 0,
				baseline: { visible: true, boundary: false, changed: false },
			});
			expect(result.generated).toEqual({
				seed,
				boundary: pendingFamily,
				changed: pendingFamily,
				regression: pendingFamily,
			});
			if (mode === "withdraw") expect(result.operation).toBeDefined();
			else expect(result.operation).toBeUndefined();
		},
		60000,
	);
}
