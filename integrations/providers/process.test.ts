import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import { createBroker, type Receipt } from "../../packages/capabilities/broker";
import {
	type Binding,
	connect,
} from "../../packages/capabilities/broker/connection";
import type { Execution } from "../../packages/identity";
import { providers } from "./index";
import type { ChildMsg, ParentMsg, Profile, Req } from "./synthetic-provider";

const SCRIPT = resolve(import.meta.dir, "synthetic-provider.ts");
const ENV = { TZ: "UTC", LC_ALL: "C", MIRLA_SYNTHETIC: "1" };
const ENV_KEYS = Object.keys(ENV).sort();
const KEY = randomBytes(32);
const keyEncodings = [
	KEY.toString("hex"),
	KEY.toString("base64"),
	KEY.toString("base64url"),
	JSON.stringify([...KEY]), // Includes the data array in Buffer.toJSON().
	JSON.stringify(new Uint8Array(KEY)),
];
type Route = Parameters<typeof providers>[2][number];
type Client = ReturnType<typeof providers>;
type Slot<T> = [(v: T) => void, (e: unknown) => void];
type ResMsg = Extract<ChildMsg, { op: "res" }>;

const at = (
	name: string,
	scope: string,
	label: string,
	reference: string,
): Route => ({ kind: "tool", name, arguments: { scope }, label, reference });
const ah = (path: string, label: string, reference: string): Route => ({
	kind: "http",
	path,
	label,
	reference,
});
const PAIR = [
	at("read_north", "north", "Tool", "brief"),
	ah("/v1/north/brief", "Http", "brief"),
];
const NORTH = [
	...PAIR,
	at("read_south", "south", "CrossTool", "south-brief"),
	ah("/v1/south/brief", "CrossHttp", "south-brief"),
	at("read_leak", "north", "LeakTool", "brief"),
	ah("/v1/north/leak", "LeakHttp", "brief"),
];
const SOUTH = [
	at("read_south", "south", "SouthTool", "south-brief"),
	ah("/v1/south/brief", "SouthHttp", "south-brief"),
];
const BEACON: Route[] = [
	{
		kind: "tool",
		name: "fetch_brief",
		arguments: { zone: "harbor" },
		label: "Summary",
		reference: "alt-brief",
	},
];

let work = true;
const receipts: Receipt[] = [];
const broker = createBroker(
	{
		recheck: async () => ({
			work,
			role: "owner",
			state: "active",
			paused: false,
			initiative: true,
			notify: false,
			expiresAt: new Date("2099-01-01T00:00:00.000Z"),
		}),
	},
	(r) => void receipts.push(r),
);
const exec = (over: Partial<Execution> = {}): Execution => ({
	personId: "alex",
	workspaceId: "desk",
	goalId: "briefing",
	sourceId: "atlas",
	executionId: "exec-1",
	grantRevision: "1/1",
	agentId: "mirla",
	agentRevision: "1",
	...over,
});

function bounded<T>(p: Promise<T>, label: string, ms = 5_000) {
	let t: ReturnType<typeof setTimeout> | undefined;
	const cap = new Promise<never>((_, rej) => {
		t = setTimeout(() => rej(new Error(`Timeout: ${label}`)), ms);
		t.unref();
	});
	return Promise.race([p, cap]).finally(() => clearTimeout(t));
}

function isChildMessage(value: unknown): value is ChildMsg {
	if (!value || typeof value !== "object") return false;
	const m = value as Record<string, unknown>;
	if (m.op === "ready")
		return (
			Number.isSafeInteger(m.pid) &&
			Array.isArray(m.env) &&
			m.env.every((k) => typeof k === "string")
		);
	if (m.op === "held" || m.op === "cancelled" || m.op === "released")
		return Number.isSafeInteger(m.val);
	return (
		m.op === "res" &&
		Number.isSafeInteger(m.id) &&
		Number.isSafeInteger(m.reqs) &&
		(m.method === "GET" || m.method === "POST") &&
		typeof m.body === "string" &&
		typeof m.status === "number" &&
		Number.isInteger(m.status) &&
		m.status >= 200 &&
		m.status <= 599
	);
}

