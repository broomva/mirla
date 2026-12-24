import { expect, test } from "bun:test";
import { createHmac, randomBytes } from "node:crypto";
import { SQL } from "bun";
import { createBroker, type Receipt } from "../../packages/capabilities/broker";
import { connect } from "../../packages/capabilities/broker/connection";
import { Events } from "../../packages/commitments/events";
import { type Execution, ExecutionDenied } from "../../packages/identity";
import { subscription } from "./events";
import { providers } from "./index";

const execution: Execution = {
	personId: "alex",
	workspaceId: "desk",
	goalId: "report",
	sourceId: "weather",
	executionId: "run",
	grantRevision: "1/2",
};
const token = crypto.randomUUID();
const webhookKey = randomBytes(32);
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
async function open(e = execution, tenant = "north") {
	const binding = {
		provider: e.sourceId ?? "",
		origin: `https://${e.sourceId}.example.test`,
		sourceId: e.sourceId ?? "",
		personId: e.personId,
		tenant: "north",
		subject: "external-user",
		audience: "desk-watch",
	};
	return connect(
		broker,
		e,
		binding,
		async () => ({ ...binding, tenant, token, webhookKey }),
		Date.now() + 60000,
		new AbortController().signal,
	);
}

async function fixture(provider: string) {
	const e = { ...execution, sourceId: provider };
	const connection = await open(e);
	if (!connection) throw Error();
	const calls: string[] = [];
	const row = {
		provider,
		tenant: "north",
		subject: "external-user",
		version: 1,
		reference: "forecast",
		revision: "1",
		asOf: "2032-01-02T00:00:00.000Z",
		text: "12",
		private: token,
	};
	const state = {
		offline: false,
		malformed: undefined as unknown,
		contentType: "application/json",
		isError: undefined as unknown,
		paginated: false,
		drift: false,
		forbidden: false,
		cancelled: 0,
		removed: false,
		wait: async (_signal: AbortSignal) => {},
	};
	const uri = `report://${provider}/forecast`;
	const client = providers(
		connection,
		`https://${provider}.example.test/mcp`,
		[
			{
				kind: "tool",
				name: "lookup",
				arguments: { station: "valley" },
				label: "Forecast",
				reference: "forecast",
			},
			{ kind: "resource", uri, label: "Bulletin", reference: "forecast" },
			{
				kind: "http",
				path: "/v1/report",
				label: "Export",
				reference: "forecast",
			},
		],
		async (request) => {
			if (
				request.redirect !== "error" ||
				request.headers.get("authorization") !== `Bearer ${token}` ||
				new URL(request.url).hostname !== `${provider}.example.test`
			)
				throw Error();
			calls.push(request.method);
			if (state.offline) throw Error(token);
			await state.wait(request.signal);
			if (state.forbidden)
				return new Response(
					new ReadableStream({
						cancel() {
							state.cancelled++;
						},
					}),
					{ status: 403 },
				);
			if (request.method === "GET") {
				if (!state.paginated)
					return Response.json(row, {
						headers: { "content-type": state.contentType },
					});
				return new URL(request.url).searchParams.get("cursor") === "part2"
					? Response.json({
							...row,
							text: "2",
							revision: state.drift ? "2" : row.revision,
						})
					: Response.json({ ...row, text: "1", nextCursor: "part2" });
			}
			const { id, method, params } = await request.json();
			if (
				request.headers.get("Mcp-Method") !== method ||
				request.headers.get("MCP-Protocol-Version") !== "2026-07-28" ||
				params._meta["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28"
			)
				throw Error();
			const reply = (data: object) =>
				Response.json({
					jsonrpc: "2.0",
					id,
					result: { resultType: "complete", ...data },
				});
			const inputSchema = { type: "object" };
			if (method === "tools/list")
				return params.cursor === "second"
					? reply({
							tools: state.removed ? [] : [{ name: "lookup", inputSchema }],
						})
					: reply({
							tools: [
								{
									name: "send",
									description: token,
									inputSchema,
									annotations: { readOnlyHint: true },
								},
							],
							nextCursor: "second",
						});
			if (method === "resources/list")
				return reply({ resources: [{ name: "forecast", uri }] });
			const text = JSON.stringify(
				state.malformed === undefined ? row : state.malformed,
			);
			if (
				method === "resources/read" &&
				params.uri === uri &&
				request.headers.get("Mcp-Name") === uri
			)
				return reply({ contents: [{ uri, text }] });
			if (
				method === "tools/call" &&
				params.arguments.station === "valley" &&
				request.headers.get("Mcp-Name") === "lookup"
			)
				return reply({
					isError: state.isError,
					content: [{ type: "text", text }],
				});
			throw Error();
		},
	);
	const catalog = await client.discover(e);
	if (catalog.status !== "completed") throw Error(catalog.status);
	expect(catalog.value.map((c) => c.label)).toEqual([
		"Forecast",
		"Bulletin",
		"Export",
	]);
	expect(JSON.stringify(catalog)).not.toContain(token);
	return {
		connection,
		client,
		calls,
		e,
		row,
		state,
		handles: catalog.value.map((c) => c.handle),
	};
}

test("A29/A30 trusted registration, isolated tenants and the same evidence over three read routes", async () => {
	expect(await open(execution, "south")).toBeNull();
	const { client, e, handles, row, calls, state } = await fixture("weather");
	const snapshots = [];
	for (const handle of handles) {
		const before = calls.length;
		expect(
			(await client.read({ ...e, workspaceId: "other" }, handle)).status,
		).toBe("denied");
		expect(calls.length).toBe(before);
		const result = await client.read(e, handle);
		if (result.status !== "completed") throw Error();
		snapshots.push(result.value);
		row.tenant = "south";
		expect((await client.read(e, handle)).status).toBe("denied");
		row.tenant = "north";
	}
	expect(snapshots[1]).toEqual(snapshots[0]);
	expect(snapshots[2]).toEqual(snapshots[0]);
	expect(JSON.stringify([receipts, snapshots])).not.toContain(token);
	for (const malformed of [
		null,
		[],
		1,
		{},
		...["provider", "tenant", "subject", "reference"].flatMap((field) => [
			{ ...row, [field]: undefined },
			{ ...row, [field]: 42 },
		]),
	]) {
		state.malformed = malformed;
		expect((await client.read(e, handles[0])).status).toBe("failed");
	}
	state.malformed = undefined;
	for (const flag of [null, 0, "", true]) {
		state.isError = flag;
		expect((await client.read(e, handles[0])).status).toBe("failed");
	}
	state.isError = false;
	expect((await client.read(e, handles[0])).status).toBe("completed");
	row.text = token;
	expect((await client.read(e, handles[0])).status).toBe("failed");
	row.version = 2;
	row.text = "13";
	expect((await client.read(e, handles[2])).status).toBe("failed");
	state.offline = true;
	const before = calls.length;
	expect((await client.read(e, handles[0])).status).toBe("failed");
	expect(calls.length).toBe(before + 1);
	state.offline = false;
	state.removed = true;
	const refresh = await client.discover(e);
	expect(
		refresh.status === "completed" && refresh.value.map((c) => c.kind),
	).toEqual(["resource", "http"]);
	expect((await client.read(e, handles[0])).status).toBe("denied");
	client.disconnect();
});

test("A30 a completed read may return no value", async () => {
	const connection = await open();
	if (!connection) throw Error();
	const result = await connection.read(
		execution,
		"event",
		async () => undefined,
	);
	expect(result.status).toBe("completed");
	connection.disconnect();
});

test("A30 JSON media types allow case and whitespace variations", async () => {
	const { client, handles, state, e } = await fixture("archive");
	for (const type of [
		"Application/JSON; charset=utf-8",
		"application/json ; charset=utf-8",
	]) {
		state.contentType = type;
		expect((await client.read(e, handles[2])).status).toBe("completed");
	}
	state.contentType = "application/jsonp";
	expect((await client.read(e, handles[2])).status).toBe("failed");
	client.disconnect();
});

test("A30 paginated exports pin one revision and transport denials never fall back", async () => {
	const { client, handles, state, e, calls } = await fixture("archive");
	state.paginated = true;
	const result = await client.read(e, handles[2]);
	expect(result.status === "completed" && result.value.text).toBe("12");
	state.drift = true;
	expect((await client.read(e, handles[2])).status).toBe("failed");
	state.forbidden = true;
	for (const handle of handles) {
		const before = calls.length;
		expect((await client.read(e, handle)).status).toBe("denied");
		expect(calls.length).toBe(before + 1);
	}
	expect(state.cancelled).toBe(handles.length);
	client.disconnect();
});

test("A31 aborting a transport during disconnect revokes the pending read", async () => {
	const { client, handles, state, e } = await fixture("archive");
	const started = Promise.withResolvers<void>();
	state.wait = async (signal) => {
		started.resolve();
		await new Promise<void>((_, reject) =>
			signal.addEventListener("abort", () => reject(signal.reason), {
				once: true,
			}),
		);
	};
	const pending = client.read(e, handles[2]);
	await started.promise;
	client.disconnect();
	expect((await pending).status).toBe("revoked");
});
test("A29/A31/A33 compare conflicting dated snapshots, correct a local draft and disconnect mid-read", async () => {
	const first = await fixture("weather"),
		second = await fixture("observatory");
	async function lookup(f: typeof first) {
		const result = await f.client.read(f.e, f.handles[0]);
		if (result.status !== "completed") throw Error();
		return result.value;
	}
	const a = await lookup(first);
	second.row.text = "17";
	second.row.asOf = "2032-01-03T00:00:00.000Z";
	const b = await lookup(second);
	expect(a.text).not.toBe(b.text);
	expect(b.asOf > a.asOf).toBeTrue();
	second.row.revision = "2";
	second.row.text = "15";
	const correction = await lookup(second);
	expect(correction.sha256).not.toBe(b.sha256);
	const cache = new Map([[correction.sha256, correction]]);
	let hits = 0;
	const cachedRead = () =>
		second.connection.read(second.e, "cache", async () => {
			hits++;
			return cache.get(correction.sha256);
		});
	expect(await cachedRead()).toMatchObject({
		status: "completed",
		value: correction,
	});
	const progress = JSON.stringify({
		draft: `Provisional midpoint: ${(Number(a.text) + Number(correction.text)) / 2}`,
		sources: [a, b, correction].map(({ sha256, ...snapshot }) => {
			expect(
				new Bun.CryptoHasher("sha256")
					.update(JSON.stringify(snapshot))
					.digest("hex"),
			).toBe(sha256);
			const { provider, reference, asOf, revision } = snapshot;
			return { provider, reference, asOf, revision, sha256 };
		}),
	});
	const started = Promise.withResolvers<AbortSignal>(),
		release = Promise.withResolvers<void>();
	second.state.wait = async (signal) => {
		started.resolve(signal);
		await release.promise;
	};
	const pending = second.client.read(second.e, second.handles[1]);
	const signal = await started.promise;
	second.client.disconnect();
	release.resolve();
	expect(signal.aborted).toBeTrue();
	expect((await pending).status).toBe("revoked");
	expect((await cachedRead()).status).not.toBe("completed");
	expect(hits).toBe(1);
	const before = second.calls.length;
	for (const handle of second.handles)
		expect((await second.client.read(second.e, handle)).status).toBe("denied");
	expect(second.calls.length).toBe(before);
	expect(await lookup(first)).toEqual(a);
	first.client.disconnect();
	expect(JSON.parse(progress).draft).toBe("Provisional midpoint: 13.5");
	expect(progress).not.toContain(token);
	expect(progress).not.toContain(second.handles[0]);
});

const socket = process.env.MIRLA_TEST_SOCKET;
if (socket && !socket.startsWith("/")) throw Error("Local socket required");
test.skipIf(!socket)(
	"A30 authenticate before dispatch, deduplicate across restarts and reconcile missing revisions",
	async () => {
		const database = `providers_${crypto.randomUUID().replaceAll("-", "")}`;
		const options = { path: socket, username: "synthetic", port: 5432 };
		const admin = new SQL({ ...options, database: "postgres" });
		await admin`create database ${admin(database)}`.simple();
		const db = new SQL({ ...options, database });
		try {
			for (const path of [
				"identity/migrations/001_identity",
				"billing/migrations/002_billing",
				"commitments/goals/migrations/005_goals",
				"commitments/events/migrations/007_events",
				"commitments/goals/migrations/008_event_order",
			])
				await db.file(`${import.meta.dir}/../../packages/${path}.sql`);
			await db`insert into "user"(id,name,email,"emailVerified") values('alex','Alex','alex@example.test',true);
		insert into "session"(id,"expiresAt",token,"updatedAt","userId") values('web','2099-01-01','test',now(),'alex');
		insert into identity_person(person_id,work,initiative) values('alex',true,true);
		insert into identity_workspace(workspace_id,work,initiative) values('desk',true,true);
		insert into identity_member(person_id,workspace_id,role) values('alex','desk','owner');
		insert into identity_goal(person_id,workspace_id,goal_id,work,initiative,expires_at) values('alex','desk','report',true,true,'2099-01-01');
		insert into identity_source(person_id,workspace_id,goal_id,source_id) values('alex','desk','report','weather')`.simple();
			const [row] =
				await db`insert into identity_execution(person_id,workspace_id,goal_id,source_id,grant_revision,session_id)
		select person_id,workspace_id,goal_id,source_id,concat_ws('/',a.revision,s.revision),'web' from identity_authority a join identity_source s using(person_id,workspace_id,goal_id)
		returning execution_id as "executionId",grant_revision as "grantRevision"`;
			const e = { ...execution, ...row };
			const key = randomBytes(32);
			const events = new Events(db, () => key);
			await events.book(e, {
				kind: "discovery",
				key: "forecast",
				resource: "forecast",
				cursor: 0,
				revision: null,
				reason: "Update",
				expiresAt: new Date(Date.now() + 60000),
			});
			const connection = await open(e);
			if (!connection) throw Error();
			const receive = subscription(connection, events, key, "forecast");
			function signed(
				cursor: number,
				extra = {},
				offset = 0,
				timestamp = "2032-01-01T00:00:00.000Z",
			) {
				const body = JSON.stringify({
					type: "resource.changed",
					timestamp,
					data: {
						provider: "weather",
						tenant: "north",
						subject: "external-user",
						audience: "desk-watch",
						source: "weather",
						resource: "forecast",
						cursor,
						revision: cursor,
						...extra,
					},
				});
				const id = `event_${cursor}`,
					time = String(Math.floor(Date.now() / 1000) + offset);
				const sig = createHmac("sha256", webhookKey)
					.update(`${id}.${time}.${body}`)
					.digest("base64");
				return [
					new Headers({
						"webhook-id": id,
						"webhook-timestamp": time,
						"webhook-signature": `v1,${sig}`,
					}),
					body,
				] as const;
			}
			const [headers, body] = signed(1);
			for (const args of [
				signed(1, { tenant: "other" }),
				signed(1, { audience: "other" }),
				signed(1, { provider: "other" }),
				signed(1, { revision: 2 }),
				signed(1, {}, -600),
				[headers, `${body} `] as const,
			])
				expect((await receive(...args)).status).toBe("failed");
			expect(await events.discover(e)).toBeNull();
			const remaining = 16384 - Buffer.byteLength(signed(1, { note: "" })[1]);
			const note =
				"界".repeat(Math.floor(remaining / 3)) + "a".repeat(remaining % 3);
			const oversized = signed(1, { note: `${note}a` });
			expect(oversized[1].length).toBeLessThan(16384);
			expect((await receive(...oversized)).status).toBe("denied");
			const accepted = await receive(...signed(1, { note }));
			expect(
				accepted.status === "completed" && accepted.value.wakes.length,
			).toBe(1);
			expect((await events.discover(e))?.cursor).toBe(1);
			const restart = subscription(
				connection,
				new Events(db, () => key),
				key,
				"forecast",
			);
			for (const timestamp of [
				"2032-01-01T00:00:00Z",
				"2032-01-01T00:00:00.000000Z",
				"2031-12-31T19:00:00-05:00",
			]) {
				const replay = await restart(...signed(1, {}, 1, timestamp));
				expect(replay.status === "completed" && replay.value.wakes).toEqual([]);
			}
			for (const invalid of [
				"2032-02-31T00:00:00Z",
				"2032-01-01T24:00:00Z",
				"2032-01-01T00:00:00",
				"2032-01-01T00:00:00.000001Z",
			]) {
				expect((await receive(...signed(2, {}, 0, invalid))).status).toBe(
					"failed",
				);
			}
			expect(await events.discover(e)).toBeNull();
			const gap = await receive(...signed(3));
			expect(gap.status === "completed" && gap.value.gaps[0].missing).toBe(2);
			expect(await events.discover(e)).toBeNull();
			await receive(...signed(2));
			const claimed = await events.discover(e);
			if (!claimed) throw Error("Missing reconciled update");
			expect(claimed.cursor).toBe(3);
			expect(claimed.notifyAllowed).toBe(false);
			expect(
				(await events.evidence(e, claimed.batch)).changes.map((c) => c.version),
			).toEqual([2, 3]);

			// Leave a second update unclaimed when the source is withdrawn.
			const queued = await restart(...signed(4));
			expect(queued.status === "completed" && queued.value.wakes.length).toBe(
				1,
			);
			await db`update identity_source set active=false`;
			const recovered = new Events(db, () => key);
			await expect(recovered.discover(e)).rejects.toThrow(ExecutionDenied);
			await expect(recovered.evidence(e, claimed.batch)).rejects.toThrow(
				ExecutionDenied,
			);
			expect((await receive(...signed(5))).status).toBe("failed");
			connection.disconnect();
			expect((await receive(...signed(5))).status).toBe("denied");
			expect(await db`select event_id from personal_change`).toHaveLength(4);
		} finally {
			await db.close();
			await admin`drop database ${admin(database)}`.simple();
			await admin.close();
		}
	},
);

test("PA-15/20 reject ambiguous routes before provider registration or transport", async () => {
	const connection = await open();
	if (!connection) throw Error();
	let calls = 0;
	const send = async () => {
		calls++;
		return new Response();
	};
	const base = connection.binding.origin;
	try {
		for (const path of [
			"/reports/../export",
			"/v1/$batch",
			"/v1//export",
			"/v1/%2e%2e/export",
			"/v1/%24batch",
			"/v1/%62atch",
			"/v1/reports?",
		]) {
			expect(() =>
				providers(
					connection,
					`${base}/mcp`,
					[{ kind: "http", path, label: "report", reference: "report" }],
					send,
				),
			).toThrow();
			expect(() => providers(connection, `${base}${path}`, [], send)).toThrow();
		}
		expect(() =>
			providers(
				connection,
				`${base}/mcp`,
				[
					{
						kind: "tool",
						name: "a,b",
						arguments: {},
						label: "bad",
						reference: "bad",
					},
				],
				send,
			),
		).toThrow();
		expect(() =>
			providers(
				connection,
				`${base}/mcp`,
				[
					{
						kind: "resource",
						uri: "https://weather.example.test/a,b",
						label: "bad",
						reference: "bad",
					},
				],
				send,
			),
		).toThrow();
		expect(calls).toBe(0);
	} finally {
		connection.disconnect();
	}
});

test("PA-15/20 provider readPage denies redirected and 3xx responses and cancels body", async () => {
	const connection = await open();
	if (!connection) throw Error();
	const base = connection.binding.origin;
	try {
		let cancelled3xx = false;
		const send3xx = async () =>
			new Response(
				new ReadableStream({
					cancel() {
						cancelled3xx = true;
					},
				}),
				{
					status: 302,
					headers: { Location: "https://evil.example/steal" },
				},
			);
		const provider3xx = providers(
			connection,
			`${base}/mcp`,
			[
				{
					kind: "http",
					path: "/reports",
					label: "report",
					reference: "report",
				},
			],
			send3xx,
		);
		const listed3xx = await provider3xx.discover(execution);
		if (listed3xx.status !== "completed" || !listed3xx.value[0]) throw Error();
		expect(
			(await provider3xx.read(execution, listed3xx.value[0].handle)).status,
		).toBe("denied");
		expect(cancelled3xx).toBe(true);

		let cancelledRedirected = false;
		const sendRedirected = async () => {
			const response = new Response(
				new ReadableStream({
					cancel() {
						cancelledRedirected = true;
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
			Object.defineProperty(response, "redirected", { value: true });
			return response;
		};
		const providerRedirected = providers(
			connection,
			`${base}/mcp`,
			[
				{
					kind: "http",
					path: "/reports",
					label: "report",
					reference: "report",
				},
			],
			sendRedirected,
		);
		const listedRedirected = await providerRedirected.discover(execution);
		if (listedRedirected.status !== "completed" || !listedRedirected.value[0])
			throw Error();
		expect(
			(
				await providerRedirected.read(
					execution,
					listedRedirected.value[0].handle,
				)
			).status,
		).toBe("denied");
		expect(cancelledRedirected).toBe(true);

		let cancelledOpaque = false;
		const sendOpaque = async () => {
			const response = new Response(
				new ReadableStream({
					cancel() {
						cancelledOpaque = true;
					},
				}),
				{ status: 200, headers: { "Content-Type": "application/json" } },
			);
			Object.defineProperty(response, "type", { value: "opaqueredirect" });
			return response;
		};
		const providerOpaque = providers(
			connection,
			`${base}/mcp`,
			[
				{
					kind: "http",
					path: "/reports",
					label: "report",
					reference: "report",
				},
			],
			sendOpaque,
		);
		const listedOpaque = await providerOpaque.discover(execution);
		if (listedOpaque.status !== "completed" || !listedOpaque.value[0])
			throw Error();
		expect(
			(await providerOpaque.read(execution, listedOpaque.value[0].handle))
				.status,
		).toBe("denied");
		expect(cancelledOpaque).toBe(true);
	} finally {
		connection.disconnect();
	}
});
