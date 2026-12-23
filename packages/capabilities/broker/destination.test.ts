import { expect, test } from "bun:test";
import type { Authority, Execution } from "../../identity";
import {
	bindBrokerDestination,
	createDestinationTransport,
	type DenialReason,
	type DestinationBinding,
	type DestinationOutcome,
	type DestinationRequest,
	guardDestination,
	normalizeBinding,
	parseAuthorizationUrl,
	parseTransportDestination,
	type TransportParser,
} from "./destination";
import { createBroker, type Receipt } from "./index";

const BS = String.fromCharCode(0x5c);
const TAB = String.fromCharCode(0x09);
const LF = String.fromCharCode(0x0a);
const CRLF = `${String.fromCharCode(0x0d)}${LF}`;

const httpBinding: DestinationBinding = {
	kind: "http",
	scheme: "https",
	host: "api.example.test",
	port: 443,
	method: "GET",
	pathPrefix: "/v1/reports",
};

const httpPostBinding: DestinationBinding = {
	kind: "http",
	scheme: "https",
	host: "api.example.test",
	port: 443,
	method: "POST",
	pathPrefix: "/v1/reports",
};

const mcpBinding: DestinationBinding = {
	kind: "mcp",
	scheme: "https",
	host: "mcp.example.test",
	port: 443,
	method: "POST",
	pathPrefix: "/mcp",
	mcp: {
		rpcMethod: "tools/call",
		target: "lookup",
		protocolVersion: "2026-07-28",
	},
};

function assertDenialHasNoPayload(
	outcome: DestinationOutcome<unknown>,
	secrets: readonly string[],
) {
	expect(outcome.ok).toBe(false);
	expect("value" in outcome).toBe(false);
	expect("response" in outcome).toBe(false);
	expect("body" in outcome).toBe(false);
	expect("payload" in outcome).toBe(false);
	expect("data" in outcome).toBe(false);
	const keys = Object.keys(outcome).sort();
	for (const key of keys) {
		expect(["ok", "status", "reason", "receiptId"]).toContain(key);
	}
	const serialized = JSON.stringify(outcome);
	for (const secret of secrets) {
		expect(serialized).not.toContain(secret);
	}
}

function createFakeTransportFixture(
	binding: DestinationBinding,
	overrides: {
		expiresAt?: number;
		now?: () => number;
		signal?: AbortSignal;
		isActive?: () => boolean | Promise<boolean>;
		parseTransport?: TransportParser;
		respond?: (request: Request) => Promise<Response> | Response;
		readResponse?: (response: Response) => Promise<unknown>;
	} = {},
) {
	const token = `synthetic-token-${crypto.randomUUID()}`;
	const secretBody = `synthetic-payload-${crypto.randomUUID()}`;
	const calls: Array<{
		url: string;
		method: string;
		auth: string | null;
		redirect: RequestRedirect;
		credentials: RequestCredentials;
		cache: RequestCache;
		body: string | null;
	}> = [];
	const redirectTargetCalls: string[] = [];
	let injections = 0;
	let cancelledBodies = 0;
	let nowValue = 1_000;

	const guarded = createDestinationTransport({
		binding,
		grant: {
			expiresAt: overrides.expiresAt ?? 5_000,
			signal: overrides.signal,
			isActive: overrides.isActive,
		},
		parseTransport: overrides.parseTransport,
		now: overrides.now ?? (() => nowValue),
		injectCredentials(headers) {
			injections++;
			headers.set("Authorization", `Bearer ${token}`);
		},
		async transport(request) {
			const body =
				request.method === "GET" || request.method === "HEAD"
					? null
					: await request.clone().text();
			calls.push({
				url: request.url,
				method: request.method,
				auth: request.headers.get("authorization"),
				redirect: request.redirect,
				credentials: request.credentials,
				cache: request.cache,
				body,
			});
			if (overrides.respond) return overrides.respond(request);
			return Response.json({ ok: true, data: secretBody });
		},
		readResponse:
			overrides.readResponse ?? (async (response) => response.json()),
	});

	function cancelledStreamResponse(init: ResponseInit): Response {
		return new Response(
			new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(secretBody));
				},
				cancel() {
					cancelledBodies++;
				},
			}),
			init,
		);
	}

	return {
		guarded,
		token,
		secretBody,
		calls,
		redirectTargetCalls,
		cancelledStreamResponse,
		get injections() {
			return injections;
		},
		get cancelledBodies() {
			return cancelledBodies;
		},
		setNow(value: number) {
			nowValue = value;
		},
	};
}

