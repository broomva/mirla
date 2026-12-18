import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { createBroker, type Receipt } from "../../packages/capabilities/broker";
import { connect } from "../../packages/capabilities/broker/connection";
import { alertProfile } from "./alerts";
import { protocol, providers } from "./index";

const caller = {
	personId: "alex",
	workspaceId: "desk",
	goalId: "review",
	sourceId: "local",
	executionId: "run",
	grantRevision: "1/2",
};
const workspace = crypto.randomUUID(),
	alert = crypto.randomUUID();
const origin = "https://provider.example.test";
const uri = `control-vivo://alerts/v1/${workspace}/${alert}`;
const createdAt = "2032-02-29T00:45:01.000123Z";
const revision = createHash("sha256")
	.update(JSON.stringify([uri, "low", "open", createdAt]))
	.digest("hex");
const item = {
	id: alert,
	reference: uri,
	level: "low",
	state: "open",
	createdAt,
	revision,
};
const page = { version: 1, workspace, items: [item], next: null };
const version = "2025-06-18";
const token = randomBytes(32).toString("base64url");

async function fixture(credential = token) {
	const receipts: Receipt[] = [];
	const broker = createBroker(
		{
			async recheck() {
				return {
					work: true,
					role: "owner",
					state: "active",
					paused: false,
					initiative: true,
					notify: false,
					expiresAt: new Date("2099-01-01"),
				};
			},
		},
		(r) => {
			receipts.push(r);
		},
	);
	const binding = {
		provider: "control-vivo",
		tenant: workspace,
		origin,
		sourceId: caller.sourceId,
		personId: caller.personId,
		subject: "reader",
		audience: "desk",
	};
	const connection = await connect(
		broker,
		caller,
		binding,
		async () => ({
			...binding,
			token: credential,
			webhookKey: randomBytes(32),
		}),
		Date.now() + 60000,
		new AbortController().signal,
	);
	if (!connection) throw Error();
	const requests: Request[] = [];
	const rpc = (id: string, result: unknown) =>
		Response.json({ jsonrpc: "2.0", id, result });
	const faults = {
		deny: false,
		serverVersion: "1.0.0" as unknown,
		serverName: "control-vivo",
		capabilities: { tools: {}, resources: {} } as unknown,
		nullReply: false,
		version,
		body: JSON.stringify(page),
		malformed: false,
		wrongId: false,
		revoked: false,
	};
	async function send(request: Request) {
		requests.push(request.clone());
		if (request.method === "GET")
			return faults.deny
				? Response.json({ error: "denied" }, { status: 403 })
				: new Response(faults.body, {
						headers: { "content-type": "application/json" },
					});
		const { id, method } = await request.json();
		if (faults.nullReply) return Response.json(null);
		if (faults.revoked)
			return Response.json({
				jsonrpc: "2.0",
				id,
				error: { code: -32001, message: "denied" },
			});
		if (method === "initialize")
			return rpc(id, {
				protocolVersion: faults.version,
				capabilities: faults.capabilities,
				serverInfo: { name: faults.serverName, version: faults.serverVersion },
			});
		if (method === "notifications/initialized")
			return new Response(null, { status: 202 });
		if (faults.deny)
			return Response.json({
				jsonrpc: "2.0",
				id,
				error: { code: -32001, message: "denied" },
			});
		const text = faults.body;
		const result =
			method === "tools/call"
				? { content: [{ type: "text", text }] }
				: { contents: [{ uri, mimeType: "application/json", text }] };
		return rpc(
			faults.wrongId ? "other" : id,
			faults.malformed ? { ...result, isError: true } : result,
		);
	}
	return { requests, receipts, connection, send, faults };
}

