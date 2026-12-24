import type { Execution } from "../../identity";
import type { createBroker, Receipt } from "./index";

export type DestinationKind = "http" | "mcp";
export type DestinationScheme = "https" | "http";
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD";

export interface McpOperationBinding {
	rpcMethod: string;
	target?: string;
	protocolVersion?: string;
}

export interface DestinationBinding {
	kind: DestinationKind;
	scheme: DestinationScheme;
	host: string;
	port?: number;
	method: HttpMethod;
	pathPrefix: string;
	allowQuery?: boolean;
	mcp?: McpOperationBinding;
}

export interface NormalizedBinding {
	readonly kind: DestinationKind;
	readonly scheme: DestinationScheme;
	readonly host: string;
	readonly port: number;
	readonly method: HttpMethod;
	readonly pathPrefix: string;
	readonly allowQuery: boolean;
	readonly routeId: string;
	readonly mcp?: Readonly<{
		readonly rpcMethod: string;
		readonly target?: string;
		readonly protocolVersion?: string;
	}>;
}

export interface ParsedDestinationUrl {
	readonly scheme: DestinationScheme;
	readonly host: string;
	readonly port: number;
	readonly path: string;
	readonly query: string;
	readonly url: string;
}

export interface TransportParsedDestination {
	scheme: string;
	host: string;
	port: number;
	method: string;
	path: string;
	query: string;
	username?: string;
	password?: string;
	hash?: string;
	url?: string;
}

export type TransportParser = (
	rawUrl: string,
	method: string,
) => TransportParsedDestination | null;

export interface DestinationRequest {
	kind: DestinationKind;
	url: string;
	method: string;
	headers?: HeadersInit | Record<string, string>;
	body?: unknown;
	redirect?: RequestRedirect;
}

export interface NormalizedDestination {
	readonly kind: DestinationKind;
	readonly scheme: DestinationScheme;
	readonly host: string;
	readonly port: number;
	readonly method: HttpMethod;
	readonly path: string;
	readonly query: string;
	readonly url: string;
	readonly routeId: string;
	readonly mcp?: Readonly<{
		readonly rpcMethod: string;
		readonly target?: string;
	}>;
}

export type DenialReason =
	| "invalid_binding"
	| "kind_mismatch"
	| "ambiguous_normalization"
	| "scheme_mismatch"
	| "host_mismatch"
	| "port_mismatch"
	| "method_mismatch"
	| "path_prefix_mismatch"
	| "query_disallowed"
	| "parser_disagreement"
	| "redirect_disallowed"
	| "batch_disallowed"
	| "opaque_or_batch_request"
	| "mcp_mismatch"
	| "disallowed_header"
	| "grant_expired"
	| "grant_revoked"
	| "grant_denied"
	| "transport_error";

export interface VerifiedRequestSpec {
	readonly url: string;
	readonly method: HttpMethod;
	readonly headers: ReadonlyArray<readonly [string, string]>;
	readonly body?: string;
	readonly redirect: "error";
	readonly credentials: "omit";
	readonly cache: "no-store";
}

export type GuardResult =
	| Readonly<{
			ok: true;
			destination: NormalizedDestination;
			binding: NormalizedBinding;
			request: VerifiedRequestSpec;
	  }>
	| Readonly<{
			ok: false;
			reason: DenialReason;
	  }>;

export interface GuardOptions {
	parseTransport?: TransportParser;
}

export type Transport = (request: Request) => Promise<Response>;

export type CredentialInjector = (
	headers: Headers,
	destination: NormalizedDestination,
) => void | Promise<void>;

export interface GrantWindow {
	expiresAt: number;
	signal?: AbortSignal;
	isActive?: () => boolean | Promise<boolean>;
}

export type DestinationOutcome<T = Response> =
	| Readonly<{
			ok: true;
			status: "completed";
			destination: NormalizedDestination;
			value: T;
			receiptId?: string;
	  }>
	| Readonly<{
			ok: false;
			status: "denied" | "expired" | "revoked" | "failed";
			reason: DenialReason;
			receiptId?: string;
	  }>;

export interface DestinationTransportOptions<T = Response> {
	binding: DestinationBinding;
	grant: GrantWindow;
	transport: Transport;
	injectCredentials?: CredentialInjector;
	parseTransport?: TransportParser;
	readResponse?: (
		response: Response,
		destination: NormalizedDestination,
	) => Promise<T>;
	now?: () => number;
}

export interface BrokerDestinationOptions<T = Response> {
	binding: DestinationBinding;
	sourceId: string;
	operation: "connector.read" | "package.fetch";
	expiresAt: number;
	signal: AbortSignal;
	transport: Transport;
	injectCredentials?: CredentialInjector;
	parseTransport?: TransportParser;
	readResponse?: (
		response: Response,
		destination: NormalizedDestination,
	) => Promise<T>;
	now?: () => number;
}

const MAX_URL_LENGTH = 8192;
const ALLOWED_METHODS = new Set<HttpMethod>([
	"GET",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"HEAD",
]);
const ALLOWED_SCHEMES = new Set<DestinationScheme>(["https", "http"]);

// Routing, framing, proxy, and method-override headers are forbidden from both
// untrusted callers and credential injectors.
const ROUTING_AND_FRAMING_HEADERS = new Set([
	"host",
	"location",
	"via",
	"expect",
	"connection",
	"keep-alive",
	"transfer-encoding",
	"content-length",
	"te",
	"trailer",
	"upgrade",
	"forwarded",
	"x-real-ip",
	"x-http-method",
	"x-http-method-override",
	"x-method-override",
	"x-original-url",
	"x-rewrite-url",
]);

// Caller-supplied credential headers are also forbidden before trusted injection.
const DISALLOWED_HEADERS = new Set([
	...ROUTING_AND_FRAMING_HEADERS,
	"authorization",
	"proxy-authorization",
	"cookie",
	"x-forwarded-for",
	"x-forwarded-host",
	"x-forwarded-proto",
	"x-forwarded-port",
	"x-forwarded-prefix",
]);

// Headers that must appear at most once to prevent first-vs-last disagreement.
const SINGLETON_HEADERS = new Set([
	"content-type",
	"mcp-method",
	"mcp-name",
	"mcp-protocol-version",
]);

const MEDIA_TYPE_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

function isDisallowedRoutingOrFramingHeader(lower: string): boolean {
	return (
		ROUTING_AND_FRAMING_HEADERS.has(lower) ||
		lower.startsWith("x-forwarded-") ||
		lower.startsWith("proxy-")
	);
}

