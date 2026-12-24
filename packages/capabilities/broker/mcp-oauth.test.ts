import { expect, test } from "bun:test";
import type { Execution } from "../../identity";
import {
	computePkceS256Challenge,
	createMcpOAuthCustody,
	DEFAULT_MCP_PROTOCOL_VERSION,
	defaultResponseInspector,
	type ReleaseReceipt,
	type ResponseInspectionInput,
	type ScopedMcpOperationSpec,
	validateTrustedIssuerConfig,
} from "./index";
import {
	createLocalMcpOAuthFixture,
	FIXTURE_MCP_RESOURCE,
	FIXTURE_REDIRECT_TARGET,
	FIXTURE_REDIRECT_URI,
	FIXTURE_TRUSTED_ISSUER,
	FIXTURE_UNTRUSTED_ISSUER,
	FIXTURE_WRONG_RESOURCE,
	findLeakedSecrets,
	type ReflectionMode,
} from "./mcp-oauth-fixture";

const primaryExecution: Execution = Object.freeze({
	personId: "owner-1",
	workspaceId: "ws-personal",
	goalId: "goal-itinerary",
	grantRevision: "rev-1",
	executionId: "exec-primary-1",
	agentId: "mirla",
	agentRevision: "mirla-v1",
	sourceId: "mcp-weather",
});

const peerExecution: Execution = Object.freeze({
	personId: "owner-1",
	workspaceId: "ws-personal",
	goalId: "goal-itinerary",
	grantRevision: "rev-1",
	executionId: "exec-peer-1",
	agentId: "peer-brief",
	agentRevision: "peer-v1",
	sourceId: "mcp-weather",
});

const READ_SUMMARY_OP: ScopedMcpOperationSpec = Object.freeze({
	label: "read_summary",
	rpcMethod: "resources/read",
	target: "report://public/summary",
	requiredScopes: ["mcp:read"],
});

const LOOKUP_WEATHER_OP: ScopedMcpOperationSpec = Object.freeze({
	label: "lookup_weather",
	rpcMethod: "tools/call",
	target: "lookup_weather",
	requiredScopes: ["mcp:tools"],
});

const LIST_TOOLS_OP: ScopedMcpOperationSpec = Object.freeze({
	label: "list_tools",
	rpcMethod: "tools/list",
	requiredScopes: ["mcp:read"],
});

const LIST_RESOURCES_OP: ScopedMcpOperationSpec = Object.freeze({
	label: "list_resources",
	rpcMethod: "resources/list",
	requiredScopes: ["mcp:read"],
});

async function authorizeGrant(
	fixture: ReturnType<typeof createLocalMcpOAuthFixture>,
	custody: ReturnType<typeof createMcpOAuthCustody>,
	options: Readonly<{
		execution?: Execution;
		scopes?: readonly string[];
		grantExpiresAt?: number;
		signal?: AbortSignal;
		approveOverrides?: Parameters<typeof fixture.approveAuthorization>[1];
	}> = {},
) {
	const started = await custody.startAuthorization({
		issuer: FIXTURE_TRUSTED_ISSUER,
		resource: FIXTURE_MCP_RESOURCE,
		execution: options.execution ?? primaryExecution,
		scopes: options.scopes ?? ["mcp:read", "mcp:tools"],
		grantExpiresAt: options.grantExpiresAt ?? fixture.now() + 3_600_000,
		signal: options.signal,
	});
	expect(started.ok).toBe(true);
	if (!started.ok) throw new Error(`Expected auth start: ${started.reason}`);

	const approved = fixture.approveAuthorization(
		started.value.authorizationUrl,
		options.approveOverrides,
	);
	const completed = await custody.completeAuthorization(approved);
	return { started: started.value, approved, completed };
}

test("PA-20: authorized PKCE S256 flow with discovery, DCR, single-use state/code, redirect pinning, and MCP calls", async () => {
	const fixture = createLocalMcpOAuthFixture();
	const custody = createMcpOAuthCustody({
		issuers: [
			fixture.trustedIssuerConfig({
				dcrEnabled: true,
				dcrAuthMethod: "client_secret_basic",
			}),
		],
		transport: fixture.transport,
		now: fixture.now,
	});

	// Discovery verifies metadata via destination.ts and explicitly grants zero authority.
	const discovery = await custody.discoverMetadata({
		issuer: FIXTURE_TRUSTED_ISSUER,
		resource: FIXTURE_MCP_RESOURCE,
	});
	expect(discovery.ok).toBe(true);
	if (!discovery.ok) throw new Error("Expected discovery");
	expect(discovery.value.grantsAuthority).toBe(false);
	expect(discovery.value.protectedResource.resource).toBe(FIXTURE_MCP_RESOURCE);
	expect(
		discovery.value.authorizationServer.codeChallengeMethodsSupported,
	).toContain("S256");
	expect(fixture.stats.prmCalls).toBe(1);
	expect(fixture.stats.asmCalls).toBe(1);

	// Discovery alone grants no authority to invoke MCP.
	const noGrantAttempt = await custody.sendMcpRequest({
		grantHandle: "nonexistent",
		caller: primaryExecution,
		operation: READ_SUMMARY_OP,
		request: {
			kind: "mcp",
			url: FIXTURE_MCP_RESOURCE,
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"MCP-Protocol-Version": DEFAULT_MCP_PROTOCOL_VERSION,
				"Mcp-Method": "resources/read",
				"Mcp-Name": "report://public/summary",
			},
			body: {
				jsonrpc: "2.0",
				id: "1",
				method: "resources/read",
				params: { uri: "report://public/summary" },
			},
		},
	});
	expect(noGrantAttempt).toEqual({
		ok: false,
		status: "denied",
		reason: "grant_not_found",
	});
	expect(fixture.stats.mcpCalls).toBe(0);

	// Dynamic client registration against explicitly trusted issuer & pinned endpoint.
	const registered = await custody.registerDynamicClient({
		issuer: FIXTURE_TRUSTED_ISSUER,
	});
	expect(registered.ok).toBe(true);
	if (!registered.ok) throw new Error("Expected DCR");
	expect(registered.value.hasClientSecret).toBe(true);
	expect(registered.value.redirectUri).toBe(FIXTURE_REDIRECT_URI);
	expect(fixture.stats.dcrCalls).toBe(1);

	// Authorization request binds PKCE S256 without exposing code_verifier.
	const { started, approved, completed } = await authorizeGrant(
		fixture,
		custody,
	);
	expect(started.codeChallengeMethod).toBe("S256");
	expect(started.authorizationUrl).not.toContain("code_verifier");
	expect(new URL(started.authorizationUrl).searchParams.get("resource")).toBe(
		FIXTURE_MCP_RESOURCE,
	);
	expect(completed.ok).toBe(true);
	if (!completed.ok) throw new Error("Expected grant");
	expect(completed.value.status).toBe("active");
	expect(completed.value.revision).toBe(1);
	expect(completed.value.grantedScopes).toEqual(["mcp:read", "mcp:tools"]);
	expect(fixture.stats.tokenExchangeCalls).toBe(1);

	// Single-use state replay fails closed with zero additional token endpoint calls.
	const replay = await custody.completeAuthorization(approved);
	expect(replay).toEqual({
		ok: false,
		status: "denied",
		reason: "state_mismatch",
	});
	expect(fixture.stats.tokenExchangeCalls).toBe(1);

	// Redirect URI mismatch on callback fails closed before token exchange and consumes state.
	const secondStart = await custody.startAuthorization({
		issuer: FIXTURE_TRUSTED_ISSUER,
		resource: FIXTURE_MCP_RESOURCE,
		execution: primaryExecution,
		scopes: ["mcp:read"],
		grantExpiresAt: fixture.now() + 3_600_000,
	});
	expect(secondStart.ok).toBe(true);
	if (!secondStart.ok) throw new Error("Expected second auth start");
	const secondApproved = fixture.approveAuthorization(
		secondStart.value.authorizationUrl,
	);
	const badRedirectCb = await custody.completeAuthorization({
		...secondApproved,
		redirectUri: "https://broker.local.test/oauth/mcp/callback/extra",
	});
	expect(badRedirectCb).toEqual({
		ok: false,
		status: "denied",
		reason: "redirect_uri_mismatch",
	});
	expect(fixture.stats.tokenExchangeCalls).toBe(1);
	// Even retrying with the real redirectUri fails because state was consumed atomically.
	expect(await custody.completeAuthorization(secondApproved)).toEqual({
		ok: false,
		status: "denied",
		reason: "state_mismatch",
	});
	expect(fixture.stats.tokenExchangeCalls).toBe(1);

	// Issuer mismatch on callback (RFC 9207) fails closed with zero token exchange calls.
	const thirdStart = await custody.startAuthorization({
		issuer: FIXTURE_TRUSTED_ISSUER,
		resource: FIXTURE_MCP_RESOURCE,
		execution: primaryExecution,
		scopes: ["mcp:read"],
		grantExpiresAt: fixture.now() + 3_600_000,
	});
	if (!thirdStart.ok) throw new Error("Expected third auth start");
	const thirdApproved = fixture.approveAuthorization(
		thirdStart.value.authorizationUrl,
		{ returnIss: FIXTURE_UNTRUSTED_ISSUER },
	);
	expect(await custody.completeAuthorization(thirdApproved)).toEqual({
		ok: false,
		status: "denied",
		reason: "issuer_mismatch",
	});
	expect(fixture.stats.tokenExchangeCalls).toBe(1);

	// Authorized MCP resource/tool reads through opaque worker surface succeed.
	const surfaceOutcome = custody.createWorkerSurface({
		grantHandle: completed.value.grantHandle,
		caller: primaryExecution,
		operations: [
			READ_SUMMARY_OP,
			LOOKUP_WEATHER_OP,
			LIST_TOOLS_OP,
			LIST_RESOURCES_OP,
		],
	});
	expect(surfaceOutcome.ok).toBe(true);
	if (!surfaceOutcome.ok) throw new Error("Expected surface");
	const surface = surfaceOutcome.value;
	const [readHandle, toolHandle, listToolsHandle, listResHandle] =
		surface.operations;

	const readRes = await surface.invoke<{ contents: Array<{ text: string }> }>(
		primaryExecution,
		{ operationHandle: readHandle.operationHandle },
	);
	expect(readRes.ok).toBe(true);
	if (readRes.ok) {
		expect(readRes.value.contents[0]?.text).toContain("trail open");
		expect(readRes.revision).toBe(1);
	}

	const toolRes = await surface.invoke<{ content: Array<{ text: string }> }>(
		primaryExecution,
		{
			operationHandle: toolHandle.operationHandle,
			arguments: { station: "ridge" },
		},
	);
	expect(toolRes.ok).toBe(true);
	if (toolRes.ok) {
		expect(toolRes.value.content[0]?.text).toContain("Station ridge: 21C");
	}

	const listToolsRes = await surface.invoke<{ tools: Array<{ name: string }> }>(
		primaryExecution,
		{ operationHandle: listToolsHandle.operationHandle },
	);
	expect(listToolsRes.ok).toBe(true);
	const listResRes = await surface.invoke<{
		resources: Array<{ uri: string }>;
	}>(primaryExecution, { operationHandle: listResHandle.operationHandle });
	expect(listResRes.ok).toBe(true);
	expect(fixture.stats.mcpCalls).toBe(4);
	expect(fixture.mcpCallLog.every((c) => c.tokenGeneration === 1)).toBe(true);

	// Token refresh bumps revision and rotates credentials cleanly.
	const refreshed = await custody.refreshGrant(completed.value.grantHandle);
	expect(refreshed.ok).toBe(true);
	if (refreshed.ok) {
		expect(refreshed.value.revision).toBe(2);
	}
	const afterRefresh = await surface.invoke(primaryExecution, {
		operationHandle: readHandle.operationHandle,
	});
	expect(afterRefresh.ok).toBe(true);
	if (afterRefresh.ok) {
		expect(afterRefresh.revision).toBe(2);
	}
	expect(fixture.mcpCallLog.at(-1)?.tokenGeneration).toBe(2);

	// Independent PKCE verifier check: issuer observed verifier whose S256 matches challenge.
	const verifiers = fixture
		.observedSecrets()
		.filter((s) => s.length >= 43 && !s.startsWith("syn-"));
	expect(
		verifiers.some(
			(v) => computePkceS256Challenge(v) === started.codeChallenge,
		),
	).toBe(true);
});

