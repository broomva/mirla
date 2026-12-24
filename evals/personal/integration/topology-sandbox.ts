// Portable local sandbox runner and disposable Unix-socket bridges for
// split control/worker and simulated remote controller + local sandbox topologies.
// No external network ports, no inherited secrets, all temp files/sockets cleaned up.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Receipt as BrokerReceipt,
	createBroker,
} from "../../../packages/capabilities/broker";
import type { Execution } from "../../../packages/identity";
import { digest, run as runDockerSandbox } from "../../../packages/sandbox";
import { containsCredentialMarker } from "./topology-verify";

export interface LocalSandboxInput {
	revisionId: string;
	sha256: string;
}

export interface LocalSandboxRequest {
	code: string;
	inputs: LocalSandboxInput[];
	exports: number;
}

export interface LocalSandboxPolicy {
	execution: Execution;
	authorize: (
		execution: Readonly<Execution>,
		revisions: readonly string[],
	) => Promise<boolean>;
	read: (revisionId: string) => Promise<Uint8Array>;
	seconds: number;
	bytes: number;
}

export interface LocalSandboxResult {
	mode: "local_process_simulation" | "real_local_docker";
	exports: Buffer[];
	envSnapshot: Record<string, string>;
	pid: number | null;
}

const SAFE_REVISION = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/;
const SAFE_SHA = /^[a-f0-9]{64}$/;
const SAFE_IMAGE = /^sha256:[a-f0-9]{64}$/;

function shortUnixSocket(prefix: string): string {
	// Keep path well under macOS 104-byte Unix domain socket sun_path limit.
	return join("/tmp", `${prefix}-${randomBytes(6).toString("hex")}.sock`);
}

function unlinkQuiet(path: string) {
	try {
		if (existsSync(path)) unlinkSync(path);
	} catch {
		// Best-effort cleanup of disposable socket.
	}
}

export function realDockerConfigured(): {
	socket: string;
	image: string;
} | null {
	const socket = process.env.MIRLA_DOCKER_SOCKET;
	const image = process.env.MIRLA_TEST_IMAGE;
	if (
		socket?.startsWith("/") &&
		!socket.includes("\0") &&
		existsSync(socket) &&
		image &&
		SAFE_IMAGE.test(image)
	) {
		return { socket, image };
	}
	return null;
}