function isDisallowedCallerHeader(lower: string): boolean {
	return (
		DISALLOWED_HEADERS.has(lower) || isDisallowedRoutingOrFramingHeader(lower)
	);
}

function isDisallowedInjectorHeader(lower: string): boolean {
	return (
		isDisallowedRoutingOrFramingHeader(lower) || SINGLETON_HEADERS.has(lower)
	);
}

const BATCH_ENVELOPE_ARRAY_KEYS = new Set([
	"requests",
	"batch",
	"subrequests",
	"batchrequests",
	"rpcbatch",
]);

const CONDITIONAL_BATCH_ARRAY_KEYS = new Set([
	"operations",
	"calls",
	"queries",
	"commands",
	"items",
]);

const SUBREQUEST_INDICATOR_KEYS = new Set([
	"method",
	"url",
	"uri",
	"path",
	"jsonrpc",
	"endpoint",
	"operation",
	"query",
	"headers",
]);

const HEADER_NAME_PATTERN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const MCP_TOKEN_PATTERN = /^(?!.*,)[!-~]+$/;
const DNS_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const IPV4_PATTERN = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const NUMERIC_OR_SHORTHAND_IP_PATTERN =
	/^(?:0[xX][0-9a-fA-F]+|[0-9]+)(?:\.(?:0[xX][0-9a-fA-F]+|[0-9]+)){0,3}$/;
const BACKSLASH = String.fromCharCode(0x5c);

function defaultPortFor(scheme: DestinationScheme): number {
	return scheme === "https" ? 443 : 80;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function hasControlOrNonAscii(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x20 || code >= 0x7f) return true;
	}
	return false;
}

function hasHeaderControl(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (
			code === 0x0d ||
			code === 0x0a ||
			code === 0x00 ||
			code === 0x7f ||
			code > 0xff
		)
			return true;
		if (code < 0x20 && code !== 0x09) return true;
	}
	return false;
}

function isUnreservedByte(byte: number): boolean {
	return (
		(byte >= 0x41 && byte <= 0x5a) || // A-Z
		(byte >= 0x61 && byte <= 0x7a) || // a-z
		(byte >= 0x30 && byte <= 0x39) || // 0-9
		byte === 0x2d || // -
		byte === 0x2e || // .
		byte === 0x5f || // _
		byte === 0x7e // ~
	);
}

function validateCanonicalHost(rawHost: string): string | null {
	if (!rawHost || rawHost.length > 253 || hasControlOrNonAscii(rawHost))
		return null;
	if (rawHost !== rawHost.toLowerCase()) return null;

	// Canonical bracketed IPv6 literal (no embedded IPv4, no zone IDs).
	if (rawHost.startsWith("[") || rawHost.endsWith("]")) {
		if (!rawHost.startsWith("[") || !rawHost.endsWith("]")) return null;
		const inner = rawHost.slice(1, -1);
		if (!inner || !/^[0-9a-f:]+$/.test(inner)) return null;
		let normalized: string;
		try {
			normalized = new URL(`https://${rawHost}/`).hostname;
		} catch {
			return null;
		}
		// Reject non-canonical IPv6 representations (e.g. leading zeros, uncollapsed).
		return normalized === rawHost ? rawHost : null;
	}

	if (
		rawHost.startsWith(".") ||
		rawHost.endsWith(".") ||
		rawHost.includes("..")
	)
		return null;

	// Check strict dotted-quad IPv4 vs ambiguous numeric/octal/hex/shorthand IPs.
	if (NUMERIC_OR_SHORTHAND_IP_PATTERN.test(rawHost)) {
		const match = IPV4_PATTERN.exec(rawHost);
		if (!match) return null;
		for (let i = 1; i <= 4; i++) {
			const octet = match[i];
			if (octet.length > 1 && octet.startsWith("0")) return null;
			const num = Number(octet);
			if (!Number.isInteger(num) || num < 0 || num > 255) return null;
		}
		return rawHost;
	}

	const labels = rawHost.split(".");
	for (const label of labels) {
		if (!DNS_LABEL_PATTERN.test(label)) return null;
	}
	// Reject all-numeric final label to avoid shorthand IP confusion.
	if (/^\d+$/.test(labels[labels.length - 1])) return null;
	return rawHost;
}

function decodePathSegment(segment: string): string | null {
	try {
		return decodeURIComponent(segment);
	} catch {
		return null;
	}
}

function validateStrictPath(rawPath: string):
	| Readonly<{ ok: true; path: string }>
	| Readonly<{
			ok: false;
			reason: "ambiguous_normalization" | "batch_disallowed";
	  }> {
	if (!rawPath?.startsWith("/"))
		return { ok: false, reason: "ambiguous_normalization" };
	if (hasControlOrNonAscii(rawPath))
		return { ok: false, reason: "ambiguous_normalization" };
	if (
		rawPath.includes(BACKSLASH) ||
		rawPath.includes("//") ||
		rawPath.includes(";") ||
		rawPath.includes("?") ||
		rawPath.includes("#")
	)
		return { ok: false, reason: "ambiguous_normalization" };

	let hasEncodedUnreserved = false;
	const segments = rawPath.slice(1).split("/");
	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i];
		const isTrailingEmpty = i === segments.length - 1 && segment === "";
		if (isTrailingEmpty) continue;
		if (segment === "" || segment === "." || segment === "..")
			return { ok: false, reason: "ambiguous_normalization" };

		for (let j = 0; j < segment.length; j++) {
			if (segment[j] !== "%") continue;
			const hex = segment.slice(j + 1, j + 3);
			if (!/^[0-9A-Fa-f]{2}$/.test(hex))
				return { ok: false, reason: "ambiguous_normalization" };
			const byte = Number.parseInt(hex, 16);
			// Reject encoded delimiters, dots, double-encoding, and controls.
			if (
				byte <= 0x1f ||
				byte === 0x7f ||
				byte === 0x23 || // #
				byte === 0x25 || // %
				byte === 0x2e || // .
				byte === 0x2f || // /
				byte === 0x3b || // ;
				byte === 0x3f || // ?
				byte === 0x5c // backslash
			)
				return { ok: false, reason: "ambiguous_normalization" };
			if (isUnreservedByte(byte)) hasEncodedUnreserved = true;
			j += 2;
		}

		const decoded = decodePathSegment(segment);
		if (decoded === null)
			return { ok: false, reason: "ambiguous_normalization" };
		const lowerDecoded = decoded.toLowerCase();
		if (lowerDecoded === "$batch" || lowerDecoded === "batch")
			return { ok: false, reason: "batch_disallowed" };
	}

	if (hasEncodedUnreserved)
		return { ok: false, reason: "ambiguous_normalization" };

	return { ok: true, path: rawPath };
}