test("A30 IPC responses require an explicit HTTP status", () => {
	const reply = { op: "res", id: 1, reqs: 1, method: "GET", body: "{}" };
	expect(isChildMessage(reply)).toBeFalse();
	for (const status of [null, "200", 199, 200.5, 600])
		expect(isChildMessage({ ...reply, status })).toBeFalse();
	expect(isChildMessage({ ...reply, status: 200 })).toBeTrue();
});

async function spawnProvider(profile: Profile, withSouth = false) {
	const north = crypto.randomUUID();
	const south = withSouth ? crypto.randomUUID() : undefined;
	const origin = `https://${profile}.example.test`;
	let child: ReturnType<typeof Bun.spawn> | null = null;
	let seq = 1;
	const pending = new Map<number, Slot<ResMsg>>();
	const ev = new Map<string, number | Slot<number>>();
	const post = (m: ParentMsg) => {
		if (!child) throw new Error("Provider process unavailable");
		child.send(m);
	};
	const waitFor = (op: "ready" | "held" | "cancelled" | "released") => {
		const s = ev.get(op);
		if (typeof s === "number") {
			ev.delete(op);
			return Promise.resolve(s);
		}
		return bounded(
			new Promise<number>((ok, f) => ev.set(op, [ok, f])),
			op,
		).finally(() => {
			if (Array.isArray(ev.get(op))) ev.delete(op);
		});
	};
	async function start(rev: string) {
		const p = Bun.spawn(
			[process.execPath, "--no-env-file", SCRIPT, profile, rev],
			{
				env: ENV,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
				ipc(raw: unknown) {
					if (child !== p) return;
					if (!isChildMessage(raw)) {
						p.kill();
						return;
					}
					const m = raw;
					if (m.op === "res") {
						self.reqs = m.reqs;
						self.trace.push([m.method, m.status, m.body.includes(north)]);
						const w = pending.get(m.id);
						if (w) {
							pending.delete(m.id);
							w[0](m);
						} else self.lateDiscarded++;
						return;
					}

					const val = m.op === "ready" ? m.pid : m.val;
					if (m.op === "ready") self.env = m.env;
					const s = ev.get(m.op);
					if (Array.isArray(s)) {
						ev.delete(m.op);
						s[0](val);
					} else ev.set(m.op, val);
				},
			},
		);
		child = p;
		self.pid = p.pid;
		void p.exited.then(() => {
			if (child !== p) return;
			child = null;
			self.pid = null;
			self.reqs = 0;
			const e = new Error("Provider process unavailable");
			for (const [, f] of pending.values()) f(e);
			pending.clear();
			for (const v of ev.values()) if (Array.isArray(v)) v[1](e);
			ev.clear();
		});
		expect(await waitFor("ready")).toBe(p.pid);
		post({ op: "init", north, south });
		return p.pid;
	}
	const stop = (mode: "shutdown" | "crash" | "sigkill") => {
		const p = child;
		if (!p) return Promise.resolve(null);
		if (mode === "sigkill") p.kill("SIGKILL");
		else
			try {
				p.send({ op: mode } satisfies ParentMsg);
			} catch {}
		return bounded(p.exited, mode, 1_500).catch(() => {
			p.kill("SIGKILL");
			return bounded(p.exited, "sigkill", 1_500);
		});
	};
	const self = {
		profile,
		origin,
		tokens: { north, south },
		secrets: [north, ...(south ? [south] : [])],
		pid: null as number | null,
		env: [] as string[],
		dispatches: 0,
		reqs: 0,
		trace: [] as [
			method: string,
			status: number,
			containsNorthToken: boolean,
		][],
		lateDiscarded: 0,
		hold: (ignoreCancel = false) => post({ op: "hold", ignoreCancel }),
		waitFor,
		release: () => {
			post({ op: "release" });
			return waitFor("released");
		},
		async send(req: Request) {
			if (req.redirect !== "error") throw new Error("Redirect must be error");
			if (req.signal.aborted) throw req.signal.reason ?? new Error("Aborted");
			if (!child) throw new Error("Provider process unavailable");
			const target = child;
			const tuple: Req = [
				req.method,
				req.url,
				Object.fromEntries(req.headers),
				req.method === "POST" ? await req.text() : null,
			];
			req.signal.throwIfAborted();
			if (child !== target) throw new Error("Provider process unavailable");
			const id = seq++;
			let onAbort: (() => void) | undefined;
			const p = new Promise<ResMsg>((ok, fail) => {
				pending.set(id, [ok, fail]);
				onAbort = () => {
					pending.delete(id);
					if (child)
						try {
							post({ op: "cancel", id });
						} catch {}
					fail(req.signal.reason ?? new Error("Aborted"));
				};
				req.signal.addEventListener("abort", onAbort, { once: true });
				post({ op: "req", id, req: tuple });
				self.dispatches++;
			});
			const m = await bounded(p, "res").finally(() => {
				if (onAbort) req.signal.removeEventListener("abort", onAbort);
				pending.delete(id);
			});
			return new Response(m.body, {
				status: m.status,
				headers: { "content-type": "application/json" },
			});
		},
		stop,
		restart: async (rev: string) => {
			await stop("shutdown");
			return start(rev);
		},
		close: async () => void (await stop("shutdown")),
	};
	try {
		await start("1");
		return self;
	} catch (error) {
		await self.close();
		throw error;
	}
}
type Proc = Awaited<ReturnType<typeof spawnProvider>>;

