import { resolve } from "node:path";
import type { ChildMsg, ParentMsg, Profile, Req } from "./synthetic-provider";

export const SCRIPT = resolve(import.meta.dir, "synthetic-provider.ts");
export const ENV = { TZ: "UTC", LC_ALL: "C", MIRLA_SYNTHETIC: "1" };
type Slot<T> = [(v: T) => void, (e: unknown) => void];
type ResMsg = Extract<ChildMsg, { op: "res" }>;

function bounded<T>(p: Promise<T>, label: string, ms = 5_000) {
	let t: ReturnType<typeof setTimeout> | undefined;
	const cap = new Promise<never>((_, rej) => {
		t = setTimeout(() => rej(new Error(`Timeout: ${label}`)), ms);
		t.unref();
	});
	return Promise.race([p, cap]).finally(() => clearTimeout(t));
}

export function isChildMessage(value: unknown): value is ChildMsg {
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

export async function spawnProvider(profile: Profile, withSouth = false) {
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
		if ((await waitFor("ready")) !== p.pid) throw Error("Wrong provider PID");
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