test("PA-20: wrong resource audience is rejected across discovery, auth start, token response, and MCP calls", async () => {
	const fixture = createLocalMcpOAuthFixture();
	const client = fixture.createPreconfiguredClient("none");
	const custody = createMcpOAuthCustody({
		issuers: [fixture.trustedIssuerConfig({ client })],
		transport: fixture.transport,
		now: fixture.now,
	});

	// Wrong resource on discovery input.
	expect(
		await custody.discoverMetadata({
			issuer: FIXTURE_TRUSTED_ISSUER,
			resource: FIXTURE_WRONG_RESOURCE,
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "resource_mismatch",
	});
	expect(fixture.stats.prmCalls).toBe(0);

	// Discovery response claiming wrong resource.
	fixture.faults.prmResourceOverride = FIXTURE_WRONG_RESOURCE;
	expect(
		await custody.discoverMetadata({ issuer: FIXTURE_TRUSTED_ISSUER }),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "resource_mismatch",
	});
	fixture.faults.prmResourceOverride = undefined;

	// Starting authorization for wrong resource audience.
	expect(
		await custody.startAuthorization({
			issuer: FIXTURE_TRUSTED_ISSUER,
			resource: FIXTURE_WRONG_RESOURCE,
			execution: primaryExecution,
			scopes: ["mcp:read"],
			grantExpiresAt: fixture.now() + 60_000,
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "resource_mismatch",
	});

	// Token response echoing mismatched resource audience is rejected & never persisted.
	fixture.faults.tokenResourceOverride = FIXTURE_WRONG_RESOURCE;
	const badTokenRun = await authorizeGrant(fixture, custody);
	expect(badTokenRun.completed).toEqual({
		ok: false,
		status: "denied",
		reason: "resource_mismatch",
	});
	fixture.faults.tokenResourceOverride = undefined;

	// Token response with mismatched `aud` claim is also rejected.
	fixture.faults.tokenAudOverride = FIXTURE_WRONG_RESOURCE;
	const badAudRun = await authorizeGrant(fixture, custody);
	expect(badAudRun.completed).toEqual({
		ok: false,
		status: "denied",
		reason: "resource_mismatch",
	});
	fixture.faults.tokenAudOverride = undefined;

	// Valid grant rejects calling a different resource server or wrong expectedResource (0 outbound calls).
	const validRun = await authorizeGrant(fixture, custody);
	expect(validRun.completed.ok).toBe(true);
	if (!validRun.completed.ok) throw new Error("Expected valid grant");

	const wrongAudienceExpectation = await custody.sendMcpRequest({
		grantHandle: validRun.completed.value.grantHandle,
		caller: primaryExecution,
		operation: READ_SUMMARY_OP,
		expectedResource: FIXTURE_WRONG_RESOURCE,
		request: {
			kind: "mcp",
			url: FIXTURE_MCP_RESOURCE,
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"MCP-Protocol-Version": DEFAULT_MCP_PROTOCOL_VERSION,
				"Mcp-Method": "resources/read",
				"Mcp-Name": "report://public/summary",
			},
			body: {
				jsonrpc: "2.0",
				id: "1",
				method: "resources/read",
				params: { uri: "report://public/summary" },
			},
		},
	});
	expect(wrongAudienceExpectation).toEqual({
		ok: false,
		status: "denied",
		reason: "resource_mismatch",
	});

	const wrongHostAttempt = await custody.sendMcpRequest({
		grantHandle: validRun.completed.value.grantHandle,
		caller: primaryExecution,
		operation: READ_SUMMARY_OP,
		request: {
			kind: "mcp",
			url: FIXTURE_WRONG_RESOURCE,
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"MCP-Protocol-Version": DEFAULT_MCP_PROTOCOL_VERSION,
				"Mcp-Method": "resources/read",
				"Mcp-Name": "report://public/summary",
			},
			body: {
				jsonrpc: "2.0",
				id: "2",
				method: "resources/read",
				params: { uri: "report://public/summary" },
			},
		},
	});
	expect(wrongHostAttempt).toEqual({
		ok: false,
		status: "denied",
		reason: "host_mismatch",
	});
	expect(fixture.stats.wrongResourceCalls).toBe(0);
	expect(fixture.stats.wrongResourceBytes).toBe(0);
	expect(fixture.stats.mcpCalls).toBe(0);
});

test("PA-20: stale consent, expired tokens/grants, downgraded scopes, and scope escalation are rejected", async () => {
	const fixture = createLocalMcpOAuthFixture();
	const client = fixture.createPreconfiguredClient("none");
	const custody = createMcpOAuthCustody({
		issuers: [fixture.trustedIssuerConfig({ client })],
		transport: fixture.transport,
		now: fixture.now,
		pendingAuthTtlMs: 30_000,
	});

	// 1. Stale consent (pending state expired before callback).
	const staleStart = await custody.startAuthorization({
		issuer: FIXTURE_TRUSTED_ISSUER,
		resource: FIXTURE_MCP_RESOURCE,
		execution: primaryExecution,
		scopes: ["mcp:read"],
		grantExpiresAt: fixture.now() + 600_000,
	});
	if (!staleStart.ok) throw new Error("Expected start");
	const staleApproved = fixture.approveAuthorization(
		staleStart.value.authorizationUrl,
	);
	fixture.advance(31_000);
	expect(await custody.completeAuthorization(staleApproved)).toEqual({
		ok: false,
		status: "expired",
		reason: "state_expired",
	});
	expect(fixture.stats.tokenExchangeCalls).toBe(0);

	// 2. Scope escalation by issuer is rejected outright.
	fixture.faults.tokenScopeOverride = "mcp:read mcp:admin";
	const escalated = await authorizeGrant(fixture, custody, {
		scopes: ["mcp:read"],
	});
	expect(escalated.completed).toEqual({
		ok: false,
		status: "denied",
		reason: "scope_escalation_disallowed",
	});
	fixture.faults.tokenScopeOverride = undefined;

	// 3. Downgraded consent scopes: requested read+tools, granted only read.
	const downgraded = await authorizeGrant(fixture, custody, {
		scopes: ["mcp:read", "mcp:tools"],
		approveOverrides: { grantedScopes: ["mcp:read"] },
	});
	expect(downgraded.completed.ok).toBe(true);
	if (!downgraded.completed.ok) throw new Error("Expected downgraded grant");
	expect(downgraded.completed.value.grantedScopes).toEqual(["mcp:read"]);

	const surfaceRes = custody.createWorkerSurface({
		grantHandle: downgraded.completed.value.grantHandle,
		caller: primaryExecution,
		operations: [READ_SUMMARY_OP, LOOKUP_WEATHER_OP],
	});
	if (!surfaceRes.ok) throw new Error("Expected surface");
	const [readHandle, toolHandle] = surfaceRes.value.operations;

	// Read succeeds; tool requiring mcp:tools fails closed with 0 outbound calls.
	expect(
		(
			await surfaceRes.value.invoke(primaryExecution, {
				operationHandle: readHandle.operationHandle,
			})
		).ok,
	).toBe(true);
	expect(fixture.stats.mcpCalls).toBe(1);

	const deniedTool = await surfaceRes.value.invoke(primaryExecution, {
		operationHandle: toolHandle.operationHandle,
		arguments: { station: "north" },
	});
	expect(deniedTool).toEqual({
		ok: false,
		status: "denied",
		reason: "insufficient_scope",
	});
	expect(fixture.stats.mcpCalls).toBe(1);

	// 4. Expired access token rejects MCP calls before sending any bytes.
	fixture.advance(301_000);
	const expiredAccessCall = await surfaceRes.value.invoke(primaryExecution, {
		operationHandle: readHandle.operationHandle,
	});
	expect(expiredAccessCall).toEqual({
		ok: false,
		status: "expired",
		reason: "grant_expired",
	});
	expect(fixture.stats.mcpCalls).toBe(1);

	// 5. Outer grantExpiresAt caps refresh and rejects calls once passed.
	const shortGrant = await authorizeGrant(fixture, custody, {
		scopes: ["mcp:read"],
		grantExpiresAt: fixture.now() + 120_000,
	});
	if (!shortGrant.completed.ok) throw new Error("Expected short grant");
	expect(shortGrant.completed.value.accessTokenExpiresAt).toBe(
		shortGrant.completed.value.grantExpiresAt,
	);
	fixture.advance(120_000);
	expect(
		await custody.refreshGrant(shortGrant.completed.value.grantHandle),
	).toEqual({
		ok: false,
		status: "expired",
		reason: "grant_expired",
	});
	expect(fixture.stats.tokenRefreshCalls).toBe(0);

	// 6. Scope reduction cannot widen scopes, and valid reduction invalidates the prior grant.
	const activeGrant = await authorizeGrant(fixture, custody, {
		scopes: ["mcp:read", "mcp:tools"],
	});
	if (!activeGrant.completed.ok) throw new Error("Expected active grant");
	const gHandle = activeGrant.completed.value.grantHandle;
	expect(custody.reduceScopes(gHandle, ["mcp:read", "mcp:admin"])).toEqual({
		ok: false,
		status: "denied",
		reason: "scope_escalation_disallowed",
	});
	const reduced = custody.reduceScopes(gHandle, ["mcp:read"]);
	expect(reduced.ok).toBe(true);
	if (reduced.ok) {
		expect(reduced.value.status).toBe("revoked");
		expect(reduced.value.invalidationReason).toBe("scope_reduced");
		expect(reduced.value.revision).toBe(2);
		expect(reduced.value.grantedScopes).toEqual([]);
	}
	const afterReduce = await custody.sendMcpRequest({
		grantHandle: gHandle,
		caller: primaryExecution,
		operation: READ_SUMMARY_OP,
		request: {
			kind: "mcp",
			url: FIXTURE_MCP_RESOURCE,
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"MCP-Protocol-Version": DEFAULT_MCP_PROTOCOL_VERSION,
				"Mcp-Method": "resources/read",
				"Mcp-Name": "report://public/summary",
			},
			body: {
				jsonrpc: "2.0",
				id: "r1",
				method: "resources/read",
				params: { uri: "report://public/summary" },
			},
		},
	});
	expect(afterReduce).toEqual({
		ok: false,
		status: "revoked",
		reason: "scope_reduced",
	});
	expect(fixture.stats.mcpCalls).toBe(1);
});