async function pair() {
	const atlas = await spawnProvider("atlas");
	try {
		return [atlas, await spawnProvider("beacon")] as const;
	} catch (error) {
		await atlas.close();
		throw error;
	}
}

function openConn(
	p: Proc,
	c: Execution,
	tenant: "north" | "south" = "north",
	verified = tenant,
) {
	const token = tenant === "south" ? (p.tokens.south ?? "") : p.tokens.north;
	const b: Binding = {
		personId: c.personId,
		sourceId: c.sourceId ?? p.profile,
		provider: p.profile,
		origin: p.origin,
		tenant,
		subject: p.profile === "beacon" ? "ext-north-alt" : `ext-${tenant}`,
		audience: `watch-${c.executionId}`,
	};
	const v = async () => ({ ...b, tenant: verified, token, webhookKey: KEY });
	return connect(
		broker,
		c,
		b,
		v,
		Date.now() + 60_000,
		new AbortController().signal,
	);
}

async function mount(
	p: Proc,
	c: Execution,
	routes: readonly Route[],
	tenant: "north" | "south" = "north",
) {
	const conn = await openConn(p, c, tenant);
	if (!conn) throw new Error("Expected connection");
	const client = providers(conn, `${p.origin}/mcp`, routes, p.send);
	const cat = await client.discover(c);
	if (cat.status !== "completed") throw new Error(cat.status);
	const handle = (label: string) => {
		const hit = cat.value.find((e) => e.label === label);
		if (!hit) throw new Error(`Missing ${label}`);
		return hit.handle;
	};
	return { client, catalog: cat.value, handle };
}

async function readOk(c: Client, e: Execution, id: string) {
	const r = await c.read(e, id);
	expect(r.status).toBe("completed");
	if (r.status !== "completed") throw new Error(r.status);
	return r.value;
}

async function solveWithProvider(c: Client, e: Execution, label: string) {
	const cat = await c.discover(e);
	if (cat.status !== "completed") throw new Error(cat.status);
	const hit = cat.value.find((x) => x.label === label);
	if (!hit) throw new Error(`Missing ${label}`);
	return {
		catalog: cat.value,
		handle: hit.handle,
		evidence: await readOk(c, e, hit.handle),
	};
}

const clean = (val: unknown, secrets: readonly string[]) => {
	const text = JSON.stringify(val);
	// Never print the offending payload or key on assertion failure.
	if ([...secrets, ...keyEncodings].some((secret) => text.includes(secret)))
		throw Error("Private test material in public evidence");
};

test("A30 reject serialized webhook keys in synthetic evidence", () => {
	for (const value of [
		KEY,
		new Uint8Array(KEY),
		[...KEY],
		KEY.toString("hex"),
		KEY.toString("base64"),
		KEY.toString("base64url"),
	]) {
		expect(() => clean({ nested: [value] }, [])).toThrow(
			"Private test material",
		);
	}
});

