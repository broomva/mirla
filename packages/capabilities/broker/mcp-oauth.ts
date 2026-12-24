import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Execution } from "../../identity";
import {
	createDestinationTransport,
	type DenialReason,
	type DestinationBinding,
	type DestinationRequest,
	guardDestination,
	type NormalizedBinding,
	type NormalizedDestination,
	normalizeBinding,
	parseAuthorizationUrl,
	type Transport,
	type TransportParser,
} from "./destination";
import {
	ABSOLUTE_MIN_SECRET_BYTES,
	createResponseFilter,
	inspectStagedResponse,
	type ReleaseReceipt,
	type ReleaseScope,
	type ResponseLimits,
	type StagingConfig,
	type WithholdReason,
} from "./response-filter";

export const DEFAULT_MCP_PROTOCOL_VERSION = "2026-07-28";
export const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024;
export const DEFAULT_PENDING_AUTH_TTL_MS = 5 * 60 * 1000;

export type TokenEndpointAuthMethod =
	"none" | "client_secret_post" | "client_secret_basic";

export interface TrustedMcpIssuerConfig {
	readonly issuer: string;
	readonly resource: string;
	readonly redirectUri: string;
	readonly approvedScopes: readonly string[];
	readonly protocolVersion?: string;
	readonly client?: Readonly<{
		readonly clientId: string;
		readonly clientSecret?: string;
		readonly tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
	}>;
	readonly endpoints: Readonly<{
		readonly protectedResourceMetadata: string;
		readonly authorizationServerMetadata: string;
		readonly authorizationEndpoint: string;
		readonly tokenEndpoint: string;
		readonly registrationEndpoint?: string;
		readonly mcpEndpoint: string;
	}>;
	readonly dynamicClientRegistration?: Readonly<{
		readonly enabled: boolean;
		readonly tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
		readonly allowRefreshToken?: boolean;
		readonly clientName?: string;
	}>;
}

export interface NormalizedTrustedIssuer {
	readonly issuer: string;
	readonly resource: string;
	readonly redirectUri: string;
	readonly approvedScopes: readonly string[];
	readonly protocolVersion: string;
	readonly preconfiguredClient?: Readonly<{
		readonly clientId: string;
		readonly clientSecret?: string;
		readonly tokenEndpointAuthMethod: TokenEndpointAuthMethod;
	}>;
	readonly endpoints: Readonly<{
		readonly protectedResourceMetadata: NormalizedBinding;
		readonly authorizationServerMetadata: NormalizedBinding;
		readonly authorizationEndpoint: string;
		readonly authorizationEndpointBinding: NormalizedBinding;
		readonly tokenEndpoint: NormalizedBinding;
		readonly registrationEndpoint?: NormalizedBinding;
		readonly mcpEndpointBase: Readonly<{
			readonly scheme: "https";
			readonly host: string;
			readonly port: number;
			readonly pathPrefix: string;
			readonly url: string;
		}>;
	}>;
	readonly dynamicClientRegistration: Readonly<{
		readonly enabled: boolean;
		readonly tokenEndpointAuthMethod: TokenEndpointAuthMethod;
		readonly allowRefreshToken: boolean;
		readonly clientName: string;
	}>;
}

export type McpOAuthReason =
	| DenialReason
	| "untrusted_issuer"
	| "invalid_config"
	| "metadata_mismatch"
	| "dcr_not_configured"
	| "redirect_uri_mismatch"
	| "state_mismatch"
	| "state_expired"
	| "issuer_mismatch"
	| "resource_mismatch"
	| "pkce_required"
	| "invalid_token_response"
	| "scope_escalation_disallowed"
	| "insufficient_scope"
	| "scope_reduced"
	| "grant_not_found"
	| "grant_disconnected"
	| "stale_grant_revision"
	| "refresh_unavailable"
	| "caller_mismatch"
	| "operation_denied"
	| "response_withheld"
	| "invalid_mcp_response";

export type ResponseWithholdDetail =
	| "secret_reflected"
	| "unsupported_encoding"
	| "size_overflow"
	| "inspection_failed";

export interface ResponseInspectionInput {
	readonly destination: NormalizedDestination;
	readonly status: number;
	readonly headers: ReadonlyArray<readonly [string, string]>;
	readonly bodyBytes: Uint8Array;
	readonly bodyText: string;
	readonly secrets: ReadonlyArray<string>;
}

export type ResponseInspectionDecision =
	| Readonly<{ ok: true }>
	| Readonly<{ ok: false; reason: ResponseWithholdDetail }>;

export type ResponseInspector = (
	input: ResponseInspectionInput,
) => ResponseInspectionDecision | Promise<ResponseInspectionDecision>;

export interface VerifiedProtectedResourceMetadata {
	readonly resource: string;
	readonly authorizationServers: readonly string[];
	readonly scopesSupported: readonly string[];
	readonly bearerMethodsSupported: readonly string[];
}

export interface VerifiedAuthorizationServerMetadata {
	readonly issuer: string;
	readonly authorizationEndpoint: string;
	readonly tokenEndpoint: string;
	readonly registrationEndpoint?: string;
	readonly codeChallengeMethodsSupported: readonly string[];
	readonly responseTypesSupported: readonly string[];
	readonly grantTypesSupported: readonly string[];
}

export interface DiscoveryMetadata {
	readonly protectedResource: VerifiedProtectedResourceMetadata;
	readonly authorizationServer: VerifiedAuthorizationServerMetadata;
	readonly grantsAuthority: false;
}

export interface RegisteredClientSummary {
	readonly issuer: string;
	readonly clientId: string;
	readonly redirectUri: string;
	readonly tokenEndpointAuthMethod: TokenEndpointAuthMethod;
	readonly hasClientSecret: boolean;
}

export interface AuthorizationRequestPlan {
	readonly issuer: string;
	readonly resource: string;
	readonly authorizationUrl: string;
	readonly state: string;
	readonly redirectUri: string;
	readonly codeChallenge: string;
	readonly codeChallengeMethod: "S256";
	readonly requestedScopes: readonly string[];
	readonly expiresAt: number;
}

export interface AuthorizationCallbackInput {
	readonly code: string;
	readonly state: string;
	readonly redirectUri: string;
	readonly iss?: string;
	readonly resource?: string;
}

export interface GrantSummary {
	readonly grantHandle: string;
	readonly status: "active" | "revoked" | "disconnected";
	readonly revision: number;
	readonly issuer: string;
	readonly resource: string;
	readonly approvedScopes: readonly string[];
	readonly grantedScopes: readonly string[];
	readonly grantExpiresAt: number;
	readonly accessTokenExpiresAt: number;
	readonly hasRefreshToken: boolean;
	readonly invalidationReason?: "disconnected" | "revoked" | "scope_reduced";
}

export type McpRpcMethod =
	"tools/call" | "resources/read" | "tools/list" | "resources/list";

export interface ScopedMcpOperationSpec {
	readonly label: string;
	readonly rpcMethod: McpRpcMethod;
	readonly target?: string;
	readonly requiredScopes: readonly string[];
}

export interface WorkerOperationHandle {
	readonly operationHandle: string;
	readonly label: string;
	readonly rpcMethod: McpRpcMethod;
	readonly target?: string;
	readonly requiredScopes: readonly string[];
}

export interface WorkerCallResult<T = unknown> {
	readonly ok: true;
	readonly status: "completed";
	readonly operation: string;
	readonly destination: string;
	readonly revision: number;
	readonly value: T;
}

export interface DeniedOutcome {
	readonly ok: false;
	readonly status: "denied" | "expired" | "revoked" | "withheld" | "failed";
	readonly reason: McpOAuthReason;
	readonly detail?: ResponseWithholdDetail;
	readonly providerOutcome?: "completed";
}

export type McpOAuthOutcome<T> =
	Readonly<{ ok: true; status: "completed"; value: T }> | DeniedOutcome;

export type WorkerMcpOutcome<T = unknown> = WorkerCallResult<T> | DeniedOutcome;

export interface McpOAuthCustodyOptions {
	readonly issuers: readonly TrustedMcpIssuerConfig[];
	readonly transport: Transport;
	readonly parseTransport?: TransportParser;
	readonly inspectResponse?: ResponseInspector;
	readonly responseFilter?: Readonly<{
		readonly limits?: ResponseLimits;
		readonly staging?: StagingConfig;
		readonly recordReceipt?: (
			receipt: Readonly<ReleaseReceipt>,
		) => void | Promise<void>;
	}>;
	readonly authorityCheck?: (
		execution: Execution,
		expiresAt: number,
	) => boolean | Promise<boolean>;
	readonly maxResponseBytes?: number;
	readonly pendingAuthTtlMs?: number;
	readonly now?: () => number;
	readonly randomCodeVerifier?: () => string;
	readonly randomState?: () => string;
}

export interface StartAuthorizationInput {
	readonly issuer: string;
	readonly resource: string;
	readonly execution: Execution;
	readonly scopes: readonly string[];
	readonly grantExpiresAt: number;
	readonly redirectUri?: string;
	readonly signal?: AbortSignal;
}

export interface RegisterClientInput {
	readonly issuer: string;
	readonly redirectUri?: string;
	readonly registrationEndpointOverride?: string;
	readonly signal?: AbortSignal;
	readonly expiresAt?: number;
}

export interface DiscoverMetadataInput {
	readonly issuer: string;
	readonly resource?: string;
	readonly protectedResourceMetadataUrlOverride?: string;
	readonly authorizationServerMetadataUrlOverride?: string;
	readonly signal?: AbortSignal;
	readonly expiresAt?: number;
}

export interface WorkerSurfaceOptions {
	readonly grantHandle: string;
	readonly caller: Execution;
	readonly operations: readonly ScopedMcpOperationSpec[];
	readonly maxScopes?: readonly string[];
}

export interface OpaqueWorkerSurface {
	readonly operations: readonly WorkerOperationHandle[];
	invoke<T = unknown>(
		caller: Execution,
		input: Readonly<{
			readonly operationHandle: string;
			readonly arguments?: Record<string, unknown>;
			readonly cursor?: string;
		}>,
	): Promise<WorkerMcpOutcome<T>>;
}

const SCOPE_TOKEN_PATTERN = /^[!#$%&'()*+\-./0-9:<=>?@A-Z[\]^_`a-z{|}~]+$/;
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
const TOKEN_VALUE_PATTERN = /^[A-Za-z0-9._~+/-]+=*$/;
const CLIENT_ID_PATTERN = /^[!-~]{1,256}$/;
const MIN_SECRET_INSPECTION_LENGTH = 6;

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function constantTimeEquals(a: string, b: string): boolean {
	const bufA = Buffer.from(a, "utf8");
	const bufB = Buffer.from(b, "utf8");
	if (bufA.length !== bufB.length) return false;
	return timingSafeEqual(bufA, bufB);
}

function matchesExecution(a: Execution, b: Execution): boolean {
	return (
		a.executionId === b.executionId &&
		a.personId === b.personId &&
		a.agentId === b.agentId &&
		a.agentRevision === b.agentRevision &&
		a.workspaceId === b.workspaceId &&
		a.goalId === b.goalId &&
		a.sourceId === b.sourceId &&
		a.grantRevision === b.grantRevision
	);
}

function normalizeScopes(scopes: readonly string[]): readonly string[] | null {
	if (!Array.isArray(scopes) || scopes.length === 0) return null;
	const unique = new Set<string>();
	for (const scope of scopes) {
		if (typeof scope !== "string" || !SCOPE_TOKEN_PATTERN.test(scope))
			return null;
		unique.add(scope);
	}
	return Object.freeze([...unique].sort());
}

function parseScopeString(raw: string): readonly string[] | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const parts = trimmed.split(/\s+/);
	return normalizeScopes(parts);
}

