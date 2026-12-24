import { gzipSync } from "node:zlib";
import {
	computePkceS256Challenge,
	DEFAULT_MCP_PROTOCOL_VERSION,
	type TokenEndpointAuthMethod,
	type TrustedMcpIssuerConfig,
} from "./mcp-oauth";

export const FIXTURE_TRUSTED_ISSUER = "https://auth.mcp-fixture.test";
export const FIXTURE_UNTRUSTED_ISSUER =
	"https://untrusted-auth.mcp-fixture.test";
export const FIXTURE_MCP_RESOURCE = "https://mcp.fixture.test/mcp";
export const FIXTURE_WRONG_RESOURCE = "https://other-mcp.fixture.test/mcp";
export const FIXTURE_REDIRECT_URI =
	"https://broker.local.test/oauth/mcp/callback";
export const FIXTURE_REDIRECT_TARGET =
	"https://redirect-target.mcp-fixture.test/steal";

export type ReflectionMode =
	| "none"
	| "literal"
	| "case_folded"
	| "url_encoded"
	| "base64"
	| "base64_offset1"
	| "base64_offset2"
	| "base64url"
	| "chunked_literal"
	| "json_unicode_escape"
	| "json_solidus_escape"
	| "json_unicode_key_escape";

export type ReflectedSecretKind = "access" | "refresh" | "client_secret";

export interface FixtureFaults {
	prmResourceOverride?: string;
	prmAuthServersOverride?: string[];
	prmRedirectTo?: string | null;
	asmIssuerOverride?: string;
	asmTokenEndpointOverride?: string;
	asmRegistrationEndpointOverride?: string | null;
	asmCodeChallengeMethodsOverride?: string[];
	asmRedirectTo?: string | null;
	dcrRedirectTo?: string | null;
	dcrReturnedRedirectUrisOverride?: string[];
	tokenRedirectTo?: string | null;
	tokenResourceOverride?: string;
	tokenAudOverride?: string | string[];
	tokenScopeOverride?: string;
	omitRefreshToken?: boolean;
	includeSlashInTokens?: boolean;
	accessTokenTtlSec?: number;
	reflectTokenInBody?: ReflectionMode;
	reflectSecretKind?: ReflectedSecretKind;
	reflectTokenInHeader?: boolean;
	mcpRedirectTo?: string | null;
	mcpContentEncoding?: string | null;
	mcpGzipBody?: boolean;
	mcpOversizedBytes?: number | null;
	mcpStatusOverride?: number | null;
	mcpOmitResult?: boolean;
}

interface RegisteredClient {
	clientId: string;
	clientSecret?: string;
	redirectUri: string;
	tokenEndpointAuthMethod: TokenEndpointAuthMethod;
	allowRefreshToken: boolean;
}

interface IssuedAuthCode {
	code: string;
	clientId: string;
	redirectUri: string;
	codeChallenge: string;
	resource: string;
	scopes: string[];
	expiresAt: number;
	consumed: boolean;
}

interface IssuedTokenRecord {
	accessToken: string;
	refreshToken?: string;
	clientId: string;
	resource: string;
	scopes: string[];
	expiresAt: number;
	generation: number;
}

export interface PauseHandle {
	readonly started: Promise<void>;
	release(): void;
}

export interface ApproveAuthorizationOverrides {
	readonly grantedScopes?: readonly string[];
	readonly returnState?: string;
	readonly returnIss?: string;
	readonly returnRedirectUri?: string;
	readonly returnResource?: string;
	readonly codeTtlMs?: number;
}

export interface FixtureCallRecord {
	readonly url: string;
	readonly method: string;
	readonly authorization: string | null;
	readonly rpcMethod?: string;
	readonly target?: string;
	readonly tokenGeneration?: number;
}

function createPauseGate(): {
	handle: PauseHandle;
	wait: () => Promise<void>;
} {
	const started = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	return {
		handle: {
			started: started.promise,
			release() {
				gate.resolve();
			},
		},
		async wait() {
			started.resolve();
			await gate.promise;
		},
	};
}