function validateStrictQuery(rawQuery: string): string | null {
	if (rawQuery === "") return "";
	if (!rawQuery.startsWith("?")) return null;
	if (hasControlOrNonAscii(rawQuery)) return null;
	if (rawQuery.includes("#") || rawQuery.includes(BACKSLASH)) return null;

	for (let i = 1; i < rawQuery.length; i++) {
		if (rawQuery[i] !== "%") continue;
		const hex = rawQuery.slice(i + 1, i + 3);
		if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return null;
		const byte = Number.parseInt(hex, 16);
		if (byte <= 0x1f || byte === 0x7f) return null;
		i += 2;
	}
	return rawQuery;
}

function matchesSegmentPrefix(path: string, prefix: string): boolean {
	if (prefix === "/") return path.startsWith("/");
	if (prefix.endsWith("/")) return path.startsWith(prefix);
	return path === prefix || path.startsWith(`${prefix}/`);
}

function formatRouteId(
	kind: DestinationKind,
	method: HttpMethod,
	scheme: DestinationScheme,
	host: string,
	port: number,
	path: string,
	mcp?: { rpcMethod: string; target?: string },
): string {
	const base = `${kind}:${method}:${scheme}://${host}:${port}${path}`;
	if (!mcp) return base;
	return mcp.target
		? `${base}|${mcp.rpcMethod}|${mcp.target}`
		: `${base}|${mcp.rpcMethod}`;
}

/**
 * Independent RFC-3986 structural authorization parser.
 * Does not rely on WHATWG `new URL()` normalization so ambiguous syntax
 * and parser differentials are caught before credential injection.
 */
export function parseAuthorizationUrl(
	rawUrl: string,
):
	| Readonly<{ ok: true; value: ParsedDestinationUrl }>
	| Readonly<{ ok: false; reason: DenialReason }> {
	if (
		typeof rawUrl !== "string" ||
		rawUrl.length === 0 ||
		rawUrl.length > MAX_URL_LENGTH
	)
		return Object.freeze({ ok: false, reason: "ambiguous_normalization" });

	if (hasControlOrNonAscii(rawUrl))
		return Object.freeze({ ok: false, reason: "ambiguous_normalization" });

	if (rawUrl.includes(BACKSLASH) || rawUrl.includes("#"))
		return Object.freeze({ ok: false, reason: "ambiguous_normalization" });

	const schemeEnd = rawUrl.indexOf("://");
	if (schemeEnd <= 0)
		return Object.freeze({ ok: false, reason: "ambiguous_normalization" });

	const rawScheme = rawUrl.slice(0, schemeEnd);
	if (
		rawScheme !== rawScheme.toLowerCase() ||
		!/^[a-z][a-z0-9+.-]*$/.test(rawScheme)
	)
		return Object.freeze({ ok: false, reason: "ambiguous_normalization" });

	if (!ALLOWED_SCHEMES.has(rawScheme as DestinationScheme))
		return Object.freeze({ ok: false, reason: "scheme_mismatch" });

	const scheme = rawScheme as DestinationScheme;
	const afterScheme = rawUrl.slice(schemeEnd + 3);
	let authorityEnd = afterScheme.length;
	const slashIndex = afterScheme.indexOf("/");
	const queryIndex = afterScheme.indexOf("?");
	if (slashIndex !== -1 && slashIndex < authorityEnd) authorityEnd = slashIndex;
	if (queryIndex !== -1 && queryIndex < authorityEnd) authorityEnd = queryIndex;

	const authority = afterScheme.slice(0, authorityEnd);
	if (!authority || authority.includes("@"))
		return Object.freeze({ ok: false, reason: "ambiguous_normalization" });

	let rawHost: string;
	let rawPort: string | undefined;
	if (authority.startsWith("[")) {
		const closeBracket = authority.indexOf("]");
		if (closeBracket === -1)
			return Object.freeze({ ok: false, reason: "ambiguous_normalization" });
		rawHost = authority.slice(0, closeBracket + 1);
		const remainder = authority.slice(closeBracket + 1);
		if (remainder !== "") {
			if (!remainder.startsWith(":"))
				return Object.freeze({ ok: false, reason: "ambiguous_normalization" });
			rawPort = remainder.slice(1);
		}
	} else {
		const firstColon = authority.indexOf(":");
		if (firstColon !== -1) {
			if (authority.indexOf(":", firstColon + 1) !== -1)
				return Object.freeze({ ok: false, reason: "ambiguous_normalization" });
			rawHost = authority.slice(0, firstColon);
			rawPort = authority.slice(firstColon + 1);
		} else {
			rawHost = authority;
		}
	}

	const host = validateCanonicalHost(rawHost);
	if (!host)
		return Object.freeze({ ok: false, reason: "ambiguous_normalization" });

	const defaultPort = defaultPortFor(scheme);
	let port = defaultPort;
	if (rawPort !== undefined) {
		if (!/^[1-9]\d{0,4}$/.test(rawPort))
			return Object.freeze({ ok: false, reason: "ambiguous_normalization" });
		const parsedPort = Number(rawPort);
		if (
			!Number.isSafeInteger(parsedPort) ||
			parsedPort < 1 ||
			parsedPort > 65535
		)
			return Object.freeze({ ok: false, reason: "ambiguous_normalization" });
		port = parsedPort;
	}

	const rest = afterScheme.slice(authorityEnd);
	let rawPath: string;
	let rawQuery: string;
	if (rest === "") {
		rawPath = "/";
		rawQuery = "";
	} else if (rest.startsWith("?")) {
		rawPath = "/";
		rawQuery = rest;
	} else {
		const restQueryIndex = rest.indexOf("?");
		if (restQueryIndex === -1) {
			rawPath = rest;
			rawQuery = "";
		} else {
			rawPath = rest.slice(0, restQueryIndex);
			rawQuery = rest.slice(restQueryIndex);
		}
	}

	const pathCheck = validateStrictPath(rawPath);
	if (!pathCheck.ok)
		return Object.freeze({ ok: false, reason: pathCheck.reason });
	const path = pathCheck.path;

	const query = validateStrictQuery(rawQuery);
	if (query === null)
		return Object.freeze({ ok: false, reason: "ambiguous_normalization" });

	const canonicalAuthority = port === defaultPort ? host : `${host}:${port}`;
	const url = `${scheme}://${canonicalAuthority}${path}${query}`;

	return Object.freeze({
		ok: true,
		value: Object.freeze({ scheme, host, port, path, query, url }),
	});
}

