import { createHash } from "node:crypto";
import type { Execution } from "../identity";
import type { createWorkspace } from "../workspace";
import { localDocker } from "./docker";

export interface Pin {
	name: string;
	version: string;
	sha256: string;
}
export interface Task {
	code: string;
	inputs: { revisionId: string; sha256: string }[];
	packages: Pin[];
	exports: number;
}
export interface Policy {
	execution: Execution;
	authorize: (
		execution: Readonly<Execution>,
		revisions: readonly string[],
	) => Promise<boolean>;
	socket: string;
	image: string;
	seconds: number;
	bytes: number;
	// Bound by the trusted caller to this execution. Reauthorize on every use.
	read: (revisionId: string) => Promise<Uint8Array>;
	installer: (pin: Readonly<Pin>) => Promise<Uint8Array | null>;
}
export function digest(data: Uint8Array | string) {
	return createHash("sha256").update(data).digest("hex");
}
const valid = (value: number, max: number) =>
	Number.isSafeInteger(value) && value > 0 && value <= max;
const label = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/;
function pin(value: string) {
	if (typeof value !== "string" || !label.test(value))
		throw Error("Invalid reference");
	return value;
}
function hash(value: string) {
	if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
		throw Error("Invalid digest");
	return value;
}

// Manifests remain server-side. A fresh execution may rebuild under the same
// agent and grant only after independently reopening every authorized input.
function binding(e: Execution) {
	if (!e.agentId || !e.agentRevision) throw Error("Missing sandbox assignment");
	return digest(
		JSON.stringify([
			e.personId,
			e.agentId,
			e.agentRevision,
			e.workspaceId,
			e.goalId,
			e.sourceId,
			e.grantRevision,
		]),
	);
}

// The caller owns authorization and the resource envelope. Task data never
// selects Docker arguments, a host path, a shell on the host or a registry.
export async function run(policy: Policy, task: Task) {
	const { image, socket, seconds, bytes, read, installer, authorize } = policy;
	const execution = Object.freeze({ ...policy.execution });
	const scope = binding(execution);
	const { code, exports } = task;
	if (
		!/^sha256:[a-f0-9]{64}$/.test(image) ||
		typeof image !== "string" ||
		!valid(seconds, 60) ||
		!valid(bytes, 4 * 1024 * 1024) ||
		!valid(exports, 16) ||
		typeof code !== "string" ||
		Buffer.byteLength(code) > 128 * 1024 ||
		!Array.isArray(task.inputs) ||
		task.inputs.length > 32 ||
		!Array.isArray(task.packages) ||
		task.packages.length > 8
	)
		throw Error("Invalid sandbox request");
	const docker = localDocker(socket);
	const inputs = task.inputs.map((i) => ({
		revisionId: pin(i.revisionId),
		sha256: hash(i.sha256),
	}));
	const packages = task.packages.map((p) =>
		Object.freeze({
			name: pin(p.name),
			version: pin(p.version),
			sha256: hash(p.sha256),
		}),
	);
	async function check() {
		if (
			!(await authorize(
				execution,
				inputs.map((i) => i.revisionId),
			))
		)
			throw Error("Sandbox access denied");
	}
	await check();
	let remaining = 12 * 1024 * 1024;
	function checked(data: Uint8Array, expected: string) {
		if (!(data instanceof Uint8Array)) throw Error("Invalid sandbox bytes");
		remaining -= data.byteLength;
		if (remaining < 0) throw Error("Input limit exceeded");
		const copy = Buffer.from(data);
		if (digest(copy) !== expected) throw Error("Integrity mismatch");
		return copy.toString("base64");
	}
	const installers: string[] = [],
		files: string[] = [];
	for (const p of packages) {
		const data = await Promise.resolve()
			.then(() => installer(p))
			.catch(() => null);
		if (!data)
			throw Error(`Package denied or unavailable: ${p.name}@${p.version}`);
		installers.push(checked(data, p.sha256));
	}
	for (const input of inputs) {
		const data = await Promise.resolve()
			.then(() => read(input.revisionId))
			.catch(() => null);
		if (!data) throw Error("Input access unavailable");
		files.push(checked(data, input.sha256));
	}
	await check();
	const outputs = await docker(image, {
		seconds,
		bytes,
		count: exports,
		inputs: files,
		installers,
		code: Buffer.from(code).toString("base64"),
	});
	await check();
	const checkpoint = {
		scope,
		image,
		seconds,
		bytes,
		inputs,
		packages,
		codeDigest: digest(code),
		outputs: outputs.map((v) => digest(v)),
	};
	return { outputs, checkpoint, manifest: { ...checkpoint, code, exports } };
}
export type Result = Awaited<ReturnType<typeof run>>;
export function rebuild(policy: Policy, manifest: Result["manifest"]) {
	if (
		binding(policy.execution) !== manifest.scope ||
		policy.image !== manifest.image ||
		digest(manifest.code) !== manifest.codeDigest
	)
		throw Error("Incompatible manifest");
	return run(policy, manifest);
}

export function stage(
	workspace: ReturnType<typeof createWorkspace>,
	execution: Execution,
	target: { projectId: string; path: string; baseId: string | null },
	result: Result,
	index: number,
	assumptions: string[],
	limitations: string[],
) {
	if (binding(execution) !== result.manifest.scope)
		throw Error("Sandbox access denied");
	const content = result.outputs[index];
	if (!content || digest(content) !== result.manifest.outputs[index])
		throw Error("Export integrity mismatch");
	return workspace.stage(execution, {
		...target,
		content,
		provenance: {
			inputs: result.manifest.inputs.map((i) => i.revisionId),
			procedure: JSON.stringify({ manifest: result.manifest, index }),
			assumptions,
			limitations,
		},
	});
}
