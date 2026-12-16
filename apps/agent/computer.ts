import type { Execution } from "../../packages/identity";
import { digest, type Policy, run } from "../../packages/sandbox";
import type { createWorkspace } from "../../packages/workspace";

export type Computer = Pick<Policy, "socket" | "image" | "seconds" | "bytes">;

const MAX_CODE_BYTES = 128 * 1024;
const MAX_INPUTS = 32;
const MAX_INPUT_JSON_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_SECONDS = 60;
const MAX_CONFIG_BYTES = 4 * 1024 * 1024;
const LABEL = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const IMAGE = /^sha256:[a-f0-9]{64}$/;
const SURROGATE = /[\uD800-\uDFFF]/u;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const SAFE_SANDBOX_ERRORS = new Set([
	"Missing sandbox assignment",
	"Invalid sandbox request",
	"Invalid reference",
	"Invalid digest",
	"Sandbox access denied",
	"Invalid sandbox bytes",
	"Input limit exceeded",
	"Integrity mismatch",
	"Input access unavailable",
	"Local Docker socket required",
	"Invalid image configuration",
	"Invalid image volumes",
	"Image volumes forbidden",
	"Worker input delivery failed",
	"Docker deadline exceeded",
	"Execution deadline exceeded",
	"Installation failed",
	"Pipeline failed",
	"Unsafe export",
	"Export limit exceeded",
	"Unfinished descendants or supervision unavailable",
	"Local isolated worker unavailable or failed",
	"Invalid worker response",
	"Invalid export count",
	"Invalid export encoding",
]);

function plainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value: unknown): value is string {
	return (
		typeof value === "string" && !value.includes("\0") && !SURROGATE.test(value)
	);
}

function nonEmptyText(value: unknown): value is string {
	return cleanText(value) && value.trim().length > 0;
}

function positiveInt(value: unknown, max: number): value is number {
	return (
		typeof value === "number" &&
		Number.isSafeInteger(value) &&
		value > 0 &&
		value <= max
	);
}

function validateConfig(config: Computer) {
	if (
		!plainObject(config) ||
		!nonEmptyText(config.socket) ||
		!config.socket.startsWith("/") ||
		typeof config.image !== "string" ||
		!IMAGE.test(config.image) ||
		!positiveInt(config.seconds, MAX_SECONDS) ||
		!positiveInt(config.bytes, MAX_CONFIG_BYTES)
	)
		throw Error("Invalid computer configuration");
	return {
		socket: config.socket,
		image: config.image,
		seconds: config.seconds,
		bytes: Math.min(config.bytes, MAX_OUTPUT_BYTES),
	};
}

function bindExecution(execution: Execution): Readonly<Execution> {
	if (
		!plainObject(execution) ||
		!nonEmptyText(execution.personId) ||
		!nonEmptyText(execution.workspaceId) ||
		!nonEmptyText(execution.goalId) ||
		!nonEmptyText(execution.grantRevision) ||
		!nonEmptyText(execution.executionId) ||
		!nonEmptyText(execution.agentId) ||
		!nonEmptyText(execution.agentRevision) ||
		(execution.sourceId !== null && !nonEmptyText(execution.sourceId))
	)
		throw Error("Missing sandbox assignment");
	return Object.freeze({
		personId: execution.personId,
		workspaceId: execution.workspaceId,
		goalId: execution.goalId,
		grantRevision: execution.grantRevision,
		executionId: execution.executionId,
		agentId: execution.agentId,
		agentRevision: execution.agentRevision,
		sourceId: execution.sourceId,
	});
}

function sameExecution(a: Readonly<Execution>, b: Readonly<Execution>) {
	return (
		a.personId === b.personId &&
		a.workspaceId === b.workspaceId &&
		a.goalId === b.goalId &&
		a.grantRevision === b.grantRevision &&
		a.executionId === b.executionId &&
		a.agentId === b.agentId &&
		a.agentRevision === b.agentRevision &&
		a.sourceId === b.sourceId
	);
}