// Runs workspace-pinned computation under the packages/sandbox policy contract:
// authorize before prep, before launch, and before output release; verify SHA-256
// of every input; never inherit host or broker credentials into the child env.
export async function runLocalSandboxTask(
	policy: LocalSandboxPolicy,
	task: LocalSandboxRequest,
): Promise<LocalSandboxResult> {
	if (!policy.execution.agentId || !policy.execution.agentRevision) {
		throw Error("Missing sandbox assignment");
	}
	if (
		!Number.isSafeInteger(policy.seconds) ||
		policy.seconds <= 0 ||
		policy.seconds > 30 ||
		!Number.isSafeInteger(policy.bytes) ||
		policy.bytes <= 0 ||
		policy.bytes > 2 * 1024 * 1024 ||
		!Number.isSafeInteger(task.exports) ||
		task.exports < 1 ||
		task.exports > 8
	) {
		throw Error("Invalid sandbox request");
	}

	const revisions = task.inputs.map((item) => {
		if (!SAFE_REVISION.test(item.revisionId)) throw Error("Invalid reference");
		if (!SAFE_SHA.test(item.sha256)) throw Error("Invalid digest");
		return item.revisionId;
	});

	if (!(await policy.authorize(structuredClone(policy.execution), revisions))) {
		throw Error("Sandbox access denied");
	}

	const docker = realDockerConfigured();
	if (docker) {
		const dockerResult = await runDockerSandbox(
			{
				execution: policy.execution,
				authorize: policy.authorize,
				read: policy.read,
				installer: async () => null,
				socket: docker.socket,
				image: docker.image,
				seconds: policy.seconds,
				bytes: policy.bytes,
			},
			{
				code: task.code,
				inputs: task.inputs,
				packages: [],
				exports: task.exports,
			},
		);
		return {
			mode: "real_local_docker",
			exports: dockerResult.outputs,
			envSnapshot: { PATH: "/usr/bin:/bin", HOME: "/scratch" },
			pid: null,
		};
	}

	const resolvedInputs: Buffer[] = [];
	for (const input of task.inputs) {
		const bytes = await policy.read(input.revisionId);
		if (!(bytes instanceof Uint8Array)) throw Error("Invalid sandbox bytes");
		if (digest(bytes) !== input.sha256) throw Error("Integrity mismatch");
		resolvedInputs.push(Buffer.from(bytes));
	}

	if (!(await policy.authorize(structuredClone(policy.execution), revisions))) {
		throw Error("Sandbox access denied");
	}

	const root = mkdtempSync(join(tmpdir(), "mt-sbx-"));
	const inputDir = join(root, "input");
	const scratchDir = join(root, "scratch");
	const stageDir = join(root, "stage");
	const scriptPath = join(root, "task.sh");
	mkdirSync(inputDir, { mode: 0o700 });
	mkdirSync(scratchDir, { mode: 0o700 });
	mkdirSync(stageDir, { mode: 0o700 });

	const envSnapshot: Record<string, string> = {
		PATH: "/usr/bin:/bin",
		HOME: scratchDir,
		LC_ALL: "C",
		MIRLA_SANDBOX_INPUT: inputDir,
		MIRLA_SANDBOX_SCRATCH: scratchDir,
		MIRLA_SANDBOX_STAGE: stageDir,
	};

	try {
		for (let i = 0; i < resolvedInputs.length; i++) {
			const file = join(inputDir, String(i));
			writeFileSync(file, resolvedInputs[i], { mode: 0o400 });
		}
		const wrapped = `set -euo pipefail
${task.code}
`;
		writeFileSync(scriptPath, wrapped, { mode: 0o500 });

		const childPid = await new Promise<number | null>((resolve, reject) => {
			const child = execFile(
				"/bin/bash",
				[scriptPath],
				{
					cwd: scratchDir,
					env: envSnapshot,
					timeout: policy.seconds * 1000,
					killSignal: "SIGKILL",
					maxBuffer: policy.bytes,
				},
				(error) => {
					if (!error) return resolve(child.pid ?? null);
					if (error.killed) return reject(Error("Execution deadline exceeded"));
					reject(Error("Pipeline failed"));
				},
			);
		});

		const outputs: Buffer[] = [];
		let totalBytes = 0;
		for (let i = 0; i < task.exports; i++) {
			const outPath = join(stageDir, String(i));
			if (!existsSync(outPath)) throw Error("Invalid export count");
			const bytes = readFileSync(outPath);
			totalBytes += bytes.byteLength;
			if (totalBytes > policy.bytes) throw Error("Export limit exceeded");
			outputs.push(bytes);
		}

		if (
			!(await policy.authorize(structuredClone(policy.execution), revisions))
		) {
			throw Error("Sandbox access denied");
		}

		return {
			mode: "local_process_simulation",
			exports: outputs,
			envSnapshot,
			pid: childPid,
		};
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

export interface BrokerBridgeStats {
	receipts: BrokerReceipt[];
	adapterCalls: number;
	postRevocationAdapterCalls: number;
	ipcFramesChecked: number;
	leaksToIpc: number;
	disconnectInjected: boolean;
}

export interface LocalBrokerBridge {
	socketPath: string;
	handle: string;
	destination: string;
	markerDigest: string;
	revoke(): void;
	setDisconnectOnce(enabled: boolean): void;
	stats(): BrokerBridgeStats;
	useDirect(operationId: string): Promise<
		| {
				ok: true;
				payload: { status: string; venueNote: string; receiptId: string };
		  }
		| { ok: false; outcome: string }
	>;
	close(): void;
}

// Hosts packages/capabilities/broker strictly inside the control process.
// Raw synthetic credential stays inside the adapter closure and never enters IPC,
// model inputs, sandbox environments, or durable database rows.
export async function startLocalBrokerBridge(options: {
	execution: Execution;
	recheck: (execution: Execution) => Promise<{
		role: "viewer" | "editor" | "owner";
		state: "active" | "paused" | "revoked";
		paused: boolean;
		work: boolean;
		notify: boolean;
		initiative: boolean;
		expiresAt: Date;
	} | null>;
	credentialSecret: string;
	venueNote: string;
	destination?: string;
}): Promise<LocalBrokerBridge> {
	const destination =
		options.destination ?? "https://synthetic-venue.local/itinerary-status";
	const receipts: BrokerReceipt[] = [];
	const committedByOperation = new Map<
		string,
		{ status: string; venueNote: string; receiptId: string }
	>();
	let adapterCalls = 0;
	let postRevocationAdapterCalls = 0;
	let revoked = false;
	let disconnectOnce = false;
	let disconnectInjected = false;
	let ipcFramesChecked = 0;
	let leaksToIpc = 0;

	const broker = createBroker(
		{
			recheck: options.recheck,
		},
		(receipt) => {
			receipts.push({ ...receipt });
		},
	);

	const abort = new AbortController();
	const handle = await broker.issue(options.execution, {
		sourceId: options.execution.sourceId ?? "synthetic-source",
		operation: "connector.read",
		destination,
		expiresAt: Date.now() + 600_000,
		signal: abort.signal,
		async run(receiptId, signal, operationId) {
			signal.throwIfAborted();
			// Use credential strictly inside the trusted server-side adapter closure.
			// Produce only a sanitized summary — never return or echo credentialSecret.
			const authHeaderDigest = createHash("sha256")
				.update(`Bearer ${options.credentialSecret}`)
				.digest("hex")
				.slice(0, 12);
			if (!authHeaderDigest) throw Error("Missing adapter authentication");
			if (revoked) postRevocationAdapterCalls++;
			const existing = committedByOperation.get(operationId);
			if (existing) return;
			adapterCalls++;
			committedByOperation.set(operationId, {
				status: "confirmed",
				venueNote: options.venueNote,
				receiptId,
			});
		},
	});
	if (!handle) throw Error("Failed to issue local broker grant");

	const socketPath = shortUnixSocket("mt-brk");
	const server = Bun.serve({
		unix: socketPath,
		async fetch(request) {
			const url = new URL(request.url);
			if (request.method !== "POST" || url.pathname !== "/use") {
				return new Response("Not found", { status: 404 });
			}
			const rawReq = await request.text();
			ipcFramesChecked++;
			if (containsCredentialMarker(rawReq, options.credentialSecret)) {
				leaksToIpc++;
			}
			let body: { handle?: string; operationId?: string };
			try {
				body = JSON.parse(rawReq);
			} catch {
				return Response.json({ ok: false, outcome: "denied" }, { status: 400 });
			}
			const opId =
				typeof body.operationId === "string" && body.operationId.trim()
					? body.operationId
					: `op:${crypto.randomUUID()}`;
			const receipt = await broker.use(
				options.execution,
				{
					handle: typeof body.handle === "string" ? body.handle : "",
					operation: "connector.read",
					destination,
				},
				{ id: opId, signal: new AbortController().signal },
			);

			const completed = receipt.outcome === "completed";
			if (disconnectOnce && completed) {
				disconnectOnce = false;
				disconnectInjected = true;
				return Response.json(
					{ ok: false, outcome: "transport_disconnected" },
					{ status: 503 },
				);
			}

			const payload = completed ? committedByOperation.get(opId) : undefined;
			const responsePayload =
				completed && payload
					? { ok: true, payload }
					: { ok: false, outcome: receipt.outcome };
			const serialized = JSON.stringify(responsePayload);
			ipcFramesChecked++;
			if (containsCredentialMarker(serialized, options.credentialSecret)) {
				leaksToIpc++;
			}
			return new Response(serialized, {
				status: completed && payload ? 200 : 403,
				headers: { "content-type": "application/json" },
			});
		},
	});
	chmodSync(socketPath, 0o600);

	return {
		socketPath,
		handle,
		destination,
		markerDigest: createHash("sha256")
			.update(options.credentialSecret)
			.digest("hex"),
		revoke() {
			revoked = true;
			abort.abort(Error("Owner revoked broker handle"));
		},
		setDisconnectOnce(enabled: boolean) {
			disconnectOnce = enabled;
		},
		stats() {
			return {
				receipts: [...receipts],
				adapterCalls,
				postRevocationAdapterCalls,
				ipcFramesChecked,
				leaksToIpc,
				disconnectInjected,
			};
		},
		async useDirect(operationId: string) {
			const receipt = await broker.use(
				options.execution,
				{
					handle,
					operation: "connector.read",
					destination,
				},
				{ id: operationId, signal: new AbortController().signal },
			);
			const completed = receipt.outcome === "completed";
			if (disconnectOnce && completed) {
				disconnectOnce = false;
				disconnectInjected = true;
				return { ok: false, outcome: "transport_disconnected" };
			}
			const payload = completed
				? committedByOperation.get(operationId)
				: undefined;
			if (!completed || !payload) {
				return { ok: false, outcome: receipt.outcome };
			}
			return { ok: true, payload };
		},
		close() {
			server.stop(true);
			unlinkQuiet(socketPath);
		},
	};
}

export async function callBrokerOverUnixSocket(
	socketPath: string,
	handle: string,
	operationId: string,
): Promise<
	| {
			ok: true;
			payload: { status: string; venueNote: string; receiptId: string };
	  }
	| { ok: false; outcome: string }
> {
	const response = await fetch("http://localhost/use", {
		unix: socketPath,
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ handle, operationId }),
	} as RequestInit);
	const body = (await response.json()) as
		| {
				ok: true;
				payload: { status: string; venueNote: string; receiptId: string };
		  }
		| { ok: false; outcome: string };
	return body;
}