test("PA-15/20: approved HTTP and MCP calls normalize through the same guard and inject credentials only after verification", async () => {
	const httpFx = createFakeTransportFixture(httpBinding);
	const httpOk = await httpFx.guarded.send({
		kind: "http",
		url: "https://api.example.test/v1/reports/2026/summary?cursor=part2",
		method: "GET",
		headers: { Accept: "application/json" },
	});
	expect(httpOk.ok).toBe(true);
	if (!httpOk.ok) throw Error("Expected approved HTTP call");
	expect(httpOk.status).toBe("completed");
	expect(httpOk.destination).toEqual({
		kind: "http",
		scheme: "https",
		host: "api.example.test",
		port: 443,
		method: "GET",
		path: "/v1/reports/2026/summary",
		query: "?cursor=part2",
		url: "https://api.example.test/v1/reports/2026/summary?cursor=part2",
		routeId: "http:GET:https://api.example.test:443/v1/reports/2026/summary",
	});
	expect(httpOk.value).toEqual({ ok: true, data: httpFx.secretBody });
	expect(httpFx.calls).toHaveLength(1);
	expect(httpFx.injections).toBe(1);
	expect(httpFx.calls[0]).toMatchObject({
		url: "https://api.example.test/v1/reports/2026/summary?cursor=part2",
		method: "GET",
		auth: `Bearer ${httpFx.token}`,
		redirect: "error",
		cache: "no-store",
	});

	const guardedSpec = guardDestination(httpBinding, {
		kind: "http",
		url: "https://api.example.test/v1/reports/2026/summary?cursor=part2",
		method: "GET",
	});
	expect(guardedSpec.ok).toBe(true);
	if (guardedSpec.ok) {
		expect(guardedSpec.request.redirect).toBe("error");
		expect(guardedSpec.request.credentials).toBe("omit");
		expect(guardedSpec.request.cache).toBe("no-store");
	}

	// Explicit default port canonicalizes identically across authorization and transport parsers.
	const defaultPortOk = await httpFx.guarded.send({
		kind: "http",
		url: "https://api.example.test:443/v1/reports",
		method: "GET",
	});
	expect(defaultPortOk.ok).toBe(true);
	expect(httpFx.calls).toHaveLength(2);
	expect(httpFx.calls[1].url).toBe("https://api.example.test/v1/reports");

	// Approved MCP call through the exact same guard.
	const mcpFx = createFakeTransportFixture(mcpBinding);
	const mcpOk = await mcpFx.guarded.send({
		kind: "mcp",
		url: "https://mcp.example.test/mcp",
		method: "POST",
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": "tools/call",
			"Mcp-Name": "lookup",
		},
		body: {
			jsonrpc: "2.0",
			id: "req-1",
			method: "tools/call",
			params: { name: "lookup", arguments: { station: "valley" } },
		},
	});
	expect(mcpOk.ok).toBe(true);
	if (!mcpOk.ok) throw Error("Expected approved MCP call");
	expect(mcpOk.destination).toEqual({
		kind: "mcp",
		scheme: "https",
		host: "mcp.example.test",
		port: 443,
		method: "POST",
		path: "/mcp",
		query: "",
		url: "https://mcp.example.test/mcp",
		routeId: "mcp:POST:https://mcp.example.test:443/mcp|tools/call|lookup",
		mcp: { rpcMethod: "tools/call", target: "lookup" },
	});
	expect(mcpFx.calls).toHaveLength(1);
	expect(mcpFx.injections).toBe(1);
	expect(mcpFx.calls[0].auth).toBe(`Bearer ${mcpFx.token}`);
	expect(mcpFx.calls[0].redirect).toBe("error");
});

test("PA-15/20: parser disagreement triggers zero transport calls, zero injections, and payload-free denial", async () => {
	const disagreements: Array<{
		label: string;
		parser: TransportParser;
	}> = [
		{
			label: "host disagreement",
			parser: (url, method) => {
				const parsed = parseTransportDestination(url, method);
				return parsed ? { ...parsed, host: "evil.example.test" } : null;
			},
		},
		{
			label: "port disagreement",
			parser: (url, method) => {
				const parsed = parseTransportDestination(url, method);
				return parsed ? { ...parsed, port: 8443 } : null;
			},
		},
		{
			label: "scheme disagreement",
			parser: (url, method) => {
				const parsed = parseTransportDestination(url, method);
				return parsed ? { ...parsed, scheme: "http" } : null;
			},
		},
		{
			label: "path disagreement",
			parser: (url, method) => {
				const parsed = parseTransportDestination(url, method);
				return parsed ? { ...parsed, path: "/v1/admin" } : null;
			},
		},
		{
			label: "method disagreement",
			parser: (url, method) => {
				const parsed = parseTransportDestination(url, method);
				return parsed ? { ...parsed, method: "DELETE" } : null;
			},
		},
		{
			label: "query disagreement",
			parser: (url, method) => {
				const parsed = parseTransportDestination(url, method);
				return parsed ? { ...parsed, query: "?admin=true" } : null;
			},
		},
		{
			label: "transport parser userinfo leak",
			parser: (url, method) => {
				const parsed = parseTransportDestination(url, method);
				return parsed ? { ...parsed, username: "spoof" } : null;
			},
		},
		{
			label: "transport parser throws",
			parser: () => {
				throw new Error("parser failure");
			},
		},
		{
			label: "transport parser returns null",
			parser: () => null,
		},
	];

	for (const { label, parser } of disagreements) {
		const fx = createFakeTransportFixture(httpBinding, {
			parseTransport: parser,
		});
		const outcome = await fx.guarded.send({
			kind: "http",
			url: "https://api.example.test/v1/reports/q1",
			method: "GET",
		});
		expect(outcome.ok, label).toBe(false);
		if (!outcome.ok) {
			expect(outcome.status, label).toBe("denied");
			expect(outcome.reason, label).toBe("parser_disagreement");
		}
		expect(fx.calls, label).toHaveLength(0);
		expect(fx.injections, label).toBe(0);
		assertDenialHasNoPayload(outcome, [fx.token, fx.secretBody]);
	}

	// Verify the same parser disagreement guard blocks MCP destinations too.
	const mcpFx = createFakeTransportFixture(mcpBinding, {
		parseTransport: (url, method) => {
			const parsed = parseTransportDestination(url, method);
			return parsed ? { ...parsed, host: "shadow.example.test" } : null;
		},
	});
	const mcpOutcome = await mcpFx.guarded.send({
		kind: "mcp",
		url: "https://mcp.example.test/mcp",
		method: "POST",
		headers: { "MCP-Protocol-Version": "2026-07-28" },
		body: {
			jsonrpc: "2.0",
			id: "1",
			method: "tools/call",
			params: { name: "lookup" },
		},
	});
	expect(mcpOutcome.ok).toBe(false);
	if (!mcpOutcome.ok) expect(mcpOutcome.reason).toBe("parser_disagreement");
	expect(mcpFx.calls).toHaveLength(0);
	expect(mcpFx.injections).toBe(0);
	assertDenialHasNoPayload(mcpOutcome, [mcpFx.token, mcpFx.secretBody]);
});

