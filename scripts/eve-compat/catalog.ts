import type { Fixture } from "../../apps/agent/fixture";
import {
	MAX_RESULT_BYTES,
	type ReadServices,
	readers,
	serializeFeedback,
} from "../../apps/agent/reads";
import { createBroker, type Receipt } from "../../packages/capabilities/broker";
import {
	type Authority,
	type Execution,
	matchesFileSource,
} from "../../packages/identity";

export const CATALOG_NAMES = [
	"workspace.read",
	"memory.search",
	"skills.discover",
	"skills.load",
] as const;

export type CatalogName = (typeof CATALOG_NAMES)[number];

export interface CatalogEntry {
	readonly name: CatalogName;
	readonly handle: string;
}

export interface CatalogReceipt {
	readonly id: string;
	readonly operation: Receipt["operation"];
	readonly outcome: Receipt["outcome"];
	readonly name: CatalogName | null;
}

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
	JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type CatalogFixture = Pick<
	Fixture,
	"execution" | "revisionId" | "skillSubject"
> &
	ReadServices & {
		identity: Pick<Fixture["identity"], "recheck">;
	};

export interface Catalog {
	list(): Promise<CatalogEntry[]>;
	current(): Promise<CatalogEntry[]>;
	read(handle: string): Promise<JsonValue>;
	readWithReceipt(
		handle: string,
	): Promise<{ value: JsonValue; receipt: CatalogReceipt }>;
	receipts(): readonly CatalogReceipt[];
}

export class CatalogAccessDenied extends Error {
	constructor() {
		super("Catalog read denied");
		this.name = "CatalogAccessDenied";
	}
}

const UNKNOWN_DESTINATION = "catalog.unknown";
const MAX_JSON_DEPTH = 32;
const FIXED_MEMORY_QUERY = "itinerary";

function validString(value: string) {
	return !value.includes("\0") && !/[\uD800-\uDFFF]/u.test(value);
}

function cloneJsonSafe(
	value: unknown,
	seen: Set<object>,
	depth: number,
): JsonValue {
	if (depth > MAX_JSON_DEPTH) throw new CatalogAccessDenied();
	if (value === null) return null;
	const kind = typeof value;
	if (kind === "boolean") return value as boolean;
	if (kind === "number") {
		if (!Number.isFinite(value)) throw new CatalogAccessDenied();
		return value as number;
	}
	if (kind === "string") {
		if (!validString(value as string)) throw new CatalogAccessDenied();
		return value as string;
	}
	if (kind !== "object") throw new CatalogAccessDenied();
	const obj = value as object;
	if (seen.has(obj)) throw new CatalogAccessDenied();
	seen.add(obj);
	try {
		if (Array.isArray(obj)) {
			const result: JsonValue[] = [];
			for (let index = 0; index < obj.length; index++) {
				if (!(index in obj)) throw new CatalogAccessDenied();
				result.push(cloneJsonSafe(obj[index], seen, depth + 1));
			}
			return result;
		}
		const proto = Object.getPrototypeOf(obj);
		if (proto !== Object.prototype && proto !== null) {
			throw new CatalogAccessDenied();
		}
		const result: { [key: string]: JsonValue } = {};
		for (const key of Object.keys(obj)) {
			if (
				key === "__proto__" ||
				key === "constructor" ||
				key === "prototype" ||
				!validString(key)
			) {
				throw new CatalogAccessDenied();
			}
			result[key] = cloneJsonSafe(
				(obj as Record<string, unknown>)[key],
				seen,
				depth + 1,
			);
		}
		return result;
	} finally {
		seen.delete(obj);
	}
}

function boundResult(
	name: CatalogName,
	operationId: string,
	value: unknown,
): JsonValue {
	const safe = cloneJsonSafe(value, new Set(), 0);
	const serialized = serializeFeedback(name, operationId, safe);
	if (Buffer.byteLength(serialized) > MAX_RESULT_BYTES) {
		throw new CatalogAccessDenied();
	}
	return safe;
}

// An invalid clock must put every finite grant past its deadline.
function checkedTime(now: () => number) {
	const value = now();
	return Number.isSafeInteger(value) &&
		Number.isFinite(new Date(value).getTime())
		? value
		: Infinity;
}

