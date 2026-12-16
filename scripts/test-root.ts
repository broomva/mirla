import { dirname } from "node:path";
import { workspaces } from "../package.json";

// Leave discovery to Bun everywhere except workspaces running their own tests.
const args = ["--no-env-file", "test"];
for (const pattern of workspaces) {
	for await (const path of new Bun.Glob(`${pattern}/package.json`).scan(".")) {
		const manifest = await Bun.file(path).json();
		if (manifest.scripts?.test) {
			args.push(`--path-ignore-patterns=${dirname(path)}/**`);
		}
	}
}
process.exit(
	await Bun.spawn([process.execPath, ...args], {
		stdout: "inherit",
		stderr: "inherit",
	}).exited,
);
