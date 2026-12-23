export const WEB_TELEMETRY_SCHEMA = "mirla.web.telemetry.v1" as const;

export const WEB_TELEMETRY_EVENT_KINDS = [
	"pageview",
	"navigation",
	"interaction",
] as const;

export type WebTelemetryEventKind = (typeof WEB_TELEMETRY_EVENT_KINDS)[number];

export type WebTelemetryTransportKind = "first_party_event";

export interface WebTelemetryTargetInput {
	kind?: unknown;
	url?: unknown;
}

export type ThirdPartyPixelViolation =
	| "prohibited_pixel_field"
	| "prohibited_transport"
	| "invalid_first_party_origin"
	| "invalid_target_url"
	| "credentials_in_url"
	| "third_party_origin"
	| "pixel_resource_url";

export type ThirdPartyPixelCheckResult =
	| { allowed: true }
	| { allowed: false; reason: ThirdPartyPixelViolation; detail: string };

export interface ThirdPartyPixelCheckInput {
	firstPartyOrigin?: unknown;
	endpoint?: unknown;
	targets?: readonly WebTelemetryTargetInput[];
	pixels?: unknown;
	thirdPartyPixels?: unknown;
	trackingPixels?: unknown;
	beacons?: unknown;
	scripts?: unknown;
	thirdPartyScripts?: unknown;
	tags?: unknown;
	trackers?: unknown;
	pixelUrl?: unknown;
	imageUrl?: unknown;
	imgSrc?: unknown;
}

export interface WebTelemetryPolicy {
	routes: readonly string[];
	eventKinds?: readonly WebTelemetryEventKind[];
	firstPartyOrigin?: string;
	endpoint?: string;
	targets?: readonly WebTelemetryTargetInput[];
	pixels?: readonly never[];
}

export interface RawWebTelemetryInput {
	kind?: unknown;
	url?: unknown;
	referrer?: unknown;
	timestamp?: unknown;
}

export interface ProjectedWebTelemetryEvent {
	readonly schema: typeof WEB_TELEMETRY_SCHEMA;
	readonly kind: WebTelemetryEventKind;
	readonly route: string;
	readonly referrerOrigin?: string;
	readonly timestamp?: string;
}

type RouteSegment =
	| { readonly kind: "static"; readonly literal: string }
	| { readonly kind: "prefixed_param"; readonly prefix: string }
	| { readonly kind: "param" };

export interface CompiledRouteTemplate {
	readonly template: string;
	readonly segments: readonly RouteSegment[];
}

export interface WebTelemetryProjector {
	readonly routes: readonly string[];
	readonly eventKinds: readonly WebTelemetryEventKind[];
	readonly firstPartyOrigin: string | null;
	projectRoute(input: unknown): string | null;
	reduceReferrer(input: unknown): string | null;
	project(input: unknown): ProjectedWebTelemetryEvent | null;
	serialize(input: unknown): string | null;
}

const MAX_INPUT_LENGTH = 4096;
const MAX_TEMPLATE_LENGTH = 256;
const MAX_ORIGIN_LENGTH = 255;

const BACKSLASH = String.fromCharCode(92);
const HTTP_SCHEME_PREFIX = /^https?:\/\//i;
const ANY_SCHEME_PREFIX = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const STATIC_SEGMENT = /^[a-zA-Z0-9._~@-]+$/;
const PARAM_SEGMENT = /^:([a-zA-Z][a-zA-Z0-9_]*)$/;
const PREFIXED_PARAM_SEGMENT = /^([a-zA-Z0-9._~@-]+):([a-zA-Z][a-zA-Z0-9_]*)$/;
const VALID_PERCENT_ESCAPE = /^%[0-9a-fA-F]{2}$/;
const DANGEROUS_ENCODED_OCTET = /%(?:0[0-9a-f]|1[0-9a-f]|2f|5c|7f)/i;
const ENCODED_DOT_SEGMENT = /^(?:\.|%2e){1,2}$/i;
const ISO_UTC_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const PIXEL_EXTENSION = /\.(?:gif|png|jpe?g|webp|svg|bmp|ico|avif|tiff?)$/i;
const PIXEL_SEGMENT =
	/(?:^|\/)(?:pixel|pixels|1x1|spacer|tracker|trackers|beacon|beacons|tr)(?:\/|$)/i;