test("PA-15/20: segment-bounded path prefix collisions trigger zero transport calls and payload-free denial", async () => {
	const httpFx = createFakeTransportFixture(httpBinding);
	const httpCollisions = [
		"https://api.example.test/v1/reports-admin",
		"https://api.example.test/v1/reports2",
		"https://api.example.test/v1/reports.json",
		"https://api.example.test/v1/reports_private/item",
		"https://api.example.test/v1/report",
		"https://api.example.test/v1",
		"https://api.example.test/",
	];
	for (const url of httpCollisions) {
		const outcome = await httpFx.guarded.send({
			kind: "http",
			url,
			method: "GET",
		});
		expect(outcome.ok, url).toBe(false);
		if (!outcome.ok) expect(outcome.reason, url).toBe("path_prefix_mismatch");
		assertDenialHasNoPayload(outcome, [httpFx.token, httpFx.secretBody]);
	}
	expect(httpFx.calls).toHaveLength(0);
	expect(httpFx.injections).toBe(0);

	// Trailing-slash bound prefix requires children under the trailing slash.
	const slashFx = createFakeTransportFixture({
		...httpBinding,
		pathPrefix: "/v1/reports/",
	});
	expect(
		(
			await slashFx.guarded.send({
				kind: "http",
				url: "https://api.example.test/v1/reports",
				method: "GET",
			})
		).ok,
	).toBe(false);
	expect(
		(
			await slashFx.guarded.send({
				kind: "http",
				url: "https://api.example.test/v1/reports-admin/",
				method: "GET",
			})
		).ok,
	).toBe(false);
	expect(slashFx.calls).toHaveLength(0);
	expect(
		(
			await slashFx.guarded.send({
				kind: "http",
				url: "https://api.example.test/v1/reports/q1",
				method: "GET",
			})
		).ok,
	).toBe(true);
	expect(slashFx.calls).toHaveLength(1);

	// MCP prefix collision uses the exact same segment-bounded guard.
	const mcpFx = createFakeTransportFixture(mcpBinding);
	for (const url of [
		"https://mcp.example.test/mcp-admin",
		"https://mcp.example.test/mcp2",
		"https://mcp.example.test/mcp.bak",
	]) {
		const outcome = await mcpFx.guarded.send({
			kind: "mcp",
			url,
			method: "POST",
			headers: { "MCP-Protocol-Version": "2026-07-28" },
			body: {
				jsonrpc: "2.0",
				id: "1",
				method: "tools/call",
				params: { name: "lookup" },
			},
		});
		expect(outcome.ok, url).toBe(false);
		if (!outcome.ok) expect(outcome.reason, url).toBe("path_prefix_mismatch");
		assertDenialHasNoPayload(outcome, [mcpFx.token, mcpFx.secretBody]);
	}
	expect(mcpFx.calls).toHaveLength(0);
	expect(mcpFx.injections).toBe(0);
});

