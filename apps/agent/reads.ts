import { isUtf8 } from "node:buffer";
import type { Execution } from "../../packages/identity";
import type { createMemory } from "../../packages/memory";
import type { privateSkills } from "../../packages/skills";
import type { createWorkspace } from "../../packages/workspace";

export type ReadServices = {
	workspace: Pick<
		ReturnType<typeof createWorkspace>,
		"projects" | "history" | "export"
	>;
	memory: Pick<ReturnType<typeof createMemory>, "payload">;
	skills: Pick<ReturnType<typeof privateSkills>, "discover" | "load">;
};

type Reader = (input: string, operationId: string) => Promise<unknown>;

const MAX_INPUT_BYTES = 4096;
const MAX_TEXT_BYTES = 1024;
const MAX_OPERATION_ID_BYTES = 128;
const MAX_MEMORY_LIMIT = 50;
const MAX_READ_BYTES = 32_768;

const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

class InvalidRead extends Error {}

function validText(value: string) {
	return !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
}

function requireReference(value: unknown, maxBytes: number, message: string) {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		!validText(value) ||
		Buffer.byteLength(value) > maxBytes
	)
		throw new InvalidRead(message);
	return value;
}

function requireSearchText(value: unknown, message: string) {
	if (
		typeof value !== "string" ||
		!validText(value) ||
		Buffer.byteLength(value) > MAX_TEXT_BYTES ||
		(value.length > 0 && !value.trim())
	)
		throw new InvalidRead(message);
	return value;
}

function requireUuid(value: unknown, message: string) {
	if (typeof value !== "string" || !UUID_RE.test(value))
		throw new InvalidRead(message);
	return value;
}