/**
 * Default transport parser using runtime `Request` and WHATWG `URL`.
 */
export function parseTransportDestination(
	rawUrl: string,
	method: string,
): TransportParsedDestination | null {
	try {
		const request = new Request(rawUrl, {
			method,
			redirect: "error",
			credentials: "omit",
			cache: "no-store",
		});
		const parsed = new URL(request.url);
		const scheme = parsed.protocol.endsWith(":")
			? parsed.protocol.slice(0, -1)
			: parsed.protocol;
		if (scheme !== "https" && scheme !== "http") return null;
		const port =
			parsed.port === ""
				? defaultPortFor(scheme)
				: Number.parseInt(parsed.port, 10);
		if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
		return {
			scheme,
			host: parsed.hostname,
			port,
			method: request.method,
			path: parsed.pathname,
			query: parsed.search,
			username: parsed.username,
			password: parsed.password,
			hash: parsed.hash,
			url: parsed.href,
		};
	} catch {
		return null;
	}
}

function transportAgrees(
	auth: ParsedDestinationUrl,
	method: HttpMethod,
	transport: TransportParsedDestination | null,
): boolean {
	if (!transport) return false;
	if (transport.username || transport.password || transport.hash) return false;
	if (transport.url !== undefined && transport.url !== auth.url) return false;
	return (
		transport.scheme === auth.scheme &&
		transport.host === auth.host &&
		transport.port === auth.port &&
		transport.method === method &&
		transport.path === auth.path &&
		transport.query === auth.query
	);
}

const TARGETLESS_LIST_MCP_METHODS = new Set([
	"tools/list",
	"resources/list",
	"resources/templates/list",
	"prompts/list",
]);

function isTargetedMcpMethod(rpcMethod: string): boolean {
	if (TARGETLESS_LIST_MCP_METHODS.has(rpcMethod)) return false;
	return (
		rpcMethod.startsWith("tools/") ||
		rpcMethod.startsWith("resources/") ||
		rpcMethod.startsWith("prompts/")
	);
}

/**
 * Validate and freeze a trusted destination binding.
 * Returns `null` if any bound field is invalid or ambiguous.
 */
export function normalizeBinding(
	binding: DestinationBinding,
): NormalizedBinding | null {
	if (!binding || typeof binding !== "object") return null;
	if (binding.kind !== "http" && binding.kind !== "mcp") return null;
	if (binding.scheme !== "https") return null;

	const host = validateCanonicalHost(binding.host);
	if (!host) return null;

	const port = binding.port ?? defaultPortFor(binding.scheme);
	if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return null;

	if (
		typeof binding.method !== "string" ||
		!ALLOWED_METHODS.has(binding.method)
	)
		return null;

	// Streamable HTTP MCP operations must bind POST for single JSON-RPC payloads.
	if (binding.kind === "mcp" && (binding.method !== "POST" || !binding.mcp))
		return null;

	const pathCheck = validateStrictPath(binding.pathPrefix);
	if (!pathCheck.ok) return null;
	const pathPrefix = pathCheck.path;

	const allowQuery = binding.allowQuery ?? binding.kind === "http";
	if (typeof allowQuery !== "boolean") return null;

	let mcp: NormalizedBinding["mcp"];
	if (binding.mcp !== undefined) {
		if (binding.kind !== "mcp") return null;
		const { rpcMethod, target, protocolVersion } = binding.mcp;
		if (
			typeof rpcMethod !== "string" ||
			!MCP_TOKEN_PATTERN.test(rpcMethod) ||
			rpcMethod.startsWith(":")
		)
			return null;
		if (isTargetedMcpMethod(rpcMethod) && target === undefined) return null;
		if (TARGETLESS_LIST_MCP_METHODS.has(rpcMethod) && target !== undefined)
			return null;
		if (
			target !== undefined &&
			(typeof target !== "string" ||
				!MCP_TOKEN_PATTERN.test(target) ||
				target.startsWith(":"))
		)
			return null;
		if (
			protocolVersion !== undefined &&
			(typeof protocolVersion !== "string" ||
				!MCP_TOKEN_PATTERN.test(protocolVersion))
		)
			return null;
		mcp = Object.freeze({
			rpcMethod,
			...(target !== undefined ? { target } : {}),
			...(protocolVersion !== undefined ? { protocolVersion } : {}),
		});
	}

	const routeId = formatRouteId(
		binding.kind,
		binding.method,
		binding.scheme,
		host,
		port,
		pathPrefix,
		mcp ? { rpcMethod: mcp.rpcMethod, target: mcp.target } : undefined,
	);

	return Object.freeze({
		kind: binding.kind,
		scheme: binding.scheme,
		host,
		port,
		method: binding.method,
		pathPrefix,
		allowQuery,
		routeId,
		...(mcp ? { mcp } : {}),
	});
}

function collectHeaders(raw: DestinationRequest["headers"]):
	| Readonly<{
			ok: true;
			entries: ReadonlyArray<readonly [string, string]>;
			map: Map<string, string>;
	  }>
	| Readonly<{ ok: false; reason: DenialReason }> {
	const entries: Array<readonly [string, string]> = [];
	const seenSingletons = new Set<string>();
	const map = new Map<string, string>();

	if (raw === undefined) {
		return { ok: true, entries, map };
	}

	let pairs: Array<[string, string]>;
	if (raw instanceof Headers) {
		pairs = [...raw.entries()];
	} else if (Array.isArray(raw)) {
		pairs = [];
		for (const item of raw) {
			if (
				!Array.isArray(item) ||
				item.length !== 2 ||
				typeof item[0] !== "string" ||
				typeof item[1] !== "string"
			)
				return { ok: false, reason: "disallowed_header" };
			pairs.push([item[0], item[1]]);
		}
	} else if (typeof raw === "object" && raw !== null) {
		pairs = [];
		for (const [k, v] of Object.entries(raw)) {
			if (typeof v !== "string")
				return { ok: false, reason: "disallowed_header" };
			pairs.push([k, v]);
		}
	} else {
		return { ok: false, reason: "disallowed_header" };
	}

	for (const [name, value] of pairs) {
		if (!HEADER_NAME_PATTERN.test(name) || hasHeaderControl(value))
			return { ok: false, reason: "disallowed_header" };
		const lower = name.toLowerCase();
		if (isDisallowedCallerHeader(lower))
			return { ok: false, reason: "disallowed_header" };
		if (SINGLETON_HEADERS.has(lower)) {
			if (seenSingletons.has(lower) || value.includes(","))
				return { ok: false, reason: "disallowed_header" };
			seenSingletons.add(lower);
		}
		entries.push(Object.freeze([name, value] as const));
		map.set(lower, value);
	}

	return { ok: true, entries, map };
}