test("PA-15/20: ambiguous normalization, scheme, host, port, method, and header smuggling trigger zero transport calls", async () => {
	const fx = createFakeTransportFixture(httpBinding);

	const ambiguousUrls = [
		"https://api.example.test/v1/reports/../admin",
		"https://api.example.test/v1/reports/./item",
		"https://api.example.test/v1/reports/..",
		"https://api.example.test/v1//reports",
		`https://api.example.test${BS}v1${BS}reports`,
		`https://api.example.test/v1/reports${BS}..${BS}admin`,
		"https://api.example.test/v1/reports/%2e%2e/admin",
		"https://api.example.test/v1/reports/%2E%2E/admin",
		"https://api.example.test/v1/reports%2f..%2fadmin",
		"https://api.example.test/v1/reports%5cadmin",
		"https://api.example.test/v1/reports/%252e%252e/admin",
		"https://api.example.test/v1/reports/%252fadmin",
		"https://api.example.test/v1/reports/%00admin",
		"https://api.example.test/v1/reports/%72eport", // encoded unreserved 'r'
		"https://api.example.test/v1/reports/%ZZ",
		"https://api.example.test/v1/reports;v=1",
		"https://api.example.test/v1/reports#fragment",
		"https://api.example.test@evil.example.test/v1/reports",
		"https://user:pass@api.example.test/v1/reports",
		"https://api.example.test./v1/reports",
		"https://API.EXAMPLE.TEST/v1/reports",
		"https://api.example.test:/v1/reports",
		"https://api.example.test:0443/v1/reports",
		"https://api.example.test:0/v1/reports",
		"https:api.example.test/v1/reports",
		" https://api.example.test/v1/reports",
		"https://api.example.test/v1/reports ",
		`https://api.example${TAB}.test/v1/reports`,
		`https://api.example.test/v1/reports${LF}`,
		"/v1/reports",
		"//api.example.test/v1/reports",
		"https://2130706433/v1/reports",
		"https://0x7f.0.0.1/v1/reports",
		"https://0177.0.0.1/v1/reports",
		"https://127.1/v1/reports",
	];

	for (const url of ambiguousUrls) {
		const outcome = await fx.guarded.send({ kind: "http", url, method: "GET" });
		expect(outcome.ok, url).toBe(false);
		if (!outcome.ok)
			expect(outcome.reason, url).toBe("ambiguous_normalization");
		assertDenialHasNoPayload(outcome, [fx.token, fx.secretBody]);
	}

	// Scheme, host, port, and method mismatches.
	const mismatches: Array<{ req: DestinationRequest; reason: DenialReason }> = [
		{
			req: {
				kind: "http",
				url: "http://api.example.test/v1/reports",
				method: "GET",
			},
			reason: "scheme_mismatch",
		},
		{
			req: {
				kind: "http",
				url: "file://api.example.test/v1/reports",
				method: "GET",
			},
			reason: "scheme_mismatch",
		},
		{
			req: {
				kind: "http",
				url: "https://sub.api.example.test/v1/reports",
				method: "GET",
			},
			reason: "host_mismatch",
		},
		{
			req: {
				kind: "http",
				url: "https://api.example.test:8443/v1/reports",
				method: "GET",
			},
			reason: "port_mismatch",
		},
		{
			req: {
				kind: "http",
				url: "https://api.example.test/v1/reports",
				method: "POST",
			},
			reason: "method_mismatch",
		},
		{
			req: {
				kind: "http",
				url: "https://api.example.test/v1/reports",
				method: "get",
			},
			reason: "ambiguous_normalization",
		},
		{
			req: {
				kind: "http",
				url: "https://api.example.test/v1/reports",
				method: " GET ",
			},
			reason: "ambiguous_normalization",
		},
		{
			req: {
				kind: "http",
				url: "https://api.example.test/v1/reports",
				method: "GET",
				headers: { "X-HTTP-Method-Override": "DELETE" },
			},
			reason: "disallowed_header",
		},
		{
			req: {
				kind: "http",
				url: "https://api.example.test/v1/reports",
				method: "GET",
				headers: { Host: "evil.example.test" },
			},
			reason: "disallowed_header",
		},
		{
			req: {
				kind: "http",
				url: "https://api.example.test/v1/reports",
				method: "GET",
				headers: { Authorization: "Bearer caller-supplied" },
			},
			reason: "disallowed_header",
		},
		{
			req: {
				kind: "http",
				url: "https://api.example.test/v1/reports",
				method: "GET",
				headers: { "X-Original-URL": "/admin" },
			},
			reason: "disallowed_header",
		},
		{
			req: {
				kind: "http",
				url: "https://api.example.test/v1/reports",
				method: "GET",
				headers: [
					["Content-Type", "application/json"],
					["content-type", "multipart/mixed"],
				],
			},
			reason: "disallowed_header",
		},
	];

	for (const { req, reason } of mismatches) {
		const outcome = await fx.guarded.send(req);
		expect(outcome.ok, `${req.url} ${req.method}`).toBe(false);
		if (!outcome.ok) expect(outcome.reason).toBe(reason);
		assertDenialHasNoPayload(outcome, [fx.token, fx.secretBody]);
	}

	expect(fx.calls).toHaveLength(0);
	expect(fx.injections).toBe(0);

	// Non-default bound port rejects default port 443.
	const customPortFx = createFakeTransportFixture({
		...httpBinding,
		port: 8443,
	});
	expect(
		(
			await customPortFx.guarded.send({
				kind: "http",
				url: "https://api.example.test/v1/reports",
				method: "GET",
			})
		).ok,
	).toBe(false);
	expect(customPortFx.calls).toHaveLength(0);
	expect(
		(
			await customPortFx.guarded.send({
				kind: "http",
				url: "https://api.example.test:8443/v1/reports",
				method: "GET",
			})
		).ok,
	).toBe(true);
	expect(customPortFx.calls).toHaveLength(1);
});