for (const mode of ["http", "tool", "resource"] as const) {
	test(`A30 exact scoped ${mode} read, denial and disconnect`, async () => {
		const { requests, receipts, connection, send, faults } = await fixture();
		const read = alertProfile(connection, alert, mode, send);
		expect((await read({ ...caller, workspaceId: "other" })).status).toBe(
			"denied",
		);
		expect(requests).toHaveLength(0);
		const result = await read(caller);
		expect(result).toMatchObject({
			status: "completed",
			value: item,
			receipt: receipts.at(-1)?.id,
		});
		const endpoint = `${origin}/api/provider/v1`;
		expect(requests.length).toBe(mode === "http" ? 1 : 3);
		for (const request of requests) {
			expect(request.headers.get("Authorization")).toBe(`Bearer ${token}`);
			expect(request.redirect).toBe("error");
		}
		if (mode === "http") {
			expect(requests[0].method).toBe("GET");
			expect(requests[0].url).toBe(
				`${endpoint}?workspace=${workspace}&alert=${alert}`,
			);
		} else {
			for (const request of requests) {
				expect(request.url).toBe(endpoint);
				expect(request.method).toBe("POST");
				expect(request.headers.get("MCP-Protocol-Version")).toBe(version);
			}
			const [init, ready, call] = await Promise.all(
				requests.map((r) => r.json()),
			);
			expect(init).toMatchObject({
				method: "initialize",
				params: { protocolVersion: version },
			});
			expect(ready).toEqual({
				jsonrpc: "2.0",
				method: "notifications/initialized",
				params: {},
			});
			expect(call.method).toBe(
				mode === "tool" ? "tools/call" : "resources/read",
			);
			expect(call.params).toEqual(
				mode === "tool"
					? { name: "list_alerts_v1", arguments: { workspace, alert } }
					: { uri },
			);
		}
		faults.deny = true;
		expect(await read(caller)).toEqual({ status: "denied" });
		const count = requests.length;
		connection.disconnect();
		expect((await read(caller)).status).not.toBe("completed");
		expect(requests.length).toBe(count);
		expect(JSON.stringify(receipts)).not.toContain(token);
	});
	test(`A30 ${mode} refuses unpinned or malformed evidence`, async () => {
		const { requests, connection, send, faults } = await fixture();
		const read = alertProfile(connection, alert, mode, send);
		for (const bad of [
			{ ...page, next: alert },
			{ ...page, items: [] },
			{ ...page, items: [item, item] },
			{ ...page, version: 2 },
			{ ...page, items: [{ ...item, revision: undefined }] },
			{ ...page, items: [{ ...item, createdAt: undefined }] },
			{ ...page, items: [{ ...item, state: "closed" }] },
			{ ...page, items: [{ ...item, private: "withhold" }] },
		]) {
			faults.body = JSON.stringify(bad);
			const before = requests.length;
			expect(await read(caller)).toEqual({ status: "failed" });
			expect(requests.length - before).toBe(mode === "http" ? 1 : 3);
		}
		faults.body = JSON.stringify(page).replace(
			'{"version"',
			'{"next":"cursor","version"',
		);
		expect(await read(caller)).toEqual({ status: "failed" });
		for (const bad of [
			{ ...page, workspace: crypto.randomUUID() },
			{ ...page, workspace: crypto.randomUUID(), items: [] },
			{ ...page, items: [{ ...item, id: crypto.randomUUID() }] },
			{ ...page, items: [{ ...item, reference: "other" }] },
		]) {
			faults.body = JSON.stringify(bad);
			expect(await read(caller)).toEqual({ status: "denied" });
		}
	});
}
test("A30 incompatible negotiation, malformed results and revoked initialization never fall back", async () => {
	const { connection, send, faults, requests } = await fixture();
	const read = alertProfile(connection, alert, "tool", send);
	faults.version = protocol;
	expect(await read(caller)).toEqual({ status: "failed" });
	expect(requests).toHaveLength(1);
	faults.version = version;
	faults.revoked = true;
	expect(await read(caller)).toEqual({ status: "denied" });
	expect(requests).toHaveLength(2);
	faults.revoked = false;
	faults.malformed = true;
	expect(await read(caller)).toEqual({ status: "failed" });
	faults.malformed = false;
	faults.wrongId = true;
	expect(await read(caller)).toEqual({ status: "failed" });
	expect(requests.every((r) => r.method === "POST")).toBe(true);
});
test("A30 opt-in only, default profile rejects older envelope", async () => {
	const { connection, send, requests } = await fixture();
	expect(() => alertProfile(connection, "../all", "tool", send)).toThrow();
	const client = providers(
		connection,
		origin,
		[
			{
				kind: "tool",
				name: "list_alerts_v1",
				label: "read",
				arguments: { workspace, alert },
				reference: uri,
			},
		],
		send,
	);
	expect((await client.discover(caller)).status).toBe("failed");
	expect(requests).toHaveLength(1);
	expect(requests[0].headers.get("MCP-Protocol-Version")).toBe(protocol);
});

test("A30 revocation while the result is staged withholds the item", async () => {
	const { connection, send, requests } = await fixture();
	const read = alertProfile(connection, alert, "tool", async (request) => {
		const response = await send(request);
		if (requests.length === 3) connection.disconnect();
		return response;
	});
	expect(await read(caller)).toEqual({ status: "revoked" });
	expect(requests).toHaveLength(3);
});

test("A30 even matching digests cannot excuse invalid dates or echoed credentials", async () => {
	const { connection, send, faults } = await fixture();
	for (const [state, time] of [
		["open", "2031-02-29T00:45:01.000123Z"],
		[token, createdAt],
	]) {
		const hash = createHash("sha256")
			.update(JSON.stringify([uri, item.level, state, time]))
			.digest("hex");
		faults.body = JSON.stringify({
			...page,
			items: [{ ...item, state, createdAt: time, revision: hash }],
		});
		expect(await alertProfile(connection, alert, "http", send)(caller)).toEqual(
			{ status: "failed" },
		);
	}
});

