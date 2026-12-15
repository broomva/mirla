import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

const supervisor = readFileSync(
	new URL("./worker.py", import.meta.url),
	"utf8",
);
const failures = new Map([
	[20, "Execution deadline exceeded"],
	[21, "Installation failed"],
	[22, "Pipeline failed"],
	[23, "Unsafe export"],
	[24, "Export limit exceeded"],
]);

// Ignore the user's Docker context, registry credentials and proxy defaults.
export function localDocker(socket: string) {
	if (!socket.startsWith("/") || socket.includes("\0"))
		throw Error("Local Docker socket required");
	function invoke(args: string[], timeout: number, input?: string) {
		return new Promise<string>((resolve, reject) => {
			const child = execFile(
				"docker",
				["--config", "/var/empty", "--host", `unix://${socket}`, ...args],
				{
					env: { PATH: process.env.PATH },
					timeout,
					killSignal: "SIGKILL",
					maxBuffer: 6 * 1024 * 1024,
					encoding: "utf8",
				},
				(error, stdout) => {
					if (!error) return resolve(stdout);
					reject(
						Error(
							error.killed
								? "Docker deadline exceeded"
								: (failures.get(Number(error.code)) ??
										"Local isolated worker unavailable or failed"),
						),
					);
				},
			);
			child.stdin?.on("error", () => {}).end(input);
		});
	}
	return async (image: string, seconds: number, payload: string) => {
		const name = `mirla-${crypto.randomUUID()}`;
		const config = JSON.parse(
			await invoke(
				["image", "inspect", image, "--format", "{{json .Config}}"],
				5000,
			),
		);
		if (Object.keys(config.Volumes ?? {}).length)
			throw Error("Image volumes forbidden");
		try {
			const output = await invoke(
				[
					"run",
					"--rm",
					"--name",
					name,
					"--pull=never",
					"--interactive",
					"--network=none",
					"--read-only",
					"--ipc=none",
					"--log-driver=none",
					"--no-healthcheck",
					"--cap-drop=ALL",
					"--cap-add=SETUID",
					"--cap-add=SETGID",
					"--cap-add=KILL",
					"--security-opt=no-new-privileges",
					"--user=0:0",
					"--workdir=/",
					"--memory=256m",
					"--memory-swap=256m",
					"--cpus=1",
					"--pids-limit=48",
					"--ulimit=nofile=128:128",
					"--ulimit=core=0:0",
					"--tmpfs=/input:rw,nosuid,nodev,noexec,size=16m,mode=0755",
					"--tmpfs=/scratch:rw,nosuid,nodev,size=32m,mode=1777",
					"--tmpfs=/stage:rw,nosuid,nodev,noexec,size=8m,mode=1777",
					"--entrypoint=/usr/bin/timeout",
					image,
					"-s",
					"KILL",
					String(seconds + 2),
					"/usr/bin/python3",
					"-IS",
					"-c",
					supervisor,
				],
				(seconds + 8) * 1000,
				payload,
			);
			return (JSON.parse(output) as string[]).map((v) =>
				Buffer.from(v, "base64"),
			);
		} catch (error) {
			// Also cover a killed CLI or broken attachment. The in-container watchdog
			// still bounds compute if the daemon becomes unreachable.
			await invoke(["rm", "--force", name], 5000).catch(() => {});
			throw error;
		}
	};
}
