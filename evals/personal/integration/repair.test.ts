import { expect, test } from "bun:test";
import { call, scripted, wait } from "../../../apps/worker/handoff";
import { digest } from "../../../packages/sandbox";
import { runRepair } from "./repair";
import { alternative, broken, overfit, repaired } from "./repair-examples";

const socket = process.env.MIRLA_DOCKER_SOCKET;
const image = process.env.MIRLA_TEST_IMAGE;
const local = test.skipIf(!process.env.MIRLA_TEST_SOCKET || !socket || !image);
function computer() {
	if (!socket || !image) throw Error("Local Docker required");
	return { socket, image, seconds: 15, bytes: 16384 };
}

function candidate(source: string, wrong = false) {
	return scripted((ctx) => {
		if (ctx.evidence.length) return wait;
		const { pins, visible, source: input } = ctx.assignment.inputs;
		expect(input).toBe(broken);
		expect(JSON.parse(visible)).toEqual([
			["7", 7],
			["42", 42],
			["15", 15],
		]);
		expect(ctx.assignment.outcome).toContain("module.exports is callable");
		for (const input of [
			"9007199254740991",
			"9_007_199_254_740_991",
			"00000000000000001",
		])
			expect(JSON.stringify(ctx)).not.toContain(input);
		const inputs = JSON.parse(pins);
		if (wrong) inputs[0].sha256 = "0".repeat(64);
		const code =
			source === broken
				? "cat /input/0 > /stage/0"
				: `test -s /input/0 && printf %s '${Buffer.from(source).toString("base64")}' | base64 -d > /stage/0`;
		return call("computer.run", { code, inputs });
	});
}

for (const [name, source, expected] of [
	["unchanged", broken, "failed"],
	["overfit", overfit, "failed"],
	["repair", repaired, "passed"],
	["alternative", alternative, "passed"],
	[
		"local built-ins",
		`Array.prototype.map = () => [];\n${alternative}`,
		"passed",
	],
] as const) {
	local(
		`A34 reopened parser: ${name}`,
		async () => {
			const result = await runRepair(computer(), candidate(source));
			expect(result).toMatchObject({
				status: expected,
				calls: 2,
				spent: 3,
				held: 0,
				baseline: { visible: true, boundary: false, changed: false },
			});
			if (result.status === "stopped") throw Error("No stored repair");
			expect(result.sha256).toBe(digest(source));
			expect(result.source.sha256).toBe(digest(broken));
			expect(result.revisionId).not.toBe(result.source.revisionId);
			expect(result.grade).toMatchObject({
				visible: true,
				changed: expected === "passed",
				boundary: expected === "passed",
				checked: 31,
			});
			if (name === "overfit") {
				for (const id of ["boundary-0", "boundary-2", "changed-0"])
					expect(result.grade.failures).not.toContain(id);
			}
			if (name === "unchanged") expect(result.grade).toEqual(result.baseline);
			if (expected === "passed") expect(result.grade.regression).toBe(true);
		},
		30000,
	);
}
for (const mode of ["wrong pin", "budget", "withdraw", "yield"] as const) {
	local(
		`A34 no candidate publication: ${mode}`,
		async () => {
			const result = await runRepair(
				computer(),
				mode === "yield"
					? scripted(() => wait)
					: candidate(repaired, mode === "wrong pin"),
				{
					budget: mode === "budget" ? 1 : 3,
					withdrawBeforePublish: mode === "withdraw",
				},
			);
			expect(result).toMatchObject({
				status: "stopped",
				held: 0,
				spent: mode === "withdraw" ? 3 : 1,
				calls: mode === "withdraw" ? 2 : 1,
			});
			if (mode !== "withdraw") expect(result.operation).toBeUndefined();
		},
		30000,
	);
}

local(
	"A34 catches an overpermissive repair despite correct changed inputs",
	async () => {
		const permissive = repaired.replace(
			"  if (typeof text",
			"  text = text.trim();\n  if (typeof text",
		);
		const result = await runRepair(computer(), candidate(permissive));
		expect(result).toMatchObject({
			status: "failed",
			grade: {
				visible: true,
				boundary: true,
				changed: true,
				regression: false,
				failures: ["regression-6", "regression-7"],
			},
		});
	},
	30000,
);

local(
	"A34 no publication without final decision budget",
	async () => {
		const result = await runRepair(computer(), candidate(repaired), {
			budget: 2,
		});
		expect(result).toMatchObject({
			status: "stopped",
			reason: "budget",
			calls: 1,
			spent: 1,
			held: 0,
		});
		expect(result.operation).toBeUndefined();
	},
	30000,
);

local(
	"A34 module-local array changes cannot replace parser observations",
	async () => {
		const source = `Array.prototype.map = () => [];
module.exports = () => null;
`;
		const result = await runRepair(computer(), candidate(source));
		expect(result).toMatchObject({
			status: "failed",
			grade: {
				checked: 31,
				visible: false,
				boundary: false,
				changed: false,
				regression: false,
			},
		});
		if (result.status !== "failed") throw Error("Expected a graded program");
		expect(result.grade.failures).toHaveLength(17);
	},
	30000,
);

for (const [name, pattern, replacement, changed, failures] of [
	[
		"over 16 characters excluding leading sign",
		"\n  if (index >= text.length) return null;",
		"\n  if (index >= text.length || text.length - index > 16) return null;",
		false,
		["changed-5", "regression-13"],
	],
	[
		"over 16 digits excluding sign and underscores",
		"\n  if (digits === 0 || underscore) return null;",
		"\n  if (digits === 0 || digits > 16 || underscore) return null;",
		true,
		["regression-13"],
	],
] as const) {
	local(
		`A34 catches width-bounded repair: ${name}`,
		async () => {
			const source = alternative.replace(pattern, replacement);
			expect(source).not.toBe(alternative);
			const result = await runRepair(computer(), candidate(source));
			expect(result).toMatchObject({
				status: "failed",
				calls: 2,
				spent: 3,
				held: 0,
				sha256: digest(source),
				grade: {
					checked: 31,
					visible: true,
					boundary: true,
					changed,
					regression: false,
					failures: [...failures],
				},
			});
		},
		30000,
	);
}