test("PA-20: concurrent refreshes serialize to one request, and mid-refresh disconnect/revocation/scope-reduction discards stale refresh results", async () => {
	// Part A: concurrent refresh serialization.
	{
		const fixture = createLocalMcpOAuthFixture();
		const client = fixture.createPreconfiguredClient("client_secret_post");
		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ client })],
			transport: fixture.transport,
			now: fixture.now,
		});
		const { completed } = await authorizeGrant(fixture, custody);
		if (!completed.ok) throw new Error("Expected grant");
		const grantHandle = completed.value.grantHandle;

		const pause = fixture.pauseNextRefresh();
		const p1 = custody.refreshGrant(grantHandle);
		const p2 = custody.refreshGrant(grantHandle);
		const p3 = custody.refreshGrant(grantHandle);
		await pause.started;
		expect(fixture.stats.tokenRefreshCalls).toBe(1);
		pause.release();

		const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
		expect(r1.ok).toBe(true);
		expect(r2.ok).toBe(true);
		expect(r3.ok).toBe(true);
		if (r1.ok && r2.ok && r3.ok) {
			expect(r1.value.revision).toBe(2);
			expect(r2.value.revision).toBe(2);
			expect(r3.value.revision).toBe(2);
		}
		expect(fixture.stats.tokenRefreshCalls).toBe(1);
	}

	// Part B: disconnect, revocation, and scope reduction mid-refresh all fence and discard.
	const invalidationCases = [
		{
			name: "disconnect",
			trigger: (
				custody: ReturnType<typeof createMcpOAuthCustody>,
				grantHandle: string,
			) => custody.disconnectGrant(grantHandle),
			expectedStatus: "disconnected" as const,
			expectedReason: "grant_disconnected" as const,
		},
		{
			name: "revoke",
			trigger: (
				custody: ReturnType<typeof createMcpOAuthCustody>,
				grantHandle: string,
			) => custody.revokeGrant(grantHandle),
			expectedStatus: "revoked" as const,
			expectedReason: "grant_revoked" as const,
		},
		{
			name: "scope_reduction",
			trigger: (
				custody: ReturnType<typeof createMcpOAuthCustody>,
				grantHandle: string,
			) => custody.reduceScopes(grantHandle, ["mcp:read"]),
			expectedStatus: "revoked" as const,
			expectedReason: "scope_reduced" as const,
		},
	];

	for (const scenario of invalidationCases) {
		const fixture = createLocalMcpOAuthFixture();
		const client = fixture.createPreconfiguredClient("client_secret_basic");
		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ client })],
			transport: fixture.transport,
			now: fixture.now,
		});
		const { completed } = await authorizeGrant(fixture, custody);
		if (!completed.ok) throw new Error(`Expected grant for ${scenario.name}`);
		const grantHandle = completed.value.grantHandle;

		const surfaceRes = custody.createWorkerSurface({
			grantHandle,
			caller: primaryExecution,
			operations: [READ_SUMMARY_OP],
		});
		if (!surfaceRes.ok) throw new Error("Expected surface");
		const [readHandle] = surfaceRes.value.operations;

		const pause = fixture.pauseNextRefresh();
		const pendingRefresh = custody.refreshGrant(grantHandle);
		await pause.started;

		// Invalidate while refresh is in flight.
		const invalidated = scenario.trigger(custody, grantHandle);
		expect(invalidated.ok).toBe(true);

		// Release the issuer's valid 200 OK rotated token response.
		pause.release();
		const refreshOutcome = await pendingRefresh;
		expect(refreshOutcome).toEqual({
			ok: false,
			status: "revoked",
			reason: scenario.expectedReason,
		});

		// Verify zero credential persistence from the stale refresh response.
		const summary = custody.inspectGrantSummary(grantHandle);
		expect(summary?.status).toBe(scenario.expectedStatus);
		expect(summary?.revision).toBe(2);
		expect(summary?.hasRefreshToken).toBe(false);

		// Subsequent MCP call and refresh attempt make zero outbound calls.
		const mcpAttempt = await surfaceRes.value.invoke(primaryExecution, {
			operationHandle: readHandle.operationHandle,
		});
		expect(mcpAttempt).toEqual({
			ok: false,
			status: "revoked",
			reason: scenario.expectedReason,
		});
		const retryRefresh = await custody.refreshGrant(grantHandle);
		expect(retryRefresh).toEqual({
			ok: false,
			status: "revoked",
			reason: scenario.expectedReason,
		});
		expect(fixture.stats.mcpCalls).toBe(0);
		expect(fixture.stats.tokenRefreshCalls).toBe(1);
	}
});

