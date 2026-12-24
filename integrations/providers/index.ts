import { createHash } from "node:crypto";
import {
	AccessDenied,
	type Connection,
} from "../../packages/capabilities/broker/connection";
import {
	type DestinationRequest,
	guardDestination,
	type McpOperationBinding,
	parseAuthorizationUrl,
} from "../../packages/capabilities/broker/destination";
import type { Execution } from "../../packages/identity";
import { json, requireValid } from "./response";

export const protocol = "2026-07-28";
type Route = { label: string; reference: string } & (
	| { kind: "tool"; name: string; arguments: Record<string, unknown> }
	| { kind: "resource"; uri: string }
	| { kind: "http"; path: string }
);
type Send = (request: Request) => Promise<Response>;

function snapshot(
	data: unknown,
	reference: string,
	connection: Connection,
	token: string,
) {
	const { provider, tenant, subject } = connection.binding;
	requireValid(
		data !== null && typeof data === "object" && !Array.isArray(data),
	);
	const row = data as Record<string, unknown>;
	requireValid(
		[row.provider, row.tenant, row.subject, row.reference].every(
			(v) => typeof v === "string" && v.trim(),
		),
	);
	if (
		row.provider !== provider ||
		row.tenant !== tenant ||
		row.subject !== subject ||
		row.reference !== reference
	)
		throw new AccessDenied();
	requireValid(
		row?.version === 1 &&
			typeof row.revision === "string" &&
			row.revision.trim() &&
			typeof row.asOf === "string" &&
			new Date(row.asOf).toISOString() === row.asOf &&
			typeof row.text === "string" &&
			!row.text.includes(token) &&
			!row.revision.includes(token),
	);
	const evidence = {
		provider,
		tenant,
		reference,
		revision: row.revision,
		asOf: row.asOf,
		text: row.text,
	};
	return {
		...evidence,
		sha256: createHash("sha256").update(JSON.stringify(evidence)).digest("hex"),
	};
}