function isScopeSubset(
	subset: readonly string[],
	superset: readonly string[],
): boolean {
	const allowed = new Set(superset);
	return subset.every((scope) => allowed.has(scope));
}

function parseCanonicalHttpsIdentifier(raw: string): string | null {
	if (typeof raw !== "string" || raw.length === 0) return null;
	const parsed = parseAuthorizationUrl(raw);
	if (!parsed.ok || parsed.value.scheme !== "https" || parsed.value.query)
		return null;
	const { host, port, path } = parsed.value;
	const authority = port === 443 ? host : `${host}:${port}`;
	// Reject non-canonical trailing slash for root identifier or mismatched spelling.
	if (path === "/") {
		if (raw.endsWith("/")) return null;
		const canonical = `https://${authority}`;
		return raw === canonical ? canonical : null;
	}
	const canonical = `https://${authority}${path}`;
	return raw === canonical ? canonical : null;
}

function bindingFromExactHttpsUrl(
	rawUrl: string,
	method: "GET" | "POST",
): NormalizedBinding | null {
	const parsed = parseAuthorizationUrl(rawUrl);
	if (!parsed.ok || parsed.value.scheme !== "https" || parsed.value.query)
		return null;
	const binding: DestinationBinding = {
		kind: "http",
		scheme: "https",
		host: parsed.value.host,
		port: parsed.value.port,
		method,
		pathPrefix: parsed.value.path,
		allowQuery: false,
	};
	const normalized = normalizeBinding(binding);
	if (!normalized) return null;
	const expectedUrl =
		parsed.value.port === 443
			? `https://${parsed.value.host}${parsed.value.path}`
			: `https://${parsed.value.host}:${parsed.value.port}${parsed.value.path}`;
	if (parsed.value.url !== expectedUrl) return null;
	return normalized;
}

function exactBindingUrl(binding: NormalizedBinding): string {
	const authority =
		binding.port === 443 ? binding.host : `${binding.host}:${binding.port}`;
	return `${binding.scheme}://${authority}${binding.pathPrefix}`;
}

export function computePkceS256Challenge(codeVerifier: string): string {
	if (!PKCE_VERIFIER_PATTERN.test(codeVerifier)) {
		throw new Error("Invalid PKCE code_verifier format");
	}
	return createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
}

export function generatePkceCodeVerifier(): string {
	return randomBytes(32).toString("base64url");
}

export function generateOAuthState(): string {
	return randomBytes(24).toString("base64url");
}

/**
 * Validate and freeze a trusted MCP OAuth issuer configuration.
 * Returns `null` if any pinned identifier, endpoint, redirect URI, or scope
 * fails strict HTTPS / destination binding validation.
 */
export function validateTrustedIssuerConfig(
	config: TrustedMcpIssuerConfig,
): NormalizedTrustedIssuer | null {
	if (!config || typeof config !== "object") return null;

	const issuer = parseCanonicalHttpsIdentifier(config.issuer);
	const resource = parseCanonicalHttpsIdentifier(config.resource);
	if (!issuer || !resource) return null;

	const redirectParsed = parseAuthorizationUrl(config.redirectUri);
	if (
		!redirectParsed.ok ||
		redirectParsed.value.scheme !== "https" ||
		redirectParsed.value.query !== "" ||
		redirectParsed.value.url !== config.redirectUri
	)
		return null;

	const approvedScopes = normalizeScopes(config.approvedScopes);
	if (!approvedScopes) return null;

	const protocolVersion =
		config.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION;
	if (!/^[!-~]+$/.test(protocolVersion)) return null;

	const ep = config.endpoints;
	if (!ep || typeof ep !== "object") return null;

	const protectedResourceMetadata = bindingFromExactHttpsUrl(
		ep.protectedResourceMetadata,
		"GET",
	);
	const authorizationServerMetadata = bindingFromExactHttpsUrl(
		ep.authorizationServerMetadata,
		"GET",
	);
	const authorizationEndpointBinding = bindingFromExactHttpsUrl(
		ep.authorizationEndpoint,
		"GET",
	);
	const tokenEndpoint = bindingFromExactHttpsUrl(ep.tokenEndpoint, "POST");
	if (
		!protectedResourceMetadata ||
		!authorizationServerMetadata ||
		!authorizationEndpointBinding ||
		!tokenEndpoint
	)
		return null;

	// Ensure metadata/auth/token endpoints remain pinned to the issuer host, and
	// protected-resource metadata + MCP endpoint remain pinned to the resource host.
	const issuerParsed = parseAuthorizationUrl(issuer);
	const resourceParsed = parseAuthorizationUrl(resource);
	const mcpParsed = parseAuthorizationUrl(ep.mcpEndpoint);
	if (
		!issuerParsed.ok ||
		!resourceParsed.ok ||
		!mcpParsed.ok ||
		mcpParsed.value.scheme !== "https" ||
		mcpParsed.value.query !== ""
	)
		return null;

	if (
		authorizationServerMetadata.host !== issuerParsed.value.host ||
		authorizationServerMetadata.port !== issuerParsed.value.port ||
		authorizationEndpointBinding.host !== issuerParsed.value.host ||
		authorizationEndpointBinding.port !== issuerParsed.value.port ||
		tokenEndpoint.host !== issuerParsed.value.host ||
		tokenEndpoint.port !== issuerParsed.value.port
	)
		return null;

	if (
		protectedResourceMetadata.host !== resourceParsed.value.host ||
		protectedResourceMetadata.port !== resourceParsed.value.port ||
		mcpParsed.value.host !== resourceParsed.value.host ||
		mcpParsed.value.port !== resourceParsed.value.port
	)
		return null;

	// MCP endpoint path must stay within the pinned resource path.
	if (
		resourceParsed.value.path !== "/" &&
		mcpParsed.value.path !== resourceParsed.value.path &&
		!mcpParsed.value.path.startsWith(`${resourceParsed.value.path}/`)
	)
		return null;

	let registrationEndpoint: NormalizedBinding | undefined;
	if (ep.registrationEndpoint !== undefined) {
		const regBinding = bindingFromExactHttpsUrl(
			ep.registrationEndpoint,
			"POST",
		);
		if (
			!regBinding ||
			regBinding.host !== issuerParsed.value.host ||
			regBinding.port !== issuerParsed.value.port
		)
			return null;
		registrationEndpoint = regBinding;
	}

	const dcrEnabled = config.dynamicClientRegistration?.enabled === true;
	if (dcrEnabled && !registrationEndpoint) return null;

	const dcrAuthMethod: TokenEndpointAuthMethod =
		config.dynamicClientRegistration?.tokenEndpointAuthMethod ?? "none";
	if (
		dcrAuthMethod !== "none" &&
		dcrAuthMethod !== "client_secret_post" &&
		dcrAuthMethod !== "client_secret_basic"
	)
		return null;

	let preconfiguredClient: NormalizedTrustedIssuer["preconfiguredClient"];
	if (config.client !== undefined) {
		if (!CLIENT_ID_PATTERN.test(config.client.clientId)) return null;
		const authMethod: TokenEndpointAuthMethod =
			config.client.tokenEndpointAuthMethod ??
			(config.client.clientSecret ? "client_secret_post" : "none");
		if (
			authMethod !== "none" &&
			authMethod !== "client_secret_post" &&
			authMethod !== "client_secret_basic"
		)
			return null;
		if (
			authMethod !== "none" &&
			(!config.client.clientSecret ||
				config.client.clientSecret.length < MIN_SECRET_INSPECTION_LENGTH ||
				!TOKEN_VALUE_PATTERN.test(config.client.clientSecret))
		)
			return null;
		if (authMethod === "none" && config.client.clientSecret !== undefined)
			return null;
		preconfiguredClient = Object.freeze({
			clientId: config.client.clientId,
			...(config.client.clientSecret !== undefined
				? { clientSecret: config.client.clientSecret }
				: {}),
			tokenEndpointAuthMethod: authMethod,
		});
	}

	return Object.freeze({
		issuer,
		resource,
		redirectUri: redirectParsed.value.url,
		approvedScopes,
		protocolVersion,
		...(preconfiguredClient ? { preconfiguredClient } : {}),
		endpoints: Object.freeze({
			protectedResourceMetadata,
			authorizationServerMetadata,
			authorizationEndpoint: exactBindingUrl(authorizationEndpointBinding),
			authorizationEndpointBinding,
			tokenEndpoint,
			...(registrationEndpoint ? { registrationEndpoint } : {}),
			mcpEndpointBase: Object.freeze({
				scheme: "https",
				host: mcpParsed.value.host,
				port: mcpParsed.value.port,
				pathPrefix: mcpParsed.value.path,
				url: mcpParsed.value.url,
			}),
		}),
		dynamicClientRegistration: Object.freeze({
			enabled: dcrEnabled,
			tokenEndpointAuthMethod: dcrAuthMethod,
			allowRefreshToken:
				config.dynamicClientRegistration?.allowRefreshToken ?? true,
			clientName:
				config.dynamicClientRegistration?.clientName ?? "mirla-broker",
		}),
	});
}

function formUrlEncodeCredential(value: string): string {
	return new URLSearchParams([["", value]]).toString().slice(1);
}

function collectDecodedJsonStrings(value: unknown): string {
	const parts: string[] = [];
	const walk = (node: unknown): void => {
		if (typeof node === "string") {
			parts.push(node);
			return;
		}
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		if (node !== null && typeof node === "object") {
			for (const [key, entry] of Object.entries(
				node as Record<string, unknown>,
			)) {
				parts.push(key);
				walk(entry);
			}
		}
	};
	walk(value);
	return parts.join("\n");
}

function buildSecretVariants(secret: string): ReadonlyArray<string> {
	const variants = new Set<string>();
	const base64 = Buffer.from(secret, "utf8").toString("base64");
	const base64NoPad = base64.replace(/=+$/, "");
	const base64Url = Buffer.from(secret, "utf8").toString("base64url");
	const urlEncoded = encodeURIComponent(secret);

	for (const candidate of [
		secret,
		secret.toLowerCase(),
		urlEncoded,
		urlEncoded.toLowerCase(),
		base64,
		base64NoPad,
		base64Url,
	]) {
		if (candidate.length >= MIN_SECRET_INSPECTION_LENGTH) {
			variants.add(candidate);
		}
	}
	return [...variants];
}