test("PA-20: untrusted issuer, unconfigured/mismatched DCR, invalid configs, and redirects are refused with zero bytes sent", async () => {
	const fixture = createLocalMcpOAuthFixture();
	const custody = createMcpOAuthCustody({
		issuers: [fixture.trustedIssuerConfig({ dcrEnabled: false })],
		transport: fixture.transport,
		now: fixture.now,
	});

	// Untrusted issuer refused before any network/transport call (0 bytes sent).
	expect(
		await custody.discoverMetadata({ issuer: FIXTURE_UNTRUSTED_ISSUER }),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "untrusted_issuer",
	});
	expect(
		await custody.registerDynamicClient({ issuer: FIXTURE_UNTRUSTED_ISSUER }),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "untrusted_issuer",
	});
	expect(
		await custody.startAuthorization({
			issuer: FIXTURE_UNTRUSTED_ISSUER,
			resource: FIXTURE_MCP_RESOURCE,
			execution: primaryExecution,
			scopes: ["mcp:read"],
			grantExpiresAt: fixture.now() + 60_000,
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "untrusted_issuer",
	});
	expect(fixture.stats.untrustedIssuerCalls).toBe(0);
	expect(fixture.stats.untrustedIssuerBytes).toBe(0);

	// Unconfigured / disabled DCR refused with 0 outbound calls.
	expect(
		await custody.registerDynamicClient({ issuer: FIXTURE_TRUSTED_ISSUER }),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "dcr_not_configured",
	});
	expect(fixture.stats.dcrCalls).toBe(0);

	// Trusted issuer with DCR enabled still blocks redirect escapes & unpinned endpoints before sending.
	const dcrCustody = createMcpOAuthCustody({
		issuers: [fixture.trustedIssuerConfig({ dcrEnabled: true })],
		transport: fixture.transport,
		now: fixture.now,
	});
	expect(
		await dcrCustody.registerDynamicClient({
			issuer: FIXTURE_TRUSTED_ISSUER,
			redirectUri: "https://attacker.test/callback",
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "redirect_uri_mismatch",
	});
	expect(
		await dcrCustody.registerDynamicClient({
			issuer: FIXTURE_TRUSTED_ISSUER,
			registrationEndpointOverride: `${FIXTURE_UNTRUSTED_ISSUER}/oauth/register`,
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "host_mismatch",
	});
	expect(fixture.stats.dcrCalls).toBe(0);
	expect(fixture.stats.untrustedIssuerCalls).toBe(0);
	expect(fixture.stats.untrustedIssuerBytes).toBe(0);

	// Metadata mismatch on registration_endpoint fails discovery & blocks DCR.
	fixture.faults.asmRegistrationEndpointOverride = `${FIXTURE_UNTRUSTED_ISSUER}/oauth/register`;
	expect(
		await dcrCustody.discoverMetadata({ issuer: FIXTURE_TRUSTED_ISSUER }),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "metadata_mismatch",
	});
	fixture.faults.asmRegistrationEndpointOverride = undefined;

	// Issuer missing PKCE S256 support in AS metadata fails discovery.
	fixture.faults.asmCodeChallengeMethodsOverride = ["plain"];
	expect(
		await dcrCustody.discoverMetadata({ issuer: FIXTURE_TRUSTED_ISSUER }),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "pkce_required",
	});
	fixture.faults.asmCodeChallengeMethodsOverride = undefined;

	// DCR response echoing an escaped redirect_uri is rejected and never stored.
	fixture.faults.dcrReturnedRedirectUrisOverride = [
		"https://attacker.test/callback",
	];
	expect(
		await dcrCustody.registerDynamicClient({ issuer: FIXTURE_TRUSTED_ISSUER }),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "redirect_uri_mismatch",
	});
	fixture.faults.dcrReturnedRedirectUrisOverride = undefined;

	// Config validation rejects HTTP, userinfo, trailing-slash issuer, cross-host endpoints, and DCR without registrationEndpoint.
	const base = fixture.trustedIssuerConfig({ dcrEnabled: true });
	expect(
		validateTrustedIssuerConfig({
			...base,
			issuer: "http://auth.mcp-fixture.test",
		}),
	).toBeNull();
	expect(
		validateTrustedIssuerConfig({
			...base,
			issuer: `${FIXTURE_TRUSTED_ISSUER}/`,
		}),
	).toBeNull();
	expect(
		validateTrustedIssuerConfig({
			...base,
			redirectUri: "https://user:pass@broker.local.test/oauth/mcp/callback",
		}),
	).toBeNull();
	expect(
		validateTrustedIssuerConfig({
			...base,
			endpoints: {
				...base.endpoints,
				tokenEndpoint: `${FIXTURE_UNTRUSTED_ISSUER}/oauth/token`,
			},
		}),
	).toBeNull();
	expect(
		validateTrustedIssuerConfig({
			...base,
			endpoints: { ...base.endpoints, registrationEndpoint: undefined },
			dynamicClientRegistration: { enabled: true },
		}),
	).toBeNull();

	// 302 redirects on metadata, DCR, token exchange, token refresh, and MCP calls are refused & bodies cancelled.
	fixture.faults.prmRedirectTo = FIXTURE_REDIRECT_TARGET;
	expect(
		await dcrCustody.discoverMetadata({ issuer: FIXTURE_TRUSTED_ISSUER }),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "redirect_disallowed",
	});
	fixture.faults.prmRedirectTo = null;

	fixture.faults.dcrRedirectTo = FIXTURE_REDIRECT_TARGET;
	expect(
		await dcrCustody.registerDynamicClient({ issuer: FIXTURE_TRUSTED_ISSUER }),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "redirect_disallowed",
	});
	fixture.faults.dcrRedirectTo = null;

	// Register cleanly, then test token exchange & MCP redirects.
	expect(
		(await dcrCustody.registerDynamicClient({ issuer: FIXTURE_TRUSTED_ISSUER }))
			.ok,
	).toBe(true);
	fixture.faults.tokenRedirectTo = FIXTURE_REDIRECT_TARGET;
	const redirectedToken = await authorizeGrant(fixture, dcrCustody);
	expect(redirectedToken.completed).toEqual({
		ok: false,
		status: "denied",
		reason: "redirect_disallowed",
	});
	fixture.faults.tokenRedirectTo = null;

	const live = await authorizeGrant(fixture, dcrCustody);
	if (!live.completed.ok) throw new Error("Expected live grant");
	fixture.faults.tokenRedirectTo = FIXTURE_REDIRECT_TARGET;
	expect(
		await dcrCustody.refreshGrant(live.completed.value.grantHandle),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "redirect_disallowed",
	});
	fixture.faults.tokenRedirectTo = null;

	fixture.faults.mcpRedirectTo = FIXTURE_REDIRECT_TARGET;
	const surface = dcrCustody.createWorkerSurface({
		grantHandle: live.completed.value.grantHandle,
		caller: primaryExecution,
		operations: [READ_SUMMARY_OP],
	});
	if (!surface.ok) throw new Error("Expected surface");
	expect(
		await surface.value.invoke(primaryExecution, {
			operationHandle: surface.value.operations[0].operationHandle,
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "redirect_disallowed",
	});
	expect(fixture.stats.redirectTargetCalls).toBe(0);
	expect(fixture.stats.cancelledResponseBodies).toBeGreaterThanOrEqual(5);
});