// Provisioned server-side. Discovery can narrow the approved set, never
// register a URL, supply arguments, or promote annotations to permissions.
export function providers(
	connection: Connection,
	endpoint: string,
	approved: readonly Route[],
	send: Send = (request) => fetch(request),
) {
	function approvedUrl(raw: string) {
		const parsed = parseAuthorizationUrl(raw);
		requireValid(
			parsed.ok && parsed.value.scheme === "https" && !raw.endsWith("?"),
		);
		const url = new URL(parsed.value.url);
		requireValid(
			url.origin === connection.binding.origin && url.href === parsed.value.url,
		);
		return url;
	}
	const base = approvedUrl(endpoint);
	function httpUrl(path: string) {
		if (path.startsWith("/")) return approvedUrl(`${base.origin}${path}`);
		if (/^https:/i.test(path)) return approvedUrl(path);
		// Keep the raw segments intact until the authorization parser checks them.
		requireValid(!/^[a-z][a-z0-9+.-]*:/i.test(path) && path.length > 0);
		return approvedUrl(`${new URL(".", base).href}${path}`);
	}
	async function readPage(
		token: string,
		signal: AbortSignal,
		url: URL,
		request: DestinationRequest,
		mcp?: McpOperationBinding,
	) {
		const checked = guardDestination(
			{
				kind: mcp ? "mcp" : "http",
				scheme: "https",
				host: base.hostname,
				port: Number(base.port || 443),
				method: mcp ? "POST" : "GET",
				pathPrefix: url.pathname,
				allowQuery: true,
				mcp,
			},
			request,
		);
		if (!checked.ok || checked.request.url !== url.href || signal.aborted)
			throw new AccessDenied();
		const spec = checked.request;
		const response = await send(
			new Request(spec.url, {
				method: spec.method,
				headers: {
					...Object.fromEntries(spec.headers),
					Authorization: `Bearer ${token}`,
				},
				body: spec.body,
				redirect: "error",
				cache: "no-store",
				credentials: "omit",
				signal,
			}),
		);
		if (
			response.type === "opaqueredirect" ||
			response.redirected === true ||
			(response.status >= 300 && response.status < 400) ||
			(response.url && response.url !== spec.url)
		) {
			void response.body?.cancel().catch(() => {});
			throw new AccessDenied();
		}
		return json(response);
	}
	const routes = structuredClone(approved);
	for (const route of routes) {
		requireValid(route.label.trim() && route.reference.trim());
		if (route.kind === "http") {
			httpUrl(route.path);
		} else {
			const name = route.kind === "tool" ? route.name : route.uri;
			requireValid(/^(?!.*,)[!-~]+$/.test(name) && !name.startsWith(":"));
		}
	}
	const active = new Map<string, Route>();
	let generation = 0;
	function clear() {
		generation++;
		active.clear();
	}
	connection.signal.addEventListener("abort", clear, { once: true });

	async function rpc(
		token: string,
		signal: AbortSignal,
		method: string,
		params: Record<string, unknown>,
	) {
		const id = crypto.randomUUID();
		const name = params.name ?? params.uri;
		const result = await readPage(
			token,
			signal,
			base,
			{
				kind: "mcp",
				url: endpoint,
				method: "POST",
				headers: {
					Accept: "application/json, text/event-stream",
					"Content-Type": "application/json",
					"MCP-Protocol-Version": protocol,
					"Mcp-Method": method,
					...(name ? { "Mcp-Name": String(name) } : {}),
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id,
					method,
					params: {
						...params,
						_meta: {
							"io.modelcontextprotocol/protocolVersion": protocol,
							"io.modelcontextprotocol/clientInfo": {
								name: "mirla",
								version: "1",
							},
							"io.modelcontextprotocol/clientCapabilities": {},
						},
					},
				}),
			},
			{
				rpcMethod: method,
				target: typeof name === "string" ? name : undefined,
				protocolVersion: protocol,
			},
		);
		requireValid(
			result.jsonrpc === "2.0" &&
				result.id === id &&
				!("error" in result) &&
				result.result?.resultType === "complete",
		);
		return result.result;
	}

	async function discover(caller: Execution) {
		const start = await connection.read(caller, "catalog.refresh", async () => {
			clear();
			return generation;
		});
		if (start.status !== "completed") return start;
		const epoch = start.value;
		const found = new Set<Route>();
		for (const kind of ["tool", "resource"] as const) {
			const allowed = routes.filter((route) => route.kind === kind);
			if (!allowed.length) continue;
			const field = `${kind}s`;
			let cursor: string | undefined;
			const seen = new Set<string>();
			do {
				const page = await connection.read(
					caller,
					`${field}/list`,
					async ({ token }, signal) => {
						const reply = await rpc(token, signal, `${field}/list`, { cursor });
						requireValid(Array.isArray(reply[field]));
						for (const entry of reply[field]) {
							requireValid(
								typeof entry.name === "string" &&
									(kind === "tool"
										? entry.inputSchema?.type === "object"
										: typeof entry.uri === "string"),
							);
							for (const route of allowed)
								if (
									route.kind === "tool"
										? entry.name === route.name
										: route.kind === "resource" && entry.uri === route.uri
								)
									found.add(route);
						}
						const next: unknown = reply.nextCursor;
						requireValid(
							next === undefined ||
								(typeof next === "string" &&
									next.length > 0 &&
									next.length <= 4096 &&
									!next.includes(token) &&
									!seen.has(next) &&
									seen.size < 31),
						);
						return { next };
					},
				);
				if (page.status !== "completed") return page;
				if (epoch !== generation) return { status: "revoked" } as const;
				cursor = page.value.next;
				if (cursor) seen.add(cursor);
			} while (cursor);
		}
		const catalog = await connection.read(caller, "catalog", async () => {
			requireValid(epoch === generation);
			return routes.filter((r) => r.kind === "http" || found.has(r));
		});
		if (epoch !== generation) return { status: "revoked" } as const;
		if (catalog.status !== "completed") return catalog;
		const value = catalog.value.map((route) => {
			const handle = crypto.randomUUID();
			active.set(handle, route);
			return {
				handle,
				label: route.label,
				kind: route.kind,
				reference: route.reference,
				version: route.kind === "http" ? "1" : protocol,
			};
		});
		return { ...catalog, value };
	}

	async function read(caller: Execution, handle: string) {
		const route = active.get(handle);
		if (!route) return { status: "denied" } as const;
		const seen = new Set<string>();
		let cursor: string | undefined;
		let revision: string | undefined;
		let asOf: string | undefined;
		const parts: string[] = [];
		for (;;) {
			const result = await connection.read(
				caller,
				route.label,
				async ({ token }, signal) => {
					requireValid(active.get(handle) === route);
					let data: unknown;
					if (route.kind === "http") {
						const url = httpUrl(route.path);
						if (cursor) url.searchParams.set("cursor", cursor);
						const page = await readPage(token, signal, url, {
							kind: "http",
							url: url.href,
							method: "GET",
							headers: { Accept: "application/json" },
						});
						const next: unknown = page.nextCursor;
						requireValid(
							next === undefined ||
								(typeof next === "string" &&
									/^[a-zA-Z0-9_-]{1,512}$/.test(next) &&
									!next.includes(token) &&
									!seen.has(next) &&
									seen.size < 31),
						);
						cursor = next;
						if (cursor) seen.add(cursor);
						data = page;
					} else {
						const tool = route.kind === "tool";
						const reply = tool
							? await rpc(token, signal, "tools/call", {
									name: route.name,
									arguments: route.arguments,
								})
							: await rpc(token, signal, "resources/read", { uri: route.uri });
						const items = tool ? reply.content : reply.contents;
						requireValid(
							(reply.isError === undefined || reply.isError === false) &&
								Array.isArray(items) &&
								items.length === 1 &&
								(tool
									? items[0].type === "text"
									: items[0].uri === route.uri) &&
								typeof items[0].text === "string",
						);
						data = JSON.parse(items[0].text);
					}
					const page = snapshot(data, route.reference, connection, token);
					revision ??= page.revision;
					asOf ??= page.asOf;
					requireValid(revision === page.revision && asOf === page.asOf);
					parts.push(page.text);
					if (cursor || parts.length === 1) return page;
					return snapshot(
						{
							...page,
							version: 1,
							subject: connection.binding.subject,
							text: parts.join(""),
						},
						route.reference,
						connection,
						token,
					);
				},
			);
			if (active.get(handle) !== route) return { status: "revoked" } as const;
			if (result.status !== "completed" || !cursor) return result;
		}
	}
	return { discover, read, disconnect: connection.disconnect };
}