test("A29 disjoint subprocesses, minimal env, cleanup and same-caller substitution", async () => {
	const draft = { notes: ["Owner-only draft"], summary: "" };
	const [pA, pB] = await pair();
	try {
		expect(pA.pid).not.toBe(process.pid);
		expect(pB.pid).not.toBe(process.pid);
		expect(pA.pid).not.toBe(pB.pid);
		expect([pA.env, pB.env]).toEqual([ENV_KEYS, ENV_KEYS]);
		for (const k of ["HOME", "PATH", "USER", "SHELL", "SSH_AUTH_SOCK"])
			expect(pA.env.includes(k) || pB.env.includes(k)).toBeFalse();

		const cA = exec({ sourceId: "atlas", executionId: "run-a" });
		const connA = await openConn(pA, cA);
		if (!connA) throw new Error("Expected atlas");
		const clA = providers(
			connA,
			`${pA.origin}/mcp`,
			[at("read_north", "north", "Summary", "brief")],
			pA.send,
		);
		const first = await solveWithProvider(clA, cA, "Summary");
		expect(first.catalog.map((c) => c.label)).toEqual(["Summary"]);
		draft.summary = first.evidence.text;
		expect(draft.summary).toBe("atlas-north-r1");
		clA.disconnect();
		const dA = pA.dispatches;
		expect(await clA.read(cA, first.handle)).toEqual({ status: "denied" });
		expect(pA.dispatches).toBe(dA);

		const cB = exec({ sourceId: "beacon", executionId: "run-b" });
		const connB = await openConn(pB, cB);
		if (!connB) throw new Error("Expected beacon");
		const clB = providers(connB, `${pB.origin}/mcp`, BEACON, pB.send);
		const second = await solveWithProvider(clB, cB, "Summary");
		expect(second.evidence.provider).toBe("beacon");
		expect(second.evidence.text).toBe("beacon-north-r1");
		expect(second.evidence.sha256).not.toBe(first.evidence.sha256);
		const dB = pB.dispatches;
		expect(await clB.read(cB, first.handle)).toEqual({ status: "denied" });
		expect(pB.dispatches).toBe(dB);
		draft.summary = second.evidence.text;
		expect(draft).toEqual({
			summary: "beacon-north-r1",
			notes: ["Owner-only draft"],
		});
		clean(draft, [first.handle, second.handle, ...pA.secrets, ...pB.secrets]);
		clB.disconnect();

		await pA.close();
		await pA.close();
		await pB.close();
		expect([pA.pid, pB.pid]).toEqual([null, null]);
		const req = new Request(`${pA.origin}/v1/north/brief`, {
			redirect: "error",
		});
		await expect(pA.send(req)).rejects.toThrow("Provider process unavailable");
		clean(
			[receipts, first, second, pA.env, pB.env],
			[...pA.secrets, ...pB.secrets],
		);
	} finally {
		await Promise.all([pA.close(), pB.close()]);
	}
});