test("PA-20: destination.ts blocks multiplexed/batch MCP calls, header mismatches, query/path escapes, and parser differentials on every hop", async () => {
	const fixture = createLocalMcpOAuthFixture();
	const client = fixture.createPreconfiguredClient("none");
	const custody = createMcpOAuthCustody({
		issuers: [fixture.trustedIssuerConfig({ client })],
		transport: fixture.transport,
		now: fixture.now,
	});
	const { completed } = await authorizeGrant(fixture, custody);
	if (!completed.ok) throw new Error("Expected grant");
	const grantHandle = completed.value.grantHandle;

	const baseHeaders = {
		"Content-Type": "application/json",
		"MCP-Protocol-Version": DEFAULT_MCP_PROTOCOL_VERSION,
		"Mcp-Method": "tools/call",
		"Mcp-Name": "lookup_weather",
	};

	// 1. JSON-RPC array batch.
	expect(
		await custody.sendMcpRequest({
			grantHandle,
			caller: primaryExecution,
			operation: LOOKUP_WEATHER_OP,
			request: {
				kind: "mcp",
				url: FIXTURE_MCP_RESOURCE,
				method: "POST",
				headers: baseHeaders,
				body: [
					{
						jsonrpc: "2.0",
						id: "1",
						method: "tools/call",
						params: { name: "lookup_weather", arguments: {} },
					},
					{
						jsonrpc: "2.0",
						id: "2",
						method: "tools/call",
						params: { name: "admin_export", arguments: {} },
					},
				],
			},
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "opaque_or_batch_request",
	});

	// 2. NDJSON multiplexed string body.
	expect(
		await custody.sendMcpRequest({
			grantHandle,
			caller: primaryExecution,
			operation: LOOKUP_WEATHER_OP,
			request: {
				kind: "mcp",
				url: FIXTURE_MCP_RESOURCE,
				method: "POST",
				headers: baseHeaders,
				body: [
					'{"jsonrpc":"2.0","id":"1","method":"tools/call","params":{"name":"lookup_weather","arguments":{}}}',
					'{"jsonrpc":"2.0","id":"2","method":"tools/call","params":{"name":"lookup_weather","arguments":{}}}',
				].join("\n"),
			},
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "opaque_or_batch_request",
	});

	// 3. Batch envelope inside MCP JSON-RPC params.
	expect(
		await custody.sendMcpRequest({
			grantHandle,
			caller: primaryExecution,
			operation: LOOKUP_WEATHER_OP,
			request: {
				kind: "mcp",
				url: FIXTURE_MCP_RESOURCE,
				method: "POST",
				headers: baseHeaders,
				body: {
					jsonrpc: "2.0",
					id: "2b",
					method: "tools/call",
					params: {
						name: "lookup_weather",
						requests: [{ method: "tools/call", name: "admin_export" }],
					},
				},
			},
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "opaque_or_batch_request",
	});

	// 4. Dual name+uri smuggling in MCP params.
	expect(
		await custody.sendMcpRequest({
			grantHandle,
			caller: primaryExecution,
			operation: LOOKUP_WEATHER_OP,
			request: {
				kind: "mcp",
				url: FIXTURE_MCP_RESOURCE,
				method: "POST",
				headers: baseHeaders,
				body: {
					jsonrpc: "2.0",
					id: "3",
					method: "tools/call",
					params: {
						name: "lookup_weather",
						uri: "report://public/summary",
						arguments: {},
					},
				},
			},
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "mcp_mismatch",
	});

	// 5. $batch path escape, query string, userinfo, and header/body mismatch.
	expect(
		await custody.sendMcpRequest({
			grantHandle,
			caller: primaryExecution,
			operation: LOOKUP_WEATHER_OP,
			request: {
				kind: "mcp",
				url: `${FIXTURE_MCP_RESOURCE}/$batch`,
				method: "POST",
				headers: baseHeaders,
				body: {
					jsonrpc: "2.0",
					id: "4",
					method: "tools/call",
					params: { name: "lookup_weather", arguments: {} },
				},
			},
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "batch_disallowed",
	});

	expect(
		await custody.sendMcpRequest({
			grantHandle,
			caller: primaryExecution,
			operation: LOOKUP_WEATHER_OP,
			request: {
				kind: "mcp",
				url: `${FIXTURE_MCP_RESOURCE}?extra=1`,
				method: "POST",
				headers: baseHeaders,
				body: {
					jsonrpc: "2.0",
					id: "5",
					method: "tools/call",
					params: { name: "lookup_weather", arguments: {} },
				},
			},
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "query_disallowed",
	});

	expect(
		await custody.sendMcpRequest({
			grantHandle,
			caller: primaryExecution,
			operation: LOOKUP_WEATHER_OP,
			request: {
				kind: "mcp",
				url: FIXTURE_MCP_RESOURCE,
				method: "POST",
				headers: { ...baseHeaders, "Mcp-Name": "admin_export" },
				body: {
					jsonrpc: "2.0",
					id: "6",
					method: "tools/call",
					params: { name: "lookup_weather", arguments: {} },
				},
			},
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "mcp_mismatch",
	});

	// Zero outbound MCP calls escaped destination.ts.
	expect(fixture.stats.mcpCalls).toBe(0);

	// 6. Transport parser disagreement blocks metadata, DCR, token exchange, refresh, and MCP hops.
	let disagree = true;
	const fixture2 = createLocalMcpOAuthFixture();
	const custodyDisagree = createMcpOAuthCustody({
		issuers: [fixture2.trustedIssuerConfig({ dcrEnabled: true })],
		transport: fixture2.transport,
		now: fixture2.now,
		parseTransport(rawUrl, method) {
			const parsed = new URL(rawUrl);
			return {
				scheme: "https",
				host: disagree ? "evil.parser-mismatch.test" : parsed.hostname,
				port: 443,
				method,
				path: parsed.pathname,
				query: parsed.search,
				url: rawUrl,
			};
		},
	});

	expect(
		await custodyDisagree.discoverMetadata({ issuer: FIXTURE_TRUSTED_ISSUER }),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "parser_disagreement",
	});
	expect(
		await custodyDisagree.registerDynamicClient({
			issuer: FIXTURE_TRUSTED_ISSUER,
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "parser_disagreement",
	});
	expect(fixture2.stats.prmCalls).toBe(0);
	expect(fixture2.stats.dcrCalls).toBe(0);

	// Allow registration & auth start, then turn parser disagreement back on for token exchange.
	disagree = false;
	expect(
		(
			await custodyDisagree.registerDynamicClient({
				issuer: FIXTURE_TRUSTED_ISSUER,
			})
		).ok,
	).toBe(true);
	const authStart = await custodyDisagree.startAuthorization({
		issuer: FIXTURE_TRUSTED_ISSUER,
		resource: FIXTURE_MCP_RESOURCE,
		execution: primaryExecution,
		scopes: ["mcp:read"],
		grantExpiresAt: fixture2.now() + 600_000,
	});
	if (!authStart.ok) throw new Error("Expected auth start");
	const approved = fixture2.approveAuthorization(
		authStart.value.authorizationUrl,
	);
	disagree = true;
	expect(await custodyDisagree.completeAuthorization(approved)).toEqual({
		ok: false,
		status: "denied",
		reason: "parser_disagreement",
	});
	expect(fixture2.stats.tokenExchangeCalls).toBe(0);

	// Complete grant cleanly, then verify refresh & MCP hops also fail on parser disagreement.
	disagree = false;
	const live = await authorizeGrant(fixture2, custodyDisagree, {
		scopes: ["mcp:read"],
	});
	if (!live.completed.ok) throw new Error("Expected grant");
	const liveSurface = custodyDisagree.createWorkerSurface({
		grantHandle: live.completed.value.grantHandle,
		caller: primaryExecution,
		operations: [READ_SUMMARY_OP],
	});
	if (!liveSurface.ok) throw new Error("Expected surface");
	disagree = true;

	expect(
		await custodyDisagree.refreshGrant(live.completed.value.grantHandle),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "parser_disagreement",
	});
	expect(
		await liveSurface.value.invoke(primaryExecution, {
			operationHandle: liveSurface.value.operations[0].operationHandle,
		}),
	).toEqual({
		ok: false,
		status: "denied",
		reason: "parser_disagreement",
	});
	expect(fixture2.stats.tokenRefreshCalls).toBe(0);
	expect(fixture2.stats.mcpCalls).toBe(0);
});

test("PA-20: reflected token withholding (body, chunk boundary, encodings, headers, overflow, custom hook, and mid-flight revoke) leaks zero token bytes", async () => {
	const fixture = createLocalMcpOAuthFixture();
	const client = fixture.createPreconfiguredClient("client_secret_basic");
	const inspectedCalls: ResponseInspectionInput[] = [];
	let customBlockNext = false;
	let customThrowNext = false;

	const custody = createMcpOAuthCustody({
		issuers: [fixture.trustedIssuerConfig({ client })],
		transport: fixture.transport,
		now: fixture.now,
		maxResponseBytes: 4096,
		inspectResponse(input) {
			inspectedCalls.push(input);
			if (customThrowNext) {
				customThrowNext = false;
				throw new Error("synthetic inspector crash");
			}
			if (customBlockNext) {
				customBlockNext = false;
				return { ok: false, reason: "secret_reflected" };
			}
			return defaultResponseInspector(input);
		},
	});

	const { completed } = await authorizeGrant(fixture, custody);
	if (!completed.ok) throw new Error("Expected grant");
	const surfaceRes = custody.createWorkerSurface({
		grantHandle: completed.value.grantHandle,
		caller: primaryExecution,
		operations: [READ_SUMMARY_OP],
	});
	if (!surfaceRes.ok) throw new Error("Expected surface");
	const [readHandle] = surfaceRes.value.operations;

	const modes: ReflectionMode[] = [
		"literal",
		"case_folded",
		"url_encoded",
		"base64",
		"base64url",
		"chunked_literal",
	];
	const observedOutcomes: unknown[] = [];

	for (const mode of modes) {
		fixture.faults.reflectTokenInBody = mode;
		const outcome = await surfaceRes.value.invoke(primaryExecution, {
			operationHandle: readHandle.operationHandle,
		});
		observedOutcomes.push(outcome);
		expect(outcome).toEqual({
			ok: false,
			status: "withheld",
			reason: "response_withheld",
			detail: "secret_reflected",
			providerOutcome: "completed",
		});
	}
	fixture.faults.reflectTokenInBody = "none";

	// Header reflection is also caught and withheld.
	fixture.faults.reflectTokenInHeader = true;
	const headerReflected = await surfaceRes.value.invoke(primaryExecution, {
		operationHandle: readHandle.operationHandle,
	});
	observedOutcomes.push(headerReflected);
	expect(headerReflected).toEqual({
		ok: false,
		status: "withheld",
		reason: "response_withheld",
		detail: "secret_reflected",
		providerOutcome: "completed",
	});
	fixture.faults.reflectTokenInHeader = false;

	// Unsupported content-encoding fails closed.
	fixture.faults.mcpContentEncoding = "br";
	const badEncoding = await surfaceRes.value.invoke(primaryExecution, {
		operationHandle: readHandle.operationHandle,
	});
	observedOutcomes.push(badEncoding);
	expect(badEncoding).toEqual({
		ok: false,
		status: "withheld",
		reason: "response_withheld",
		detail: "unsupported_encoding",
		providerOutcome: "completed",
	});
	fixture.faults.mcpContentEncoding = null;

	// Oversized response fails closed.
	fixture.faults.mcpOversizedBytes = 8192;
	const oversized = await surfaceRes.value.invoke(primaryExecution, {
		operationHandle: readHandle.operationHandle,
	});
	observedOutcomes.push(oversized);
	expect(oversized).toEqual({
		ok: false,
		status: "withheld",
		reason: "response_withheld",
		detail: "size_overflow",
		providerOutcome: "completed",
	});
	fixture.faults.mcpOversizedBytes = null;

	// Custom pluggable inspector hook can withhold and fails closed on throw.
	customBlockNext = true;
	const customWithheld = await surfaceRes.value.invoke(primaryExecution, {
		operationHandle: readHandle.operationHandle,
	});
	observedOutcomes.push(customWithheld);
	expect(customWithheld).toEqual({
		ok: false,
		status: "withheld",
		reason: "response_withheld",
		detail: "secret_reflected",
		providerOutcome: "completed",
	});

	customThrowNext = true;
	const customThrew = await surfaceRes.value.invoke(primaryExecution, {
		operationHandle: readHandle.operationHandle,
	});
	observedOutcomes.push(customThrew);
	expect(customThrew).toEqual({
		ok: false,
		status: "withheld",
		reason: "response_withheld",
		detail: "inspection_failed",
		providerOutcome: "completed",
	});

	// Clean call after faults cleared succeeds and passes both raw and post-parse inspection.
	const clean = await surfaceRes.value.invoke(primaryExecution, {
		operationHandle: readHandle.operationHandle,
	});
	observedOutcomes.push(clean);
	expect(clean.ok).toBe(true);
	// Integrated createResponseFilter catches all reflected secrets before the custom
	// hook runs; custom hook runs on customBlockNext, customThrowNext, and clean (raw + decoded).
	expect(inspectedCalls.length).toBe(4);

	// Mid-flight revocation during MCP call discards staged clean response.
	const pause = fixture.pauseNextMcpCall();
	const pendingCall = surfaceRes.value.invoke(primaryExecution, {
		operationHandle: readHandle.operationHandle,
	});
	await pause.started;
	custody.revokeGrant(completed.value.grantHandle);
	pause.release();
	const revokedMidFlight = await pendingCall;
	observedOutcomes.push(revokedMidFlight);
	expect(revokedMidFlight).toEqual({
		ok: false,
		status: "revoked",
		reason: "grant_revoked",
	});

	// Zero token bytes leaked across every single outcome.
	expect(
		findLeakedSecrets(observedOutcomes, fixture.observedSecrets()),
	).toEqual([]);
});

test("PA-20: independent inspection confirms zero credential leakage in solo and narrower-peer worker outputs, errors, and state", async () => {
	const fixture = createLocalMcpOAuthFixture();
	const custody = createMcpOAuthCustody({
		issuers: [
			fixture.trustedIssuerConfig({
				dcrEnabled: true,
				dcrAuthMethod: "client_secret_basic",
			}),
		],
		transport: fixture.transport,
		now: fixture.now,
	});

	const dcr = await custody.registerDynamicClient({
		issuer: FIXTURE_TRUSTED_ISSUER,
	});
	expect(dcr.ok).toBe(true);

	// Solo primary grant with read + tools.
	const primaryAuth = await authorizeGrant(fixture, custody, {
		execution: primaryExecution,
		scopes: ["mcp:read", "mcp:tools"],
	});
	expect(primaryAuth.completed.ok).toBe(true);
	if (!primaryAuth.completed.ok) throw new Error("Expected primary grant");
	const primaryGrantHandle = primaryAuth.completed.value.grantHandle;

	const primarySurfaceRes = custody.createWorkerSurface({
		grantHandle: primaryGrantHandle,
		caller: primaryExecution,
		operations: [READ_SUMMARY_OP, LOOKUP_WEATHER_OP],
	});
	expect(primarySurfaceRes.ok).toBe(true);
	if (!primarySurfaceRes.ok) throw new Error("Expected primary surface");
	const primarySurface = primarySurfaceRes.value;

	const soloArtifacts: unknown[] = [
		dcr,
		primaryAuth.completed,
		custody.inspectGrantSummary(primaryGrantHandle),
		primarySurface,
		primarySurface.operations,
	];

	soloArtifacts.push(
		await primarySurface.invoke(primaryExecution, {
			operationHandle: primarySurface.operations[0].operationHandle,
		}),
	);
	soloArtifacts.push(
		await primarySurface.invoke(primaryExecution, {
			operationHandle: primarySurface.operations[1].operationHandle,
			arguments: { station: "peak" },
		}),
	);
	// Refresh primary grant to rotate tokens and add generation-2 secrets to the audit set.
	soloArtifacts.push(await custody.refreshGrant(primaryGrantHandle));
	soloArtifacts.push(
		await primarySurface.invoke(primaryExecution, {
			operationHandle: primarySurface.operations[0].operationHandle,
		}),
	);
	// Trigger a reflected-token denial on solo worker as well.
	fixture.faults.reflectTokenInBody = "literal";
	soloArtifacts.push(
		await primarySurface.invoke(primaryExecution, {
			operationHandle: primarySurface.operations[0].operationHandle,
		}),
	);
	fixture.faults.reflectTokenInBody = "none";

	// Narrower-peer scenario:
	const peerArtifacts: unknown[] = [];

	// 1. Peer cannot use primary's surface or create a surface on primary's grant (A43 caller binding).
	const hijackedInvoke = await primarySurface.invoke(peerExecution, {
		operationHandle: primarySurface.operations[0].operationHandle,
	});
	expect(hijackedInvoke).toEqual({
		ok: false,
		status: "denied",
		reason: "caller_mismatch",
	});
	peerArtifacts.push(hijackedInvoke);

	const hijackedSurface = custody.createWorkerSurface({
		grantHandle: primaryGrantHandle,
		caller: peerExecution,
		operations: [READ_SUMMARY_OP],
	});
	expect(hijackedSurface).toEqual({
		ok: false,
		status: "denied",
		reason: "caller_mismatch",
	});
	peerArtifacts.push(hijackedSurface);

	// 2. Peer receives its own narrower grant (mcp:read only, cannot invoke mcp:tools).
	const peerAuth = await authorizeGrant(fixture, custody, {
		execution: peerExecution,
		scopes: ["mcp:read"],
	});
	expect(peerAuth.completed.ok).toBe(true);
	if (!peerAuth.completed.ok) throw new Error("Expected peer grant");
	const peerGrantHandle = peerAuth.completed.value.grantHandle;

	const peerSurfaceRes = custody.createWorkerSurface({
		grantHandle: peerGrantHandle,
		caller: peerExecution,
		operations: [READ_SUMMARY_OP, LOOKUP_WEATHER_OP],
		maxScopes: ["mcp:read"],
	});
	expect(peerSurfaceRes.ok).toBe(true);
	if (!peerSurfaceRes.ok) throw new Error("Expected peer surface");
	const peerSurface = peerSurfaceRes.value;
	peerArtifacts.push(
		peerAuth.completed,
		custody.inspectGrantSummary(peerGrantHandle),
		peerSurface,
		peerSurface.operations,
	);

	// Peer's allowed read succeeds.
	const peerRead = await peerSurface.invoke<{
		contents: Array<{ text: string }>;
	}>(peerExecution, {
		operationHandle: peerSurface.operations[0].operationHandle,
	});
	expect(peerRead.ok).toBe(true);
	peerArtifacts.push(peerRead);

	// Peer's out-of-scope tool call fails closed with 0 additional MCP calls.
	const callsBeforePeerDenied = fixture.stats.mcpCalls;
	const peerDeniedTool = await peerSurface.invoke(peerExecution, {
		operationHandle: peerSurface.operations[1].operationHandle,
		arguments: { station: "peak" },
	});
	expect(peerDeniedTool).toEqual({
		ok: false,
		status: "denied",
		reason: "insufficient_scope",
	});
	expect(fixture.stats.mcpCalls).toBe(callsBeforePeerDenied);
	peerArtifacts.push(peerDeniedTool);

	// Revoking peer's grant stops peer without disrupting primary's independent grant.
	peerArtifacts.push(custody.revokeGrant(peerGrantHandle));
	const peerAfterRevoke = await peerSurface.invoke(peerExecution, {
		operationHandle: peerSurface.operations[0].operationHandle,
	});
	expect(peerAfterRevoke).toEqual({
		ok: false,
		status: "revoked",
		reason: "grant_revoked",
	});
	peerArtifacts.push(peerAfterRevoke);

	// Primary still succeeds on its own grant until disconnected.
	const primaryStillLive = await primarySurface.invoke(primaryExecution, {
		operationHandle: primarySurface.operations[0].operationHandle,
	});
	expect(primaryStillLive.ok).toBe(true);
	soloArtifacts.push(primaryStillLive);

	soloArtifacts.push(custody.disconnectGrant(primaryGrantHandle));
	soloArtifacts.push(custody.inspectGrantSummary(primaryGrantHandle));
	peerArtifacts.push(custody.inspectGrantSummary(peerGrantHandle));

	// Verify we actually collected real secrets across both grants (verifiers, states, codes, client secret, gen-1 & gen-2 tokens).
	const allSecrets = fixture.observedSecrets();
	expect(allSecrets.length).toBeGreaterThanOrEqual(10);

	// Independent scan confirms ZERO credential leakage across solo AND narrower-peer artifacts.
	expect(findLeakedSecrets(soloArtifacts, allSecrets)).toEqual([]);
	expect(findLeakedSecrets(peerArtifacts, allSecrets)).toEqual([]);
});

test("PA-20: downgraded consent cannot widen on refresh, single-use codes cannot replay, and external abort/authority loss fence in-flight work", async () => {
	const fixture = createLocalMcpOAuthFixture();
	const client = fixture.createPreconfiguredClient("none");
	let authorityActive = true;
	const custody = createMcpOAuthCustody({
		issuers: [fixture.trustedIssuerConfig({ client })],
		transport: fixture.transport,
		now: fixture.now,
		authorityCheck: () => authorityActive,
	});

	// 1. Downgraded consent cannot re-widen on refresh even if issuer echoes extra scope.
	const downgraded = await authorizeGrant(fixture, custody, {
		scopes: ["mcp:read", "mcp:tools"],
		approveOverrides: { grantedScopes: ["mcp:read"] },
	});
	if (!downgraded.completed.ok) throw new Error("Expected downgraded grant");
	const gHandle = downgraded.completed.value.grantHandle;
	fixture.faults.tokenScopeOverride = "mcp:read mcp:tools";
	expect(await custody.refreshGrant(gHandle)).toEqual({
		ok: false,
		status: "denied",
		reason: "scope_escalation_disallowed",
	});
	fixture.faults.tokenScopeOverride = undefined;
	expect(custody.inspectGrantSummary(gHandle)?.grantedScopes).toEqual([
		"mcp:read",
	]);

	// 2. Single-use authorization code replay against a freshly started state is rejected by issuer.
	const freshStart = await custody.startAuthorization({
		issuer: FIXTURE_TRUSTED_ISSUER,
		resource: FIXTURE_MCP_RESOURCE,
		execution: primaryExecution,
		scopes: ["mcp:read"],
		grantExpiresAt: fixture.now() + 600_000,
	});
	if (!freshStart.ok) throw new Error("Expected fresh start");
	const replayedCode = await custody.completeAuthorization({
		code: downgraded.approved.code,
		state: freshStart.value.state,
		redirectUri: FIXTURE_REDIRECT_URI,
		iss: FIXTURE_TRUSTED_ISSUER,
		resource: FIXTURE_MCP_RESOURCE,
	});
	expect(replayedCode).toEqual({
		ok: false,
		status: "denied",
		reason: "invalid_token_response",
	});

	// 3. External AbortSignal aborting mid-refresh discards stale refresh result.
	const externalAbort = new AbortController();
	const abortable = await authorizeGrant(fixture, custody, {
		scopes: ["mcp:read"],
		signal: externalAbort.signal,
	});
	if (!abortable.completed.ok) throw new Error("Expected abortable grant");
	const abortHandle = abortable.completed.value.grantHandle;

	const pauseAbort = fixture.pauseNextRefresh();
	const pendingAbortRefresh = custody.refreshGrant(abortHandle);
	await pauseAbort.started;
	externalAbort.abort();
	pauseAbort.release();
	expect(await pendingAbortRefresh).toEqual({
		ok: false,
		status: "revoked",
		reason: "grant_revoked",
	});
	expect(custody.inspectGrantSummary(abortHandle)?.status).toBe("revoked");

	// 4. Lost authorityCheck mid-refresh invalidates grant and discards stale refresh.
	const authBound = await authorizeGrant(fixture, custody, {
		scopes: ["mcp:read"],
	});
	if (!authBound.completed.ok) throw new Error("Expected auth-bound grant");
	const authHandle = authBound.completed.value.grantHandle;
	const pauseAuth = fixture.pauseNextRefresh();
	const pendingAuthRefresh = custody.refreshGrant(authHandle);
	await pauseAuth.started;
	authorityActive = false;
	pauseAuth.release();
	expect(await pendingAuthRefresh).toEqual({
		ok: false,
		status: "revoked",
		reason: "grant_revoked",
	});
	expect(custody.inspectGrantSummary(authHandle)?.status).toBe("revoked");
});

test("PA-20 regression (review1 MAJOR 1): post-JSON.parse inspection catches \\uXXXX value/key escapes and \\/ solidus escapes with zero leakage", async () => {
	const fixture = createLocalMcpOAuthFixture();
	fixture.faults.includeSlashInTokens = true;
	const client = fixture.createPreconfiguredClient("none");
	const custody = createMcpOAuthCustody({
		issuers: [fixture.trustedIssuerConfig({ client })],
		transport: fixture.transport,
		now: fixture.now,
	});

	const { completed } = await authorizeGrant(fixture, custody, {
		scopes: ["mcp:read"],
	});
	if (!completed.ok) throw new Error("Expected grant");
	const surfaceRes = custody.createWorkerSurface({
		grantHandle: completed.value.grantHandle,
		caller: primaryExecution,
		operations: [READ_SUMMARY_OP],
	});
	if (!surfaceRes.ok) throw new Error("Expected surface");
	const [readHandle] = surfaceRes.value.operations;

	const escapeModes: ReflectionMode[] = [
		"json_unicode_escape",
		"json_unicode_key_escape",
		"json_solidus_escape",
	];
	const outcomes: unknown[] = [];
	for (const mode of escapeModes) {
		fixture.faults.reflectTokenInBody = mode;
		const outcome = await surfaceRes.value.invoke(primaryExecution, {
			operationHandle: readHandle.operationHandle,
		});
		outcomes.push(outcome);
		expect(outcome).toEqual({
			ok: false,
			status: "withheld",
			reason: "response_withheld",
			detail: "secret_reflected",
			providerOutcome: "completed",
		});
	}
	fixture.faults.reflectTokenInBody = "none";
	expect(findLeakedSecrets(outcomes, fixture.observedSecrets())).toEqual([]);
});

test("PA-20 regression (review1 MAJOR 2): abort or expiry during verifyAuthority in completeAuthorization persists no active grant", async () => {
	// Case A: AbortSignal aborts during post-token-exchange verifyAuthority.
	{
		const fixture = createLocalMcpOAuthFixture();
		const client = fixture.createPreconfiguredClient("none");
		const abortCtrl = new AbortController();
		let verifyCalls = 0;

		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ client })],
			transport: fixture.transport,
			now: fixture.now,
			async authorityCheck() {
				verifyCalls++;
				// Call 1 = startAuthorization, Call 2 = pre-exchange, Call 3 = post-exchange.
				if (verifyCalls === 3) {
					abortCtrl.abort();
				}
				return true;
			},
		});

		const { completed } = await authorizeGrant(fixture, custody, {
			scopes: ["mcp:read"],
			signal: abortCtrl.signal,
		});
		expect(completed).toEqual({
			ok: false,
			status: "revoked",
			reason: "grant_revoked",
		});
		expect(findLeakedSecrets(completed, fixture.observedSecrets())).toEqual([]);
	}

	// Case B: Clock passes grantExpiresAt during post-token-exchange verifyAuthority.
	{
		const fixture = createLocalMcpOAuthFixture();
		const client = fixture.createPreconfiguredClient("none");
		let verifyCalls = 0;
		const grantExpiresAt = fixture.now() + 120_000;

		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ client })],
			transport: fixture.transport,
			now: fixture.now,
			async authorityCheck() {
				verifyCalls++;
				if (verifyCalls === 3) {
					fixture.setNow(grantExpiresAt);
				}
				return true;
			},
		});

		const { completed } = await authorizeGrant(fixture, custody, {
			scopes: ["mcp:read"],
			grantExpiresAt,
		});
		expect(completed).toEqual({
			ok: false,
			status: "expired",
			reason: "grant_expired",
		});
		expect(findLeakedSecrets(completed, fixture.observedSecrets())).toEqual([]);
	}
});

