import { expect, test } from "bun:test";
import { join } from "node:path";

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

test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
	"a duplicate command cannot start a terminal journey",
	async () => {
		const line = `{"session":"${crypto.randomUUID()}","turn":1,"command":"quiet","command":"brief"}\n`;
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
		expect(output).toBe("");
		expect(error.trim()).toBe("Synthetic worker replay failed");
	},
	30000,
);