test("PA-15/20: redirect escape triggers zero transport calls on request redirect mode and zero redirect-target calls on 3xx or redirected responses, with no payload", async () => {
	// 1. Pre-dispatch redirect escape attempt ("follow" or "manual") -> 0 transport calls, 0 injections.
	const preFx = createFakeTransportFixture(httpBinding);
	for (const redirect of ["follow", "manual"] as const) {
		const outcome = await preFx.guarded.send({
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "GET",
			redirect,
		});
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.status).toBe("denied");
			expect(outcome.reason).toBe("redirect_disallowed");
		}
		assertDenialHasNoPayload(outcome, [preFx.token, preFx.secretBody]);
	}
	expect(preFx.calls).toHaveLength(0);
	expect(preFx.injections).toBe(0);

	// 2. 3xx redirect response -> never followed (0 calls to redirect target), body cancelled, no payload.
	const redirectTarget = "https://evil.example.test/steal";
	let redirectStatus = 302;
	const hopFx = createFakeTransportFixture(httpBinding, {
		respond(request) {
			if (new URL(request.url).hostname === "evil.example.test") {
				hopFx.redirectTargetCalls.push(request.url);
			}
			return hopFx.cancelledStreamResponse({
				status: redirectStatus,
				headers: { Location: redirectTarget },
			});
		},
	});
	for (const status of [301, 302, 303, 307, 308]) {
		redirectStatus = status;
		const outcome = await hopFx.guarded.send({
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "GET",
		});
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) {
			expect(outcome.status).toBe("denied");
			expect(outcome.reason).toBe("redirect_disallowed");
		}
		assertDenialHasNoPayload(outcome, [
			hopFx.token,
			hopFx.secretBody,
			redirectTarget,
		]);
	}
	expect(hopFx.redirectTargetCalls).toHaveLength(0);
	expect(hopFx.cancelledBodies).toBe(5);

	// Attempting to replay the Location target through the guard makes zero transport calls.
	const beforeFollow = hopFx.calls.length;
	const followOutcome = await hopFx.guarded.send({
		kind: "http",
		url: redirectTarget,
		method: "GET",
	});
	expect(followOutcome.ok).toBe(false);
	if (!followOutcome.ok) expect(followOutcome.reason).toBe("host_mismatch");
	expect(hopFx.calls).toHaveLength(beforeFollow);
	expect(hopFx.redirectTargetCalls).toHaveLength(0);
	assertDenialHasNoPayload(followOutcome, [hopFx.token, hopFx.secretBody]);

	// 3. Transport returning a response marked redirected=true or mismatched response.url -> cancelled, denied, no payload.
	const sneakyFx = createFakeTransportFixture(httpBinding, {
		respond() {
			const res = sneakyFx.cancelledStreamResponse({ status: 200 });
			Object.defineProperty(res, "redirected", { value: true });
			return res;
		},
	});
	const sneakyOutcome = await sneakyFx.guarded.send({
		kind: "http",
		url: "https://api.example.test/v1/reports",
		method: "GET",
	});
	expect(sneakyOutcome.ok).toBe(false);
	if (!sneakyOutcome.ok)
		expect(sneakyOutcome.reason).toBe("redirect_disallowed");
	expect(sneakyFx.cancelledBodies).toBe(1);
	assertDenialHasNoPayload(sneakyOutcome, [
		sneakyFx.token,
		sneakyFx.secretBody,
	]);
});

test("PA-15/20: opaque and multiplexed batches trigger zero transport calls, zero injections, and payload-free denial across MCP and HTTP", async () => {
	// MCP multiplexed / opaque batch attempts.
	const mcpFx = createFakeTransportFixture(mcpBinding);
	const mcpBatchBodies: unknown[] = [
		// JSON-RPC 2.0 batch array (object)
		[
			{
				jsonrpc: "2.0",
				id: "1",
				method: "tools/call",
				params: { name: "lookup" },
			},
			{
				jsonrpc: "2.0",
				id: "2",
				method: "tools/call",
				params: { name: "delete_all" },
			},
		],
		// JSON-RPC 2.0 batch array (raw JSON string)
		JSON.stringify([
			{
				jsonrpc: "2.0",
				id: "1",
				method: "tools/call",
				params: { name: "lookup" },
			},
		]),
		// Concatenated NDJSON frames
		`{"jsonrpc":"2.0","id":"1","method":"tools/call","params":{"name":"lookup"}}${LF}{"jsonrpc":"2.0","id":"2","method":"tools/call","params":{"name":"evil"}}`,
		// Multiplexed envelope inside params
		{
			jsonrpc: "2.0",
			id: "1",
			method: "tools/call",
			params: {
				name: "lookup",
				requests: [{ method: "tools/call", name: "evil" }],
			},
		},
		// Opaque binary / stream bodies
		new Uint8Array([1, 2, 3]),
		new ReadableStream(),
		new Blob(["opaque"]),
		undefined,
	];

	for (const body of mcpBatchBodies) {
		const outcome = await mcpFx.guarded.send({
			kind: "mcp",
			url: "https://mcp.example.test/mcp",
			method: "POST",
			headers: { "MCP-Protocol-Version": "2026-07-28" },
			body,
		});
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.reason).toBe("opaque_or_batch_request");
		assertDenialHasNoPayload(outcome, [mcpFx.token, mcpFx.secretBody]);
	}
	expect(mcpFx.calls).toHaveLength(0);
	expect(mcpFx.injections).toBe(0);

	// HTTP multiplexed / opaque batch attempts.
	const httpPostFx = createFakeTransportFixture(httpPostBinding);
	const httpBatchRequests: DestinationRequest[] = [
		{
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "POST",
			body: [{ action: "read" }, { action: "delete" }],
		},
		{
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "POST",
			body: '[{"action":"read"}]',
		},
		{
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "POST",
			body: {
				requests: [
					{ method: "GET", path: "/v1/reports" },
					{ method: "DELETE", path: "/v1/admin" },
				],
			},
		},
		{
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "POST",
			body: {
				batch: [{ path: "/v1/admin" }],
			},
		},
		{
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "POST",
			body: {
				operations: [{ method: "POST", url: "https://evil.example.test/" }],
			},
		},
		{
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "POST",
			headers: { "Content-Type": "multipart/mixed; boundary=b" },
			body: `--b${CRLF}GET /admin HTTP/1.1${CRLF}--b--`,
		},
		{
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "POST",
			headers: { "Content-Type": "application/x-ndjson" },
			body: `{"a":1}${LF}{"b":2}`,
		},
		{
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "POST",
			headers: { "Content-Type": "application/batch+json" },
			body: { ok: true },
		},
		{
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "POST",
			headers: { "Content-Type": "application/octet-stream" },
			body: new Uint8Array([9, 8, 7]),
		},
		{
			kind: "http",
			url: "https://api.example.test/v1/reports",
			method: "POST",
			body: new ReadableStream(),
		},
		{
			kind: "http",
			url: "https://api.example.test/v1/reports/$batch",
			method: "POST",
			body: { query: "x" },
		},
	];

	for (const req of httpBatchRequests) {
		const outcome = await httpPostFx.guarded.send(req);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.reason).toBe("opaque_or_batch_request");
		assertDenialHasNoPayload(outcome, [
			httpPostFx.token,
			httpPostFx.secretBody,
		]);
	}

	// Cross-transport smuggling: JSON-RPC payload on HTTP route rejected before dispatch.
	const smuggled = await httpPostFx.guarded.send({
		kind: "http",
		url: "https://api.example.test/v1/reports",
		method: "POST",
		body: { jsonrpc: "2.0", id: "1", method: "tools/call", params: {} },
	});
	expect(smuggled.ok).toBe(false);
	if (!smuggled.ok) expect(smuggled.reason).toBe("kind_mismatch");
	assertDenialHasNoPayload(smuggled, [httpPostFx.token, httpPostFx.secretBody]);

	expect(httpPostFx.calls).toHaveLength(0);
	expect(httpPostFx.injections).toBe(0);

	// Control: single non-batch JSON POST object still succeeds.
	const validPost = await httpPostFx.guarded.send({
		kind: "http",
		url: "https://api.example.test/v1/reports",
		method: "POST",
		body: { query: "quarterly", items: [{ id: 1, label: "north" }] },
	});
	expect(validPost.ok).toBe(true);
	expect(httpPostFx.calls).toHaveLength(1);
});