const PROHIBITED_PIXEL_FIELDS = [
	"pixels",
	"thirdPartyPixels",
	"trackingPixels",
	"beacons",
	"scripts",
	"thirdPartyScripts",
	"tags",
	"trackers",
	"pixelUrl",
	"imageUrl",
	"imgSrc",
] as const;

const POLICY_FIELDS = new Set<PropertyKey>([
	"routes",
	"eventKinds",
	"firstPartyOrigin",
	"endpoint",
	"targets",
	...PROHIBITED_PIXEL_FIELDS,
]);

const ALLOWED_EVENT_KINDS = new Set<string>(WEB_TELEMETRY_EVENT_KINDS);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object") return false;
	const proto = Object.getPrototypeOf(value);
	return proto === null || proto === Object.prototype;
}

function hasControlOrSurrogate(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f) return true;
		if (code >= 0xd800 && code <= 0xdbff) {
			if (i + 1 >= value.length) return true;
			const next = value.charCodeAt(i + 1);
			if (next < 0xdc00 || next > 0xdfff) return true;
			i++;
		} else if (code >= 0xdc00 && code <= 0xdfff) {
			return true;
		}
	}
	return false;
}

function normalizeOrigin(value: unknown): string | null {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > MAX_ORIGIN_LENGTH ||
		value !== value.trim() ||
		hasControlOrSurrogate(value) ||
		value.includes(BACKSLASH) ||
		!HTTP_SCHEME_PREFIX.test(value)
	) {
		return null;
	}
	const schemeEnd = value.indexOf("://") + 3;
	const authority = value.slice(schemeEnd);
	if (
		authority.length === 0 ||
		authority.includes("@") ||
		authority.includes("/") ||
		authority.includes("?") ||
		authority.includes("#") ||
		/\s/.test(authority)
	) {
		return null;
	}
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return null;
	}
	if (
		(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
		parsed.username !== "" ||
		parsed.password !== "" ||
		parsed.origin === "null" ||
		parsed.hostname.length === 0 ||
		parsed.pathname !== "/" ||
		parsed.search !== "" ||
		parsed.hash !== "" ||
		parsed.origin.length > MAX_ORIGIN_LENGTH
	) {
		return null;
	}
	return parsed.origin;
}