/**
 * Default pluggable response inspector.
 * Checks buffered response headers and decoded body against custody secrets
 * in literal, case-folded, URL-encoded, base64, and base64url forms.
 */
export function defaultResponseInspector(
	input: ResponseInspectionInput,
): ResponseInspectionDecision {
	const bodyLower = input.bodyText.toLowerCase();
	const headerEntries = input.headers.map(
		([name, value]) =>
			[name, name.toLowerCase(), value, value.toLowerCase()] as const,
	);

	for (const secret of input.secrets) {
		if (
			typeof secret !== "string" ||
			secret.length < MIN_SECRET_INSPECTION_LENGTH
		)
			continue;
		const variants = buildSecretVariants(secret);
		for (const variant of variants) {
			const variantLower = variant.toLowerCase();
			if (input.bodyText.includes(variant) || bodyLower.includes(variantLower))
				return Object.freeze({ ok: false, reason: "secret_reflected" });
			for (const [name, nameLower, value, valueLower] of headerEntries) {
				if (
					name.includes(variant) ||
					nameLower.includes(variantLower) ||
					value.includes(variant) ||
					valueLower.includes(variantLower)
				)
					return Object.freeze({ ok: false, reason: "secret_reflected" });
			}
		}
	}

	return Object.freeze({ ok: true });
}

function isRedirectResponse(response: Response, expectedUrl: string): boolean {
	if (response.type === "opaqueredirect") return true;
	if (response.redirected === true) return true;
	if (response.status >= 300 && response.status < 400) return true;
	if (response.url && response.url !== expectedUrl) return true;
	return false;
}

function cancelBody(response: Response): void {
	void response.body?.cancel().catch(() => {});
}

function denyOutcome(
	status: DeniedOutcome["status"],
	reason: McpOAuthReason,
	extra?: Readonly<{
		detail?: ResponseWithholdDetail;
		providerOutcome?: "completed";
	}>,
): DeniedOutcome {
	return Object.freeze({
		ok: false,
		status,
		reason,
		...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
		...(extra?.providerOutcome !== undefined
			? { providerOutcome: extra.providerOutcome }
			: {}),
	});
}

async function readBoundedResponse(
	response: Response,
	maxBytes: number,
): Promise<
	| Readonly<{
			ok: true;
			status: number;
			headers: ReadonlyArray<readonly [string, string]>;
			bodyBytes: Uint8Array;
			bodyText: string;
	  }>
	| Readonly<{ ok: false; reason: ResponseWithholdDetail }>
> {
	const contentEncoding =
		response.headers.get("content-encoding")?.trim().toLowerCase() ?? "";
	if (contentEncoding !== "" && contentEncoding !== "identity") {
		cancelBody(response);
		return { ok: false, reason: "unsupported_encoding" };
	}

	const headers: Array<readonly [string, string]> = [];
	response.headers.forEach((value, name) => {
		headers.push(Object.freeze([name, value] as const));
	});

	let bodyBytes: Uint8Array;
	if (response.body === null) {
		bodyBytes = new Uint8Array(0);
	} else {
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let total = 0;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				total += value.byteLength;
				if (total > maxBytes) {
					await reader.cancel().catch(() => {});
					return { ok: false, reason: "size_overflow" };
				}
				chunks.push(value);
			}
		} catch {
			await reader.cancel().catch(() => {});
			return { ok: false, reason: "inspection_failed" };
		}
		bodyBytes = new Uint8Array(total);
		let offset = 0;
		for (const chunk of chunks) {
			bodyBytes.set(chunk, offset);
			offset += chunk.byteLength;
		}
	}

	let bodyText: string;
	try {
		bodyText = new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes);
	} catch {
		return { ok: false, reason: "unsupported_encoding" };
	}

	return {
		ok: true,
		status: response.status,
		headers: Object.freeze(headers),
		bodyBytes,
		bodyText,
	};
}

interface InternalClientRecord {
	clientId: string;
	clientSecret?: string;
	tokenEndpointAuthMethod: TokenEndpointAuthMethod;
	redirectUri: string;
}

interface InternalPendingAuthorization {
	readonly state: string;
	readonly issuer: string;
	readonly resource: string;
	readonly redirectUri: string;
	readonly codeVerifier: string;
	readonly clientId: string;
	readonly clientSecret?: string;
	readonly tokenEndpointAuthMethod: TokenEndpointAuthMethod;
	readonly requestedScopes: readonly string[];
	readonly execution: Execution;
	readonly grantExpiresAt: number;
	readonly pendingExpiresAt: number;
	readonly signal?: AbortSignal;
}

interface InternalGrant {
	readonly grantHandle: string;
	readonly issuerConfig: NormalizedTrustedIssuer;
	readonly execution: Execution;
	readonly clientId: string;
	clientSecret?: string;
	readonly tokenEndpointAuthMethod: TokenEndpointAuthMethod;
	readonly redirectUri: string;
	readonly grantExpiresAt: number;
	readonly externalSignal?: AbortSignal;
	readonly abortController: AbortController;
	readonly lifetimeSignal: AbortSignal;
	status: "active" | "revoked" | "disconnected";
	invalidationReason?: "disconnected" | "revoked" | "scope_reduced";
	revision: number;
	approvedScopes: readonly string[];
	grantedScopes: readonly string[];
	accessToken: string;
	refreshToken?: string;
	accessTokenExpiresAt: number;
	// Track custody secrets associated with this grant while active so response
	// inspection catches reflections of current or recently rotated credentials.
	readonly secretBag: Set<string>;
	inFlightRefresh: {
		revision: number;
		controller: AbortController;
		promise: Promise<McpOAuthOutcome<GrantSummary>>;
	} | null;
}

interface InternalOperationBinding {
	readonly operationHandle: string;
	readonly grantHandle: string;
	readonly caller: Execution;
	readonly spec: ScopedMcpOperationSpec;
	readonly maxScopes: readonly string[];
}