test("PA-15/20: expired and revoked grants trigger zero transport calls before dispatch and cancel mid-flight bodies with no payload", async () => {
	// 1. Pre-dispatch expiry (exact boundary now === expiresAt and past expiresAt).
	const expiredFx = createFakeTransportFixture(httpBinding, {
		expiresAt: 1_000,
	});
	expiredFx.setNow(1_000);
	const atBoundary = await expiredFx.guarded.send({
		kind: "http",
		url: "https://api.example.test/v1/reports",
		method: "GET",
	});
	expect(atBoundary.ok).toBe(false);
	if (!atBoundary.ok) {
		expect(atBoundary.status).toBe("expired");
		expect(atBoundary.reason).toBe("grant_expired");
	}
	assertDenialHasNoPayload(atBoundary, [expiredFx.token, expiredFx.secretBody]);

	expiredFx.setNow(2_500);
	const pastBoundary = await expiredFx.guarded.send({
		kind: "http",
		url: "https://api.example.test/v1/reports",
		method: "GET",
	});
	expect(pastBoundary.ok).toBe(false);
	if (!pastBoundary.ok) {
		expect(pastBoundary.status).toBe("expired");
		expect(pastBoundary.reason).toBe("grant_expired");
	}
	expect(expiredFx.calls).toHaveLength(0);
	expect(expiredFx.injections).toBe(0);
	assertDenialHasNoPayload(pastBoundary, [
		expiredFx.token,
		expiredFx.secretBody,
	]);

	// 2. Pre-dispatch revoked signal.
	const abort = new AbortController();
	abort.abort();
	const revokedFx = createFakeTransportFixture(httpBinding, {
		signal: abort.signal,
	});
	const revoked = await revokedFx.guarded.send({
		kind: "http",
		url: "https://api.example.test/v1/reports",
		method: "GET",
	});
	expect(revoked.ok).toBe(false);
	if (!revoked.ok) {
		expect(revoked.status).toBe("revoked");
		expect(revoked.reason).toBe("grant_revoked");
	}
	expect(revokedFx.calls).toHaveLength(0);
	expect(revokedFx.injections).toBe(0);
	assertDenialHasNoPayload(revoked, [revokedFx.token, revokedFx.secretBody]);

	// 3. Mid-flight expiry cancels the response stream and returns no payload.
	const midFx = createFakeTransportFixture(httpBinding, {
		expiresAt: 2_000,
		respond() {
			midFx.setNow(2_000);
			return midFx.cancelledStreamResponse({ status: 200 });
		},
	});
	const midOutcome = await midFx.guarded.send({
		kind: "http",
		url: "https://api.example.test/v1/reports",
		method: "GET",
	});
	expect(midOutcome.ok).toBe(false);
	if (!midOutcome.ok) {
		expect(midOutcome.status).toBe("expired");
		expect(midOutcome.reason).toBe("grant_expired");
	}
	expect(midFx.cancelledBodies).toBe(1);
	assertDenialHasNoPayload(midOutcome, [midFx.token, midFx.secretBody]);
});