function parseObject(
	operationId: string,
	input: string,
	allowed: readonly string[],
): Record<string, unknown> {
	requireReference(operationId, MAX_OPERATION_ID_BYTES, "Invalid operationId");
	if (
		typeof input !== "string" ||
		Buffer.byteLength(input) > MAX_INPUT_BYTES ||
		!validText(input)
	)
		throw new InvalidRead("Invalid read input");
	let parsed: unknown;
	try {
		parsed = JSON.parse(input, (key, value) => {
			if (!validText(key) || (typeof value === "string" && !validText(value)))
				throw new InvalidRead("Invalid read input");
			return value;
		});
	} catch (error) {
		if (error instanceof InvalidRead) throw error;
		throw new InvalidRead("Malformed JSON");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new InvalidRead("Expected JSON object");
	const record = parsed as Record<string, unknown>;
	for (const key of Object.keys(record)) {
		if (!allowed.includes(key)) throw new InvalidRead("Unexpected input field");
	}
	return record;
}

function iso(value: Date) {
	if (!(value instanceof Date) || !Number.isFinite(value.getTime()))
		throw new InvalidRead("Invalid timestamp");
	return value.toISOString();
}

function decodeBoundedUtf8(bytes: Uint8Array, limit: number) {
	if (!isUtf8(bytes) || bytes.includes(0))
		throw new InvalidRead("Workspace revision is not valid UTF-8 text");
	let cut = Math.min(bytes.length, limit);
	// On a valid revision at most three continuation bytes can precede the cut.
	while (cut < bytes.length && (bytes[cut] & 0xc0) === 0x80) cut--;
	return { text: UTF8.decode(bytes.subarray(0, cut)), cut };
}

export function readers(
	services: ReadServices,
	execution: Execution,
): Map<string, Reader> {
	const bound = structuredClone(execution);
	const scope = () => structuredClone(bound);

	return new Map<string, Reader>([
		[
			"workspace.projects",
			async (input, operationId) => {
				parseObject(operationId, input, []);
				const rows = await services.workspace.projects(scope());
				return rows.map((row) => ({
					projectId: row.projectId,
					name: row.name,
				}));
			},
		],
		[
			"workspace.history",
			async (input, operationId) => {
				const parsed = parseObject(operationId, input, ["projectId", "search"]);
				const projectId = requireUuid(parsed.projectId, "Invalid projectId");
				const rows = Object.hasOwn(parsed, "search")
					? await services.workspace.history(
							scope(),
							projectId,
							requireSearchText(parsed.search, "Invalid search"),
						)
					: await services.workspace.history(scope(), projectId);
				return rows.map((row) => {
					if (!Number.isSafeInteger(row.size) || row.size < 0)
						throw new InvalidRead("Invalid revision size");
					return {
						projectId: row.projectId,
						fileId: row.fileId,
						revisionId: row.revisionId,
						baseId: row.baseId,
						path: row.path,
						digest: row.digest,
						size: row.size,
						stagedAt: iso(row.stagedAt),
						publishedAt: row.publishedAt === null ? null : iso(row.publishedAt),
						current: row.current,
						checks: row.checks === null ? null : [...row.checks],
						provenance: {
							inputs: [...row.provenance.inputs],
							procedure: row.provenance.procedure,
							assumptions: [...row.provenance.assumptions],
							limitations: [...row.provenance.limitations],
						},
					};
				});
			},
		],
		[
			"workspace.read",
			async (input, operationId) => {
				const parsed = parseObject(operationId, input, ["revisionId"]);
				const revisionId = requireUuid(parsed.revisionId, "Invalid revisionId");
				const file = await services.workspace.export(scope(), revisionId);
				if (
					!(file.content instanceof Uint8Array) ||
					!Number.isSafeInteger(file.size) ||
					file.size < 0
				)
					throw new InvalidRead("Invalid workspace revision");
				const { text, cut } = decodeBoundedUtf8(file.content, MAX_READ_BYTES);
				return {
					revisionId: file.revisionId,
					path: file.path,
					digest: file.digest,
					size: file.size,
					text,
					truncated: file.content.byteLength > cut || file.size > cut,
				};
			},
		],
		[
			"memory.search",
			async (input, operationId) => {
				const parsed = parseObject(operationId, input, ["text", "limit"]);
				const text = requireSearchText(parsed.text, "Invalid text");
				let limit: number | undefined;
				if (Object.hasOwn(parsed, "limit")) {
					const raw = parsed.limit;
					if (
						typeof raw !== "number" ||
						!Number.isSafeInteger(raw) ||
						raw < 1 ||
						raw > MAX_MEMORY_LIMIT
					)
						throw new InvalidRead("Invalid limit");
					limit = raw;
				}
				const result = await services.memory.payload(scope(), {
					text,
					mode: "exact",
					...(limit === undefined ? {} : { limit }),
				});
				if (!("items" in result)) {
					if (result.status !== "unavailable" && result.status !== "failed")
						throw new InvalidRead("Invalid memory payload");
					return { status: result.status };
				}
				return {
					status: result.status,
					kind: result.kind,
					more: result.more,
					items: result.items.map((item) => {
						if (
							item.confidence !== null &&
							(typeof item.confidence !== "number" ||
								!Number.isFinite(item.confidence))
						)
							throw new InvalidRead("Invalid memory confidence");
						return {
							revision: item.revision,
							supersedes: item.supersedes,
							parent: item.parent,
							collection: item.collection,
							original: item.original,
							subject: item.subject,
							assertion: item.assertion,
							confidence: item.confidence,
							observedAt: iso(item.observedAt),
							expiresAt: iso(item.expiresAt),
						};
					}),
				};
			},
		],
		[
			"skills.discover",
			async (input, operationId) => {
				parseObject(operationId, input, []);
				const rows = await services.skills.discover(scope());
				return rows.map((row) => ({
					id: row.id,
					subject: row.subject,
					kind: row.kind,
					required: [...row.required],
				}));
			},
		],
		[
			"skills.load",
			async (input, operationId) => {
				const run = requireUuid(operationId, "Invalid operationId");
				const parsed = parseObject(operationId, input, ["subject"]);
				const subject = requireReference(
					parsed.subject,
					MAX_TEXT_BYTES,
					"Invalid subject",
				);
				const loaded = await services.skills.load(scope(), subject, run);
				if (loaded === null) return null;
				return {
					version: loaded.version,
					kind: loaded.kind,
					advice: loaded.advice,
				};
			},
		],
	]);
}