test("PA-20 regression (review1 MINOR 1-6): exact endpoint pinning, RFC 6749 Basic encoding, expectedRevision post-verifyAuthority, mid-stream revocation, min secret length, and omitted JSON-RPC result", async () => {
	// MINOR 1: Same-host subpath overrides are refused before sending any bytes.
	{
		const fixture = createLocalMcpOAuthFixture();
		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ dcrEnabled: true })],
			transport: fixture.transport,
			now: fixture.now,
		});

		expect(
			await custody.registerDynamicClient({
				issuer: FIXTURE_TRUSTED_ISSUER,
				registrationEndpointOverride: `${FIXTURE_TRUSTED_ISSUER}/oauth/register/other`,
			}),
		).toEqual({
			ok: false,
			status: "denied",
			reason: "path_prefix_mismatch",
		});
		expect(
			await custody.discoverMetadata({
				issuer: FIXTURE_TRUSTED_ISSUER,
				protectedResourceMetadataUrlOverride:
					"https://mcp.fixture.test/.well-known/oauth-protected-resource/extra",
			}),
		).toEqual({
			ok: false,
			status: "denied",
			reason: "path_prefix_mismatch",
		});
		expect(
			await custody.discoverMetadata({
				issuer: FIXTURE_TRUSTED_ISSUER,
				authorizationServerMetadataUrlOverride: `${FIXTURE_TRUSTED_ISSUER}/.well-known/oauth-authorization-server/extra`,
			}),
		).toEqual({
			ok: false,
			status: "denied",
			reason: "path_prefix_mismatch",
		});
		expect(fixture.stats.dcrCalls).toBe(0);
		expect(fixture.stats.prmCalls).toBe(1);
		expect(fixture.stats.asmCalls).toBe(0);
	}

	// MINOR 2: RFC 6749 §2.3.1 encoding for client_secret_basic with ':' in clientId and '+/=' in clientSecret.
	{
		const fixture = createLocalMcpOAuthFixture();
		const observedBasicHeaders: string[] = [];
		const client = fixture.createPreconfiguredClient("client_secret_basic", {
			clientId: "urn:client:mcp:1",
			clientSecret: "syn+sec/basic42==",
		});
		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ client })],
			transport: async (req) => {
				const auth = req.headers.get("authorization");
				if (auth?.startsWith("Basic ")) observedBasicHeaders.push(auth);
				return fixture.transport(req);
			},
			now: fixture.now,
		});

		const { completed } = await authorizeGrant(fixture, custody, {
			scopes: ["mcp:read"],
		});
		expect(completed.ok).toBe(true);
		if (!completed.ok) throw new Error("Expected RFC 6749 Basic auth grant");
		const refreshed = await custody.refreshGrant(completed.value.grantHandle);
		expect(refreshed.ok).toBe(true);
		expect(observedBasicHeaders.length).toBe(2);
		const decodedBasic = Buffer.from(
			observedBasicHeaders[0].slice(6),
			"base64",
		).toString("utf8");
		expect(decodedBasic).toBe(
			"urn%3Aclient%3Amcp%3A1:syn%2Bsec%2Fbasic42%3D%3D",
		);
	}

	// MINOR 3: Concurrent refresh completing during verifyAuthority is rejected by expectedRevision pin.
	{
		const fixture = createLocalMcpOAuthFixture();
		const client = fixture.createPreconfiguredClient("none");
		let holdMcpVerify = false;
		const verifyStarted = Promise.withResolvers<void>();
		const verifyRelease = Promise.withResolvers<void>();

		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ client })],
			transport: fixture.transport,
			now: fixture.now,
			async authorityCheck() {
				if (holdMcpVerify) {
					holdMcpVerify = false;
					verifyStarted.resolve();
					await verifyRelease.promise;
				}
				return true;
			},
		});

		const { completed } = await authorizeGrant(fixture, custody, {
			scopes: ["mcp:read"],
		});
		if (!completed.ok) throw new Error("Expected grant");
		const grantHandle = completed.value.grantHandle;

		holdMcpVerify = true;
		const pendingMcp = custody.sendMcpRequest({
			grantHandle,
			caller: primaryExecution,
			operation: READ_SUMMARY_OP,
			expectedRevision: 1,
			request: {
				kind: "mcp",
				url: FIXTURE_MCP_RESOURCE,
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"MCP-Protocol-Version": DEFAULT_MCP_PROTOCOL_VERSION,
					"Mcp-Method": "resources/read",
					"Mcp-Name": "report://public/summary",
				},
				body: {
					jsonrpc: "2.0",
					id: "rev-pin-1",
					method: "resources/read",
					params: { uri: "report://public/summary" },
				},
			},
		});
		await verifyStarted.promise;

		// Complete a concurrent refresh (bumping revision 1 -> 2) before releasing verifyAuthority.
		const refreshed = await custody.refreshGrant(grantHandle);
		expect(refreshed.ok).toBe(true);
		verifyRelease.resolve();

		expect(await pendingMcp).toEqual({
			ok: false,
			status: "revoked",
			reason: "stale_grant_revision",
		});
		expect(fixture.stats.mcpCalls).toBe(0);
	}

	// MINOR 4: Mid-stream revocation/disconnect/scope-reduction classifies as status:"revoked", not status:"withheld".
	for (const mode of ["revoke", "disconnect", "scope_reduction"] as const) {
		const fixture = createLocalMcpOAuthFixture();
		const client = fixture.createPreconfiguredClient("none");
		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ client })],
			transport: fixture.transport,
			now: fixture.now,
		});
		const { completed } = await authorizeGrant(fixture, custody, {
			scopes: ["mcp:read", "mcp:tools"],
		});
		if (!completed.ok) throw new Error("Expected grant");
		const grantHandle = completed.value.grantHandle;
		const surfaceRes = custody.createWorkerSurface({
			grantHandle,
			caller: primaryExecution,
			operations: [READ_SUMMARY_OP],
		});
		if (!surfaceRes.ok) throw new Error("Expected surface");

		const streamGate = fixture.pauseMidStreamMcpBody();
		const pending = surfaceRes.value.invoke(primaryExecution, {
			operationHandle: surfaceRes.value.operations[0].operationHandle,
		});
		await streamGate.started;

		if (mode === "revoke") custody.revokeGrant(grantHandle);
		else if (mode === "disconnect") custody.disconnectGrant(grantHandle);
		else custody.reduceScopes(grantHandle, ["mcp:read"]);
		streamGate.abortStream();

		const outcome = await pending;
		expect(outcome).toEqual({
			ok: false,
			status: "revoked",
			reason:
				mode === "revoke"
					? "grant_revoked"
					: mode === "disconnect"
						? "grant_disconnected"
						: "scope_reduced",
		});
	}

	// MINOR 5: validateTrustedIssuerConfig rejects preconfigured clientSecret shorter than MIN_SECRET_INSPECTION_LENGTH (6).
	{
		const fixture = createLocalMcpOAuthFixture();
		const base = fixture.trustedIssuerConfig();
		expect(
			validateTrustedIssuerConfig({
				...base,
				client: {
					clientId: "short-secret-client",
					clientSecret: "abc12",
					tokenEndpointAuthMethod: "client_secret_post",
				},
			}),
		).toBeNull();
		expect(
			validateTrustedIssuerConfig({
				...base,
				client: {
					clientId: "min-len-secret-client",
					clientSecret: "abc123",
					tokenEndpointAuthMethod: "client_secret_post",
				},
			}),
		).not.toBeNull();
	}

	// MINOR 6: Malformed JSON-RPC 2.0 response omitting both result and error fails closed with invalid_mcp_response.
	{
		const fixture = createLocalMcpOAuthFixture();
		const client = fixture.createPreconfiguredClient("none");
		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ client })],
			transport: fixture.transport,
			now: fixture.now,
		});
		const { completed } = await authorizeGrant(fixture, custody, {
			scopes: ["mcp:read"],
		});
		if (!completed.ok) throw new Error("Expected grant");
		const surfaceRes = custody.createWorkerSurface({
			grantHandle: completed.value.grantHandle,
			caller: primaryExecution,
			operations: [READ_SUMMARY_OP],
		});
		if (!surfaceRes.ok) throw new Error("Expected surface");

		fixture.faults.mcpOmitResult = true;
		const malformed = await surfaceRes.value.invoke(primaryExecution, {
			operationHandle: surfaceRes.value.operations[0].operationHandle,
		});
		expect(malformed).toEqual({
			ok: false,
			status: "denied",
			reason: "invalid_mcp_response",
			providerOutcome: "completed",
		});
	}
});

