import { createHash } from "node:crypto";
import {
	AccessDenied,
	type Connection,
} from "../../packages/capabilities/broker/connection";
import type { Execution } from "../../packages/identity";
import { json, maxEmptyChunks, requireValid } from "./response";

const version = "2025-06-18";
export const uuid =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Transport = "http" | "tool" | "resource";

// This adapter serializes compact JSON. Reject ambiguous duplicate fields
// both in the outer response and in the embedded MCP text.
export function compact(text: string) {
	const value = JSON.parse(text);
	requireValid(JSON.stringify(value) === text);
	return value;
}

export function exact(value: unknown, keys: string) {
	requireValid(
		value &&
			typeof value === "object" &&
			!Array.isArray(value) &&
			JSON.stringify(Object.keys(value).sort()) ===
				JSON.stringify(keys ? keys.split(" ") : []),
	);
}
export function evidence(
	page: Record<string, unknown>,
	workspace: string,
	alert: string,
	token: string,
) {
	exact(page, "items next version workspace");
	if (page.workspace !== workspace) throw new AccessDenied();
	requireValid(
		page.version === 1 &&
			page.next === null &&
			Array.isArray(page.items) &&
			page.items.length === 1,
	);
	const item: Record<string, unknown> = page.items[0];
	exact(item, "createdAt id level reference revision state");
	const { id, level, state, reference, revision, createdAt } = item;
	if (
		id !== alert ||
		reference !== `control-vivo://alerts/v1/${workspace}/${alert}`
	)
		throw new AccessDenied();
	requireValid(
		typeof state === "string" &&
			state.trim() &&
			typeof level === "string" &&
			level.trim() &&
			typeof createdAt === "string" &&
			/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(createdAt) &&
			new Date(createdAt).toISOString() === `${createdAt.slice(0, -4)}Z` &&
			![level, state, reference].some((value) => value.includes(token)),
	);
	const digest = createHash("sha256")
		.update(JSON.stringify([reference, level, state, createdAt]))
		.digest("hex");
	requireValid(revision === digest && !revision.includes(token));
	return {
		id: alert,
		level,
		state,
		reference,
		revision,
		createdAt,
	};
}

// Trusted host selects one item and transport. No dynamic catalog or fallback.
export function alertProfile(
	connection: Connection,
	alert: string,
	transport: Transport,
	send: (request: Request) => Promise<Response>,
) {
	const { origin, provider, tenant: workspace } = connection.binding;
	const endpoint = new URL("/api/provider/v1", origin);
	requireValid(
		provider === "control-vivo" &&
			endpoint.origin === origin &&
			endpoint.protocol === "https:" &&
			typeof alert === "string" &&
			uuid.test(alert) &&
			uuid.test(workspace) &&
			["http", "tool", "resource"].includes(transport),
	);
	const uri = `control-vivo://alerts/v1/${workspace}/${alert}`;
	const tool = transport === "tool";
	return async (caller: Execution) => {
		const execution = { ...caller };
		const step = (name: string, params: Record<string, unknown> = {}) =>
			connection.read(
				execution,
				`${transport}:${name}:${alert}`,
				async ({ token }, signal) => {
					requireValid(/^[A-Za-z0-9_-]{43,128}$/.test(token));
					const http = transport === "http";
					const url = new URL(endpoint);
					const initialized = name === "notifications/initialized";
					const id = initialized ? undefined : crypto.randomUUID();
					if (http)
						url.search = new URLSearchParams({ workspace, alert }).toString();
					const response = await send(
						new Request(url, {
							method: http ? "GET" : "POST",
							signal,
							redirect: "error",
							credentials: "omit",
							cache: "no-store",
							headers: {
								Authorization: `Bearer ${token}`,
								Accept: http
									? "application/json"
									: "application/json, text/event-stream",
								...(http
									? {}
									: {
											"Content-Type": "application/json",
											"MCP-Protocol-Version": version,
										}),
							},
							body: http
								? undefined
								: JSON.stringify({ jsonrpc: "2.0", id, method: name, params }),
						}),
					);
					if (initialized && response.status === 202 && !response.redirected) {
						if (response.body) {
							let empty = 0;
							for await (const chunk of response.body)
								requireValid(
									chunk.byteLength === 0 && ++empty <= maxEmptyChunks,
								);
						}
						return;
					}
					const data = await json(response, compact);
					if (http) return evidence(data, workspace, alert, token);
					requireValid(
						!initialized && data?.jsonrpc === "2.0" && data.id === id,
					);
					if ("error" in data) {
						exact(data, "error id jsonrpc");
						exact(data.error, "code message");
						if (data.error.code === -32001 && data.error.message === "denied")
							throw new AccessDenied();
						throw Error("Invalid provider response");
					}
					exact(data, "id jsonrpc result");
					const result = data.result;
					if (name === "initialize") {
						exact(result, "capabilities protocolVersion serverInfo");
						exact(result.serverInfo, "name version");
						requireValid(
							result.protocolVersion === version &&
								result.serverInfo.name === provider &&
								result.serverInfo.version === "1.0.0",
						);
						exact(result.capabilities?.[tool ? "tools" : "resources"], "");
						return;
					}
					exact(result, tool ? "content" : "contents");
					const items = tool ? result.content : result.contents;
					requireValid(Array.isArray(items) && items.length === 1);
					const part = items[0];
					exact(part, tool ? "text type" : "mimeType text uri");
					requireValid(
						typeof part.text === "string" &&
							(tool
								? part.type === "text"
								: part.uri === uri && part.mimeType === "application/json"),
					);
					return evidence(compact(part.text), workspace, alert, token);
				},
			);
		if (transport !== "http") {
			const init = await step("initialize", {
				protocolVersion: version,
				capabilities: {},
				clientInfo: { name: "mirla", version: "1" },
			});
			if (init.status !== "completed") return init;
			const ready = await step("notifications/initialized");
			if (ready.status !== "completed") return ready;
		}
		const result = await (transport === "http"
			? step("read")
			: tool
				? step("tools/call", {
						name: "list_alerts_v1",
						arguments: { workspace, alert },
					})
				: step("resources/read", { uri }));
		if (result.status !== "completed") return result;
		requireValid(result.value);
		return { ...result, value: result.value };
	};
}