function parseMediaType(
	contentType: string | undefined,
): { ok: true; mediaType: string | null } | { ok: false } {
	if (contentType === undefined) return { ok: true, mediaType: null };
	if (contentType.includes(",")) return { ok: false };
	const media = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
	if (!media || !MEDIA_TYPE_PATTERN.test(media)) return { ok: false };
	return { ok: true, mediaType: media };
}

function isDisallowedBatchContentType(mediaType: string | null): boolean {
	if (!mediaType) return false;
	if (
		mediaType.startsWith("multipart/") ||
		mediaType === "application/http" ||
		mediaType === "message/http" ||
		mediaType === "application/x-ndjson" ||
		mediaType === "application/ndjson" ||
		mediaType === "application/jsonl" ||
		mediaType === "application/json-seq" ||
		mediaType === "application/octet-stream" ||
		mediaType.includes("batch")
	)
		return true;
	return false;
}

function containsBatchEnvelope(obj: Record<string, unknown>): boolean {
	for (const [key, value] of Object.entries(obj)) {
		const lower = key.toLowerCase();
		if (BATCH_ENVELOPE_ARRAY_KEYS.has(lower) && Array.isArray(value))
			return true;
		if (CONDITIONAL_BATCH_ARRAY_KEYS.has(lower) && Array.isArray(value)) {
			for (const entry of value) {
				if (!isPlainObject(entry)) continue;
				for (const subKey of Object.keys(entry)) {
					if (SUBREQUEST_INDICATOR_KEYS.has(subKey.toLowerCase())) return true;
				}
			}
		}
	}
	return false;
}

function parseSingleJsonObjectBody(
	body: unknown,
): Readonly<{ obj: Record<string, unknown>; wireJson: string }> | null {
	let wireJson: string;
	if (typeof body === "string") {
		if (!body.trim()) return null;
		let parsed: unknown;
		try {
			parsed = JSON.parse(body);
		} catch {
			return null;
		}
		if (!isPlainObject(parsed)) return null;
		try {
			wireJson = JSON.stringify(parsed);
		} catch {
			return null;
		}
		let canonical: unknown;
		try {
			canonical = JSON.parse(wireJson);
		} catch {
			return null;
		}
		return isPlainObject(canonical) ? { obj: canonical, wireJson } : null;
	}

	if (!isPlainObject(body)) return null;

	// Serialize non-string objects once up front so toJSON() or mutating getters
	// cannot emit a different payload on the wire than what the guard validates.
	try {
		const serialized = JSON.stringify(body);
		if (typeof serialized !== "string") return null;
		wireJson = serialized;
	} catch {
		return null;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(wireJson);
	} catch {
		return null;
	}
	if (!isPlainObject(parsed)) return null;
	return { obj: parsed, wireJson };
}

function isValidMcpTargetToken(value: unknown): value is string {
	return (
		typeof value === "string" &&
		MCP_TOKEN_PATTERN.test(value) &&
		!value.startsWith(":")
	);
}

function resolveMcpTarget(
	method: string,
	params: Record<string, unknown> | undefined,
): Readonly<{ ok: true; target?: string }> | Readonly<{ ok: false }> {
	const hasName =
		params !== undefined &&
		Object.hasOwn(params, "name") &&
		params.name !== undefined;
	const hasUri =
		params !== undefined &&
		Object.hasOwn(params, "uri") &&
		params.uri !== undefined;

	// Never allow ambiguous dual target fields on any MCP request.
	if (hasName && hasUri) return { ok: false };

	if (method.startsWith("tools/")) {
		if (method === "tools/list") {
			return hasName || hasUri ? { ok: false } : { ok: true };
		}
		if (hasUri || !hasName || !isValidMcpTargetToken(params.name))
			return { ok: false };
		return { ok: true, target: params.name };
	}

	if (method.startsWith("resources/")) {
		if (method === "resources/list" || method === "resources/templates/list") {
			return hasName || hasUri ? { ok: false } : { ok: true };
		}
		if (hasName || !hasUri || !isValidMcpTargetToken(params.uri))
			return { ok: false };
		return { ok: true, target: params.uri };
	}

	if (method.startsWith("prompts/")) {
		if (method === "prompts/list") {
			return hasName || hasUri ? { ok: false } : { ok: true };
		}
		if (hasUri || !hasName || !isValidMcpTargetToken(params.name))
			return { ok: false };
		return { ok: true, target: params.name };
	}

	const rawTarget = hasName ? params.name : hasUri ? params.uri : undefined;
	if (rawTarget === undefined) return { ok: true };
	if (!isValidMcpTargetToken(rawTarget)) return { ok: false };
	return { ok: true, target: rawTarget };
}