export function authorizedExpiry(
	authority: Authority | null | undefined,
	now: () => number,
): number | null {
	if (
		authority?.work !== true ||
		authority.state !== "active" ||
		authority.paused !== false ||
		(authority.role !== "editor" && authority.role !== "owner") ||
		!(authority.expiresAt instanceof Date)
	) {
		return null;
	}
	const expiry = Date.prototype.getTime.call(authority.expiresAt);
	if (!Number.isSafeInteger(expiry) || expiry <= checkedTime(now)) return null;
	return expiry;
}

interface HandleBinding {
	readonly name: CatalogName;
	readonly epoch: AbortController;
}

export function createCatalog(
	f: CatalogFixture,
	source: Execution,
	signal: AbortSignal,
	now: () => number = Date.now,
): Catalog {
	const direct = structuredClone(f.execution);
	const boundSource = structuredClone(source);
	if (
		!matchesFileSource(direct, boundSource) ||
		typeof boundSource.sourceId !== "string" ||
		!boundSource.sourceId.trim() ||
		boundSource.executionId === direct.executionId ||
		!(signal instanceof AbortSignal) ||
		typeof f.revisionId !== "string" ||
		typeof f.skillSubject !== "string" ||
		typeof now !== "function"
	) {
		throw new Error("Invalid catalog scope");
	}

	const boundSourceId = boundSource.sourceId;
	const fixedInputs: Record<CatalogName, string> = {
		"workspace.read": JSON.stringify({ revisionId: f.revisionId }),
		"memory.search": JSON.stringify({ text: FIXED_MEMORY_QUERY }),
		"skills.discover": "{}",
		"skills.load": JSON.stringify({ subject: f.skillSubject }),
	};

	// Storage enforces the files grant. Private memory and skills belong to the direct execution.
	const services = {
		workspace: f.workspace,
		memory: f.memory,
		skills: f.skills,
	};
	const fileReaders = readers(services, boundSource);
	const privateReaders = readers(services, direct);
	const boundReaders: Record<
		CatalogName,
		(input: string, operationId: string) => Promise<unknown>
	> = {
		"workspace.read": requireReader(fileReaders, "workspace.read"),
		"memory.search": requireReader(privateReaders, "memory.search"),
		"skills.discover": requireReader(privateReaders, "skills.discover"),
		"skills.load": requireReader(privateReaders, "skills.load"),
	};

	const identity = f.identity;
	async function combinedAuthority(
		execution: Execution,
	): Promise<Authority | null> {
		try {
			const [sourceAuth, directAuth] = await Promise.all([
				identity.recheck(structuredClone(execution)),
				identity.recheck(structuredClone(direct)),
			]);
			const sourceExpiry = authorizedExpiry(sourceAuth, now);
			const directExpiry = authorizedExpiry(directAuth, now);
			if (
				sourceExpiry === null ||
				directExpiry === null ||
				!sourceAuth ||
				!directAuth
			) {
				return null;
			}
			return {
				work: true,
				initiative: sourceAuth.initiative && directAuth.initiative,
				notify: sourceAuth.notify && directAuth.notify,
				state: "active",
				paused: false,
				role:
					sourceAuth.role === "owner" && directAuth.role === "owner"
						? "owner"
						: "editor",
				expiresAt: new Date(Math.min(sourceExpiry, directExpiry)),
			};
		} catch {
			return null;
		}
	}

	const receiptLog: CatalogReceipt[] = [];
	const pending = new Map<string, Readonly<Receipt>>();
	const staged = new Map<string, { value: JsonValue }>();

	const broker = createBroker(
		{
			recheck: combinedAuthority,
		},
		(receipt) => {
			if (receipt.outcome !== "completed") {
				staged.delete(receipt.id);
			}
			// Only publish once the caller can attach the handle binding.
			pending.set(receipt.id, receipt);
		},
		() => checkedTime(now),
	);

	let listGeneration = 0;
	let deadline = 0;
	let epoch = new AbortController();
	let active = new Map<string, HandleBinding>();

	function clear() {
		active.clear();
		epoch.abort();
	}

	if (signal.aborted) {
		clear();
	} else {
		signal.addEventListener("abort", clear, { once: true });
	}

	async function readWithReceipt(handle: string) {
		const validHandle = typeof handle === "string" ? handle : "";
		const binding = validHandle ? active.get(validHandle) : undefined;
		const receipt = await broker.use(boundSource, {
			handle: validHandle,
			operation: "connector.read",
			destination: binding ? binding.name : UNKNOWN_DESTINATION,
		});

		const recorded = pending.get(receipt.id);
		pending.delete(receipt.id);
		if (!recorded || (recorded.outcome === "completed" && !binding)) {
			staged.delete(receipt.id);
			throw new CatalogAccessDenied();
		}
		const named = Object.freeze({
			id: recorded.id,
			operation: recorded.operation,
			outcome: recorded.outcome,
			name: binding?.name ?? null,
		});
		receiptLog.push(named);

		const payload = staged.get(receipt.id);
		staged.delete(receipt.id);

		if (
			(receipt.outcome === "revoked" || receipt.outcome === "expired") &&
			binding?.epoch === epoch
		) {
			clear();
		}
		if (named.outcome !== "completed" || !payload) {
			throw new CatalogAccessDenied();
		}
		return { value: payload.value, receipt: named };
	}

	return {
		async list(): Promise<CatalogEntry[]> {
			const generation = ++listGeneration;
			clear();
			if (signal.aborted) return [];

			const authority = await combinedAuthority(boundSource);
			const grantExpiresAt = authorizedExpiry(authority, now);
			if (
				generation !== listGeneration ||
				signal.aborted ||
				grantExpiresAt === null
			) {
				return [];
			}

			const nextEpoch = new AbortController();
			epoch = nextEpoch;
			const grantSignal = AbortSignal.any([signal, nextEpoch.signal]);
			const issued: CatalogEntry[] = [];
			const nextHandles = new Map<string, HandleBinding>();

			for (const name of CATALOG_NAMES) {
				const input = fixedInputs[name];
				const reader = boundReaders[name];
				const handle = await broker.issue(boundSource, {
					sourceId: boundSourceId,
					operation: "connector.read",
					destination: name,
					expiresAt: grantExpiresAt,
					signal: grantSignal,
					async run(receiptId, adapterSignal, operationId) {
						adapterSignal.throwIfAborted();
						const raw = await reader(input, operationId);
						adapterSignal.throwIfAborted();
						const safe = boundResult(name, operationId, raw);
						staged.set(receiptId, { value: safe });
					},
				});
				if (
					!handle ||
					generation !== listGeneration ||
					signal.aborted ||
					nextEpoch.signal.aborted
				) {
					nextEpoch.abort();
					if (epoch === nextEpoch) active.clear();
					return [];
				}
				issued.push(Object.freeze({ name, handle }));
				nextHandles.set(handle, { name, epoch: nextEpoch });
			}

			if (
				generation !== listGeneration ||
				signal.aborted ||
				nextEpoch.signal.aborted
			) {
				nextEpoch.abort();
				if (epoch === nextEpoch) active.clear();
				return [];
			}
			active = nextHandles;
			deadline = grantExpiresAt;
			return issued;
		},

		// Reauthorize the same handles without superseding concurrent recall.
		async current() {
			const previous = epoch;
			if (signal.aborted) return [];
			const expiry = authorizedExpiry(
				await combinedAuthority(boundSource),
				now,
			);
			// An empty catalog still checks live authority, but only list() can issue.
			if (!active.size || previous !== epoch || previous.signal.aborted)
				return [];
			if (
				expiry === null ||
				expiry < deadline ||
				checkedTime(now) >= deadline
			) {
				clear();
				return [];
			}
			return Array.from(active, ([handle, { name }]) =>
				Object.freeze({ name, handle }),
			);
		},

		readWithReceipt,
		async read(handle: string) {
			return (await readWithReceipt(handle)).value;
		},

		receipts(): readonly CatalogReceipt[] {
			return receiptLog.map((receipt) => Object.freeze({ ...receipt }));
		},
	};
}

function requireReader(
	map: Map<string, (input: string, operationId: string) => Promise<unknown>>,
	name: CatalogName,
) {
	const reader = map.get(name);
	if (!reader) throw new Error(`Missing reader: ${name}`);
	return reader;
}