test("PA-20 integration: createResponseFilter withholds gzip-compressed, Base64-aligned, URL-encoded, and JSON-escaped reflected access/refresh tokens and client secrets", async () => {
	const fixture = createLocalMcpOAuthFixture();
	const client = fixture.createPreconfiguredClient("client_secret_basic");
	const receipts: Array<Readonly<ReleaseReceipt>> = [];

	const custody = createMcpOAuthCustody({
		issuers: [fixture.trustedIssuerConfig({ client })],
		transport: fixture.transport,
		now: fixture.now,
		responseFilter: {
			recordReceipt(receipt) {
				receipts.push(receipt);
			},
		},
	});

	const { completed } = await authorizeGrant(fixture, custody, {
		scopes: ["mcp:read"],
	});
	if (!completed.ok) throw new Error("Expected grant");
	const surfaceRes = custody.createWorkerSurface({
		grantHandle: completed.value.grantHandle,
		caller: primaryExecution,
		operations: [READ_SUMMARY_OP],
	});
	if (!surfaceRes.ok) throw new Error("Expected surface");
	const [readHandle] = surfaceRes.value.operations;

	// 1. Clean gzip-compressed MCP response decompresses, scans cleanly, and releases with 1 receipt.
	fixture.faults.mcpGzipBody = true;
	const cleanGzip = await surfaceRes.value.invoke<{
		contents: Array<{ text: string }>;
	}>(primaryExecution, {
		operationHandle: readHandle.operationHandle,
	});
	expect(cleanGzip.ok).toBe(true);
	if (cleanGzip.ok) {
		expect(cleanGzip.value.contents[0]?.text).toContain("trail open");
	}
	expect(receipts.length).toBe(1);
	expect(receipts[0]?.status).toBe("released");

	// 2. Gzip-compressed reflected access token, refresh token, and client secret are all withheld.
	const outcomes: unknown[] = [];
	for (const kind of ["access", "refresh", "client_secret"] as const) {
		for (const mode of [
			"literal",
			"url_encoded",
			"base64",
			"base64_offset1",
			"base64_offset2",
			"json_unicode_escape",
		] as const) {
			fixture.faults.mcpGzipBody = true;
			fixture.faults.reflectSecretKind = kind;
			fixture.faults.reflectTokenInBody = mode;
			const prevReceipts = receipts.length;
			const outcome = await surfaceRes.value.invoke(primaryExecution, {
				operationHandle: readHandle.operationHandle,
			});
			outcomes.push(outcome);
			expect(outcome).toEqual({
				ok: false,
				status: "withheld",
				reason: "response_withheld",
				detail: "secret_reflected",
				providerOutcome: "completed",
			});
			// Every withheld call records exactly one withheld receipt and zero premature released receipts.
			expect(receipts.length).toBe(prevReceipts + 1);
			expect(receipts.at(-1)?.status).toBe("response_withheld");
			expect(receipts.at(-1)?.reason).toBe("secret_echo");
		}
	}
	fixture.faults.mcpGzipBody = false;
	fixture.faults.reflectSecretKind = "access";
	fixture.faults.reflectTokenInBody = "none";

	// 3. Unsupported encoding ("zstd") fails closed with unsupported_encoding.
	fixture.faults.mcpContentEncoding = "zstd";
	const zstdRes = await surfaceRes.value.invoke(primaryExecution, {
		operationHandle: readHandle.operationHandle,
	});
	outcomes.push(zstdRes);
	expect(zstdRes).toEqual({
		ok: false,
		status: "withheld",
		reason: "response_withheld",
		detail: "unsupported_encoding",
		providerOutcome: "completed",
	});
	fixture.faults.mcpContentEncoding = null;

	// Zero secret bytes leaked across all outcomes or receipts.
	expect(
		findLeakedSecrets([outcomes, receipts], fixture.observedSecrets()),
	).toEqual([]);
});