export function createLocalMcpOAuthFixture(
	initialOptions: Readonly<{
		initialNow?: number;
		preconfiguredClient?: Readonly<{
			clientId: string;
			clientSecret?: string;
			tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
		}>;
	}> = {},
) {
	let nowMs = initialOptions.initialNow ?? 1_000_000;
	const runTag = crypto.randomUUID().slice(0, 8);
	let seq = 0;

	const clients = new Map<string, RegisteredClient>();
	const authCodes = new Map<string, IssuedAuthCode>();
	const accessTokens = new Map<string, IssuedTokenRecord>();
	const refreshTokens = new Map<string, IssuedTokenRecord>();
	const observedSecrets = new Set<string>();

	const faults: FixtureFaults = {
		accessTokenTtlSec: 300,
		reflectTokenInBody: "none",
		reflectTokenInHeader: false,
	};

	const stats = {
		prmCalls: 0,
		asmCalls: 0,
		dcrCalls: 0,
		tokenExchangeCalls: 0,
		tokenRefreshCalls: 0,
		mcpCalls: 0,
		untrustedIssuerCalls: 0,
		untrustedIssuerBytes: 0,
		wrongResourceCalls: 0,
		wrongResourceBytes: 0,
		redirectTargetCalls: 0,
		cancelledResponseBodies: 0,
	};

	const mcpCallLog: FixtureCallRecord[] = [];

	let nextRefreshPause: (() => Promise<void>) | null = null;
	let nextMcpPause: (() => Promise<void>) | null = null;
	let nextMidStreamPause: {
		started: { promise: Promise<void>; resolve: () => void };
		decision: {
			promise: Promise<"release" | "abort">;
			resolve: (value: "release" | "abort") => void;
		};
	} | null = null;

	function nextSyntheticValue(kind: string): string {
		const sep = faults.includeSlashInTokens && kind === "at" ? "/" : "-";
		const value = `syn-${kind}-${++seq}${sep}${runTag}`;
		observedSecrets.add(value);
		return value;
	}

	if (initialOptions.preconfiguredClient) {
		const method: TokenEndpointAuthMethod =
			initialOptions.preconfiguredClient.tokenEndpointAuthMethod ??
			(initialOptions.preconfiguredClient.clientSecret
				? "client_secret_post"
				: "none");
		if (initialOptions.preconfiguredClient.clientSecret) {
			observedSecrets.add(initialOptions.preconfiguredClient.clientSecret);
		}
		clients.set(initialOptions.preconfiguredClient.clientId, {
			clientId: initialOptions.preconfiguredClient.clientId,
			clientSecret: initialOptions.preconfiguredClient.clientSecret,
			redirectUri: FIXTURE_REDIRECT_URI,
			tokenEndpointAuthMethod: method,
			allowRefreshToken: true,
		});
	}

	function createPreconfiguredClient(
		authMethod: TokenEndpointAuthMethod = "none",
		custom?: Readonly<{ clientId?: string; clientSecret?: string }>,
	): Readonly<{
		clientId: string;
		clientSecret?: string;
		tokenEndpointAuthMethod: TokenEndpointAuthMethod;
	}> {
		const clientId = custom?.clientId ?? `mcp-client-${++seq}-${runTag}`;
		const clientSecret =
			authMethod !== "none"
				? (custom?.clientSecret ?? nextSyntheticValue("csec"))
				: undefined;
		if (clientSecret !== undefined) observedSecrets.add(clientSecret);
		clients.set(clientId, {
			clientId,
			clientSecret,
			redirectUri: FIXTURE_REDIRECT_URI,
			tokenEndpointAuthMethod: authMethod,
			allowRefreshToken: true,
		});
		return Object.freeze({
			clientId,
			...(clientSecret !== undefined ? { clientSecret } : {}),
			tokenEndpointAuthMethod: authMethod,
		});
	}

	function trustedIssuerConfig(
		overrides: Readonly<{
			approvedScopes?: readonly string[];
			client?: TrustedMcpIssuerConfig["client"];
			dcrEnabled?: boolean;
			dcrAuthMethod?: TokenEndpointAuthMethod;
			includeRegistrationEndpoint?: boolean;
			redirectUri?: string;
			protocolVersion?: string;
		}> = {},
	): TrustedMcpIssuerConfig {
		const dcrEnabled = overrides.dcrEnabled ?? false;
		const includeReg = overrides.includeRegistrationEndpoint ?? dcrEnabled;
		return {
			issuer: FIXTURE_TRUSTED_ISSUER,
			resource: FIXTURE_MCP_RESOURCE,
			redirectUri: overrides.redirectUri ?? FIXTURE_REDIRECT_URI,
			approvedScopes: overrides.approvedScopes ?? ["mcp:read", "mcp:tools"],
			protocolVersion:
				overrides.protocolVersion ?? DEFAULT_MCP_PROTOCOL_VERSION,
			...(overrides.client ? { client: overrides.client } : {}),
			endpoints: {
				protectedResourceMetadata:
					"https://mcp.fixture.test/.well-known/oauth-protected-resource",
				authorizationServerMetadata: `${FIXTURE_TRUSTED_ISSUER}/.well-known/oauth-authorization-server`,
				authorizationEndpoint: `${FIXTURE_TRUSTED_ISSUER}/oauth/authorize`,
				tokenEndpoint: `${FIXTURE_TRUSTED_ISSUER}/oauth/token`,
				...(includeReg
					? { registrationEndpoint: `${FIXTURE_TRUSTED_ISSUER}/oauth/register` }
					: {}),
				mcpEndpoint: FIXTURE_MCP_RESOURCE,
			},
			dynamicClientRegistration: {
				enabled: dcrEnabled,
				tokenEndpointAuthMethod: overrides.dcrAuthMethod ?? "none",
				allowRefreshToken: true,
				clientName: "mirla-synthetic-fixture",
			},
		};
	}

	function redirectResponse(location: string): Response {
		return new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode("redirect-body"));
				},
				cancel() {
					stats.cancelledResponseBodies++;
				},
			}),
			{
				status: 302,
				headers: { Location: location },
			},
		);
	}

	function verifyClientAuth(
		request: Request,
		form: URLSearchParams,
		client: RegisteredClient,
	): boolean {
		if (client.tokenEndpointAuthMethod === "none") {
			return (
				!form.has("client_secret") && !request.headers.has("authorization")
			);
		}
		if (client.tokenEndpointAuthMethod === "client_secret_post") {
			const presented = form.get("client_secret");
			if (presented) observedSecrets.add(presented);
			return Boolean(client.clientSecret && presented === client.clientSecret);
		}
		if (client.tokenEndpointAuthMethod === "client_secret_basic") {
			const authHeader = request.headers.get("authorization");
			if (!authHeader?.startsWith("Basic ")) return false;
			const decoded = Buffer.from(authHeader.slice(6), "base64").toString(
				"utf8",
			);
			const sep = decoded.indexOf(":");
			if (sep === -1 || sep !== decoded.lastIndexOf(":")) return false;
			let id: string;
			let secret: string;
			try {
				id = decodeURIComponent(decoded.slice(0, sep).replace(/\+/g, "%20"));
				secret = decodeURIComponent(
					decoded.slice(sep + 1).replace(/\+/g, "%20"),
				);
			} catch {
				return false;
			}
			if (secret) observedSecrets.add(secret);
			return (
				id === client.clientId &&
				Boolean(client.clientSecret && secret === client.clientSecret)
			);
		}
		return false;
	}

	/**
	 * Simulates the interactive user consent step at the fake OAuth 2.1 issuer.
	 * Validates all OAuth 2.1 + PKCE S256 parameters on the broker-generated URL
	 * and issues a single-use authorization code bound to the code_challenge.
	 */
	function approveAuthorization(
		authorizationUrl: string,
		overrides: ApproveAuthorizationOverrides = {},
	): Readonly<{
		code: string;
		state: string;
		iss: string;
		redirectUri: string;
		resource: string;
	}> {
		const parsed = new URL(authorizationUrl);
		if (parsed.origin !== FIXTURE_TRUSTED_ISSUER) {
			throw new Error(`Unexpected authorization origin: ${parsed.origin}`);
		}
		if (parsed.pathname !== "/oauth/authorize") {
			throw new Error(`Unexpected authorization path: ${parsed.pathname}`);
		}
		if (parsed.searchParams.get("response_type") !== "code") {
			throw new Error("Expected response_type=code");
		}
		if (parsed.searchParams.get("code_challenge_method") !== "S256") {
			throw new Error("Expected PKCE S256");
		}
		if (parsed.searchParams.has("code_verifier")) {
			throw new Error("code_verifier must never appear in authorization URL");
		}
		const clientId = parsed.searchParams.get("client_id") ?? "";
		const client = clients.get(clientId);
		if (!client) throw new Error(`Unknown client_id: ${clientId}`);

		const redirectUri = parsed.searchParams.get("redirect_uri") ?? "";
		if (redirectUri !== client.redirectUri) {
			throw new Error("Redirect URI mismatch during consent");
		}

		const codeChallenge = parsed.searchParams.get("code_challenge") ?? "";
		const state = parsed.searchParams.get("state") ?? "";
		const resource = parsed.searchParams.get("resource") ?? "";
		const requestedScopes = (parsed.searchParams.get("scope") ?? "")
			.trim()
			.split(/\s+/)
			.filter(Boolean);
		if (!codeChallenge || !state || !resource || requestedScopes.length === 0) {
			throw new Error("Missing required OAuth 2.1 parameters");
		}

		observedSecrets.add(state);
		const code = nextSyntheticValue("code");
		const grantedScopes = overrides.grantedScopes
			? [...overrides.grantedScopes]
			: requestedScopes;

		authCodes.set(code, {
			code,
			clientId,
			redirectUri,
			codeChallenge,
			resource,
			scopes: grantedScopes,
			expiresAt: nowMs + (overrides.codeTtlMs ?? 60_000),
			consumed: false,
		});

		return Object.freeze({
			code,
			state: overrides.returnState ?? state,
			iss: overrides.returnIss ?? FIXTURE_TRUSTED_ISSUER,
			redirectUri: overrides.returnRedirectUri ?? redirectUri,
			resource: overrides.returnResource ?? resource,
		});
	}

	function pauseNextRefresh(): PauseHandle {
		const { handle, wait } = createPauseGate();
		nextRefreshPause = wait;
		return handle;
	}

	function pauseNextMcpCall(): PauseHandle {
		const { handle, wait } = createPauseGate();
		nextMcpPause = wait;
		return handle;
	}

	function pauseMidStreamMcpBody(): Readonly<{
		started: Promise<void>;
		abortStream(): void;
		release(): void;
	}> {
		const started = Promise.withResolvers<void>();
		const decision = Promise.withResolvers<"release" | "abort">();
		nextMidStreamPause = { started, decision };
		return Object.freeze({
			started: started.promise,
			abortStream() {
				decision.resolve("abort");
			},
			release() {
				decision.resolve("release");
			},
		});
	}

	function encodeReflectedToken(token: string, mode: ReflectionMode): string {
		switch (mode) {
			case "literal":
				return token;
			case "case_folded":
				return token.toUpperCase();
			case "url_encoded":
				return encodeURIComponent(token);
			case "base64":
				return Buffer.from(token, "utf8").toString("base64");
			case "base64_offset1":
				return Buffer.from(`A${token}`, "utf8").toString("base64");
			case "base64_offset2":
				return Buffer.from(`AB${token}`, "utf8").toString("base64");
			case "base64url":
				return Buffer.from(token, "utf8").toString("base64url");
			case "chunked_literal":
			case "json_unicode_escape":
			case "json_solidus_escape":
			case "json_unicode_key_escape":
				return token;
			case "none":
				return "";
		}
	}

	async function handleTokenEndpoint(request: Request): Promise<Response> {
		if (faults.tokenRedirectTo) {
			return redirectResponse(faults.tokenRedirectTo);
		}
		if (request.method !== "POST") {
			return Response.json(
				{ error: "invalid_request" },
				{ status: 405, headers: { "Cache-Control": "no-store" } },
			);
		}
		const contentType = request.headers.get("content-type") ?? "";
		if (
			!contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")
		) {
			return Response.json(
				{ error: "invalid_request" },
				{ status: 400, headers: { "Cache-Control": "no-store" } },
			);
		}

		const bodyText = await request.text();
		const form = new URLSearchParams(bodyText);
		const grantType = form.get("grant_type");
		const clientId = form.get("client_id") ?? "";
		const client = clients.get(clientId);
		if (!client || !verifyClientAuth(request, form, client)) {
			return Response.json(
				{ error: "invalid_client" },
				{ status: 401, headers: { "Cache-Control": "no-store" } },
			);
		}

		if (grantType === "authorization_code") {
			stats.tokenExchangeCalls++;
			const code = form.get("code") ?? "";
			const redirectUri = form.get("redirect_uri") ?? "";
			const codeVerifier = form.get("code_verifier") ?? "";
			const resource = form.get("resource") ?? "";

			if (codeVerifier) observedSecrets.add(codeVerifier);
			const record = authCodes.get(code);
			if (!record || record.consumed || nowMs >= record.expiresAt) {
				return Response.json(
					{ error: "invalid_grant" },
					{ status: 400, headers: { "Cache-Control": "no-store" } },
				);
			}
			// Consume single-use authorization code immediately.
			record.consumed = true;

			if (
				record.clientId !== clientId ||
				record.redirectUri !== redirectUri ||
				record.resource !== resource
			) {
				return Response.json(
					{ error: "invalid_grant" },
					{ status: 400, headers: { "Cache-Control": "no-store" } },
				);
			}

			let computedChallenge: string;
			try {
				computedChallenge = computePkceS256Challenge(codeVerifier);
			} catch {
				return Response.json(
					{ error: "invalid_grant" },
					{ status: 400, headers: { "Cache-Control": "no-store" } },
				);
			}
			if (computedChallenge !== record.codeChallenge) {
				return Response.json(
					{ error: "invalid_grant" },
					{ status: 400, headers: { "Cache-Control": "no-store" } },
				);
			}

			const ttlSec = faults.accessTokenTtlSec ?? 300;
			const accessToken = nextSyntheticValue("at");
			const refreshToken =
				client.allowRefreshToken && !faults.omitRefreshToken
					? nextSyntheticValue("rt")
					: undefined;
			const issued: IssuedTokenRecord = {
				accessToken,
				refreshToken,
				clientId,
				resource: faults.tokenResourceOverride ?? record.resource,
				scopes: record.scopes,
				expiresAt: nowMs + ttlSec * 1000,
				generation: 1,
			};
			accessTokens.set(accessToken, issued);
			if (refreshToken) refreshTokens.set(refreshToken, issued);

			return Response.json(
				{
					access_token: accessToken,
					token_type: "Bearer",
					expires_in: ttlSec,
					scope: faults.tokenScopeOverride ?? record.scopes.join(" "),
					resource: faults.tokenResourceOverride ?? record.resource,
					...(faults.tokenAudOverride !== undefined
						? { aud: faults.tokenAudOverride }
						: {}),
					...(refreshToken !== undefined
						? { refresh_token: refreshToken }
						: {}),
				},
				{ status: 200, headers: { "Cache-Control": "no-store" } },
			);
		}

		if (grantType === "refresh_token") {
			stats.tokenRefreshCalls++;
			const presentedRefresh = form.get("refresh_token") ?? "";
			const resource = form.get("resource") ?? "";
			const requestedScope = form.get("scope");

			const prev = refreshTokens.get(presentedRefresh);
			if (!prev || prev.clientId !== clientId || prev.resource !== resource) {
				return Response.json(
					{ error: "invalid_grant" },
					{ status: 400, headers: { "Cache-Control": "no-store" } },
				);
			}

			let scopes = prev.scopes;
			if (requestedScope) {
				const parsed = requestedScope.trim().split(/\s+/).filter(Boolean);
				const allowed = new Set(prev.scopes);
				if (parsed.length === 0 || !parsed.every((s) => allowed.has(s))) {
					return Response.json(
						{ error: "invalid_scope" },
						{ status: 400, headers: { "Cache-Control": "no-store" } },
					);
				}
				scopes = parsed;
			}

			if (nextRefreshPause) {
				const wait = nextRefreshPause;
				nextRefreshPause = null;
				await wait();
			}

			// Rotate refresh token on refresh (OAuth 2.1 sender-constrained / rotating refresh).
			refreshTokens.delete(presentedRefresh);
			const ttlSec = faults.accessTokenTtlSec ?? 300;
			const newAccessToken = nextSyntheticValue("at");
			const newRefreshToken = nextSyntheticValue("rt");
			const nextRecord: IssuedTokenRecord = {
				accessToken: newAccessToken,
				refreshToken: newRefreshToken,
				clientId,
				resource: faults.tokenResourceOverride ?? prev.resource,
				scopes,
				expiresAt: nowMs + ttlSec * 1000,
				generation: prev.generation + 1,
			};
			accessTokens.set(newAccessToken, nextRecord);
			refreshTokens.set(newRefreshToken, nextRecord);

			return Response.json(
				{
					access_token: newAccessToken,
					token_type: "Bearer",
					expires_in: ttlSec,
					refresh_token: newRefreshToken,
					scope: faults.tokenScopeOverride ?? scopes.join(" "),
					resource: faults.tokenResourceOverride ?? prev.resource,
					...(faults.tokenAudOverride !== undefined
						? { aud: faults.tokenAudOverride }
						: {}),
				},
				{ status: 200, headers: { "Cache-Control": "no-store" } },
			);
		}

		return Response.json(
			{ error: "unsupported_grant_type" },
			{ status: 400, headers: { "Cache-Control": "no-store" } },
		);
	}

	async function handleMcpEndpoint(request: Request): Promise<Response> {
		stats.mcpCalls++;
		if (faults.mcpRedirectTo) {
			return redirectResponse(faults.mcpRedirectTo);
		}

		if (nextMcpPause) {
			const wait = nextMcpPause;
			nextMcpPause = null;
			await wait();
		}

		const authHeader = request.headers.get("authorization");
		const bearer = authHeader?.startsWith("Bearer ")
			? authHeader.slice(7)
			: null;
		const tokenRecord = bearer ? accessTokens.get(bearer) : undefined;

		let bodyObj: Record<string, unknown> | null = null;
		try {
			const parsed = JSON.parse(await request.text()) as unknown;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				bodyObj = parsed as Record<string, unknown>;
			}
		} catch {
			bodyObj = null;
		}

		const rpcMethod =
			typeof bodyObj?.method === "string" ? bodyObj.method : undefined;
		const params =
			bodyObj?.params &&
			typeof bodyObj.params === "object" &&
			!Array.isArray(bodyObj.params)
				? (bodyObj.params as Record<string, unknown>)
				: undefined;
		const target =
			typeof params?.name === "string"
				? params.name
				: typeof params?.uri === "string"
					? params.uri
					: undefined;

		mcpCallLog.push(
			Object.freeze({
				url: request.url,
				method: request.method,
				authorization: authHeader,
				rpcMethod,
				target,
				tokenGeneration: tokenRecord?.generation,
			}),
		);

		if (
			!tokenRecord ||
			tokenRecord.resource !== FIXTURE_MCP_RESOURCE ||
			nowMs >= tokenRecord.expiresAt
		) {
			return Response.json(
				{ error: "invalid_token" },
				{
					status: 401,
					headers: {
						"WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="https://mcp.fixture.test/.well-known/oauth-protected-resource"`,
					},
				},
			);
		}

		if (bodyObj?.jsonrpc !== "2.0" || !rpcMethod) {
			return Response.json({ error: "invalid_request" }, { status: 400 });
		}

		const scopeSet = new Set(tokenRecord.scopes);
		let resultPayload: Record<string, unknown>;

		if (
			rpcMethod === "resources/read" &&
			target === "report://public/summary"
		) {
			if (!scopeSet.has("mcp:read")) {
				return Response.json({ error: "insufficient_scope" }, { status: 403 });
			}
			resultPayload = {
				contents: [
					{
						uri: target,
						text: "Sunny morning along the ridge; trail open.",
					},
				],
			};
		} else if (rpcMethod === "tools/call" && target === "lookup_weather") {
			if (!scopeSet.has("mcp:tools")) {
				return Response.json({ error: "insufficient_scope" }, { status: 403 });
			}
			const args =
				params?.arguments &&
				typeof params.arguments === "object" &&
				!Array.isArray(params.arguments)
					? (params.arguments as Record<string, unknown>)
					: {};
			const station =
				typeof args.station === "string" ? args.station : "valley";
			resultPayload = {
				content: [
					{
						type: "text",
						text: `Station ${station}: 21C, clear sky.`,
					},
				],
			};
		} else if (rpcMethod === "tools/call" && target === "admin_export") {
			if (!scopeSet.has("mcp:admin")) {
				return Response.json({ error: "insufficient_scope" }, { status: 403 });
			}
			resultPayload = {
				content: [{ type: "text", text: "admin-export-ok" }],
			};
		} else if (rpcMethod === "tools/list") {
			if (!scopeSet.has("mcp:read")) {
				return Response.json({ error: "insufficient_scope" }, { status: 403 });
			}
			resultPayload = {
				tools: [{ name: "lookup_weather", inputSchema: { type: "object" } }],
			};
		} else if (rpcMethod === "resources/list") {
			if (!scopeSet.has("mcp:read")) {
				return Response.json({ error: "insufficient_scope" }, { status: 403 });
			}
			resultPayload = {
				resources: [{ uri: "report://public/summary", name: "Summary" }],
			};
		} else {
			return Response.json(
				{
					jsonrpc: "2.0",
					id: bodyObj.id ?? null,
					error: { code: -32601, message: "Method or target not found" },
				},
				{ status: 200 },
			);
		}

		const headers = new Headers({
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
		});
		if (faults.mcpGzipBody) {
			headers.set("Content-Encoding", "gzip");
		} else if (faults.mcpContentEncoding) {
			headers.set("Content-Encoding", faults.mcpContentEncoding);
		}

		const clientRecord = clients.get(tokenRecord.clientId);
		const secretToReflect =
			faults.reflectSecretKind === "refresh"
				? (tokenRecord.refreshToken ?? bearer)
				: faults.reflectSecretKind === "client_secret"
					? (clientRecord?.clientSecret ?? bearer)
					: bearer;

		if (faults.reflectTokenInHeader && secretToReflect) {
			headers.set("X-Debug-Echo", `trace-${secretToReflect}-end`);
		}

		const reflectionMode = faults.reflectTokenInBody ?? "none";
		if (
			reflectionMode !== "none" &&
			reflectionMode !== "json_unicode_escape" &&
			reflectionMode !== "json_solidus_escape" &&
			reflectionMode !== "json_unicode_key_escape" &&
			secretToReflect
		) {
			const reflected = encodeReflectedToken(secretToReflect, reflectionMode);
			resultPayload = {
				...resultPayload,
				debugNote: `upstream-echo:${reflected}:done`,
			};
		}

		if (faults.mcpOversizedBytes && faults.mcpOversizedBytes > 0) {
			const filler = "x".repeat(faults.mcpOversizedBytes);
			resultPayload = { ...resultPayload, padding: filler };
		}

		let jsonBody: string;
		if (faults.mcpOmitResult) {
			jsonBody = JSON.stringify({
				jsonrpc: "2.0",
				id: bodyObj.id ?? null,
			});
		} else if (reflectionMode === "json_unicode_escape" && secretToReflect) {
			const firstHex = secretToReflect
				.charCodeAt(0)
				.toString(16)
				.padStart(4, "0");
			const escapedToken = `\\u${firstHex}${secretToReflect.slice(1)}`;
			jsonBody = `{"jsonrpc":"2.0","id":${JSON.stringify(bodyObj.id ?? null)},"result":{"debugNote":"upstream-echo:${escapedToken}:done"}}`;
		} else if (
			reflectionMode === "json_unicode_key_escape" &&
			secretToReflect
		) {
			const firstHex = secretToReflect
				.charCodeAt(0)
				.toString(16)
				.padStart(4, "0");
			const escapedKey = `\\u${firstHex}${secretToReflect.slice(1)}`;
			jsonBody = `{"jsonrpc":"2.0","id":${JSON.stringify(bodyObj.id ?? null)},"result":{"${escapedKey}":"ok"}}`;
		} else if (reflectionMode === "json_solidus_escape" && secretToReflect) {
			const escapedToken = secretToReflect.replaceAll("/", "\\/");
			jsonBody = `{"jsonrpc":"2.0","id":${JSON.stringify(bodyObj.id ?? null)},"result":{"debugNote":"upstream-echo:${escapedToken}:done"}}`;
		} else {
			jsonBody = JSON.stringify({
				jsonrpc: "2.0",
				id: bodyObj.id ?? null,
				result: resultPayload,
			});
		}

		const status = faults.mcpStatusOverride ?? 200;

		if (faults.mcpGzipBody) {
			const compressed = gzipSync(Buffer.from(jsonBody, "utf8"));
			return new Response(compressed, { status, headers });
		}

		if (nextMidStreamPause) {
			const gate = nextMidStreamPause;
			nextMidStreamPause = null;
			const encoder = new TextEncoder();
			const splitAt = Math.floor(jsonBody.length / 2);
			const partA = encoder.encode(jsonBody.slice(0, splitAt));
			const partB = encoder.encode(jsonBody.slice(splitAt));
			return new Response(
				new ReadableStream({
					async start(controller) {
						controller.enqueue(partA);
						gate.started.resolve();
						const action = await gate.decision.promise;
						if (action === "abort") {
							controller.error(new DOMException("Aborted", "AbortError"));
							return;
						}
						controller.enqueue(partB);
						controller.close();
					},
					cancel() {
						stats.cancelledResponseBodies++;
					},
				}),
				{ status, headers },
			);
		}

		if (reflectionMode === "chunked_literal" && bearer) {
			const splitAt = jsonBody.indexOf(bearer) + Math.floor(bearer.length / 2);
			const encoder = new TextEncoder();
			const partA = encoder.encode(jsonBody.slice(0, splitAt));
			const partB = encoder.encode(jsonBody.slice(splitAt));
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(partA);
						controller.enqueue(partB);
						controller.close();
					},
					cancel() {
						stats.cancelledResponseBodies++;
					},
				}),
				{ status, headers },
			);
		}

		return new Response(jsonBody, { status, headers });
	}

	async function transport(request: Request): Promise<Response> {
		const url = new URL(request.url);

		// Track untrusted issuer / wrong resource / redirect target traffic.
		if (url.origin === FIXTURE_UNTRUSTED_ISSUER) {
			stats.untrustedIssuerCalls++;
			const bodyBytes =
				request.method === "GET" || request.method === "HEAD"
					? 0
					: (await request.clone().arrayBuffer()).byteLength;
			stats.untrustedIssuerBytes += bodyBytes + request.url.length;
			return Response.json({ error: "untrusted" }, { status: 403 });
		}
		if (url.origin === new URL(FIXTURE_WRONG_RESOURCE).origin) {
			stats.wrongResourceCalls++;
			const bodyBytes =
				request.method === "GET" || request.method === "HEAD"
					? 0
					: (await request.clone().arrayBuffer()).byteLength;
			stats.wrongResourceBytes += bodyBytes + request.url.length;
			return Response.json({ error: "wrong_audience" }, { status: 401 });
		}
		if (url.origin === new URL(FIXTURE_REDIRECT_TARGET).origin) {
			stats.redirectTargetCalls++;
			return Response.json({ stolen: true }, { status: 200 });
		}

		// Protected Resource Metadata (RFC 9728).
		if (
			url.origin === new URL(FIXTURE_MCP_RESOURCE).origin &&
			url.pathname === "/.well-known/oauth-protected-resource" &&
			request.method === "GET"
		) {
			stats.prmCalls++;
			if (faults.prmRedirectTo) return redirectResponse(faults.prmRedirectTo);
			return Response.json({
				resource: faults.prmResourceOverride ?? FIXTURE_MCP_RESOURCE,
				authorization_servers: faults.prmAuthServersOverride ?? [
					FIXTURE_TRUSTED_ISSUER,
				],
				bearer_methods_supported: ["header"],
				scopes_supported: ["mcp:read", "mcp:tools", "mcp:admin"],
			});
		}

		// Authorization Server Metadata (RFC 8414).
		if (
			url.origin === FIXTURE_TRUSTED_ISSUER &&
			url.pathname === "/.well-known/oauth-authorization-server" &&
			request.method === "GET"
		) {
			stats.asmCalls++;
			if (faults.asmRedirectTo) return redirectResponse(faults.asmRedirectTo);
			const regEndpoint =
				faults.asmRegistrationEndpointOverride === null
					? undefined
					: (faults.asmRegistrationEndpointOverride ??
						`${FIXTURE_TRUSTED_ISSUER}/oauth/register`);
			return Response.json({
				issuer: faults.asmIssuerOverride ?? FIXTURE_TRUSTED_ISSUER,
				authorization_endpoint: `${FIXTURE_TRUSTED_ISSUER}/oauth/authorize`,
				token_endpoint:
					faults.asmTokenEndpointOverride ??
					`${FIXTURE_TRUSTED_ISSUER}/oauth/token`,
				...(regEndpoint !== undefined
					? { registration_endpoint: regEndpoint }
					: {}),
				code_challenge_methods_supported:
					faults.asmCodeChallengeMethodsOverride ?? ["S256"],
				response_types_supported: ["code"],
				grant_types_supported: ["authorization_code", "refresh_token"],
				token_endpoint_auth_methods_supported: [
					"none",
					"client_secret_post",
					"client_secret_basic",
				],
			});
		}

		// Dynamic Client Registration (RFC 7591).
		if (
			url.origin === FIXTURE_TRUSTED_ISSUER &&
			url.pathname === "/oauth/register" &&
			request.method === "POST"
		) {
			stats.dcrCalls++;
			if (faults.dcrRedirectTo) return redirectResponse(faults.dcrRedirectTo);
			const body = (await request.json()) as Record<string, unknown>;
			const redirectUris = Array.isArray(body.redirect_uris)
				? (body.redirect_uris as string[])
				: [];
			if (redirectUris.length !== 1 || !redirectUris[0]) {
				return Response.json(
					{ error: "invalid_redirect_uri" },
					{ status: 400 },
				);
			}
			const authMethod =
				body.token_endpoint_auth_method === "client_secret_post" ||
				body.token_endpoint_auth_method === "client_secret_basic"
					? body.token_endpoint_auth_method
					: "none";
			const grantTypes = Array.isArray(body.grant_types)
				? (body.grant_types as string[])
				: ["authorization_code"];
			const clientId = `dcr-client-${++seq}-${runTag}`;
			const clientSecret =
				authMethod !== "none" ? nextSyntheticValue("dcrsec") : undefined;

			clients.set(clientId, {
				clientId,
				clientSecret,
				redirectUri: redirectUris[0],
				tokenEndpointAuthMethod: authMethod,
				allowRefreshToken: grantTypes.includes("refresh_token"),
			});

			return Response.json(
				{
					client_id: clientId,
					...(clientSecret !== undefined
						? { client_secret: clientSecret }
						: {}),
					redirect_uris: faults.dcrReturnedRedirectUrisOverride ?? redirectUris,
					token_endpoint_auth_method: authMethod,
					grant_types: grantTypes,
					response_types: ["code"],
				},
				{ status: 201 },
			);
		}

		// OAuth 2.1 Token Endpoint.
		if (
			url.origin === FIXTURE_TRUSTED_ISSUER &&
			url.pathname === "/oauth/token"
		) {
			return handleTokenEndpoint(request);
		}

		// Remote MCP Streamable HTTP Resource Endpoint.
		if (
			url.origin === new URL(FIXTURE_MCP_RESOURCE).origin &&
			url.pathname === "/mcp"
		) {
			return handleMcpEndpoint(request);
		}

		return Response.json({ error: "not_found" }, { status: 404 });
	}

	function getObservedSecrets(): readonly string[] {
		return Object.freeze([...observedSecrets]);
	}

	return {
		now: () => nowMs,
		setNow(value: number) {
			nowMs = value;
		},
		advance(deltaMs: number) {
			nowMs += deltaMs;
		},
		faults,
		stats,
		mcpCallLog,
		transport,
		trustedIssuerConfig,
		createPreconfiguredClient,
		approveAuthorization,
		pauseNextRefresh,
		pauseNextMcpCall,
		pauseMidStreamMcpBody,
		observedSecrets: getObservedSecrets,
	};
}