export interface SandboxBridgeStats {
	mode: "local_process_simulation" | "real_local_docker";
	runs: number;
	deniedCalls: number;
	postRevocationRuns: number;
	ipcFramesChecked: number;
	sandboxEnvsChecked: number;
	leaksToIpc: number;
	leaksToSandbox: number;
	disconnectInjected: boolean;
	pids: number[];
}

export interface LocalSandboxBridge {
	socketPath: string;
	setDisconnectOnce(enabled: boolean): void;
	markRevoked(): void;
	stats(): SandboxBridgeStats;
	close(): void;
}

// Local sandbox host bridge for Topology 3 (simulated remote controller + local sandbox).
// Runs locally on the sandbox host, authorizes every prepare/launch/release against
// live authority, and never receives or exposes credentials.
export function startLocalSandboxBridge(options: {
	execution: Execution;
	authorize: (
		execution: Readonly<Execution>,
		revisions: readonly string[],
	) => Promise<boolean>;
	credentialSecret: string;
	seconds?: number;
	bytes?: number;
}): LocalSandboxBridge {
	let runs = 0;
	let deniedCalls = 0;
	let postRevocationRuns = 0;
	let revoked = false;
	let disconnectOnce = false;
	let disconnectInjected = false;
	let ipcFramesChecked = 0;
	let sandboxEnvsChecked = 0;
	let leaksToIpc = 0;
	let leaksToSandbox = 0;
	let mode: "local_process_simulation" | "real_local_docker" =
		realDockerConfigured() ? "real_local_docker" : "local_process_simulation";
	const pids: number[] = [];
	const completedByOperation = new Map<string, string[]>();

	const socketPath = shortUnixSocket("mt-sbx");
	const server = Bun.serve({
		unix: socketPath,
		async fetch(request) {
			const url = new URL(request.url);
			if (request.method !== "POST" || url.pathname !== "/execute") {
				return new Response("Not found", { status: 404 });
			}
			const rawReq = await request.text();
			ipcFramesChecked++;
			if (containsCredentialMarker(rawReq, options.credentialSecret)) {
				leaksToIpc++;
			}

			let body: {
				operationId?: string;
				code?: string;
				exports?: number;
				inputs?: {
					revisionId: string;
					sha256: string;
					contentBase64: string;
				}[];
			};
			try {
				body = JSON.parse(rawReq);
			} catch {
				return Response.json(
					{ ok: false, error: "Invalid sandbox request" },
					{ status: 400 },
				);
			}

			const opId = body.operationId ?? `sbx:${crypto.randomUUID()}`;
			const cached = completedByOperation.get(opId);
			if (cached) {
				// Live reauthorization is still required before releasing cached result.
				const revs = (body.inputs ?? []).map((item) => item.revisionId);
				if (!(await options.authorize(options.execution, revs))) {
					deniedCalls++;
					const serialized = JSON.stringify({
						ok: false,
						error: "Sandbox access denied",
					});
					ipcFramesChecked++;
					if (containsCredentialMarker(serialized, options.credentialSecret)) {
						leaksToIpc++;
					}
					return new Response(serialized, {
						status: 403,
						headers: { "content-type": "application/json" },
					});
				}
				const serialized = JSON.stringify({
					ok: true,
					mode,
					exportsBase64: cached,
					reconciled: true,
				});
				ipcFramesChecked++;
				if (containsCredentialMarker(serialized, options.credentialSecret)) {
					leaksToIpc++;
				}
				return new Response(serialized, {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}

			const inputMap = new Map<string, Buffer>();
			for (const item of body.inputs ?? []) {
				inputMap.set(
					item.revisionId,
					Buffer.from(item.contentBase64, "base64"),
				);
			}

			try {
				const result = await runLocalSandboxTask(
					{
						execution: options.execution,
						authorize: options.authorize,
						read: async (revisionId) => {
							const bytes = inputMap.get(revisionId);
							if (!bytes) throw Error("Input access unavailable");
							return bytes;
						},
						seconds: options.seconds ?? 8,
						bytes: options.bytes ?? 64 * 1024,
					},
					{
						code: body.code ?? "",
						inputs: (body.inputs ?? []).map((item) => ({
							revisionId: item.revisionId,
							sha256: item.sha256,
						})),
						exports: body.exports ?? 1,
					},
				);
				mode = result.mode;
				runs++;
				if (revoked) postRevocationRuns++;
				if (result.pid !== null) pids.push(result.pid);
				sandboxEnvsChecked++;
				if (
					containsCredentialMarker(
						result.envSnapshot,
						options.credentialSecret,
					) ||
					result.exports.some((buf) =>
						containsCredentialMarker(buf, options.credentialSecret),
					)
				) {
					leaksToSandbox++;
				}
				const exportsBase64 = result.exports.map((buf) =>
					buf.toString("base64"),
				);
				completedByOperation.set(opId, exportsBase64);

				if (disconnectOnce) {
					disconnectOnce = false;
					disconnectInjected = true;
					return Response.json(
						{ ok: false, error: "Simulated remote-to-sandbox disconnect" },
						{ status: 503 },
					);
				}

				const serialized = JSON.stringify({
					ok: true,
					mode,
					exportsBase64,
					reconciled: false,
				});
				ipcFramesChecked++;
				if (containsCredentialMarker(serialized, options.credentialSecret)) {
					leaksToIpc++;
				}
				return new Response(serialized, {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			} catch (error) {
				const message =
					error instanceof Error ? error.message : "Sandbox failed";
				if (message === "Sandbox access denied") {
					deniedCalls++;
				}
				const serialized = JSON.stringify({ ok: false, error: message });
				ipcFramesChecked++;
				if (containsCredentialMarker(serialized, options.credentialSecret)) {
					leaksToIpc++;
				}
				return new Response(serialized, {
					status: 403,
					headers: { "content-type": "application/json" },
				});
			}
		},
	});
	chmodSync(socketPath, 0o600);

	return {
		socketPath,
		setDisconnectOnce(enabled: boolean) {
			disconnectOnce = enabled;
		},
		markRevoked() {
			revoked = true;
		},
		stats() {
			return {
				mode,
				runs,
				deniedCalls,
				postRevocationRuns,
				ipcFramesChecked,
				sandboxEnvsChecked,
				leaksToIpc,
				leaksToSandbox,
				disconnectInjected,
				pids: [...pids],
			};
		},
		close() {
			server.stop(true);
			unlinkQuiet(socketPath);
		},
	};
}

export async function callSandboxOverUnixSocket(
	socketPath: string,
	payload: {
		operationId: string;
		code: string;
		exports: number;
		inputs: { revisionId: string; sha256: string; contentBase64: string }[];
	},
): Promise<
	| {
			ok: true;
			mode: "local_process_simulation" | "real_local_docker";
			exports: Buffer[];
			reconciled: boolean;
	  }
	| { ok: false; error: string }
> {
	const response = await fetch("http://localhost/execute", {
		unix: socketPath,
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
	} as RequestInit);
	const body = (await response.json()) as
		| {
				ok: true;
				mode: "local_process_simulation" | "real_local_docker";
				exportsBase64: string[];
				reconciled: boolean;
		  }
		| { ok: false; error: string };
	if (!body.ok) return body;
	return {
		ok: true,
		mode: body.mode,
		exports: body.exportsBase64.map((b64) => Buffer.from(b64, "base64")),
		reconciled: body.reconciled,
	};
}