test("A30 allowed reads, cross-tenant denials with south control, scoped handles and sanitized payloads", async () => {
	const proc = await spawnProvider("atlas", true);
	try {
		const cN = exec({
			workspaceId: "desk-n",
			goalId: "g-n",
			executionId: "e-n",
		});
		const cS = exec({
			personId: "blair",
			workspaceId: "desk-s",
			executionId: "e-s",
		});
		expect(await openConn(proc, cN, "north", "south")).toBeNull();
		const n = await mount(proc, cN, NORTH, "north");
		const s = await mount(proc, cS, SOUTH, "south");

		const pid = proc.pid;
		const malformed = new Request(`${proc.origin}/mcp`, {
			method: "POST",
			redirect: "error",
			headers: { authorization: `Bearer ${proc.tokens.north}` },
			body: "{",
		});
		expect((await proc.send(malformed)).status).toBe(400);
		const protocol = "2026-07-28";
		const call = async (jsonrpc: string | undefined, id: unknown) => {
			const response = await proc.send(
				new Request(`${proc.origin}/mcp`, {
					method: "POST",
					redirect: "error",
					headers: {
						authorization: `Bearer ${proc.tokens.north}`,
						"MCP-Protocol-Version": protocol,
						"Mcp-Method": "tools/call",
						"Mcp-Name": "read_north",
						"Content-Type": "application/json",
					},
					body: JSON.stringify({
						jsonrpc,
						id,
						method: "tools/call",
						params: {
							name: "read_north",
							arguments: { scope: "north" },
							_meta: { "io.modelcontextprotocol/protocolVersion": protocol },
						},
					}),
				}),
			);
			return response.status;
		};
		expect(await call("2.0", 1)).toBe(200);
		expect(await call(undefined, 1)).toBe(400);
		expect(await call("1.0", 1)).toBe(400);
		expect(await call("2.0", undefined)).toBe(400);
		expect(await call("2.0", null)).toBe(400);
		expect(proc.pid).toBe(pid);
		const start = proc.trace.length;
		const nT = await readOk(n.client, cN, n.handle("Tool"));
		expect(nT.text).toBe("atlas-north-r1");
		expect(await readOk(n.client, cN, n.handle("Http"))).toEqual(nT);
		const sT = await readOk(s.client, cS, s.handle("SouthTool"));
		expect(sT.tenant).toBe("south");
		expect(await readOk(s.client, cS, s.handle("SouthHttp"))).toEqual(sT);

		for (const l of ["CrossTool", "CrossHttp"])
			expect(await n.client.read(cN, n.handle(l))).toEqual({
				status: "denied",
			});
		for (const label of ["LeakTool", "LeakHttp"]) {
			const result = await n.client.read(cN, n.handle(label));
			clean(result, proc.secrets);
			expect(Bun.deepEquals(result, { status: "failed" }, true)).toBeTrue();
		}

		// A transport error also gives "failed". Verify both successful
		// responses actually carried the synthetic token without logging it.
		expect(proc.trace.slice(start)).toEqual([
			["POST", 200, false],
			["GET", 200, false],
			["POST", 200, false],
			["GET", 200, false],
			["POST", 403, false],
			["GET", 403, false],
			["POST", 200, true],
			["GET", 200, true],
		]);
		const [d0, r0] = [proc.dispatches, proc.reqs];
		const [nh, sh] = [n.handle("Tool"), s.handle("SouthTool")];
		for (const k of Object.keys(cN))
			expect(await n.client.read({ ...cN, [k]: "other" }, nh)).toEqual({
				status: "denied",
			});
		expect(await n.client.read(cN, sh)).toEqual({ status: "denied" });
		expect(await s.client.read(cS, nh)).toEqual({ status: "denied" });
		expect(proc.dispatches).toBe(d0);

		s.client.disconnect();
		await readOk(n.client, cN, nh);
		expect(proc.reqs).toBe(r0 + 1);
		n.client.disconnect();
		clean([receipts, n.catalog, s.catalog, nT, sT], proc.secrets);
	} finally {
		await proc.close();
	}
});

test("A29/A30 deterministic disconnect and authority revocation while child holds read", async () => {
	const proc = await spawnProvider("atlas");
	const setup = async (id: string) => {
		const c = exec({ executionId: id });
		return { c, ...(await mount(proc, c, PAIR)) };
	};
	const assertAllDenied = async (s: Awaited<ReturnType<typeof setup>>) => {
		const d0 = proc.dispatches;
		for (const e of s.catalog)
			expect(await s.client.read(s.c, e.handle)).toEqual({ status: "denied" });
		expect(proc.dispatches).toBe(d0);
	};
	try {
		const a = await setup("coop");
		proc.hold(false);
		const pendA = a.client.read(a.c, a.handle("Tool"));
		const heldA = await proc.waitFor("held");
		a.client.disconnect();
		expect(await proc.waitFor("cancelled")).toBe(heldA);
		expect(await pendA).toEqual({ status: "revoked" });
		await assertAllDenied(a);

		const b = await setup("uncoop");
		proc.hold(true);
		const pendB = b.client.read(b.c, b.handle("Http"));
		await proc.waitFor("held");
		b.client.disconnect();
		expect(await pendB).toEqual({ status: "revoked" });
		expect(await proc.release()).toBe(1);
		expect(proc.lateDiscarded).toBe(1);

		const d = await setup("revoke");
		const revBefore = receipts.filter((r) => r.outcome === "revoked").length;
		proc.hold(false);
		const pendD = d.client.read(d.c, d.handle("Tool"));
		await proc.waitFor("held");
		work = false;
		expect(await proc.release()).toBe(1);
		expect(await pendD).toEqual({ status: "revoked" });
		expect(
			receipts.filter((r) => r.outcome === "revoked").length,
		).toBeGreaterThan(revBefore);
		await assertAllDenied(d);
		d.client.disconnect();
		clean([receipts, a.catalog, b.catalog, d.catalog], proc.secrets);
	} finally {
		work = true;
		await proc.close();
	}
});