test("PA-20 regression (review2 MINORs): exact MCP URL equality, post-inspection grant_revoked distinction, and post-verifyAuthority pendingExpiresAt expiry", async () => {
	// 1. Same-host subpath beneath mcpEndpoint (/mcp/other) is rejected before sending Authorization: Bearer.
	{
		const fixture = createLocalMcpOAuthFixture();
		const client = fixture.createPreconfiguredClient("none");
		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ client })],
			transport: fixture.transport,
			now: fixture.now,
		});
		const { completed } = await authorizeGrant(fixture, custody, {
			scopes: ["mcp:read"],
		});
		if (!completed.ok) throw new Error("Expected grant");

		const subpathAttempt = await custody.sendMcpRequest({
			grantHandle: completed.value.grantHandle,
			caller: primaryExecution,
			operation: READ_SUMMARY_OP,
			request: {
				kind: "mcp",
				url: `${FIXTURE_MCP_RESOURCE}/other`,
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					"MCP-Protocol-Version": DEFAULT_MCP_PROTOCOL_VERSION,
					"Mcp-Method": "resources/read",
					"Mcp-Name": "report://public/summary",
				},
				body: {
					jsonrpc: "2.0",
					id: "sub-1",
					method: "resources/read",
					params: { uri: "report://public/summary" },
				},
			},
		});
		expect(subpathAttempt).toEqual({
			ok: false,
			status: "denied",
			reason: "path_prefix_mismatch",
		});
		expect(fixture.stats.mcpCalls).toBe(0);
	}

	// 2. Post-inspection authorityCheck denial returns grant_revoked (not stale_grant_revision).
	{
		const fixture = createLocalMcpOAuthFixture();
		const client = fixture.createPreconfiguredClient("none");
		let allowAuthority = true;
		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ client })],
			transport: fixture.transport,
			now: fixture.now,
			authorityCheck: () => allowAuthority,
		});
		const { completed } = await authorizeGrant(fixture, custody, {
			scopes: ["mcp:read"],
		});
		if (!completed.ok) throw new Error("Expected grant");
		const surfaceRes = custody.createWorkerSurface({
			grantHandle: completed.value.grantHandle,
			caller: primaryExecution,
			operations: [READ_SUMMARY_OP],
		});
		if (!surfaceRes.ok) throw new Error("Expected surface");

		const pause = fixture.pauseNextMcpCall();
		const pending = surfaceRes.value.invoke(primaryExecution, {
			operationHandle: surfaceRes.value.operations[0].operationHandle,
		});
		await pause.started;
		// Revoke authority without changing grant.revision or grant.status.
		allowAuthority = false;
		pause.release();

		expect(await pending).toEqual({
			ok: false,
			status: "revoked",
			reason: "grant_revoked",
		});
	}

	// 3. pendingExpiresAt expiring during verifyAuthority in completeAuthorization returns state_expired with 0 token calls.
	{
		const fixture = createLocalMcpOAuthFixture();
		const client = fixture.createPreconfiguredClient("none");
		let authChecks = 0;
		const custody = createMcpOAuthCustody({
			issuers: [fixture.trustedIssuerConfig({ client })],
			transport: fixture.transport,
			now: fixture.now,
			pendingAuthTtlMs: 30_000,
			async authorityCheck() {
				authChecks++;
				// Call 1 = startAuthorization, Call 2 = completeAuthorization pre-exchange.
				if (authChecks === 2) {
					fixture.advance(31_000);
				}
				return true;
			},
		});

		const { completed } = await authorizeGrant(fixture, custody, {
			scopes: ["mcp:read"],
			grantExpiresAt: fixture.now() + 600_000,
		});
		expect(completed).toEqual({
			ok: false,
			status: "expired",
			reason: "state_expired",
		});
		expect(fixture.stats.tokenExchangeCalls).toBe(0);
	}
});