function inspectBody(
	binding: NormalizedBinding,
	headers: Map<string, string>,
	body: unknown,
):
	| Readonly<{
			ok: true;
			serializedBody?: string;
			mcp?: Readonly<{ rpcMethod: string; target?: string }>;
	  }>
	| Readonly<{ ok: false; reason: DenialReason }> {
	const parsedMedia = parseMediaType(headers.get("content-type"));
	if (!parsedMedia.ok) return { ok: false, reason: "disallowed_header" };
	const mediaType = parsedMedia.mediaType;
	if (isDisallowedBatchContentType(mediaType))
		return { ok: false, reason: "opaque_or_batch_request" };

	if (binding.method === "GET" || binding.method === "HEAD") {
		if (body !== undefined)
			return { ok: false, reason: "opaque_or_batch_request" };
		return { ok: true };
	}

	if (binding.kind === "mcp") {
		if (mediaType !== null && mediaType !== "application/json")
			return { ok: false, reason: "opaque_or_batch_request" };

		const parsedBody = parseSingleJsonObjectBody(body);
		if (!parsedBody || containsBatchEnvelope(parsedBody.obj))
			return { ok: false, reason: "opaque_or_batch_request" };
		const { obj, wireJson } = parsedBody;

		if (
			obj.jsonrpc !== "2.0" ||
			typeof obj.method !== "string" ||
			!MCP_TOKEN_PATTERN.test(obj.method) ||
			obj.method.startsWith(":")
		)
			return { ok: false, reason: "mcp_mismatch" };

		if (
			obj.id !== undefined &&
			typeof obj.id !== "string" &&
			typeof obj.id !== "number"
		)
			return { ok: false, reason: "mcp_mismatch" };

		if (obj.params !== undefined && !isPlainObject(obj.params))
			return { ok: false, reason: "opaque_or_batch_request" };

		const params = isPlainObject(obj.params) ? obj.params : undefined;
		if (params && containsBatchEnvelope(params))
			return { ok: false, reason: "opaque_or_batch_request" };

		const resolvedTarget = resolveMcpTarget(obj.method, params);
		if (!resolvedTarget.ok) return { ok: false, reason: "mcp_mismatch" };
		const target = resolvedTarget.target;

		// Header-vs-body consistency prevents proxy/server MCP parser splits.
		const headerMethod = headers.get("mcp-method");
		if (headerMethod !== undefined && headerMethod !== obj.method)
			return { ok: false, reason: "mcp_mismatch" };

		const headerName = headers.get("mcp-name");
		if (headerName !== undefined && headerName !== target)
			return { ok: false, reason: "mcp_mismatch" };

		if (binding.mcp) {
			if (obj.method !== binding.mcp.rpcMethod)
				return { ok: false, reason: "mcp_mismatch" };
			if (
				binding.mcp.target === undefined &&
				(params?.name !== undefined || params?.uri !== undefined)
			)
				return { ok: false, reason: "mcp_mismatch" };
			if (target !== binding.mcp.target)
				return { ok: false, reason: "mcp_mismatch" };
			if (binding.mcp.protocolVersion !== undefined) {
				const headerVersion = headers.get("mcp-protocol-version");
				if (headerVersion !== binding.mcp.protocolVersion)
					return { ok: false, reason: "mcp_mismatch" };
			}
		}

		return {
			ok: true,
			serializedBody: wireJson,
			mcp: Object.freeze({
				rpcMethod: obj.method,
				...(target !== undefined ? { target } : {}),
			}),
		};
	}

	// HTTP request with optional single JSON object body.
	if (body === undefined) return { ok: true };

	if (
		mediaType !== null &&
		mediaType !== "application/json" &&
		!mediaType.endsWith("+json")
	)
		return { ok: false, reason: "opaque_or_batch_request" };

	const parsedBody = parseSingleJsonObjectBody(body);
	if (!parsedBody || containsBatchEnvelope(parsedBody.obj))
		return { ok: false, reason: "opaque_or_batch_request" };
	const { obj, wireJson } = parsedBody;

	// Never allow MCP JSON-RPC smuggling across an HTTP-bound route (PA-20).
	if ("jsonrpc" in obj) return { ok: false, reason: "kind_mismatch" };

	return { ok: true, serializedBody: wireJson };
}

/**
 * Unified destination guard for both MCP and HTTP operations.
 * Normalizes and validates the destination, compares authorization and
 * transport parsing, and rejects ambiguous normalization, redirects,
 * prefix collisions, and opaque/multiplexed batches before any credential
 * injection or transport call occurs.
 */
export function guardDestination(
	binding: DestinationBinding,
	request: DestinationRequest,
	options: GuardOptions = {},
): GuardResult {
	const bound = normalizeBinding(binding);
	if (!bound) return Object.freeze({ ok: false, reason: "invalid_binding" });

	if (!request || typeof request !== "object")
		return Object.freeze({ ok: false, reason: "ambiguous_normalization" });

	if (request.kind !== bound.kind)
		return Object.freeze({ ok: false, reason: "kind_mismatch" });

	if (request.redirect !== undefined && request.redirect !== "error")
		return Object.freeze({ ok: false, reason: "redirect_disallowed" });

	if (typeof request.method !== "string" || request.method.length === 0)
		return Object.freeze({ ok: false, reason: "method_mismatch" });
	if (
		request.method !== request.method.trim() ||
		request.method !== request.method.toUpperCase() ||
		hasControlOrNonAscii(request.method)
	)
		return Object.freeze({ ok: false, reason: "ambiguous_normalization" });
	if (!ALLOWED_METHODS.has(request.method as HttpMethod))
		return Object.freeze({ ok: false, reason: "method_mismatch" });

	const method = request.method as HttpMethod;
	if (method !== bound.method)
		return Object.freeze({ ok: false, reason: "method_mismatch" });

	const headerCheck = collectHeaders(request.headers);
	if (!headerCheck.ok)
		return Object.freeze({ ok: false, reason: headerCheck.reason });

	const parsedAuth = parseAuthorizationUrl(request.url);
	if (!parsedAuth.ok) return parsedAuth;
	const auth = parsedAuth.value;

	// Compare authorization parsing against the runtime transport parser and
	// any caller-supplied transport parser before accepting the destination.
	const runtimeTransport = parseTransportDestination(request.url, method);
	if (!transportAgrees(auth, method, runtimeTransport))
		return Object.freeze({ ok: false, reason: "parser_disagreement" });

	if (options.parseTransport) {
		let customTransport: TransportParsedDestination | null = null;
		try {
			customTransport = options.parseTransport(request.url, method);
		} catch {
			customTransport = null;
		}
		if (!transportAgrees(auth, method, customTransport))
			return Object.freeze({ ok: false, reason: "parser_disagreement" });
	}

	if (auth.scheme !== bound.scheme)
		return Object.freeze({ ok: false, reason: "scheme_mismatch" });
	if (auth.host !== bound.host)
		return Object.freeze({ ok: false, reason: "host_mismatch" });
	if (auth.port !== bound.port)
		return Object.freeze({ ok: false, reason: "port_mismatch" });
	if (!matchesSegmentPrefix(auth.path, bound.pathPrefix))
		return Object.freeze({ ok: false, reason: "path_prefix_mismatch" });
	if (!bound.allowQuery && auth.query !== "")
		return Object.freeze({ ok: false, reason: "query_disallowed" });

	const bodyCheck = inspectBody(bound, headerCheck.map, request.body);
	if (!bodyCheck.ok)
		return Object.freeze({ ok: false, reason: bodyCheck.reason });

	const finalHeaders: Array<readonly [string, string]> = [
		...headerCheck.entries,
	];
	if (
		bodyCheck.serializedBody !== undefined &&
		!headerCheck.map.has("content-type")
	) {
		finalHeaders.push(Object.freeze(["Content-Type", "application/json"]));
	}

	const destination: NormalizedDestination = Object.freeze({
		kind: bound.kind,
		scheme: auth.scheme,
		host: auth.host,
		port: auth.port,
		method,
		path: auth.path,
		query: auth.query,
		url: auth.url,
		routeId: formatRouteId(
			bound.kind,
			method,
			auth.scheme,
			auth.host,
			auth.port,
			auth.path,
			bodyCheck.mcp,
		),
		...(bodyCheck.mcp ? { mcp: bodyCheck.mcp } : {}),
	});

	const verifiedRequest: VerifiedRequestSpec = Object.freeze({
		url: auth.url,
		method,
		headers: Object.freeze(finalHeaders),
		...(bodyCheck.serializedBody !== undefined
			? { body: bodyCheck.serializedBody }
			: {}),
		redirect: "error",
		credentials: "omit",
		cache: "no-store",
	});

	return Object.freeze({
		ok: true,
		destination,
		binding: bound,
		request: verifiedRequest,
	});
}

