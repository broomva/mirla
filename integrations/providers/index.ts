import { createHash } from "node:crypto";
import {
	AccessDenied,
	type Connection,
} from "../../packages/capabilities/broker/connection";
import type { Execution } from "../../packages/identity";

export const protocol = "2026-07-28";
type Route = { label: string; reference: string } & (
	| { kind: "tool"; name: string; arguments: Record<string, unknown> }
	| { kind: "resource"; uri: string }
	| { kind: "http"; path: string }
);
type Send = (request: Request) => Promise<Response>;

function requireValid(value: unknown): asserts value {
	if (!value) throw Error("Invalid provider response");
}

async function json(response: Response) {
	const type = response.headers
		.get("content-type")
		?.split(";")[0]
		.trim()
		.toLowerCase();
	if (
		response.status !== 200 ||
		response.redirected ||
		type !== "application/json" ||
		!response.body
	) {
		void response.body?.cancel().catch(() => {});
		if (response.status === 401 || response.status === 403)
			throw new AccessDenied();
		throw Error("Invalid provider response");
	}
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf8", { fatal: true });
	let body = "",
		size = 0;
	try {
		while (true) {
			const chunk = await reader.read();
			if (chunk.done) break;
			size += chunk.value.byteLength;
			requireValid(size <= 1_048_576);
			body += decoder.decode(chunk.value, { stream: true });
		}
		return JSON.parse(body + decoder.decode());
	} finally {
		await reader.cancel();
	}
}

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
	const base = new URL(endpoint);
	requireValid(
		base.origin === connection.binding.origin &&
			base.protocol === "https:" &&
			!base.username &&
			!base.password &&
			!base.hash,
	);
	const routes = structuredClone(approved);
	for (const route of routes) {
		requireValid(route.label.trim() && route.reference.trim());
		if (route.kind === "http") {
			const url = new URL(route.path, base);
			requireValid(
				url.origin === base.origin &&
					!url.username &&
					!url.password &&
					!url.hash,
			);
		} else {
			const name = route.kind === "tool" ? route.name : route.uri;
			requireValid(/^[!-~]+$/.test(name) && !name.startsWith(":"));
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
		const result = await json(
			await send(
				new Request(base, {
					method: "POST",
					signal,
					redirect: "error",
					credentials: "omit",
					cache: "no-store",
					headers: {
						Authorization: `Bearer ${token}`,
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
				}),
			),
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
						const url = new URL(route.path, base);
						if (cursor) url.searchParams.set("cursor", cursor);
						const page = await json(
							await send(
								new Request(url, {
									signal,
									redirect: "error",
									credentials: "omit",
									cache: "no-store",
									headers: {
										Authorization: `Bearer ${token}`,
										Accept: "application/json",
									},
								}),
							),
						);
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
