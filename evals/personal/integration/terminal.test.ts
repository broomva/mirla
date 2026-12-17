import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { requireProof } from "./worker";

test("local proof requires affirmative storage flags and present identifiers", () => {
	const saved = {
		reopened: true,
		matchesText: true,
		peerBlocked: true,
		operationId: crypto.randomUUID(),
		resultId: crypto.randomUUID(),
	};
	const citation = { verified: true, current: true };
	requireProof(saved, citation);
	for (const field of ["reopened", "matchesText", "peerBlocked"])
		expect(() =>
			requireProof({ ...saved, [field]: "false" }, citation),
		).toThrow("Missing affirmative storage proof");
	for (const field of ["verified", "current"])
		expect(() =>
			requireProof(saved, { ...citation, [field]: "false" }),
		).toThrow("Missing affirmative storage proof");
	for (const field of ["operationId", "resultId"])
		for (const missing of [undefined, null, "", " "])
			expect(() =>
				requireProof({ ...saved, [field]: missing }, citation),
			).toThrow("Missing delivery identifier");
});

const directory = import.meta.dir;
test("synthetic terminal controls", async () => {
	const result = Bun.spawn(
		[
			"python3",
			"-I",
			"-B",
			"-m",
			"unittest",
			"discover",
			"-s",
			directory,
			"-p",
			"test_*.py",
		],
		{ stderr: "inherit" },
	);
	expect(await result.exited).toBe(0);
});
test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"A45/A46 scripted terminal corrects a local reply then stays quiet",
	async () => {
		const child = Bun.spawn(
			["python3", "-I", "-B", join(directory, "terminal.py")],
			{
				env: {
					PATH: process.env.PATH,
					MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
				},
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [code, display, report] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		expect(code).toBe(0);
		expect(display).toBe(
			"Meeting room Juniper, 14:30 UTC.\nMeeting room Willow, 14:30 UTC.\n",
		);
		const rows = report
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(rows.map((r) => r.grade)).toEqual(["passed", "passed", "pending"]);
		expect(rows.every((r) => r.liveContinuity === "pending")).toBeTrue();
		expect(rows.map((r) => r.released)).toEqual(display.split("\n"));
	},
	60000,
);

async function rejectedFrames(line: string) {
	const child = Bun.spawn(
		[process.execPath, "--no-env-file", join(directory, "worker.ts")],
		{
			env: {
				PATH: process.env.PATH,
				MIRLA_TEST_SOCKET: process.env.MIRLA_TEST_SOCKET,
			},
			stdin: new Blob([line]),
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	const [code, output, error] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	expect(code).toBe(1);
	expect(error.trim()).toBe("Synthetic worker replay failed");
	return output;
}

describe.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"terminal request framing",
	() => {
		test("a duplicate command cannot start a terminal journey", async () => {
			const line = `{"session":"${crypto.randomUUID()}","turn":1,"command":"quiet","command":"brief"}\n`;
			expect(await rejectedFrames(line)).toBe("");
		}, 30000);

		test("a blank frame stops the session before correction", async () => {
			const session = crypto.randomUUID();
			const lines = ["brief", "correct", "quiet"].map((command, i) =>
				JSON.stringify({ session, turn: i + 1, command }),
			);
			lines.splice(1, 0, "");
			const output = await rejectedFrames(`${lines.join("\n")}\n`);
			expect(JSON.parse(output)).toMatchObject({
				session,
				turn: 1,
				history: ["brief"],
			});
		}, 30000);
	},
);