function parseInput(input: string) {
	if (
		typeof input !== "string" ||
		Buffer.byteLength(input) > MAX_INPUT_JSON_BYTES
	)
		throw Error("Invalid computer input");
	let raw: unknown;
	try {
		raw = JSON.parse(input, (key, value) => {
			if (!cleanText(key) || (typeof value === "string" && !cleanText(value)))
				throw Error("Invalid computer input");
			return value;
		});
	} catch {
		throw Error("Invalid computer input");
	}
	if (!plainObject(raw)) throw Error("Invalid computer input");
	const keys = Object.keys(raw);
	if (
		keys.length !== 2 ||
		!Object.hasOwn(raw, "code") ||
		!Object.hasOwn(raw, "inputs")
	)
		throw Error("Invalid computer input");
	const { code, inputs: rawInputs } = raw;
	if (
		!nonEmptyText(code) ||
		Buffer.byteLength(code) > MAX_CODE_BYTES ||
		!Array.isArray(rawInputs) ||
		rawInputs.length > MAX_INPUTS
	)
		throw Error("Invalid computer input");
	const inputs: { revisionId: string; sha256: string }[] = [];
	const digests = new Map<string, string>();
	for (const item of rawInputs) {
		if (!plainObject(item)) throw Error("Invalid computer input");
		const itemKeys = Object.keys(item);
		if (
			itemKeys.length !== 2 ||
			!Object.hasOwn(item, "revisionId") ||
			!Object.hasOwn(item, "sha256")
		)
			throw Error("Invalid computer input");
		const { revisionId, sha256 } = item;
		if (
			typeof revisionId !== "string" ||
			!LABEL.test(revisionId) ||
			typeof sha256 !== "string" ||
			!DIGEST.test(sha256)
		)
			throw Error("Invalid computer input");
		const prior = digests.get(revisionId);
		if (prior !== undefined && prior !== sha256)
			throw Error("Invalid computer input");
		digests.set(revisionId, sha256);
		inputs.push({ revisionId, sha256 });
	}
	return { code, inputs, digests };
}

function sanitizeError(error: unknown) {
	if (error instanceof Error && SAFE_SANDBOX_ERRORS.has(error.message))
		return Error(error.message);
	return Error("Computer execution failed");
}

function decodeOutput(outputs: Uint8Array[], maxBytes: number) {
	if (outputs.length !== 1 || !(outputs[0] instanceof Uint8Array))
		throw Error("Invalid export count");
	const data = Buffer.from(outputs[0]);
	if (data.byteLength > maxBytes) throw Error("Export limit exceeded");
	let text: string;
	try {
		text = UTF8.decode(data);
	} catch {
		throw Error("Computer output must be valid UTF-8");
	}
	if (text.includes("\0")) throw Error("Computer output must be valid UTF-8");
	return { text, sha256: digest(data) };
}

export async function compute(
	config: Computer,
	workspace: Pick<ReturnType<typeof createWorkspace>, "export">,
	execution: Execution,
	input: string,
	check: () => Promise<void>,
): Promise<unknown> {
	const parsed = parseInput(input);
	const settings = validateConfig(config);
	const bound = bindExecution(execution);
	if (typeof workspace?.export !== "function" || typeof check !== "function")
		throw Error("Invalid computer configuration");

	let checkError: { value: unknown } | undefined;
	let integrityError = false;

	async function guard() {
		try {
			await check();
		} catch (error) {
			checkError ??= { value: error };
			throw error;
		}
	}

	async function read(revisionId: string) {
		await guard();
		const expected = parsed.digests.get(revisionId);
		if (!expected) throw Error("Input access unavailable");
		const file = await workspace.export({ ...bound }, revisionId).catch(() => {
			throw Error("Input access unavailable");
		});
		if (
			!file ||
			file.revisionId !== revisionId ||
			!(file.content instanceof Uint8Array) ||
			file.size !== file.content.byteLength
		)
			throw Error("Input access unavailable");
		const content = Buffer.from(file.content);
		if (file.digest !== expected || digest(content) !== expected) {
			integrityError = true;
			throw Error("Integrity mismatch");
		}
		return content;
	}
	let prepared = false;
	let result: Awaited<ReturnType<typeof run>>;
	try {
		result = await run(
			{
				execution: bound,
				socket: settings.socket,
				image: settings.image,
				seconds: settings.seconds,
				bytes: settings.bytes,
				async authorize(current, revisions) {
					if (
						!sameExecution(current, bound) ||
						revisions.length !== parsed.inputs.length ||
						revisions.some(
							(id, index) => id !== parsed.inputs[index]?.revisionId,
						)
					)
						return false;
					await guard();
					// The sandbox calls authorize before preparation, launch and release.
					// Reopen each prepared revision in case a share changed independently.
					if (prepared && revisions.length) {
						for (const id of parsed.digests.keys()) await read(id);
						await guard();
					}
					prepared = true;
					return true;
				},
				read,
				async installer() {
					return null;
				},
			},
			{
				code: parsed.code,
				inputs: parsed.inputs,
				packages: [],
				exports: 1,
			},
		);
	} catch (error) {
		if (checkError) throw checkError.value;
		if (integrityError) throw Error("Integrity mismatch");
		throw sanitizeError(error);
	}

	const output = decodeOutput(result.outputs, settings.bytes);
	await guard();
	return output;
}