function isRedirectResponse(response: Response, expectedUrl: string): boolean {
	if (response.type === "opaqueredirect") return true;
	if (response.redirected === true) return true;
	if (response.status >= 300 && response.status < 400) return true;
	if (response.url && response.url !== expectedUrl) return true;
	return false;
}

function cancelBody(response: Response) {
	void response.body?.cancel().catch(() => {});
}

function deny(
	status: "denied" | "expired" | "revoked" | "failed",
	reason: DenialReason,
	receiptId?: string,
): DestinationOutcome<never> {
	return Object.freeze(
		receiptId !== undefined
			? { ok: false, status, reason, receiptId }
			: { ok: false, status, reason },
	);
}

async function buildAuthorizedRequest(
	spec: VerifiedRequestSpec,
	destination: NormalizedDestination,
	signal: AbortSignal | undefined,
	injectCredentials: CredentialInjector | undefined,
): Promise<Request | null> {
	const headers = new Headers();
	const verifiedNames = new Set<string>();
	for (const [name, value] of spec.headers) {
		headers.append(name, value);
		verifiedNames.add(name.toLowerCase());
	}
	if (injectCredentials) {
		const injected = new Headers();
		await injectCredentials(injected, destination);
		for (const [name, value] of injected.entries()) {
			if (!HEADER_NAME_PATTERN.test(name) || hasHeaderControl(value))
				return null;
			const lower = name.toLowerCase();
			if (isDisallowedInjectorHeader(lower) || verifiedNames.has(lower))
				return null;
			headers.append(name, value);
		}
	}
	return new Request(spec.url, {
		method: spec.method,
		headers,
		...(spec.body !== undefined ? { body: spec.body } : {}),
		redirect: "error",
		credentials: "omit",
		cache: "no-store",
		...(signal ? { signal } : {}),
	});
}

/**
 * Create a destination-bound transport wrapper for parent wiring.
 * Verifies grant validity, authorization/transport parser agreement,
 * normalization, redirects, and batch rules before injecting credentials
 * or invoking the underlying transport. Denials carry no payload.
 */
export function createDestinationTransport<T = Response>(
	options: DestinationTransportOptions<T>,
) {
	const now = options.now ?? Date.now;
	const bound = normalizeBinding(options.binding);
	const expiresAt = options.grant.expiresAt;
	const grantSignal = options.grant.signal;
	const isActive = options.grant.isActive;
	const parseTransport = options.parseTransport;
	const injectCredentials = options.injectCredentials;
	const transport = options.transport;
	const readResponse = options.readResponse;

	async function checkGrant(): Promise<
		| { ok: true }
		| { ok: false; status: "expired" | "revoked"; reason: DenialReason }
	> {
		if (!Number.isSafeInteger(expiresAt) || now() >= expiresAt)
			return { ok: false, status: "expired", reason: "grant_expired" };
		if (grantSignal?.aborted)
			return { ok: false, status: "revoked", reason: "grant_revoked" };
		if (isActive) {
			let active = false;
			try {
				active = Boolean(await isActive());
			} catch {
				active = false;
			}
			if (!active)
				return { ok: false, status: "revoked", reason: "grant_revoked" };
		}
		if (now() >= expiresAt)
			return { ok: false, status: "expired", reason: "grant_expired" };
		if (grantSignal?.aborted)
			return { ok: false, status: "revoked", reason: "grant_revoked" };
		return { ok: true };
	}

	async function send(
		request: DestinationRequest,
	): Promise<DestinationOutcome<T>> {
		if (!bound) return deny("denied", "invalid_binding");

		const preGrant = await checkGrant();
		if (!preGrant.ok) return deny(preGrant.status, preGrant.reason);

		const guarded = guardDestination(bound, request, {
			parseTransport,
		});
		if (!guarded.ok) return deny("denied", guarded.reason);

		// Re-verify grant immediately before credential injection.
		const beforeInject = await checkGrant();
		if (!beforeInject.ok) return deny(beforeInject.status, beforeInject.reason);

		let outbound: Request | null;
		try {
			outbound = await buildAuthorizedRequest(
				guarded.request,
				guarded.destination,
				grantSignal,
				injectCredentials,
			);
		} catch {
			return deny("failed", "transport_error");
		}
		if (!outbound) return deny("denied", "disallowed_header");

		// Re-verify grant after async credential injection before calling transport.
		const afterInject = await checkGrant();
		if (!afterInject.ok) return deny(afterInject.status, afterInject.reason);

		let response: Response;
		try {
			response = await transport(outbound);
		} catch {
			const postErrorGrant = await checkGrant();
			if (!postErrorGrant.ok)
				return deny(postErrorGrant.status, postErrorGrant.reason);
			return deny("failed", "transport_error");
		}

		if (isRedirectResponse(response, guarded.destination.url)) {
			cancelBody(response);
			return deny("denied", "redirect_disallowed");
		}

		const postGrant = await checkGrant();
		if (!postGrant.ok) {
			cancelBody(response);
			return deny(postGrant.status, postGrant.reason);
		}

		if (readResponse) {
			try {
				const value = await readResponse(response, guarded.destination);
				const finalGrant = await checkGrant();
				if (!finalGrant.ok) return deny(finalGrant.status, finalGrant.reason);
				return Object.freeze({
					ok: true,
					status: "completed",
					destination: guarded.destination,
					value,
				});
			} catch {
				cancelBody(response);
				const finalGrant = await checkGrant();
				if (!finalGrant.ok) return deny(finalGrant.status, finalGrant.reason);
				return deny("failed", "transport_error");
			}
		}

		return Object.freeze({
			ok: true,
			status: "completed",
			destination: guarded.destination,
			value: response as T,
		});
	}

	return Object.freeze({ binding: bound, send });
}

