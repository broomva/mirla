import { expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const fixture = `
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";

test("intentional failure", () => {
    writeFileSync("socket", process.env.MIRLA_TEST_SOCKET ?? "");
    expect(1).toBe(2);
});
`;

for (const [mode, phase] of [
	["fast", "service-free tests"],
	["full", "tests with PostgreSQL"],
] as const) {
	test.skipIf(mode === "full" && !process.env.MIRLA_TEST_SOCKET)(
		`runner reports ${phase} failures and cleans up`,
		() => {
			const cwd = mkdtempSync(join(tmpdir(), "mirla-check-"));
			try {
				// Isolate the runner from this repository's own Turbo test task.
				const bin = join(cwd, "node_modules/.bin");
				mkdirSync(bin, { recursive: true });
				for (const tool of ["turbo", "biome", "tsc"])
					writeFileSync(join(bin, tool), "#!/bin/sh\nexit 0\n", {
						mode: 0o700,
					});
				writeFileSync(join(cwd, "fixture.test.ts"), fixture);
				const result = Bun.spawnSync(
					[
						"bash",
						join(import.meta.dir, "../scripts/check.sh"),
						mode,
						"./fixture.test.ts",
					],
					{ cwd },
				);
				const stderr = result.stderr.toString();
				expect(result.exitCode).toBe(1);
				expect(stderr).toContain("intentional failure");
				const socket = readFileSync(join(cwd, "socket"), "utf8");
				if (mode === "full") {
					expect(socket).toMatch(/^\/tmp\/mirla\.[a-f0-9]{32}$/);
					expect(existsSync(socket)).toBeFalse();
				} else expect(socket).toBe("");
				expect(stderr).toContain(`check: ${phase} failed.`);
				expect(stderr).toContain("rerun the same command");
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		},
		30000,
	);
}

test("Eve runner rejects a failed Node probe even when it reports 26", () => {
	const cwd = mkdtempSync(join(tmpdir(), "mirla-node-probe-"));
	try {
		const bin = join(cwd, "node_modules/.bin");
		mkdirSync(bin, { recursive: true });
		for (const tool of ["turbo", "biome", "tsc", "node"])
			writeFileSync(join(bin, tool), "#!/bin/sh\necho 26\nexit 1\n", {
				mode: 0o700,
			});
		const result = Bun.spawnSync(
			["bash", join(import.meta.dir, "../scripts/check.sh"), "eve"],
			{ cwd, env: { PATH: `${bin}:${process.env.PATH}` } },
		);
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain(
			"check: prerequisites failed. Could not determine the Node version",
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