for (const mode of ["tool", "resource"] as const) {
	test(`A30 ${mode} accepts empty 202 streams and rejects any payload`, async () => {
		for (const bytes of [0, 1]) {
			let canceled = false;
			const { connection, send, requests } = await fixture();
			const read = alertProfile(connection, alert, mode, async (request) => {
				const response = await send(request);
				if (response.status !== 202) return response;
				return new Response(
					new ReadableStream<Uint8Array>({
						cancel() {
							canceled = true;
						},
						start(controller) {
							controller.enqueue(new Uint8Array(0));
							if (bytes) controller.enqueue(new Uint8Array([32]));
							else controller.close();
						},
					}),
					{ status: 202 },
				);
			});
			expect((await read(caller)).status).toBe(bytes ? "failed" : "completed");
			expect(requests).toHaveLength(bytes ? 2 : 3);
			expect(canceled).toBe(Boolean(bytes));
		}
	});
}

for (const mode of ["tool", "resource"] as const) {
	test(`A30 ${mode} rejects malformed or incompatible initialization before acknowledging`, async () => {
		const selected = mode === "tool" ? "tools" : "resources";
		for (const bad of [
			...[{}, undefined, "", "2.0.0"].map((serverVersion) => ({
				serverVersion,
			})),
			{ serverName: "other" },
			{ nullReply: true },
			{ capabilities: mode === "tool" ? { resources: {} } : { tools: {} } },
			{ capabilities: { [selected]: true } },
			{ capabilities: { [selected]: { unexpected: true } } },
		]) {
			const { connection, send, requests, faults } = await fixture();
			Object.assign(faults, bad);
			expect(await alertProfile(connection, alert, mode, send)(caller)).toEqual(
				{ status: "failed" },
			);
			expect(requests).toHaveLength(1);
		}
	});
}

test("A30 rejects invalid routes and credentials before dispatch", async () => {
	const { connection, send, requests } = await fixture();
	for (const override of [
		{ provider: "other" },
		{ tenant: "invalid" },
		{ origin: "http://provider.example.test" },
		{ origin: `${origin}/other` },
	]) {
		const binding = { ...connection.binding, ...override };
		expect(() =>
			alertProfile({ ...connection, binding }, alert, "http", send),
		).toThrow();
	}
	// @ts-expect-error Runtime guard for invalid server configuration.
	expect(() => alertProfile(connection, alert, "other", send)).toThrow();
	expect(requests).toHaveLength(0);
	for (const credential of [
		"x".repeat(42),
		"x".repeat(129),
		`${"x".repeat(43)}=`,
	]) {
		const f = await fixture(credential);
		expect(
			await alertProfile(f.connection, alert, "tool", f.send)(caller),
		).toEqual({ status: "failed" });
		expect(f.requests).toHaveLength(0);
	}
});

test("A30 distinguishes authorization errors from incompatible RPC errors", async () => {
	const { connection } = await fixture();
	const unauthorized = alertProfile(
		connection,
		alert,
		"http",
		async () => new Response(null, { status: 401 }),
	);
	expect(await unauthorized(caller)).toEqual({ status: "denied" });
	for (const error of [
		{ code: -32002, message: "denied" },
		{ code: -32001, message: "unavailable" },
		{ code: -32001, message: "denied", data: {} },
	]) {
		const read = alertProfile(connection, alert, "tool", async (request) => {
			const { id } = await request.json();
			return Response.json({ jsonrpc: "2.0", id, error });
		});
		expect(await read(caller)).toEqual({ status: "failed" });
	}
});

test("A30 bounds empty stream chunks before the item request", async () => {
	for (const count of [32, 33]) {
		for (const status of [200, 202]) {
			const { connection, send, requests } = await fixture();
			let canceled = false;
			const read = alertProfile(
				connection,
				alert,
				"resource",
				async (request) => {
					const response = await send(request);
					if (response.status !== status) return response;
					const payload = await response.bytes();
					const body = new ReadableStream<Uint8Array>({
						start(controller) {
							for (let i = 0; i < count; i++)
								controller.enqueue(new Uint8Array(0));
							if (payload.length) controller.enqueue(payload);
							if (count === 33) controller.enqueue(new Uint8Array(0));
							controller.close();
						},
						cancel() {
							canceled = true;
						},
					});
					return new Response(body, {
						status,
						headers: { "content-type": "application/json" },
					});
				},
			);
			expect((await read(caller)).status).toBe(
				count === 32 ? "completed" : "failed",
			);
			expect(requests.length).toBe(count === 32 ? 3 : status === 200 ? 1 : 2);
			expect(canceled).toBe(count === 33);
		}
	}
});