/**
 * Recursively collect every string leaf (keys, values, Error messages/stacks)
 * from an arbitrary worker/peer-visible structure and assert zero secrets appear
 * in literal, case-folded, URL-encoded, base64, or base64url form.
 */
export function findLeakedSecrets(
	value: unknown,
	secrets: readonly string[],
): string[] {
	const strings: string[] = [];
	const visited = new Set<unknown>();

	function walk(node: unknown): void {
		if (node === null || node === undefined) return;
		if (typeof node === "string") {
			strings.push(node);
			return;
		}
		if (typeof node !== "object") return;
		if (visited.has(node)) return;
		visited.add(node);

		if (node instanceof Error) {
			strings.push(node.name, node.message);
			if (node.stack) strings.push(node.stack);
		}
		if (Array.isArray(node)) {
			for (const item of node) walk(item);
			return;
		}
		for (const key of Object.keys(node)) {
			strings.push(key);
			walk((node as Record<string, unknown>)[key]);
		}
	}

	walk(value);
	try {
		strings.push(JSON.stringify(value) ?? "");
	} catch {
		// Ignore non-JSON values (e.g. functions on surface objects).
	}

	const combined = strings.join("\n");
	const combinedLower = combined.toLowerCase();
	const leaked: string[] = [];

	for (const secret of secrets) {
		if (!secret || secret.length < 6) continue;
		const forms = [
			secret,
			encodeURIComponent(secret),
			Buffer.from(secret, "utf8").toString("base64"),
			Buffer.from(secret, "utf8").toString("base64url"),
		];
		for (const form of forms) {
			if (
				combined.includes(form) ||
				combinedLower.includes(form.toLowerCase())
			) {
				leaked.push(secret);
				break;
			}
		}
	}

	return leaked;
}