export function createMcpOAuthCustody(options: McpOAuthCustodyOptions) {
	const now = options.now ?? Date.now;
	const maxResponseBytes =
		options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
	const pendingAuthTtlMs =
		options.pendingAuthTtlMs ?? DEFAULT_PENDING_AUTH_TTL_MS;
	const customInspectResponse = options.inspectResponse;
	const responseFilterConfig = options.responseFilter;
	const transport = options.transport;
	const parseTransport = options.parseTransport;
	const authorityCheck = options.authorityCheck;
	const nextCodeVerifier =
		options.randomCodeVerifier ?? generatePkceCodeVerifier;
	const nextState = options.randomState ?? generateOAuthState;

	const trustedIssuers = new Map<string, NormalizedTrustedIssuer>();
	const registeredClients = new Map<string, InternalClientRecord>();
	const discoveredMetadata = new Map<string, DiscoveryMetadata>();
	const pendingAuthorizations = new Map<string, InternalPendingAuthorization>();
	const grants = new Map<string, InternalGrant>();
	const workerOperations = new Map<string, InternalOperationBinding>();

	for (const rawConfig of options.issuers) {
		const normalized = validateTrustedIssuerConfig(rawConfig);
		if (!normalized) {
			throw new Error("Invalid trusted MCP OAuth issuer configuration");
		}
		if (trustedIssuers.has(normalized.issuer)) {
			throw new Error(`Duplicate trusted issuer: ${normalized.issuer}`);
		}
		trustedIssuers.set(normalized.issuer, normalized);
		if (normalized.preconfiguredClient) {
			registeredClients.set(normalized.issuer, {
				clientId: normalized.preconfiguredClient.clientId,
				clientSecret: normalized.preconfiguredClient.clientSecret,
				tokenEndpointAuthMethod:
					normalized.preconfiguredClient.tokenEndpointAuthMethod,
				redirectUri: normalized.redirectUri,
			});
		}
	}

	function lookupTrustedIssuer(issuer: string): NormalizedTrustedIssuer | null {
		const canonical = parseCanonicalHttpsIdentifier(issuer);
		if (!canonical) return null;
		return trustedIssuers.get(canonical) ?? null;
	}

	function summarizeGrant(grant: InternalGrant): GrantSummary {
		return Object.freeze({
			grantHandle: grant.grantHandle,
			status: grant.status,
			revision: grant.revision,
			issuer: grant.issuerConfig.issuer,
			resource: grant.issuerConfig.resource,
			approvedScopes: Object.freeze([...grant.approvedScopes]),
			grantedScopes: Object.freeze([...grant.grantedScopes]),
			grantExpiresAt: grant.grantExpiresAt,
			accessTokenExpiresAt: grant.accessTokenExpiresAt,
			hasRefreshToken: Boolean(grant.refreshToken),
			...(grant.invalidationReason !== undefined
				? { invalidationReason: grant.invalidationReason }
				: {}),
		});
	}

	function wipeGrantCredentials(grant: InternalGrant): void {
		grant.accessToken = "";
		grant.refreshToken = undefined;
		grant.clientSecret = undefined;
		grant.secretBag.clear();
	}

	function invalidateGrant(
		grant: InternalGrant,
		nextStatus: "revoked" | "disconnected",
		reason: "disconnected" | "revoked" | "scope_reduced",
		narrowedScopes?: readonly string[],
	): GrantSummary {
		grant.status = nextStatus;
		grant.invalidationReason = reason;
		grant.revision += 1;
		if (narrowedScopes !== undefined) {
			grant.approvedScopes = narrowedScopes;
			grant.grantedScopes = Object.freeze([]);
		}
		if (grant.inFlightRefresh) {
			grant.inFlightRefresh.controller.abort();
			grant.inFlightRefresh = null;
		}
		wipeGrantCredentials(grant);
		grant.abortController.abort();
		return summarizeGrant(grant);
	}

	async function verifyAuthority(
		execution: Execution,
		expiresAt: number,
	): Promise<boolean> {
		if (!authorityCheck) return true;
		try {
			return Boolean(await authorityCheck(execution, expiresAt));
		} catch {
			return false;
		}
	}

	function grantInvalidOutcome(grant: InternalGrant): DeniedOutcome {
		if (grant.status === "disconnected") {
			return denyOutcome("revoked", "grant_disconnected");
		}
		if (grant.invalidationReason === "scope_reduced") {
			return denyOutcome("revoked", "scope_reduced");
		}
		return denyOutcome("revoked", "grant_revoked");
	}

	async function runGuardedJsonHttp<T>(
		binding: NormalizedBinding,
		request: DestinationRequest,
		window: Readonly<{
			expiresAt: number;
			signal?: AbortSignal;
			isActive?: () => boolean | Promise<boolean>;
		}>,
	): Promise<McpOAuthOutcome<T>> {
		const precheck = guardDestination(binding, request, { parseTransport });
		if (!precheck.ok) return denyOutcome("denied", precheck.reason);
		if (precheck.destination.url !== exactBindingUrl(binding)) {
			return denyOutcome("denied", "path_prefix_mismatch");
		}

		let withheldDetail: ResponseWithholdDetail | undefined;
		let invalidJson = false;
		let badStatus = false;

		const guardedTransport = createDestinationTransport<T>({
			binding,
			grant: {
				expiresAt: window.expiresAt,
				signal: window.signal,
				isActive: window.isActive,
			},
			transport,
			parseTransport,
			now,
			async readResponse(response) {
				const buffered = await readBoundedResponse(response, maxResponseBytes);
				if (!buffered.ok) {
					withheldDetail = buffered.reason;
					throw new Error("Bounded read failed");
				}
				if (buffered.status < 200 || buffered.status >= 300) {
					badStatus = true;
					throw new Error("Non-2xx status");
				}
				try {
					return JSON.parse(buffered.bodyText) as T;
				} catch {
					invalidJson = true;
					throw new Error("Invalid JSON");
				}
			},
		});

		const outcome = await guardedTransport.send(request);
		if (!outcome.ok) {
			if (withheldDetail) {
				return denyOutcome("withheld", "response_withheld", {
					detail: withheldDetail,
				});
			}
			if (badStatus || invalidJson) {
				return denyOutcome("denied", "metadata_mismatch");
			}
			return denyOutcome(outcome.status, outcome.reason);
		}
		return Object.freeze({
			ok: true,
			status: "completed",
			value: outcome.value,
		});
	}

	async function sendGuardedTokenRequest(params: {
		binding: NormalizedBinding;
		form: Record<string, string>;
		clientId: string;
		clientSecret?: string;
		tokenEndpointAuthMethod: TokenEndpointAuthMethod;
		expiresAt: number;
		signal?: AbortSignal;
		isStillValid: () => boolean;
	}): Promise<McpOAuthOutcome<Record<string, unknown>>> {
		if (!Number.isSafeInteger(params.expiresAt) || now() >= params.expiresAt)
			return denyOutcome("expired", "grant_expired");
		if (params.signal?.aborted || !params.isStillValid())
			return denyOutcome("revoked", "grant_revoked");

		const url = exactBindingUrl(params.binding);
		const guardBody: Record<string, string> = { ...params.form };
		if (
			params.tokenEndpointAuthMethod === "client_secret_post" &&
			params.clientSecret !== undefined
		) {
			guardBody.client_secret = params.clientSecret;
		}

		const guarded = guardDestination(
			params.binding,
			{
				kind: "http",
				url,
				method: "POST",
				headers: { Accept: "application/json" },
				body: guardBody,
				redirect: "error",
			},
			{ parseTransport },
		);
		if (!guarded.ok) return denyOutcome("denied", guarded.reason);

		if (now() >= params.expiresAt)
			return denyOutcome("expired", "grant_expired");
		if (params.signal?.aborted || !params.isStillValid())
			return denyOutcome("revoked", "grant_revoked");

		const headers = new Headers();
		headers.set("Accept", "application/json");
		headers.set("Content-Type", "application/x-www-form-urlencoded");
		if (
			params.tokenEndpointAuthMethod === "client_secret_basic" &&
			params.clientSecret !== undefined
		) {
			const encodedId = formUrlEncodeCredential(params.clientId);
			const encodedSecret = formUrlEncodeCredential(params.clientSecret);
			const basic = Buffer.from(
				`${encodedId}:${encodedSecret}`,
				"utf8",
			).toString("base64");
			headers.set("Authorization", `Basic ${basic}`);
		}

		const body = new URLSearchParams(guardBody).toString();
		const outbound = new Request(guarded.request.url, {
			method: "POST",
			headers,
			body,
			redirect: "error",
			credentials: "omit",
			cache: "no-store",
			...(params.signal ? { signal: params.signal } : {}),
		});

		let response: Response;
		try {
			response = await transport(outbound);
		} catch {
			if (now() >= params.expiresAt)
				return denyOutcome("expired", "grant_expired");
			if (params.signal?.aborted || !params.isStillValid())
				return denyOutcome("revoked", "grant_revoked");
			return denyOutcome("failed", "transport_error");
		}

		if (isRedirectResponse(response, guarded.destination.url)) {
			cancelBody(response);
			return denyOutcome("denied", "redirect_disallowed");
		}

		if (now() >= params.expiresAt) {
			cancelBody(response);
			return denyOutcome("expired", "grant_expired");
		}
		if (params.signal?.aborted || !params.isStillValid()) {
			cancelBody(response);
			return denyOutcome("revoked", "grant_revoked");
		}

		const buffered = await readBoundedResponse(response, maxResponseBytes);
		if (!buffered.ok) {
			return denyOutcome("withheld", "response_withheld", {
				detail: buffered.reason,
			});
		}

		if (now() >= params.expiresAt)
			return denyOutcome("expired", "grant_expired");
		if (params.signal?.aborted || !params.isStillValid())
			return denyOutcome("revoked", "grant_revoked");

		if (buffered.status < 200 || buffered.status >= 300) {
			return denyOutcome("denied", "invalid_token_response");
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(buffered.bodyText);
		} catch {
			return denyOutcome("denied", "invalid_token_response");
		}
		if (!isPlainObject(parsed)) {
			return denyOutcome("denied", "invalid_token_response");
		}

		return Object.freeze({ ok: true, status: "completed", value: parsed });
	}

	function validateTokenPayload(
		payload: Record<string, unknown>,
		expectedResource: string,
		approvedScopes: readonly string[],
		fallbackScopes: readonly string[],
		grantExpiresAt: number,
	):
		| Readonly<{
				ok: true;
				accessToken: string;
				refreshToken?: string;
				grantedScopes: readonly string[];
				accessTokenExpiresAt: number;
		  }>
		| DeniedOutcome {
		const tokenType = payload.token_type;
		if (typeof tokenType !== "string" || tokenType.toLowerCase() !== "bearer") {
			return denyOutcome("denied", "invalid_token_response");
		}

		const accessToken = payload.access_token;
		if (
			typeof accessToken !== "string" ||
			accessToken.length < MIN_SECRET_INSPECTION_LENGTH ||
			!TOKEN_VALUE_PATTERN.test(accessToken)
		) {
			return denyOutcome("denied", "invalid_token_response");
		}

		const expiresIn = payload.expires_in;
		if (
			typeof expiresIn !== "number" ||
			!Number.isFinite(expiresIn) ||
			expiresIn <= 0
		) {
			return denyOutcome("denied", "invalid_token_response");
		}
		const accessTokenExpiresAt = Math.min(
			grantExpiresAt,
			now() + Math.floor(expiresIn * 1000),
		);
		if (accessTokenExpiresAt <= now()) {
			return denyOutcome("expired", "grant_expired");
		}

		// Check optional RFC 8707 resource / audience claim in token response.
		if (payload.resource !== undefined) {
			if (
				typeof payload.resource !== "string" ||
				payload.resource !== expectedResource
			) {
				return denyOutcome("denied", "resource_mismatch");
			}
		}
		if (payload.aud !== undefined) {
			const audMatches =
				typeof payload.aud === "string"
					? payload.aud === expectedResource
					: Array.isArray(payload.aud) &&
						payload.aud.length === 1 &&
						payload.aud[0] === expectedResource;
			if (!audMatches) {
				return denyOutcome("denied", "resource_mismatch");
			}
		}

		let grantedScopes: readonly string[];
		if (payload.scope !== undefined) {
			if (typeof payload.scope !== "string") {
				return denyOutcome("denied", "invalid_token_response");
			}
			const parsedScopes = parseScopeString(payload.scope);
			if (!parsedScopes) {
				return denyOutcome("denied", "invalid_token_response");
			}
			if (!isScopeSubset(parsedScopes, approvedScopes)) {
				return denyOutcome("denied", "scope_escalation_disallowed");
			}
			grantedScopes = parsedScopes;
		} else {
			grantedScopes = fallbackScopes;
		}

		let refreshToken: string | undefined;
		if (payload.refresh_token !== undefined) {
			if (
				typeof payload.refresh_token !== "string" ||
				payload.refresh_token.length < MIN_SECRET_INSPECTION_LENGTH ||
				!TOKEN_VALUE_PATTERN.test(payload.refresh_token)
			) {
				return denyOutcome("denied", "invalid_token_response");
			}
			refreshToken = payload.refresh_token;
		}

		return Object.freeze({
			ok: true,
			accessToken,
			...(refreshToken !== undefined ? { refreshToken } : {}),
			grantedScopes,
			accessTokenExpiresAt,
		});
	}

	/**
	 * Fetch and verify Protected Resource Metadata (RFC 9728) and Authorization
	 * Server Metadata (RFC 8414) through destination.ts checks.
	 * Discovery grants ZERO authority and can never widen issuers, endpoints, or scopes.
	 */
	async function discoverMetadata(
		input: DiscoverMetadataInput,
	): Promise<McpOAuthOutcome<DiscoveryMetadata>> {
		const issuerConfig = lookupTrustedIssuer(input.issuer);
		if (!issuerConfig) return denyOutcome("denied", "untrusted_issuer");

		if (
			input.resource !== undefined &&
			input.resource !== issuerConfig.resource
		) {
			return denyOutcome("denied", "resource_mismatch");
		}

		const windowExpiresAt = input.expiresAt ?? now() + 60_000;
		const prmUrl =
			input.protectedResourceMetadataUrlOverride ??
			exactBindingUrl(issuerConfig.endpoints.protectedResourceMetadata);
		const prmResult = await runGuardedJsonHttp<unknown>(
			issuerConfig.endpoints.protectedResourceMetadata,
			{
				kind: "http",
				url: prmUrl,
				method: "GET",
				headers: { Accept: "application/json" },
				redirect: "error",
			},
			{ expiresAt: windowExpiresAt, signal: input.signal },
		);
		if (!prmResult.ok) return prmResult;

		const prmRaw = prmResult.value;
		if (!isPlainObject(prmRaw))
			return denyOutcome("denied", "metadata_mismatch");
		if (prmRaw.resource !== issuerConfig.resource) {
			return denyOutcome("denied", "resource_mismatch");
		}
		if (
			!Array.isArray(prmRaw.authorization_servers) ||
			prmRaw.authorization_servers.length === 0 ||
			!prmRaw.authorization_servers.every((entry) => typeof entry === "string")
		) {
			return denyOutcome("denied", "metadata_mismatch");
		}
		const authorizationServers = prmRaw.authorization_servers as string[];
		if (!authorizationServers.includes(issuerConfig.issuer)) {
			return denyOutcome("denied", "untrusted_issuer");
		}

		let bearerMethodsSupported: readonly string[] = Object.freeze(["header"]);
		if (prmRaw.bearer_methods_supported !== undefined) {
			if (
				!Array.isArray(prmRaw.bearer_methods_supported) ||
				!prmRaw.bearer_methods_supported.every((m) => typeof m === "string") ||
				!prmRaw.bearer_methods_supported.includes("header")
			) {
				return denyOutcome("denied", "metadata_mismatch");
			}
			bearerMethodsSupported = Object.freeze([
				...(prmRaw.bearer_methods_supported as string[]),
			]);
		}

		let scopesSupported: readonly string[] = Object.freeze([]);
		if (prmRaw.scopes_supported !== undefined) {
			if (
				!Array.isArray(prmRaw.scopes_supported) ||
				!prmRaw.scopes_supported.every(
					(s) => typeof s === "string" && SCOPE_TOKEN_PATTERN.test(s),
				)
			) {
				return denyOutcome("denied", "metadata_mismatch");
			}
			scopesSupported = Object.freeze([
				...(prmRaw.scopes_supported as string[]),
			]);
		}

		const asmUrl =
			input.authorizationServerMetadataUrlOverride ??
			exactBindingUrl(issuerConfig.endpoints.authorizationServerMetadata);
		const asmResult = await runGuardedJsonHttp<unknown>(
			issuerConfig.endpoints.authorizationServerMetadata,
			{
				kind: "http",
				url: asmUrl,
				method: "GET",
				headers: { Accept: "application/json" },
				redirect: "error",
			},
			{ expiresAt: windowExpiresAt, signal: input.signal },
		);
		if (!asmResult.ok) return asmResult;

		const asmRaw = asmResult.value;
		if (!isPlainObject(asmRaw))
			return denyOutcome("denied", "metadata_mismatch");
		if (asmRaw.issuer !== issuerConfig.issuer) {
			return denyOutcome("denied", "issuer_mismatch");
		}

		const expectedAuthEp = issuerConfig.endpoints.authorizationEndpoint;
		const expectedTokenEp = exactBindingUrl(
			issuerConfig.endpoints.tokenEndpoint,
		);
		if (
			asmRaw.authorization_endpoint !== expectedAuthEp ||
			asmRaw.token_endpoint !== expectedTokenEp
		) {
			return denyOutcome("denied", "metadata_mismatch");
		}

		if (
			!Array.isArray(asmRaw.code_challenge_methods_supported) ||
			!asmRaw.code_challenge_methods_supported.every(
				(m) => typeof m === "string",
			) ||
			!asmRaw.code_challenge_methods_supported.includes("S256")
		) {
			return denyOutcome("denied", "pkce_required");
		}

		if (
			!Array.isArray(asmRaw.response_types_supported) ||
			!asmRaw.response_types_supported.every((r) => typeof r === "string") ||
			!asmRaw.response_types_supported.includes("code")
		) {
			return denyOutcome("denied", "metadata_mismatch");
		}

		let grantTypesSupported: readonly string[] = Object.freeze([
			"authorization_code",
		]);
		if (asmRaw.grant_types_supported !== undefined) {
			if (
				!Array.isArray(asmRaw.grant_types_supported) ||
				!asmRaw.grant_types_supported.every((g) => typeof g === "string") ||
				!asmRaw.grant_types_supported.includes("authorization_code")
			) {
				return denyOutcome("denied", "metadata_mismatch");
			}
			grantTypesSupported = Object.freeze([
				...(asmRaw.grant_types_supported as string[]),
			]);
		}

		let registrationEndpoint: string | undefined;
		if (asmRaw.registration_endpoint !== undefined) {
			if (typeof asmRaw.registration_endpoint !== "string") {
				return denyOutcome("denied", "metadata_mismatch");
			}
			// If DCR is enabled on this trusted issuer, discovered registration_endpoint
			// must match the pinned registration endpoint; otherwise ignore/never trust it.
			if (issuerConfig.dynamicClientRegistration.enabled) {
				const pinnedReg = issuerConfig.endpoints.registrationEndpoint
					? exactBindingUrl(issuerConfig.endpoints.registrationEndpoint)
					: undefined;
				if (!pinnedReg || asmRaw.registration_endpoint !== pinnedReg) {
					return denyOutcome("denied", "metadata_mismatch");
				}
				registrationEndpoint = pinnedReg;
			}
		}

		const verified: DiscoveryMetadata = Object.freeze({
			protectedResource: Object.freeze({
				resource: issuerConfig.resource,
				authorizationServers: Object.freeze([...authorizationServers]),
				scopesSupported,
				bearerMethodsSupported,
			}),
			authorizationServer: Object.freeze({
				issuer: issuerConfig.issuer,
				authorizationEndpoint: expectedAuthEp,
				tokenEndpoint: expectedTokenEp,
				...(registrationEndpoint !== undefined ? { registrationEndpoint } : {}),
				codeChallengeMethodsSupported: Object.freeze([
					...(asmRaw.code_challenge_methods_supported as string[]),
				]),
				responseTypesSupported: Object.freeze([
					...(asmRaw.response_types_supported as string[]),
				]),
				grantTypesSupported,
			}),
			grantsAuthority: false,
		});

		discoveredMetadata.set(issuerConfig.issuer, verified);
		return Object.freeze({ ok: true, status: "completed", value: verified });
	}

	/**
	 * Perform RFC 7591 Dynamic Client Registration strictly against an explicitly
	 * trusted configured issuer and pinned registration endpoint.
	 * Refuses untrusted issuers, disabled DCR, metadata mismatches, redirect escapes,
	 * or destination violations BEFORE sending any bytes.
	 */
	async function registerDynamicClient(
		input: RegisterClientInput,
	): Promise<McpOAuthOutcome<RegisteredClientSummary>> {
		const issuerConfig = lookupTrustedIssuer(input.issuer);
		if (!issuerConfig) return denyOutcome("denied", "untrusted_issuer");

		if (
			!issuerConfig.dynamicClientRegistration.enabled ||
			!issuerConfig.endpoints.registrationEndpoint
		) {
			return denyOutcome("denied", "dcr_not_configured");
		}

		if (
			input.redirectUri !== undefined &&
			input.redirectUri !== issuerConfig.redirectUri
		) {
			return denyOutcome("denied", "redirect_uri_mismatch");
		}

		const pinnedRegUrl = exactBindingUrl(
			issuerConfig.endpoints.registrationEndpoint,
		);
		const discovered = discoveredMetadata.get(issuerConfig.issuer);
		if (
			discovered &&
			discovered.authorizationServer.registrationEndpoint !== pinnedRegUrl
		) {
			return denyOutcome("denied", "metadata_mismatch");
		}

		const targetUrl = input.registrationEndpointOverride ?? pinnedRegUrl;
		const grantTypes = issuerConfig.dynamicClientRegistration.allowRefreshToken
			? ["authorization_code", "refresh_token"]
			: ["authorization_code"];
		const authMethod =
			issuerConfig.dynamicClientRegistration.tokenEndpointAuthMethod;

		const payload = {
			client_name: issuerConfig.dynamicClientRegistration.clientName,
			redirect_uris: [issuerConfig.redirectUri],
			grant_types: grantTypes,
			response_types: ["code"],
			token_endpoint_auth_method: authMethod,
			scope: issuerConfig.approvedScopes.join(" "),
		};

		const windowExpiresAt = input.expiresAt ?? now() + 60_000;
		const regOutcome = await runGuardedJsonHttp<unknown>(
			issuerConfig.endpoints.registrationEndpoint,
			{
				kind: "http",
				url: targetUrl,
				method: "POST",
				headers: {
					Accept: "application/json",
					"Content-Type": "application/json",
				},
				body: payload,
				redirect: "error",
			},
			{ expiresAt: windowExpiresAt, signal: input.signal },
		);
		if (!regOutcome.ok) return regOutcome;

		const raw = regOutcome.value;
		if (!isPlainObject(raw)) return denyOutcome("denied", "metadata_mismatch");

		if (
			typeof raw.client_id !== "string" ||
			!CLIENT_ID_PATTERN.test(raw.client_id)
		) {
			return denyOutcome("denied", "metadata_mismatch");
		}

		if (raw.redirect_uris !== undefined) {
			if (
				!Array.isArray(raw.redirect_uris) ||
				raw.redirect_uris.length !== 1 ||
				raw.redirect_uris[0] !== issuerConfig.redirectUri
			) {
				return denyOutcome("denied", "redirect_uri_mismatch");
			}
		}

		let clientSecret: string | undefined;
		if (authMethod !== "none") {
			if (
				typeof raw.client_secret !== "string" ||
				raw.client_secret.length < MIN_SECRET_INSPECTION_LENGTH ||
				!TOKEN_VALUE_PATTERN.test(raw.client_secret)
			) {
				return denyOutcome("denied", "metadata_mismatch");
			}
			clientSecret = raw.client_secret;
		} else if (raw.client_secret !== undefined) {
			return denyOutcome("denied", "metadata_mismatch");
		}

		registeredClients.set(issuerConfig.issuer, {
			clientId: raw.client_id,
			...(clientSecret !== undefined ? { clientSecret } : {}),
			tokenEndpointAuthMethod: authMethod,
			redirectUri: issuerConfig.redirectUri,
		});

		return Object.freeze({
			ok: true,
			status: "completed",
			value: Object.freeze({
				issuer: issuerConfig.issuer,
				clientId: raw.client_id,
				redirectUri: issuerConfig.redirectUri,
				tokenEndpointAuthMethod: authMethod,
				hasClientSecret: clientSecret !== undefined,
			}),
		});
	}

	/**
	 * Begin an OAuth 2.1 Authorization Code + PKCE S256 flow.
	 * Keeps `code_verifier` strictly inside broker custody and binds single-use
	 * `state`, exact `redirect_uri`, pinned `issuer`, pinned `resource` (RFC 8707),
	 * requested `scopes`, and caller `Execution`.
	 */
	async function startAuthorization(
		input: StartAuthorizationInput,
	): Promise<McpOAuthOutcome<AuthorizationRequestPlan>> {
		const issuerConfig = lookupTrustedIssuer(input.issuer);
		if (!issuerConfig) return denyOutcome("denied", "untrusted_issuer");

		if (input.resource !== issuerConfig.resource) {
			return denyOutcome("denied", "resource_mismatch");
		}

		if (
			input.redirectUri !== undefined &&
			input.redirectUri !== issuerConfig.redirectUri
		) {
			return denyOutcome("denied", "redirect_uri_mismatch");
		}

		if (
			!Number.isSafeInteger(input.grantExpiresAt) ||
			input.grantExpiresAt <= now()
		) {
			return denyOutcome("expired", "grant_expired");
		}

		if (input.signal?.aborted) {
			return denyOutcome("revoked", "grant_revoked");
		}

		const client = registeredClients.get(issuerConfig.issuer);
		if (!client) {
			return denyOutcome("denied", "dcr_not_configured");
		}

		const requestedScopes = normalizeScopes(input.scopes);
		if (
			!requestedScopes ||
			!isScopeSubset(requestedScopes, issuerConfig.approvedScopes)
		) {
			return denyOutcome("denied", "scope_escalation_disallowed");
		}

		const execution = Object.freeze({ ...input.execution });
		if (!(await verifyAuthority(execution, input.grantExpiresAt))) {
			return denyOutcome("revoked", "grant_revoked");
		}
		if (input.signal?.aborted) {
			return denyOutcome("revoked", "grant_revoked");
		}

		const codeVerifier = nextCodeVerifier();
		if (!PKCE_VERIFIER_PATTERN.test(codeVerifier)) {
			return denyOutcome("denied", "pkce_required");
		}
		const codeChallenge = computePkceS256Challenge(codeVerifier);
		const state = nextState();
		if (!TOKEN_VALUE_PATTERN.test(state) || state.length < 16) {
			return denyOutcome("denied", "state_mismatch");
		}

		const pendingExpiresAt = Math.min(
			input.grantExpiresAt,
			now() + pendingAuthTtlMs,
		);
		if (pendingExpiresAt <= now()) {
			return denyOutcome("expired", "state_expired");
		}

		pendingAuthorizations.set(state, {
			state,
			issuer: issuerConfig.issuer,
			resource: issuerConfig.resource,
			redirectUri: issuerConfig.redirectUri,
			codeVerifier,
			clientId: client.clientId,
			clientSecret: client.clientSecret,
			tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
			requestedScopes,
			execution,
			grantExpiresAt: input.grantExpiresAt,
			pendingExpiresAt,
			signal: input.signal,
		});

		const authUrl = new URL(issuerConfig.endpoints.authorizationEndpoint);
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("client_id", client.clientId);
		authUrl.searchParams.set("redirect_uri", issuerConfig.redirectUri);
		authUrl.searchParams.set("scope", requestedScopes.join(" "));
		authUrl.searchParams.set("state", state);
		authUrl.searchParams.set("code_challenge", codeChallenge);
		authUrl.searchParams.set("code_challenge_method", "S256");
		authUrl.searchParams.set("resource", issuerConfig.resource);

		return Object.freeze({
			ok: true,
			status: "completed",
			value: Object.freeze({
				issuer: issuerConfig.issuer,
				resource: issuerConfig.resource,
				authorizationUrl: authUrl.href,
				state,
				redirectUri: issuerConfig.redirectUri,
				codeChallenge,
				codeChallengeMethod: "S256",
				requestedScopes,
				expiresAt: pendingExpiresAt,
			}),
		});
	}

	/**
	 * Complete the OAuth 2.1 authorization callback and exchange the authorization
	 * code for tokens using the broker-held PKCE `code_verifier`.
	 * Consumes `state` atomically on first attempt so replays always fail closed.
	 */
	async function completeAuthorization(
		callback: AuthorizationCallbackInput,
	): Promise<McpOAuthOutcome<GrantSummary>> {
		if (
			typeof callback.state !== "string" ||
			typeof callback.code !== "string" ||
			!callback.code.trim()
		) {
			return denyOutcome("denied", "state_mismatch");
		}

		// Atomic single-use lookup + deletion before any async boundary.
		let pending: InternalPendingAuthorization | undefined;
		for (const [storedState, entry] of pendingAuthorizations.entries()) {
			if (constantTimeEquals(storedState, callback.state)) {
				pending = entry;
				pendingAuthorizations.delete(storedState);
				break;
			}
		}
		if (!pending) {
			return denyOutcome("denied", "state_mismatch");
		}

		if (now() >= pending.pendingExpiresAt) {
			return denyOutcome("expired", "state_expired");
		}
		if (now() >= pending.grantExpiresAt) {
			return denyOutcome("expired", "grant_expired");
		}
		if (pending.signal?.aborted) {
			return denyOutcome("revoked", "grant_revoked");
		}

		if (callback.redirectUri !== pending.redirectUri) {
			return denyOutcome("denied", "redirect_uri_mismatch");
		}
		if (callback.iss !== undefined && callback.iss !== pending.issuer) {
			return denyOutcome("denied", "issuer_mismatch");
		}
		if (
			callback.resource !== undefined &&
			callback.resource !== pending.resource
		) {
			return denyOutcome("denied", "resource_mismatch");
		}

		const issuerConfig = trustedIssuers.get(pending.issuer);
		if (!issuerConfig) {
			return denyOutcome("denied", "untrusted_issuer");
		}

		if (!(await verifyAuthority(pending.execution, pending.grantExpiresAt))) {
			return denyOutcome("revoked", "grant_revoked");
		}
		if (pending.signal?.aborted) {
			return denyOutcome("revoked", "grant_revoked");
		}
		if (now() >= pending.pendingExpiresAt) {
			return denyOutcome("expired", "state_expired");
		}
		if (now() >= pending.grantExpiresAt) {
			return denyOutcome("expired", "grant_expired");
		}

		const tokenResult = await sendGuardedTokenRequest({
			binding: issuerConfig.endpoints.tokenEndpoint,
			form: {
				grant_type: "authorization_code",
				code: callback.code,
				redirect_uri: pending.redirectUri,
				client_id: pending.clientId,
				code_verifier: pending.codeVerifier,
				resource: pending.resource,
			},
			clientId: pending.clientId,
			clientSecret: pending.clientSecret,
			tokenEndpointAuthMethod: pending.tokenEndpointAuthMethod,
			expiresAt: pending.grantExpiresAt,
			signal: pending.signal,
			isStillValid: () => !pending.signal?.aborted,
		});
		if (!tokenResult.ok) return tokenResult;

		if (!(await verifyAuthority(pending.execution, pending.grantExpiresAt))) {
			return denyOutcome("revoked", "grant_revoked");
		}
		if (pending.signal?.aborted) {
			return denyOutcome("revoked", "grant_revoked");
		}
		if (now() >= pending.grantExpiresAt) {
			return denyOutcome("expired", "grant_expired");
		}

		const validated = validateTokenPayload(
			tokenResult.value,
			pending.resource,
			pending.requestedScopes,
			pending.requestedScopes,
			pending.grantExpiresAt,
		);
		if (!validated.ok) return validated;

		if (pending.signal?.aborted) {
			return denyOutcome("revoked", "grant_revoked");
		}
		if (
			now() >= pending.grantExpiresAt ||
			now() >= validated.accessTokenExpiresAt
		) {
			return denyOutcome("expired", "grant_expired");
		}

		const grantHandle = crypto.randomUUID();
		const abortController = new AbortController();
		const lifetimeSignal = pending.signal
			? AbortSignal.any([pending.signal, abortController.signal])
			: abortController.signal;

		const secretBag = new Set<string>([
			pending.codeVerifier,
			validated.accessToken,
		]);
		if (validated.refreshToken) secretBag.add(validated.refreshToken);
		if (pending.clientSecret) secretBag.add(pending.clientSecret);

		const grant: InternalGrant = {
			grantHandle,
			issuerConfig,
			execution: pending.execution,
			clientId: pending.clientId,
			clientSecret: pending.clientSecret,
			tokenEndpointAuthMethod: pending.tokenEndpointAuthMethod,
			redirectUri: pending.redirectUri,
			grantExpiresAt: pending.grantExpiresAt,
			externalSignal: pending.signal,
			abortController,
			lifetimeSignal,
			status: "active",
			revision: 1,
			approvedScopes: validated.grantedScopes,
			grantedScopes: validated.grantedScopes,
			accessToken: validated.accessToken,
			refreshToken: validated.refreshToken,
			accessTokenExpiresAt: validated.accessTokenExpiresAt,
			secretBag,
			inFlightRefresh: null,
		};

		if (pending.signal) {
			pending.signal.addEventListener(
				"abort",
				() => {
					if (grant.status === "active") {
						invalidateGrant(grant, "revoked", "revoked");
					}
				},
				{ once: true },
			);
			if (pending.signal.aborted) {
				wipeGrantCredentials(grant);
				return denyOutcome("revoked", "grant_revoked");
			}
		}

		if (now() >= grant.grantExpiresAt || now() >= grant.accessTokenExpiresAt) {
			wipeGrantCredentials(grant);
			return denyOutcome("expired", "grant_expired");
		}

		grants.set(grantHandle, grant);
		return Object.freeze({
			ok: true,
			status: "completed",
			value: summarizeGrant(grant),
		});
	}

	/**
	 * Serialize concurrent token refreshes per grant and fence against disconnect,
	 * revocation, or scope reduction while a refresh is in flight.
	 * Any refresh response bound to a stale revision is discarded with zero persistence.
	 */
	async function refreshGrant(
		grantHandle: string,
	): Promise<McpOAuthOutcome<GrantSummary>> {
		const grant = grants.get(grantHandle);
		if (!grant) return denyOutcome("denied", "grant_not_found");
		if (grant.status !== "active" || grant.lifetimeSignal.aborted) {
			return grantInvalidOutcome(grant);
		}
		if (now() >= grant.grantExpiresAt) {
			return denyOutcome("expired", "grant_expired");
		}
		if (!grant.refreshToken) {
			return denyOutcome("denied", "refresh_unavailable");
		}

		// Coalesce concurrent refresh callers on the same live revision.
		if (
			grant.inFlightRefresh !== null &&
			grant.inFlightRefresh.revision === grant.revision
		) {
			return grant.inFlightRefresh.promise;
		}

		const startRevision = grant.revision;
		const refreshTokenSnapshot = grant.refreshToken;
		const clientSecretSnapshot = grant.clientSecret;
		const grantedScopesSnapshot = grant.grantedScopes;
		const refreshController = new AbortController();
		const callSignal = AbortSignal.any([
			grant.lifetimeSignal,
			refreshController.signal,
		]);

		const promise = (async (): Promise<McpOAuthOutcome<GrantSummary>> => {
			try {
				if (!(await verifyAuthority(grant.execution, grant.grantExpiresAt))) {
					if (grant.status === "active" && grant.revision === startRevision) {
						invalidateGrant(grant, "revoked", "revoked");
					}
					return denyOutcome("revoked", "grant_revoked");
				}

				if (
					grant.status !== "active" ||
					grant.revision !== startRevision ||
					grant.lifetimeSignal.aborted
				) {
					return grant.status !== "active"
						? grantInvalidOutcome(grant)
						: denyOutcome("revoked", "stale_grant_revision");
				}

				const tokenResult = await sendGuardedTokenRequest({
					binding: grant.issuerConfig.endpoints.tokenEndpoint,
					form: {
						grant_type: "refresh_token",
						refresh_token: refreshTokenSnapshot,
						client_id: grant.clientId,
						resource: grant.issuerConfig.resource,
						scope: grantedScopesSnapshot.join(" "),
					},
					clientId: grant.clientId,
					clientSecret: clientSecretSnapshot,
					tokenEndpointAuthMethod: grant.tokenEndpointAuthMethod,
					expiresAt: grant.grantExpiresAt,
					signal: callSignal,
					isStillValid: () =>
						grant.status === "active" &&
						grant.revision === startRevision &&
						!grant.lifetimeSignal.aborted,
				});

				// Fence check: discard stale refresh result even if transport returned 200.
				if (
					grant.status !== "active" ||
					grant.revision !== startRevision ||
					grant.lifetimeSignal.aborted
				) {
					return grant.status !== "active"
						? grantInvalidOutcome(grant)
						: denyOutcome("revoked", "stale_grant_revision");
				}

				if (!tokenResult.ok) return tokenResult;

				if (!(await verifyAuthority(grant.execution, grant.grantExpiresAt))) {
					if (grant.status === "active" && grant.revision === startRevision) {
						invalidateGrant(grant, "revoked", "revoked");
					}
					return denyOutcome("revoked", "grant_revoked");
				}

				// Final fence check before validating and committing new credentials.
				if (
					grant.status !== "active" ||
					grant.revision !== startRevision ||
					grant.lifetimeSignal.aborted
				) {
					return grant.status !== "active"
						? grantInvalidOutcome(grant)
						: denyOutcome("revoked", "stale_grant_revision");
				}

				const validated = validateTokenPayload(
					tokenResult.value,
					grant.issuerConfig.resource,
					grantedScopesSnapshot,
					grantedScopesSnapshot,
					grant.grantExpiresAt,
				);
				if (!validated.ok) return validated;

				// Commit atomically only when revision and active status are still unchanged.
				if (
					grant.status !== "active" ||
					grant.revision !== startRevision ||
					grant.lifetimeSignal.aborted ||
					now() >= grant.grantExpiresAt
				) {
					return grant.status !== "active"
						? grantInvalidOutcome(grant)
						: now() >= grant.grantExpiresAt
							? denyOutcome("expired", "grant_expired")
							: denyOutcome("revoked", "stale_grant_revision");
				}

				grant.revision += 1;
				grant.accessToken = validated.accessToken;
				grant.secretBag.add(validated.accessToken);
				if (validated.refreshToken !== undefined) {
					grant.refreshToken = validated.refreshToken;
					grant.secretBag.add(validated.refreshToken);
				}
				grant.grantedScopes = validated.grantedScopes;
				grant.accessTokenExpiresAt = validated.accessTokenExpiresAt;

				return Object.freeze({
					ok: true,
					status: "completed",
					value: summarizeGrant(grant),
				});
			} finally {
				if (grant.inFlightRefresh?.revision === startRevision) {
					grant.inFlightRefresh = null;
				}
			}
		})();

		grant.inFlightRefresh = {
			revision: startRevision,
			controller: refreshController,
			promise,
		};

		return promise;
	}

	function disconnectGrant(grantHandle: string): McpOAuthOutcome<GrantSummary> {
		const grant = grants.get(grantHandle);
		if (!grant) return denyOutcome("denied", "grant_not_found");
		const summary = invalidateGrant(grant, "disconnected", "disconnected");
		return Object.freeze({ ok: true, status: "completed", value: summary });
	}

	function revokeGrant(grantHandle: string): McpOAuthOutcome<GrantSummary> {
		const grant = grants.get(grantHandle);
		if (!grant) return denyOutcome("denied", "grant_not_found");
		const summary = invalidateGrant(grant, "revoked", "revoked");
		return Object.freeze({ ok: true, status: "completed", value: summary });
	}

	/**
	 * Reduce allowed scopes on an existing grant.
	 * Per PA-20, scope reduction invalidates the prior grant, bumps its revision,
	 * and discards any in-flight refresh result bound to the old revision.
	 */
	function reduceScopes(
		grantHandle: string,
		nextAllowedScopes: readonly string[],
	): McpOAuthOutcome<GrantSummary> {
		const grant = grants.get(grantHandle);
		if (!grant) return denyOutcome("denied", "grant_not_found");

		const normalized = normalizeScopes(nextAllowedScopes);
		if (!normalized) {
			return denyOutcome("denied", "scope_escalation_disallowed");
		}
		if (!isScopeSubset(normalized, grant.approvedScopes)) {
			return denyOutcome("denied", "scope_escalation_disallowed");
		}

		const summary = invalidateGrant(
			grant,
			"revoked",
			"scope_reduced",
			normalized,
		);
		return Object.freeze({ ok: true, status: "completed", value: summary });
	}

	function inspectGrantSummary(grantHandle: string): GrantSummary | null {
		const grant = grants.get(grantHandle);
		return grant ? summarizeGrant(grant) : null;
	}

	/**
	 * Execute one guarded MCP JSON-RPC request under a broker-held OAuth grant.
	 * Rechecks grant active status, revision, scope, audience (`resource`),
	 * expiry, and caller Execution immediately before and after transport,
	 * enforces destination.ts checks, and runs the pluggable response inspector
	 * before releasing any bytes.
	 */
	async function sendMcpRequest<T = unknown>(params: {
		readonly grantHandle: string;
		readonly caller: Execution;
		readonly operation: ScopedMcpOperationSpec;
		readonly request: DestinationRequest;
		readonly expectedResource?: string;
		readonly expectedRevision?: number;
		readonly maxScopes?: readonly string[];
		readonly requestId?: string;
	}): Promise<WorkerMcpOutcome<T>> {
		const grant = grants.get(params.grantHandle);
		if (!grant) return denyOutcome("denied", "grant_not_found");

		if (!matchesExecution(params.caller, grant.execution)) {
			return denyOutcome("denied", "caller_mismatch");
		}

		if (grant.status !== "active" || grant.lifetimeSignal.aborted) {
			return grantInvalidOutcome(grant);
		}

		if (
			params.expectedRevision !== undefined &&
			grant.revision !== params.expectedRevision
		) {
			return denyOutcome("revoked", "stale_grant_revision");
		}

		if (
			params.expectedResource !== undefined &&
			params.expectedResource !== grant.issuerConfig.resource
		) {
			return denyOutcome("denied", "resource_mismatch");
		}

		if (now() >= grant.grantExpiresAt || now() >= grant.accessTokenExpiresAt) {
			return denyOutcome("expired", "grant_expired");
		}

		const requiredScopes = normalizeScopes(params.operation.requiredScopes);
		if (!requiredScopes) {
			return denyOutcome("denied", "operation_denied");
		}
		if (
			params.maxScopes !== undefined &&
			!isScopeSubset(requiredScopes, params.maxScopes)
		) {
			return denyOutcome("denied", "insufficient_scope");
		}
		if (
			!isScopeSubset(requiredScopes, grant.approvedScopes) ||
			!isScopeSubset(requiredScopes, grant.grantedScopes)
		) {
			return denyOutcome("denied", "insufficient_scope");
		}

		if (!(await verifyAuthority(grant.execution, grant.grantExpiresAt))) {
			return denyOutcome("revoked", "grant_revoked");
		}
		if (grant.status !== "active" || grant.lifetimeSignal.aborted) {
			return grantInvalidOutcome(grant);
		}
		if (
			params.expectedRevision !== undefined &&
			grant.revision !== params.expectedRevision
		) {
			return denyOutcome("revoked", "stale_grant_revision");
		}
		if (now() >= grant.grantExpiresAt || now() >= grant.accessTokenExpiresAt) {
			return denyOutcome("expired", "grant_expired");
		}
		if (
			!isScopeSubset(requiredScopes, grant.approvedScopes) ||
			!isScopeSubset(requiredScopes, grant.grantedScopes)
		) {
			return denyOutcome("denied", "insufficient_scope");
		}

		const startRevision = grant.revision;
		const effectiveExpiresAt = Math.min(
			grant.grantExpiresAt,
			grant.accessTokenExpiresAt,
		);
		const epBase = grant.issuerConfig.endpoints.mcpEndpointBase;
		const mcpBinding: DestinationBinding = {
			kind: "mcp",
			scheme: epBase.scheme,
			host: epBase.host,
			port: epBase.port,
			method: "POST",
			pathPrefix: epBase.pathPrefix,
			allowQuery: false,
			mcp: {
				rpcMethod: params.operation.rpcMethod,
				...(params.operation.target !== undefined
					? { target: params.operation.target }
					: {}),
				protocolVersion: grant.issuerConfig.protocolVersion,
			},
		};

		// Enforce exact canonical URL equality against the pinned MCP endpoint before
		// injecting Authorization: Bearer so same-host subpaths are denied with 0 bytes sent.
		const precheck = guardDestination(mcpBinding, params.request, {
			parseTransport,
		});
		if (!precheck.ok) return denyOutcome("denied", precheck.reason);
		if (precheck.destination.url !== epBase.url) {
			return denyOutcome("denied", "path_prefix_mismatch");
		}

		let withheldDetail: ResponseWithholdDetail | undefined;
		let recheckDenied = false;
		let invalidMcpResponse = false;
		let providerCompleted = false;

		const postCallInvalidReason = async (): Promise<DeniedOutcome | null> => {
			if (
				grant.status !== "active" ||
				grant.lifetimeSignal.aborted ||
				grant.accessToken.length === 0
			) {
				return grantInvalidOutcome(grant);
			}
			if (grant.revision !== startRevision) {
				return denyOutcome("revoked", "stale_grant_revision");
			}
			if (now() >= effectiveExpiresAt) {
				return denyOutcome("expired", "grant_expired");
			}
			if (
				!isScopeSubset(requiredScopes, grant.approvedScopes) ||
				!isScopeSubset(requiredScopes, grant.grantedScopes)
			) {
				return denyOutcome("denied", "insufficient_scope");
			}
			if (!(await verifyAuthority(grant.execution, grant.grantExpiresAt))) {
				return denyOutcome("revoked", "grant_revoked");
			}
			return null;
		};

		const isActiveNow = async (): Promise<boolean> =>
			(await postCallInvalidReason()) === null;

		const mapFilterWithhold = (
			reason: WithholdReason,
		): ResponseWithholdDetail => {
			switch (reason) {
				case "secret_echo":
					return "secret_reflected";
				case "unsupported_encoding":
				case "decode_error":
					return "unsupported_encoding";
				case "size_limit_exceeded":
				case "decompression_bomb":
					return "size_overflow";
				default:
					return "inspection_failed";
			}
		};

		const emitReceipt = async (
			receipt: Readonly<ReleaseReceipt>,
		): Promise<boolean> => {
			if (!responseFilterConfig?.recordReceipt) return true;
			try {
				await responseFilterConfig.recordReceipt(receipt);
				return true;
			} catch {
				return false;
			}
		};

		const guarded = createDestinationTransport<T>({
			binding: mcpBinding,
			grant: {
				expiresAt: effectiveExpiresAt,
				signal: grant.lifetimeSignal,
				isActive: isActiveNow,
			},
			transport,
			parseTransport,
			now,
			injectCredentials(headers) {
				headers.set("Authorization", `Bearer ${grant.accessToken}`);
			},
			async readResponse(response, destination) {
				providerCompleted = true;
				const secrets = [...grant.secretBag].filter(
					(s) => s.length >= MIN_SECRET_INSPECTION_LENGTH,
				);
				const extraSecrets = secrets.filter((s) => s !== grant.accessToken);
				const scope: ReleaseScope = {
					personId: grant.execution.personId,
					workspaceId: grant.execution.workspaceId,
					sourceId: grant.execution.sourceId ?? grant.issuerConfig.resource,
					executionId: grant.execution.executionId,
					grantRevision: `${grant.execution.grantRevision}:${startRevision}`,
					destination: destination.url,
					...(grant.execution.agentId
						? { agentId: grant.execution.agentId }
						: {}),
					...(grant.execution.agentRevision
						? { agentRevision: grant.execution.agentRevision }
						: {}),
				};
				const limits: ResponseLimits = {
					maxWireBytes: maxResponseBytes,
					maxDecodedBytes: maxResponseBytes,
					...responseFilterConfig?.limits,
				};

				const filter = createResponseFilter({
					scope,
					credentials: {
						token: grant.accessToken,
						...(extraSecrets.length > 0 ? { extraSecrets } : {}),
					},
					minSecretBytes: ABSOLUTE_MIN_SECRET_BYTES,
					limits,
					staging: responseFilterConfig?.staging,
					signal: grant.lifetimeSignal,
					now,
					recheckRelease: async ({ signal: checkSignal }) =>
						!checkSignal.aborted && (await isActiveNow()),
				});

				let releasedHeaders: ReadonlyArray<readonly [string, string]>;
				let releasedBody: Uint8Array;
				let releaseReceipt: Readonly<ReleaseReceipt>;
				try {
					const staged = await filter.inspect({
						headers: response.headers,
						body: response.body,
						providerEffect: { providerOutcome: "completed" },
					});
					if (staged.status === "response_withheld") {
						await emitReceipt(staged.receipt);
						if (
							staged.reason === "aborted" ||
							staged.reason === "recheck_denied"
						) {
							recheckDenied = true;
						} else {
							withheldDetail = mapFilterWithhold(staged.reason);
						}
						throw new Error("Response withheld by staged filter");
					}
					releasedHeaders = staged.headers;
					releasedBody = staged.body;
					releaseReceipt = staged.receipt;
				} finally {
					filter.dispose();
				}

				let bodyText: string;
				try {
					bodyText = new TextDecoder("utf-8", { fatal: true }).decode(
						releasedBody,
					);
				} catch {
					withheldDetail = "unsupported_encoding";
					throw new Error("Invalid UTF-8 body");
				}

				if (customInspectResponse) {
					let decision: ResponseInspectionDecision;
					try {
						decision = await customInspectResponse({
							destination,
							status: response.status,
							headers: releasedHeaders,
							bodyBytes: releasedBody,
							bodyText,
							secrets,
						});
					} catch {
						withheldDetail = "inspection_failed";
						throw new Error("Response inspection threw");
					}
					if (!decision.ok) {
						withheldDetail = decision.reason;
						throw new Error("Response withheld by custom inspector");
					}
				}

				if (response.status < 200 || response.status >= 300) {
					invalidMcpResponse = true;
					throw new Error("Non-2xx MCP status");
				}

				let parsed: unknown;
				try {
					parsed = JSON.parse(bodyText);
				} catch {
					invalidMcpResponse = true;
					throw new Error("Invalid MCP JSON");
				}
				if (
					!isPlainObject(parsed) ||
					parsed.jsonrpc !== "2.0" ||
					"error" in parsed ||
					!("result" in parsed) ||
					(params.requestId !== undefined && parsed.id !== params.requestId)
				) {
					invalidMcpResponse = true;
					throw new Error("Invalid MCP JSON-RPC payload");
				}

				// Post-JSON.parse inspection over decoded keys and string values through
				// createResponseFilter (and any custom inspector) so RFC 8259 escapes
				// (\uXXXX, \/) can never smuggle reflected secrets to workers/peers.
				const decodedText = collectDecodedJsonStrings(parsed);
				const decodedBytes = new TextEncoder().encode(decodedText);
				const decodedStaged = await inspectStagedResponse(
					{
						headers: [],
						body: decodedBytes,
						providerEffect: { providerOutcome: "completed" },
					},
					{
						scope,
						credentials: {
							token: grant.accessToken,
							...(extraSecrets.length > 0 ? { extraSecrets } : {}),
						},
						minSecretBytes: ABSOLUTE_MIN_SECRET_BYTES,
						limits,
						staging: responseFilterConfig?.staging,
						signal: grant.lifetimeSignal,
						now,
						recheckRelease: async ({ signal: checkSignal }) =>
							!checkSignal.aborted && (await isActiveNow()),
					},
				);
				if (decodedStaged.status === "response_withheld") {
					await emitReceipt(decodedStaged.receipt);
					if (
						decodedStaged.reason === "aborted" ||
						decodedStaged.reason === "recheck_denied"
					) {
						recheckDenied = true;
					} else {
						withheldDetail = mapFilterWithhold(decodedStaged.reason);
					}
					throw new Error("Post-parse response withheld by staged filter");
				}

				if (customInspectResponse) {
					let decodedDecision: ResponseInspectionDecision;
					try {
						decodedDecision = await customInspectResponse({
							destination,
							status: response.status,
							headers: releasedHeaders,
							bodyBytes: decodedBytes,
							bodyText: decodedText,
							secrets,
						});
					} catch {
						withheldDetail = "inspection_failed";
						throw new Error("Post-parse response inspection threw");
					}
					if (!decodedDecision.ok) {
						withheldDetail = decodedDecision.reason;
						throw new Error("Post-parse response withheld by custom inspector");
					}
				}

				if (!(await emitReceipt(releaseReceipt))) {
					withheldDetail = "inspection_failed";
					throw new Error("Receipt recording failed");
				}

				return parsed.result as T;
			},
		});

		const outcome = await guarded.send(params.request);
		if (!outcome.ok) {
			const invalid = await postCallInvalidReason();
			if (recheckDenied && invalid) return invalid;
			if (grant.status !== "active" || grant.lifetimeSignal.aborted) {
				return grantInvalidOutcome(grant);
			}
			if (grant.revision !== startRevision) {
				return denyOutcome("revoked", "stale_grant_revision");
			}
			if (
				withheldDetail === "inspection_failed" &&
				now() >= effectiveExpiresAt
			) {
				return denyOutcome("expired", "grant_expired");
			}
			if (withheldDetail !== undefined) {
				return denyOutcome("withheld", "response_withheld", {
					detail: withheldDetail,
					...(providerCompleted ? { providerOutcome: "completed" } : {}),
				});
			}
			if (invalidMcpResponse) {
				return denyOutcome("denied", "invalid_mcp_response", {
					...(providerCompleted ? { providerOutcome: "completed" } : {}),
				});
			}
			if (invalid) return invalid;
			return denyOutcome(outcome.status, outcome.reason);
		}

		// Final post-inspection grant recheck before releasing staged value.
		const finalInvalid = await postCallInvalidReason();
		if (finalInvalid) return finalInvalid;

		return Object.freeze({
			ok: true,
			status: "completed",
			operation: params.operation.label,
			destination: outcome.destination.routeId,
			revision: startRevision,
			value: outcome.value,
		});
	}

	/**
	 * Issue an opaque worker/peer surface bound to ONE grant and ONE caller Execution.
	 * Workers receive only opaque operation handles and sanitized results — never
	 * access tokens, refresh tokens, client secrets, codes, or PKCE verifiers.
	 */
	function createWorkerSurface(
		surfaceOptions: WorkerSurfaceOptions,
	): McpOAuthOutcome<OpaqueWorkerSurface> {
		const grant = grants.get(surfaceOptions.grantHandle);
		if (!grant) return denyOutcome("denied", "grant_not_found");
		if (grant.status !== "active" || grant.lifetimeSignal.aborted) {
			return grantInvalidOutcome(grant);
		}
		if (!matchesExecution(surfaceOptions.caller, grant.execution)) {
			return denyOutcome("denied", "caller_mismatch");
		}

		const caller = Object.freeze({ ...surfaceOptions.caller });
		const maxScopes =
			surfaceOptions.maxScopes !== undefined
				? normalizeScopes(surfaceOptions.maxScopes)
				: grant.approvedScopes;
		if (!maxScopes || !isScopeSubset(maxScopes, grant.approvedScopes)) {
			return denyOutcome("denied", "scope_escalation_disallowed");
		}

		const handles: WorkerOperationHandle[] = [];
		const registeredForSurface = new Set<string>();

		for (const rawOp of surfaceOptions.operations) {
			const reqScopes = normalizeScopes(rawOp.requiredScopes);
			if (!reqScopes || !rawOp.label.trim()) {
				for (const h of registeredForSurface) workerOperations.delete(h);
				return denyOutcome("denied", "operation_denied");
			}
			const operationHandle = crypto.randomUUID();
			const spec: ScopedMcpOperationSpec = Object.freeze({
				label: rawOp.label,
				rpcMethod: rawOp.rpcMethod,
				...(rawOp.target !== undefined ? { target: rawOp.target } : {}),
				requiredScopes: reqScopes,
			});
			workerOperations.set(operationHandle, {
				operationHandle,
				grantHandle: grant.grantHandle,
				caller,
				spec,
				maxScopes,
			});
			registeredForSurface.add(operationHandle);
			handles.push(
				Object.freeze({
					operationHandle,
					label: spec.label,
					rpcMethod: spec.rpcMethod,
					...(spec.target !== undefined ? { target: spec.target } : {}),
					requiredScopes: spec.requiredScopes,
				}),
			);
		}

		const frozenOperations = Object.freeze(handles);

		const surface: OpaqueWorkerSurface = Object.freeze({
			operations: frozenOperations,
			async invoke<T = unknown>(
				invokeCaller: Execution,
				input: Readonly<{
					readonly operationHandle: string;
					readonly arguments?: Record<string, unknown>;
					readonly cursor?: string;
				}>,
			): Promise<WorkerMcpOutcome<T>> {
				const binding = workerOperations.get(input.operationHandle);
				if (!binding || !registeredForSurface.has(input.operationHandle)) {
					return denyOutcome("denied", "operation_denied");
				}
				if (!matchesExecution(invokeCaller, binding.caller)) {
					return denyOutcome("denied", "caller_mismatch");
				}
				const liveGrant = grants.get(binding.grantHandle);
				if (!liveGrant) return denyOutcome("denied", "grant_not_found");

				const requestId = crypto.randomUUID();
				const params: Record<string, unknown> = {};
				if (binding.spec.rpcMethod === "tools/call") {
					params.name = binding.spec.target;
					params.arguments = input.arguments ?? {};
				} else if (binding.spec.rpcMethod === "resources/read") {
					params.uri = binding.spec.target;
				} else if (input.cursor !== undefined) {
					params.cursor = input.cursor;
				}

				const ep = liveGrant.issuerConfig.endpoints.mcpEndpointBase;
				const headers: Record<string, string> = {
					Accept: "application/json",
					"Content-Type": "application/json",
					"MCP-Protocol-Version": liveGrant.issuerConfig.protocolVersion,
					"Mcp-Method": binding.spec.rpcMethod,
					...(binding.spec.target !== undefined
						? { "Mcp-Name": binding.spec.target }
						: {}),
				};

				return sendMcpRequest<T>({
					grantHandle: binding.grantHandle,
					caller: invokeCaller,
					operation: binding.spec,
					expectedResource: liveGrant.issuerConfig.resource,
					maxScopes: binding.maxScopes,
					requestId,
					request: {
						kind: "mcp",
						url: ep.url,
						method: "POST",
						headers,
						body: {
							jsonrpc: "2.0",
							id: requestId,
							method: binding.spec.rpcMethod,
							params,
						},
						redirect: "error",
					},
				});
			},
		});

		return Object.freeze({ ok: true, status: "completed", value: surface });
	}

	return Object.freeze({
		discoverMetadata,
		registerDynamicClient,
		startAuthorization,
		completeAuthorization,
		refreshGrant,
		disconnectGrant,
		revokeGrant,
		reduceScopes,
		inspectGrantSummary,
		sendMcpRequest,
		createWorkerSurface,
	});
}