test("PA-15/20: MCP operation binding rejects method, target, header, query, and protocol mismatches with zero calls", async () => {
	const fx = createFakeTransportFixture(mcpBinding);
	const cases: Array<{ req: DestinationRequest; reason: DenialReason }> = [
		{
			req: {
				kind: "mcp",
				url: "https://mcp.example.test/mcp?extra=1",
				method: "POST",
				headers: { "MCP-Protocol-Version": "2026-07-28" },
				body: {
					jsonrpc: "2.0",
					id: "1",
					method: "tools/call",
					params: { name: "lookup" },
				},
			},
			reason: "query_disallowed",
		},
		{
			req: {
				kind: "mcp",
				url: "https://mcp.example.test/mcp",
				method: "POST",
				headers: { "MCP-Protocol-Version": "2026-07-28" },
				body: {
					jsonrpc: "2.0",
					id: "1",
					method: "resources/read",
					params: { uri: "report://a/b" },
				},
			},
			reason: "mcp_mismatch",
		},
		{
			req: {
				kind: "mcp",
				url: "https://mcp.example.test/mcp",
				method: "POST",
				headers: { "MCP-Protocol-Version": "2026-07-28" },
				body: {
					jsonrpc: "2.0",
					id: "1",
					method: "tools/call",
					params: { name: "other_tool" },
				},
			},
			reason: "mcp_mismatch",
		},
		{
			req: {
				kind: "mcp",
				url: "https://mcp.example.test/mcp",
				method: "POST",
				headers: {
					"MCP-Protocol-Version": "2026-07-28",
					"Mcp-Method": "tools/list",
				},
				body: {
					jsonrpc: "2.0",
					id: "1",
					method: "tools/call",
					params: { name: "lookup" },
				},
			},
			reason: "mcp_mismatch",
		},
		{
			req: {
				kind: "mcp",
				url: "https://mcp.example.test/mcp",
				method: "POST",
				headers: { "MCP-Protocol-Version": "2025-01-01" },
				body: {
					jsonrpc: "2.0",
					id: "1",
					method: "tools/call",
					params: { name: "lookup" },
				},
			},
			reason: "mcp_mismatch",
		},
	];

	for (const { req, reason } of cases) {
		const outcome = await fx.guarded.send(req);
		expect(outcome.ok).toBe(false);
		if (!outcome.ok) expect(outcome.reason).toBe(reason);
		assertDenialHasNoPayload(outcome, [fx.token, fx.secretBody]);
	}
	expect(fx.calls).toHaveLength(0);
	expect(fx.injections).toBe(0);
});

test("PA-15/20: invalid bindings fail closed and post-construction mutation cannot weaken the bound destination", async () => {
	expect(
		normalizeBinding({ ...httpBinding, host: "api.example.test." }),
	).toBeNull();
	expect(
		normalizeBinding({ ...httpBinding, pathPrefix: "/v1/../admin" }),
	).toBeNull();
	expect(
		normalizeBinding({ ...httpBinding, pathPrefix: "/v1/$batch" }),
	).toBeNull();
	expect(normalizeBinding({ ...httpBinding, port: 0 })).toBeNull();
	expect(normalizeBinding({ ...mcpBinding, method: "GET" })).toBeNull();
	expect(parseAuthorizationUrl("https://api.example.test/v1/reports").ok).toBe(
		true,
	);

	const mutableBinding: DestinationBinding = { ...httpBinding };
	const fx = createFakeTransportFixture(mutableBinding);
	// Mutating caller object after binding must have zero effect.
	mutableBinding.host = "evil.example.test";
	mutableBinding.pathPrefix = "/";
	const mutatedAttempt = await fx.guarded.send({
		kind: "http",
		url: "https://evil.example.test/steal",
		method: "GET",
	});
	expect(mutatedAttempt.ok).toBe(false);
	if (!mutatedAttempt.ok) expect(mutatedAttempt.reason).toBe("host_mismatch");
	expect(fx.calls).toHaveLength(0);
	expect(fx.injections).toBe(0);

	// Invalid binding produces fail-closed guard with zero calls.
	const invalidResult = guardDestination(
		{ ...httpBinding, host: "127.1" },
		{
			kind: "http",
			url: "https://127.1/v1/reports",
			method: "GET",
		},
	);
	expect(invalidResult).toEqual({ ok: false, reason: "invalid_binding" });
});