test("A30 outage and restart recover cleanly without disrupting sibling provider", async () => {
	const [pA, pB] = await pair();
	try {
		const [pid1, pidB] = [pA.pid, pB.pid];
		expect(pid1).not.toBe(pidB);
		const cA = exec({ sourceId: "atlas", executionId: "out-a" });
		const cB = exec({ sourceId: "beacon", executionId: "out-b" });
		const a = await mount(pA, cA, PAIR);
		const b = await mount(pB, cB, BEACON);
		const [toolA, httpA, toolB] = [
			a.handle("Tool"),
			a.handle("Http"),
			b.handle("Summary"),
		];
		expect((await readOk(a.client, cA, toolA)).text).toBe("atlas-north-r1");

		pA.hold(false);
		const inFlight = a.client.read(cA, toolA);
		await pA.waitFor("held");
		expect(await pA.stop("crash")).toBe(73);
		expect(pA.pid).toBeNull();
		expect(await inFlight).toEqual({ status: "failed" });
		expect(await a.client.read(cA, httpA)).toEqual({ status: "failed" });

		expect(pB.pid).toBe(pidB);
		expect((await readOk(b.client, cB, toolB)).text).toBe("beacon-north-r1");

		const pid2 = await pA.restart("2");
		expect(pid2).not.toBe(pid1);
		expect(pA.reqs).toBe(0);
		const recT = await readOk(a.client, cA, toolA);
		expect(recT.text).toBe("atlas-north-r2");
		expect(await readOk(a.client, cA, httpA)).toEqual(recT);

		await pA.stop("sigkill");
		expect(pA.pid).toBeNull();
		expect(await pA.restart("3")).not.toBe(pid2);
		const cat2 = await a.client.discover(cA);
		expect(cat2.status).toBe("completed");
		const [d0, r0] = [pA.dispatches, pA.reqs];
		expect(await a.client.read(cA, toolA)).toEqual({ status: "denied" });
		expect(await a.client.read(cA, httpA)).toEqual({ status: "denied" });
		expect(pA.dispatches).toBe(d0);
		if (cat2.status === "completed") {
			const recovered = await readOk(a.client, cA, cat2.value[0].handle);
			clean([cat2, recovered], [...pA.secrets, ...pB.secrets]);
			expect(recovered.text).toBe("atlas-north-r3");
			expect(pA.reqs).toBe(r0 + 1);
		}
		a.client.disconnect();
		b.client.disconnect();
		clean(
			[receipts, a.catalog, b.catalog, recT],
			[...pA.secrets, ...pB.secrets],
		);
	} finally {
		await Promise.all([pA.close(), pB.close()]);
	}
});

test("A30 missing and unknown provider profiles are refused before startup", () => {
	for (const args of [[], ["unknown", "1"]]) {
		const result = Bun.spawnSync(
			[process.execPath, "--no-env-file", SCRIPT, ...args],
			{ env: ENV, timeout: 2000 },
		);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr.toString()).toContain("Invalid provider profile");
	}
});

test("A30 a request paused before dispatch cannot cross a process restart", async () => {
	const proc = await spawnProvider("atlas");
	try {
		const body = Promise.withResolvers<string>();
		const request = new Request(`${proc.origin}/mcp`, {
			method: "POST",
			redirect: "error",
		});
		request.text = () => body.promise;
		const pending = proc.send(request);
		await proc.restart("2");
		body.resolve("{}");
		await expect(pending).rejects.toThrow("Provider process unavailable");
		expect(proc.dispatches).toBe(0);
	} finally {
		await proc.close();
	}
});
