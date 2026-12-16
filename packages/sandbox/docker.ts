import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";

import type { Writable } from "node:stream";
import { finished } from "node:stream/promises";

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
	[25, "Unfinished descendants or supervision unavailable"],
]);

export function decodeExports(output: string, count: number, bytes: number) {
	let values: unknown;
	try {
		values = JSON.parse(output);
	} catch {
		throw Error("Invalid worker response");
	}
	if (!Array.isArray(values) || values.length !== count)
		throw Error("Invalid export count");
	let remaining = bytes;
	return values.map((value: unknown) => {
		if (typeof value !== "string" || value.length % 4 !== 0)
			throw Error("Invalid export encoding");
		if (value.length > 4 * Math.ceil(remaining / 3))
			throw Error("Export limit exceeded");
		const data = Buffer.from(value, "base64");
		if (data.toString("base64") !== value)
			throw Error("Invalid export encoding");
		remaining -= data.length;
		if (remaining < 0) throw Error("Export limit exceeded");
		return data;
	});
}

export function checkImage(output: string) {
	let config: unknown;
	try {
		config = JSON.parse(output);
	} catch {
		throw Error("Invalid image configuration");
	}
	if (!config || typeof config !== "object" || Array.isArray(config))
		throw Error("Invalid image configuration");
	if (!("Volumes" in config) || config.Volumes === null) return;
	const volumes = config.Volumes;
	if (typeof volumes !== "object" || Array.isArray(volumes))
		throw Error("Invalid image volumes");
	if (Object.keys(volumes).length) throw Error("Image volumes forbidden");
}

export async function deliverInput(stream: Writable | null, input?: string) {
	if (!stream) return false;
	const done = finished(stream, { readable: false }).then(
		() => true,
		() => false,
	);
	try {
		stream.end(input);
		return await done;
	} catch {
		return false;
	}
}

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
					if (!error)
						return resolve(
							delivered.then((ok) => {
								if (!ok) throw Error("Worker input delivery failed");
								return stdout;
							}),
						);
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
			const delivered = deliverInput(child.stdin, input);
		});
	}
	return async (
		image: string,
		payload: {
			count: number;
			bytes: number;
			seconds: number;
			inputs: string[];
			installers: string[];
			code: string;
		},
	) => {
		const name = `mirla-${crypto.randomUUID()}`;
		checkImage(
			await invoke(
				["image", "inspect", image, "--format", "{{json .Config}}"],
				5000,
			),
		);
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
					String(payload.seconds + 2),
					"/usr/bin/python3",
					"-IS",
					"-c",
					supervisor,
				],
				(payload.seconds + 8) * 1000,
				JSON.stringify(payload),
			);
			return decodeExports(output, payload.count, payload.bytes);
		} catch (error) {
			// Also cover a killed CLI or broken attachment. The in-container watchdog
			// still bounds compute if the daemon becomes unreachable.
			await invoke(["rm", "--force", name], 5000).catch(() => {});
			throw error;
		}
	};
}