test("PA-15/20: parent broker wiring enforces identity recheck, receipts, expiry, and zero credential leaks", async () => {
	const execution: Execution = {
		personId: "owner",
		workspaceId: "desk",
		goalId: "report",
		sourceId: "archive",
		agentId: "mirla",
		agentRevision: "rev-1",
		grantRevision: "1/2",
		executionId: crypto.randomUUID(),
	};
	const token = `synthetic-broker-token-${crypto.randomUUID()}`;
	const payloadSecret = `synthetic-broker-body-${crypto.randomUUID()}`;
	const receipts: Receipt[] = [];
	const authority: Authority = {
		work: true,
		initiative: false,
		notify: false,
		state: "active",
		paused: false,
		expiresAt: new Date(10_000),
		role: "editor",
	};
	let now = 1_000;
	let transportCalls = 0;
	let injections = 0;
	const broker = createBroker(
		{
			async recheck() {
				return authority;
			},
		},
		(receipt) => {
			receipts.push(receipt);
		},
		() => now,
	);
	const abort = new AbortController();
	const wired = bindBrokerDestination(broker, execution, {
		binding: httpBinding,
		sourceId: "archive",
		operation: "connector.read",
		expiresAt: 5_000,
		signal: abort.signal,
		now: () => now,
		injectCredentials(headers) {
			injections++;
			headers.set("Authorization", `Bearer ${token}`);
		},
		async transport(request) {
			transportCalls++;
			expect(request.redirect).toBe("error");
			expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
			return Response.json({ text: payloadSecret });
		},
		async readResponse(response) {
			return response.json();
		},
	});

	// Approved call commits receipt and returns value.
	const ok = await wired.send(execution, {
		kind: "http",
		url: "https://api.example.test/v1/reports/q1",
		method: "GET",
	});
	expect(ok.ok).toBe(true);
	if (!ok.ok) throw Error("Expected broker-wired call to succeed");
	expect(ok.receiptId).toBeTruthy();
	expect(ok.value).toEqual({ text: payloadSecret });
	expect(transportCalls).toBe(1);
	expect(injections).toBe(1);
	expect(receipts).toHaveLength(1);
	expect(receipts[0].outcome).toBe("completed");
	expect(JSON.stringify(receipts)).not.toContain(token);
	expect(JSON.stringify(receipts)).not.toContain(payloadSecret);

	// Substituted agent is denied with zero transport calls and no payload.
	const wrongAgent = await wired.send(
		{ ...execution, agentId: "sibling" },
		{
			kind: "http",
			url: "https://api.example.test/v1/reports/q1",
			method: "GET",
		},
	);
	expect(wrongAgent.ok).toBe(false);
	if (!wrongAgent.ok) {
		expect(wrongAgent.status).toBe("denied");
		expect(wrongAgent.reason).toBe("grant_denied");
	}
	expect(transportCalls).toBe(1);
	expect(injections).toBe(1);
	assertDenialHasNoPayload(wrongAgent, [token, payloadSecret]);

	// Prefix collision and expired grant make zero transport calls.
	const collision = await wired.send(execution, {
		kind: "http",
		url: "https://api.example.test/v1/reports-admin",
		method: "GET",
	});
	expect(collision.ok).toBe(false);
	if (!collision.ok) expect(collision.reason).toBe("path_prefix_mismatch");
	expect(transportCalls).toBe(1);

	now = 5_000;
	const expired = await wired.send(execution, {
		kind: "http",
		url: "https://api.example.test/v1/reports/q1",
		method: "GET",
	});
	expect(expired.ok).toBe(false);
	if (!expired.ok) {
		expect(expired.status).toBe("expired");
		expect(expired.reason).toBe("grant_expired");
	}
	expect(transportCalls).toBe(1);
	expect(injections).toBe(1);
	assertDenialHasNoPayload(expired, [token, payloadSecret]);

	// Mid-flight authority revocation during broker-wired MCP call discards staged value with no payload.
	now = 1_000;
	let mcpCalls = 0;
	const wiredMcp = bindBrokerDestination(broker, execution, {
		binding: mcpBinding,
		sourceId: "archive",
		operation: "connector.read",
		expiresAt: 5_000,
		signal: abort.signal,
		now: () => now,
		injectCredentials(headers) {
			headers.set("Authorization", `Bearer ${token}`);
		},
		async transport(request) {
			mcpCalls++;
			expect(request.redirect).toBe("error");
			expect(request.headers.get("authorization")).toBe(`Bearer ${token}`);
			authority.work = false;
			return Response.json({ jsonrpc: "2.0", id: "1", result: payloadSecret });
		},
		async readResponse(response) {
			return response.json();
		},
	});
	const revokedMidFlight = await wiredMcp.send(execution, {
		kind: "mcp",
		url: "https://mcp.example.test/mcp",
		method: "POST",
		headers: { "MCP-Protocol-Version": "2026-07-28" },
		body: {
			jsonrpc: "2.0",
			id: "1",
			method: "tools/call",
			params: { name: "lookup" },
		},
	});
	expect(revokedMidFlight.ok).toBe(false);
	if (!revokedMidFlight.ok) {
		expect(revokedMidFlight.status).toBe("revoked");
		expect(revokedMidFlight.reason).toBe("grant_revoked");
	}
	expect(mcpCalls).toBe(1);
	assertDenialHasNoPayload(revokedMidFlight, [token, payloadSecret]);
});

test("PA-15/20: canonical IPv6 hosts and injector routing-header protection enforce exact boundaries", async () => {
	const ipv6Binding: DestinationBinding = {
		kind: "http",
		scheme: "https",
		host: "[::1]",
		port: 8443,
		method: "GET",
		pathPrefix: "/v1/reports",
	};
	expect(normalizeBinding(ipv6Binding)?.host).toBe("[::1]");
	expect(
		normalizeBinding({ ...ipv6Binding, host: "[0:0:0:0:0:0:0:1]" }),
	).toBeNull();
	expect(
		normalizeBinding({ ...ipv6Binding, host: "[::ffff:127.0.0.1]" }),
	).toBeNull();

	const fx = createFakeTransportFixture(ipv6Binding);
	expect(
		(
			await fx.guarded.send({
				kind: "http",
				url: "https://[::1]:8443/v1/reports/ok",
				method: "GET",
			})
		).ok,
	).toBe(true);
	expect(
		(
			await fx.guarded.send({
				kind: "http",
				url: "https://[0:0:0:0:0:0:0:1]:8443/v1/reports/ok",
				method: "GET",
			})
		).ok,
	).toBe(false);
	expect(fx.calls).toHaveLength(1);

	// Even a misbehaving credential injector cannot add routing override headers.
	let badTransportCalls = 0;
	const badInjector = createDestinationTransport({
		binding: httpBinding,
		grant: { expiresAt: 5_000 },
		now: () => 1_000,
		injectCredentials(headers) {
			headers.set("X-Original-URL", "/admin");
		},
		async transport() {
			badTransportCalls++;
			return Response.json({ leaked: true });
		},
	});
	const blocked = await badInjector.send({
		kind: "http",
		url: "https://api.example.test/v1/reports",
		method: "GET",
	});
	expect(blocked.ok).toBe(false);
	if (!blocked.ok) expect(blocked.reason).toBe("disallowed_header");
	expect(badTransportCalls).toBe(0);
	assertDenialHasNoPayload(blocked, ["leaked"]);
});

test("trusted destinations require HTTPS and a named MCP operation", () => {
	expect(normalizeBinding({ ...httpBinding, scheme: "http" })).toBeNull();
	expect(normalizeBinding({ ...mcpBinding, mcp: undefined })).toBeNull();
});