/**
 * Wire a destination-bound transport directly into `createBroker` (PA-15/PA-20).
 * Issues one short-lived broker grant per verified request, re-checks authority
 * before and after transport, and releases the staged value only after the
 * broker receipt commits and authority remains valid.
 */
export function bindBrokerDestination<T = Response>(
	broker: ReturnType<typeof createBroker>,
	execution: Execution,
	options: BrokerDestinationOptions<T>,
) {
	const bound = normalizeBinding(options.binding);
	const pinnedExecution = Object.freeze({ ...execution });
	const {
		sourceId,
		operation,
		expiresAt,
		signal,
		transport,
		injectCredentials,
		parseTransport,
		readResponse,
	} = options;
	const now = options.now ?? Date.now;

	async function send(
		caller: Execution,
		request: DestinationRequest,
	): Promise<DestinationOutcome<T>> {
		if (!bound) return deny("denied", "invalid_binding");

		if (!Number.isSafeInteger(expiresAt) || now() >= expiresAt)
			return deny("expired", "grant_expired");
		if (signal.aborted) return deny("revoked", "grant_revoked");

		const guarded = guardDestination(bound, request, {
			parseTransport,
		});
		if (!guarded.ok) return deny("denied", guarded.reason);

		const snapshot: DestinationRequest = Object.freeze({
			kind: guarded.destination.kind,
			url: guarded.request.url,
			method: guarded.request.method,
			headers: guarded.request.headers.map(
				([name, value]) => [name, value] as [string, string],
			),
			...(guarded.request.body !== undefined
				? { body: guarded.request.body }
				: {}),
			redirect: "error",
		});

		const once = new AbortController();
		const callSignal = AbortSignal.any([signal, once.signal]);
		let staged: { value: T } | undefined;
		const failure: { reason: DenialReason; hardDenied: boolean } = {
			reason: "transport_error",
			hardDenied: false,
		};
		let keepHandleLive = false;

		try {
			const handle = await broker.issue(pinnedExecution, {
				sourceId,
				operation,
				destination: guarded.destination.routeId,
				expiresAt,
				signal: callSignal,
				async run(_receiptId, abort) {
					if (now() >= expiresAt) {
						failure.reason = "grant_expired";
						throw new Error("Destination grant expired");
					}
					const rechecked = guardDestination(bound, snapshot, {
						parseTransport,
					});
					if (!rechecked.ok) {
						failure.reason = rechecked.reason;
						failure.hardDenied = true;
						throw new Error("Destination guard failed");
					}
					const outbound = await buildAuthorizedRequest(
						rechecked.request,
						rechecked.destination,
						abort,
						injectCredentials,
					);
					if (!outbound) {
						failure.reason = "disallowed_header";
						failure.hardDenied = true;
						throw new Error("Disallowed header");
					}
					if (now() >= expiresAt) {
						failure.reason = "grant_expired";
						throw new Error("Destination grant expired");
					}
					if (abort.aborted || signal.aborted) {
						failure.reason = "grant_revoked";
						throw new Error("Destination call aborted");
					}
					if (!(await broker.current(pinnedExecution, expiresAt))) {
						failure.reason =
							now() >= expiresAt ? "grant_expired" : "grant_revoked";
						throw new Error("Destination authority no longer current");
					}
					if (now() >= expiresAt) {
						failure.reason = "grant_expired";
						throw new Error("Destination grant expired");
					}
					if (abort.aborted || signal.aborted) {
						failure.reason = "grant_revoked";
						throw new Error("Destination call aborted");
					}
					const response = await transport(outbound);
					if (isRedirectResponse(response, rechecked.destination.url)) {
						cancelBody(response);
						failure.reason = "redirect_disallowed";
						failure.hardDenied = true;
						throw new Error("Redirect disallowed");
					}
					if (now() >= expiresAt) {
						cancelBody(response);
						failure.reason = "grant_expired";
						throw new Error("Destination grant expired");
					}
					if (abort.aborted || signal.aborted) {
						cancelBody(response);
						failure.reason = "grant_revoked";
						throw new Error("Destination call aborted");
					}
					if (readResponse) {
						try {
							const value = await readResponse(response, rechecked.destination);
							if (now() >= expiresAt) {
								failure.reason = "grant_expired";
								throw new Error("Destination grant expired");
							}
							if (abort.aborted || signal.aborted) {
								failure.reason = "grant_revoked";
								throw new Error("Destination call aborted");
							}
							staged = { value };
						} catch (error) {
							cancelBody(response);
							throw error;
						}
					} else {
						staged = { value: response as T };
					}
				},
			});

			if (!handle) {
				if (now() >= expiresAt) return deny("expired", "grant_expired");
				if (signal.aborted) return deny("revoked", "grant_revoked");
				return deny("denied", "grant_denied");
			}

			const receipt: Receipt = await broker.use(caller, {
				handle,
				operation,
				destination: guarded.destination.routeId,
			});

			if (receipt.outcome === "expired") {
				if (staged && staged.value instanceof Response)
					cancelBody(staged.value);
				return deny("expired", "grant_expired", receipt.id);
			}
			if (receipt.outcome === "revoked") {
				if (staged && staged.value instanceof Response)
					cancelBody(staged.value);
				return deny("revoked", "grant_revoked", receipt.id);
			}
			if (receipt.outcome === "denied") {
				if (staged && staged.value instanceof Response)
					cancelBody(staged.value);
				return deny("denied", "grant_denied", receipt.id);
			}
			if (receipt.outcome === "failed") {
				if (staged && staged.value instanceof Response)
					cancelBody(staged.value);
				const status = failure.hardDenied
					? "denied"
					: failure.reason === "grant_expired"
						? "expired"
						: failure.reason === "grant_revoked"
							? "revoked"
							: "failed";
				return deny(status, failure.reason, receipt.id);
			}

			if (
				signal.aborted ||
				now() >= expiresAt ||
				!(await broker.current(pinnedExecution, expiresAt)) ||
				signal.aborted ||
				staged === undefined
			) {
				if (staged && staged.value instanceof Response)
					cancelBody(staged.value);
				return deny(
					now() >= expiresAt ? "expired" : "revoked",
					now() >= expiresAt ? "grant_expired" : "grant_revoked",
					receipt.id,
				);
			}

			if (!readResponse) {
				keepHandleLive = true;
			}

			return Object.freeze({
				ok: true,
				status: "completed",
				destination: guarded.destination,
				value: staged.value,
				receiptId: receipt.id,
			});
		} finally {
			if (!keepHandleLive) once.abort();
		}
	}

	return Object.freeze({ binding: bound, send });
}