function extractHttpParts(
	input: string,
): { authority: string; rawPathname: string; parsed: URL } | null {
	const schemeEnd = input.indexOf("://") + 3;
	let pathStart = -1;
	let authorityEnd = input.length;
	for (let i = schemeEnd; i < input.length; i++) {
		const ch = input[i];
		if (ch === "/" || ch === "?" || ch === "#") {
			authorityEnd = i;
			if (ch === "/") pathStart = i;
			break;
		}
	}
	const authority = input.slice(schemeEnd, authorityEnd);
	if (
		authority.length === 0 ||
		authority.includes("@") ||
		authority.includes(BACKSLASH) ||
		/\s/.test(authority)
	) {
		return null;
	}

	let rawPathname = "/";
	if (pathStart !== -1) {
		let pathEnd = input.length;
		for (let i = pathStart; i < input.length; i++) {
			const ch = input[i];
			if (ch === "?" || ch === "#") {
				pathEnd = i;
				break;
			}
		}
		rawPathname = input.slice(pathStart, pathEnd);
	}

	let parsed: URL;
	try {
		parsed = new URL(input);
	} catch {
		return null;
	}
	if (
		(parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
		parsed.username !== "" ||
		parsed.password !== "" ||
		parsed.origin === "null" ||
		parsed.hostname.length === 0
	) {
		return null;
	}
	return { authority, rawPathname, parsed };
}

function validateAndDecodePath(rawPathname: string): string[] | null {
	if (
		!rawPathname.startsWith("/") ||
		rawPathname.includes(BACKSLASH) ||
		rawPathname.includes("//") ||
		hasControlOrSurrogate(rawPathname)
	) {
		return null;
	}
	if (rawPathname === "/") return [];

	const trimmed = rawPathname.endsWith("/")
		? rawPathname.slice(0, -1)
		: rawPathname;
	if (trimmed.length === 0) return [];

	const rawSegments = trimmed.slice(1).split("/");
	const decoded: string[] = [];

	for (const rawSeg of rawSegments) {
		if (rawSeg.length === 0) return null;

		for (let i = 0; i < rawSeg.length; i++) {
			if (rawSeg[i] === "%") {
				const octet = rawSeg.slice(i, i + 3);
				if (!VALID_PERCENT_ESCAPE.test(octet)) return null;
				if (DANGEROUS_ENCODED_OCTET.test(octet)) return null;
				i += 2;
			}
		}

		let seg: string;
		try {
			seg = decodeURIComponent(rawSeg);
		} catch {
			return null;
		}
		if (
			seg.length === 0 ||
			seg === "." ||
			seg === ".." ||
			ENCODED_DOT_SEGMENT.test(seg) ||
			seg.includes("/") ||
			seg.includes(BACKSLASH) ||
			hasControlOrSurrogate(seg) ||
			DANGEROUS_ENCODED_OCTET.test(seg)
		) {
			return null;
		}
		decoded.push(seg);
	}

	return decoded;
}

function segmentWeight(segment: RouteSegment): number {
	if (segment.kind === "static") return 3;
	if (segment.kind === "prefixed_param") return 2;
	return 1;
}

function compareTemplates(
	a: { compiled: CompiledRouteTemplate; index: number },
	b: { compiled: CompiledRouteTemplate; index: number },
): number {
	const len = a.compiled.segments.length;
	if (len !== b.compiled.segments.length)
		return len - b.compiled.segments.length;
	for (let i = 0; i < len; i++) {
		const diff =
			segmentWeight(b.compiled.segments[i]) -
			segmentWeight(a.compiled.segments[i]);
		if (diff !== 0) return diff;
		const left = a.compiled.segments[i];
		const right = b.compiled.segments[i];
		if (
			left.kind === "prefixed_param" &&
			right.kind === "prefixed_param" &&
			left.prefix.length !== right.prefix.length
		)
			return right.prefix.length - left.prefix.length;
	}
	return a.index - b.index;
}

function compileSingleRouteTemplate(template: unknown): CompiledRouteTemplate {
	if (
		typeof template !== "string" ||
		template.length === 0 ||
		template.length > MAX_TEMPLATE_LENGTH ||
		!template.startsWith("/") ||
		hasControlOrSurrogate(template) ||
		template.includes("?") ||
		template.includes("#") ||
		template.includes(BACKSLASH) ||
		template.includes("%") ||
		template.includes("*") ||
		template.includes("//") ||
		/\s/.test(template)
	) {
		throw new Error(
			"Invalid route template; use a canonical path starting with '/' and explicit ':param' segments",
		);
	}

	if (template === "/") {
		return Object.freeze({
			template: "/",
			segments: Object.freeze([]),
		});
	}

	if (template.endsWith("/")) {
		throw new Error(
			`Invalid route template '${template}'; omit trailing slash on non-root route templates`,
		);
	}

	const rawSegments = template.slice(1).split("/");
	const segments: RouteSegment[] = [];
	const seenParams = new Set<string>();

	for (const seg of rawSegments) {
		if (seg.length === 0 || seg === "." || seg === "..") {
			throw new Error(
				`Invalid route template '${template}'; dot and empty segments are disallowed`,
			);
		}
		const paramMatch = PARAM_SEGMENT.exec(seg);
		if (paramMatch) {
			const name = paramMatch[1];
			if (seenParams.has(name)) {
				throw new Error(
					`Invalid route template '${template}'; duplicate parameter ':${name}'`,
				);
			}
			seenParams.add(name);
			segments.push(Object.freeze({ kind: "param" }));
			continue;
		}
		const prefixedMatch = PREFIXED_PARAM_SEGMENT.exec(seg);
		if (prefixedMatch) {
			const [, prefix, name] = prefixedMatch;
			if (seenParams.has(name)) {
				throw new Error(
					`Invalid route template '${template}'; duplicate parameter ':${name}'`,
				);
			}
			seenParams.add(name);
			segments.push(Object.freeze({ kind: "prefixed_param", prefix }));
			continue;
		}
		if (!STATIC_SEGMENT.test(seg)) {
			throw new Error(
				`Invalid route template '${template}'; unsupported segment '${seg}'`,
			);
		}
		segments.push(Object.freeze({ kind: "static", literal: seg }));
	}

	return Object.freeze({
		template,
		segments: Object.freeze(segments),
	});
}

// Only lists validated, ordered and deeply frozen here are reusable.
const compiledLists = new WeakSet<object>();

export function compileRouteTemplates(
	templates: readonly string[],
): readonly CompiledRouteTemplate[] {
	if (!Array.isArray(templates)) {
		throw new Error("Route allowlist must be an array of route templates");
	}
	const seen = new Set<string>();
	const entries: Array<{ compiled: CompiledRouteTemplate; index: number }> = [];
	for (let i = 0; i < templates.length; i++) {
		const compiled = compileSingleRouteTemplate(templates[i]);
		if (seen.has(compiled.template)) continue;
		seen.add(compiled.template);
		entries.push({ compiled, index: i });
	}
	entries.sort(compareTemplates);
	const compiled = Object.freeze(entries.map((entry) => entry.compiled));
	compiledLists.add(compiled);
	return compiled;
}

function isCompiledList(
	routes: readonly string[] | readonly CompiledRouteTemplate[],
): routes is readonly CompiledRouteTemplate[] {
	return compiledLists.has(routes);
}

function matchCompiledRoute(
	decodedSegments: readonly string[],
	compiledRoutes: readonly CompiledRouteTemplate[],
): string | null {
	for (const candidate of compiledRoutes) {
		if (candidate.segments.length !== decodedSegments.length) continue;
		let matched = true;
		for (let i = 0; i < candidate.segments.length; i++) {
			const expected = candidate.segments[i];
			const actual = decodedSegments[i];
			if (expected.kind === "static") {
				if (actual !== expected.literal) {
					matched = false;
					break;
				}
			} else if (expected.kind === "prefixed_param") {
				if (
					!actual.startsWith(expected.prefix) ||
					actual.length <= expected.prefix.length
				) {
					matched = false;
					break;
				}
			} else if (actual.length === 0) {
				matched = false;
				break;
			}
		}
		if (matched) return candidate.template;
	}
	return null;
}

export function projectRouteTemplate(
	input: unknown,
	routes: readonly string[] | readonly CompiledRouteTemplate[],
	options: { firstPartyOrigin?: string } = {},
): string | null {
	if (!isPlainRecord(options))
		throw new Error("Route options must be a plain object");
	if (Reflect.ownKeys(options).some((key) => key !== "firstPartyOrigin"))
		throw new Error("Route options accept only firstPartyOrigin");
	const compiled = isCompiledList(routes)
		? routes
		: compileRouteTemplates(routes);
	let expectedOrigin: string | null = null;
	if (
		Object.hasOwn(options, "firstPartyOrigin") &&
		options.firstPartyOrigin !== undefined
	) {
		expectedOrigin = normalizeOrigin(options.firstPartyOrigin);
		if (expectedOrigin === null) {
			throw new Error(
				"Invalid firstPartyOrigin; provide an http(s) origin without credentials, path, query or fragment",
			);
		}
	}

	if (
		typeof input !== "string" ||
		input.length === 0 ||
		input.length > MAX_INPUT_LENGTH ||
		input !== input.trim() ||
		hasControlOrSurrogate(input)
	) {
		return null;
	}

	let rawPathname: string;
	if (input.startsWith("/")) {
		if (input.startsWith("//")) return null;
		let pathEnd = input.length;
		for (let i = 0; i < input.length; i++) {
			const ch = input[i];
			if (ch === "?" || ch === "#") {
				pathEnd = i;
				break;
			}
		}
		rawPathname = input.slice(0, pathEnd);
	} else if (HTTP_SCHEME_PREFIX.test(input)) {
		const parts = extractHttpParts(input);
		if (!parts) return null;
		if (expectedOrigin !== null && parts.parsed.origin !== expectedOrigin) {
			return null;
		}
		rawPathname = parts.rawPathname;
	} else {
		return null;
	}

	const decodedSegments = validateAndDecodePath(rawPathname);
	if (!decodedSegments) return null;

	return matchCompiledRoute(decodedSegments, compiled);
}

export function reduceReferrerToOrigin(input: unknown): string | null {
	if (
		typeof input !== "string" ||
		input.length === 0 ||
		input.length > MAX_INPUT_LENGTH ||
		input !== input.trim() ||
		hasControlOrSurrogate(input) ||
		input.includes(BACKSLASH) ||
		!HTTP_SCHEME_PREFIX.test(input)
	) {
		return null;
	}

	const parts = extractHttpParts(input);
	if (!parts) return null;
	if (parts.parsed.origin.length > MAX_ORIGIN_LENGTH) return null;
	return parts.parsed.origin;
}

function validateTargetUrl(
	url: unknown,
	firstPartyOrigin: string,
): ThirdPartyPixelCheckResult {
	if (
		typeof url !== "string" ||
		url.length === 0 ||
		url.length > MAX_INPUT_LENGTH ||
		url !== url.trim() ||
		hasControlOrSurrogate(url) ||
		url.includes(BACKSLASH)
	) {
		return {
			allowed: false,
			reason: "invalid_target_url",
			detail:
				"Telemetry target URL must be a clean same-origin path or http(s) URL",
		};
	}

	let parsed: URL;
	let rawTarget = url;
	if (url.startsWith("/")) {
		if (url.startsWith("//")) {
			return {
				allowed: false,
				reason: "third_party_origin",
				detail: "Protocol-relative telemetry targets are prohibited",
			};
		}
		try {
			parsed = new URL(url, firstPartyOrigin);
		} catch {
			return {
				allowed: false,
				reason: "invalid_target_url",
				detail: "Telemetry target path could not be parsed",
			};
		}
	} else if (HTTP_SCHEME_PREFIX.test(url)) {
		const schemeEnd = url.indexOf("://") + 3;
		let authorityEnd = url.length;
		for (let i = schemeEnd; i < url.length; i++) {
			const ch = url[i];
			if (ch === "/" || ch === "?" || ch === "#") {
				authorityEnd = i;
				break;
			}
		}
		const authority = url.slice(schemeEnd, authorityEnd);
		rawTarget = url.slice(authorityEnd) || "/";
		if (authority.includes("@")) {
			return {
				allowed: false,
				reason: "credentials_in_url",
				detail: "Remove credentials from the telemetry target URL",
			};
		}
		if (authority.length === 0 || /\s/.test(authority)) {
			return {
				allowed: false,
				reason: "invalid_target_url",
				detail: "Telemetry target URL has an invalid authority",
			};
		}
		try {
			parsed = new URL(url);
		} catch {
			return {
				allowed: false,
				reason: "invalid_target_url",
				detail: "Telemetry target URL could not be parsed",
			};
		}
		if (parsed.username !== "" || parsed.password !== "") {
			return {
				allowed: false,
				reason: "credentials_in_url",
				detail: "Remove credentials from the telemetry target URL",
			};
		}
	} else if (ANY_SCHEME_PREFIX.test(url)) {
		return {
			allowed: false,
			reason: "invalid_target_url",
			detail: "Only first-party http(s) telemetry targets are allowed",
		};
	} else {
		return {
			allowed: false,
			reason: "invalid_target_url",
			detail: "Telemetry target URL must be an absolute path or http(s) URL",
		};
	}

	if (parsed.origin !== firstPartyOrigin) {
		return {
			allowed: false,
			reason: "third_party_origin",
			detail:
				"Third-party telemetry origins and pixels are prohibited; use the first-party origin",
		};
	}

	const decodedTargetSegments = validateAndDecodePath(
		rawTarget.split(/[?#]/, 1)[0] || "/",
	);
	if (
		!decodedTargetSegments ||
		decodedTargetSegments.some((segment) => /[%?#;\s]/.test(segment))
	) {
		return {
			allowed: false,
			reason: "invalid_target_url",
			detail: "Telemetry target path contains disallowed or malformed encoding",
		};
	}
	const normalizedTargetPath = `/${decodedTargetSegments.join("/")}`;

	if (
		/[?#]/.test(url) ||
		PIXEL_EXTENSION.test(parsed.pathname) ||
		PIXEL_EXTENSION.test(normalizedTargetPath) ||
		PIXEL_SEGMENT.test(parsed.pathname) ||
		PIXEL_SEGMENT.test(normalizedTargetPath)
	) {
		return {
			allowed: false,
			reason: "pixel_resource_url",
			detail:
				"Image pixels, query-string beacons and pixel paths are prohibited; use a first-party structured event endpoint",
		};
	}

	return { allowed: true };
}

function prohibitedField(
	input: Record<string, unknown>,
): ThirdPartyPixelCheckResult | null {
	for (const field of PROHIBITED_PIXEL_FIELDS) {
		if (!Object.hasOwn(input, field)) continue;
		const value = input[field];
		if (value === undefined || value === null || value === false) continue;
		if (Array.isArray(value) && value.length === 0) continue;
		return {
			allowed: false,
			reason: "prohibited_pixel_field",
			detail: `Remove prohibited telemetry field '${field}'; third-party pixels, scripts and beacons are disallowed`,
		};
	}

	return null;
}

export function checkNoThirdPartyPixels(
	input: ThirdPartyPixelCheckInput,
): ThirdPartyPixelCheckResult {
	if (!isPlainRecord(input)) {
		return {
			allowed: false,
			reason: "invalid_target_url",
			detail: "Telemetry target configuration must be a plain object",
		};
	}

	if (Reflect.ownKeys(input).some((key) => !POLICY_FIELDS.has(key))) {
		return {
			allowed: false,
			reason: "prohibited_transport",
			detail: "Remove unknown telemetry policy fields",
		};
	}
	const violation = prohibitedField(input);
	if (violation) return violation;
	const hasEndpoint =
		Object.hasOwn(input, "endpoint") && input.endpoint !== undefined;
	const hasTargets =
		Object.hasOwn(input, "targets") && input.targets !== undefined;

	let firstPartyOrigin: string | null = null;
	if (
		Object.hasOwn(input, "firstPartyOrigin") &&
		input.firstPartyOrigin !== undefined
	) {
		firstPartyOrigin = normalizeOrigin(input.firstPartyOrigin);
		if (firstPartyOrigin === null) {
			return {
				allowed: false,
				reason: "invalid_first_party_origin",
				detail:
					"Set firstPartyOrigin to an http(s) origin without credentials, path, query or fragment",
			};
		}
	}

	if ((hasEndpoint || hasTargets) && firstPartyOrigin === null) {
		return {
			allowed: false,
			reason: "invalid_first_party_origin",
			detail:
				"Declare firstPartyOrigin before configuring any telemetry endpoint or target",
		};
	}

	if (hasEndpoint && firstPartyOrigin !== null) {
		const check = validateTargetUrl(input.endpoint, firstPartyOrigin);
		if (!check.allowed) return check;
	}

	if (hasTargets) {
		if (!Array.isArray(input.targets)) {
			return {
				allowed: false,
				reason: "prohibited_transport",
				detail: "Telemetry targets must be an array",
			};
		}
		for (const target of input.targets) {
			if (!isPlainRecord(target) || target.kind !== "first_party_event") {
				return {
					allowed: false,
					reason: "prohibited_transport",
					detail:
						"Only 'first_party_event' telemetry transports are allowed; pixels, images, scripts and iframes are prohibited",
				};
			}
			const targetViolation = prohibitedField(target);
			if (targetViolation) return targetViolation;
			if (
				Reflect.ownKeys(target).some((key) => key !== "kind" && key !== "url")
			) {
				return {
					allowed: false,
					reason: "prohibited_transport",
					detail: "Telemetry targets accept only kind and url",
				};
			}
			if (firstPartyOrigin !== null) {
				const check = validateTargetUrl(target.url, firstPartyOrigin);
				if (!check.allowed) return check;
			}
		}
	}

	return { allowed: true };
}

export function assertNoThirdPartyPixels(
	input: ThirdPartyPixelCheckInput,
): void {
	const result = checkNoThirdPartyPixels(input);
	if (!result.allowed) {
		throw new Error(`${result.reason}: ${result.detail}`);
	}
}

function sanitizeUtcTimestamp(value: unknown): string | null {
	if (typeof value !== "string" || !ISO_UTC_TIMESTAMP.test(value)) return null;
	const ms = Date.parse(value);
	if (!Number.isFinite(ms)) return null;
	const canonical = new Date(ms).toISOString();
	const expected = value.includes(".") ? value : value.replace(/Z$/, ".000Z");
	return canonical === expected ? value : null;
}

function resolveAllowedEventKinds(
	kinds: readonly WebTelemetryEventKind[] | undefined,
): Set<WebTelemetryEventKind> {
	if (kinds === undefined) {
		return new Set<WebTelemetryEventKind>(WEB_TELEMETRY_EVENT_KINDS);
	}
	if (!Array.isArray(kinds) || kinds.length === 0) {
		throw new Error("eventKinds must be a non-empty allowlist");
	}
	const resolved = new Set<WebTelemetryEventKind>();
	for (const kind of kinds) {
		if (typeof kind !== "string" || !ALLOWED_EVENT_KINDS.has(kind)) {
			throw new Error(
				"Invalid eventKind in allowlist; use 'pageview', 'navigation' or 'interaction'",
			);
		}
		resolved.add(kind as WebTelemetryEventKind);
	}
	return resolved;
}

export function createWebTelemetryProjector(
	policy: WebTelemetryPolicy,
): WebTelemetryProjector {
	if (!isPlainRecord(policy)) {
		throw new Error("Web telemetry policy must be a plain object");
	}
	assertNoThirdPartyPixels(policy as ThirdPartyPixelCheckInput);

	const compiledRoutes = compileRouteTemplates(policy.routes);
	const allowedKinds = resolveAllowedEventKinds(policy.eventKinds);
	const firstPartyOrigin =
		Object.hasOwn(policy, "firstPartyOrigin") &&
		policy.firstPartyOrigin !== undefined
			? normalizeOrigin(policy.firstPartyOrigin)
			: null;
	const routeOptions =
		firstPartyOrigin !== null ? { firstPartyOrigin } : undefined;

	function projectRoute(input: unknown): string | null {
		return projectRouteTemplate(input, compiledRoutes, routeOptions);
	}

	function project(input: unknown): ProjectedWebTelemetryEvent | null {
		if (!isPlainRecord(input)) return null;
		const rawKind = Object.hasOwn(input, "kind") ? input.kind : undefined;
		if (
			typeof rawKind !== "string" ||
			!allowedKinds.has(rawKind as WebTelemetryEventKind)
		) {
			return null;
		}
		const rawUrl = Object.hasOwn(input, "url") ? input.url : undefined;
		const route = projectRoute(rawUrl);
		if (route === null) return null;

		const event: {
			schema: typeof WEB_TELEMETRY_SCHEMA;
			kind: WebTelemetryEventKind;
			route: string;
			referrerOrigin?: string;
			timestamp?: string;
		} = {
			schema: WEB_TELEMETRY_SCHEMA,
			kind: rawKind as WebTelemetryEventKind,
			route,
		};

		if (Object.hasOwn(input, "referrer")) {
			const referrerOrigin = reduceReferrerToOrigin(input.referrer);
			if (referrerOrigin !== null) {
				event.referrerOrigin = referrerOrigin;
			}
		}

		if (Object.hasOwn(input, "timestamp")) {
			const timestamp = sanitizeUtcTimestamp(input.timestamp);
			if (timestamp !== null) {
				event.timestamp = timestamp;
			}
		}

		return event;
	}

	function serialize(input: unknown): string | null {
		const projected = project(input);
		if (projected === null) return null;
		return JSON.stringify(projected);
	}

	return Object.freeze({
		routes: Object.freeze(compiledRoutes.map((entry) => entry.template)),
		eventKinds: Object.freeze([...allowedKinds]),
		firstPartyOrigin,
		projectRoute,
		reduceReferrer: reduceReferrerToOrigin,
		project,
		serialize,
	});
}

export function projectWebTelemetryEvent(
	input: unknown,
	policy: WebTelemetryPolicy,
): ProjectedWebTelemetryEvent | null {
	return createWebTelemetryProjector(policy).project(input);
}

export function serializeWebTelemetryEvent(
	input: unknown,
	policy: WebTelemetryPolicy,
): string | null {
	return createWebTelemetryProjector(policy).serialize(input);
}
