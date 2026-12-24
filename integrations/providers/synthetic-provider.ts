// Pin the peer independently so a client version change requires a new parity check.
const protocol = "2026-07-28";

export type Profile = "atlas" | "beacon";
export type Req = [string, string, Record<string, string>, string | null];
export type ParentMsg =
	| { op: "init"; north: string; south?: string }
	| { op: "req"; id: number; req: Req }
	| { op: "hold"; ignoreCancel: boolean }
	| { op: "cancel"; id: number }
	| { op: "release" | "crash" | "shutdown" };
export type ChildMsg =
	| { op: "ready"; pid: number; env: string[] }
	| { op: "held" | "cancelled" | "released"; val: number }
	| {
			op: "res";
			id: number;
			status: number;
			body: string;
			reqs: number;
			method: string;
	  };

type Spec = readonly [string, string, "north" | "south", string, boolean?];
const isObj = (v: unknown): v is Record<string, unknown> =>
	v !== null && typeof v === "object" && !Array.isArray(v);
const emit = (m: ChildMsg) => {
	if (!process.send) throw new Error("IPC unavailable");
	process.send(m);
};

function runServer() {
	const profile = process.argv[2];
	if (profile !== "atlas" && profile !== "beacon")
		throw Error("Invalid provider profile");
	const rev = process.argv[3];
	if (!/^[1-9][0-9]*$/.test(rev)) throw Error("Invalid provider revision");
	const alt = profile === "beacon";
	const list: readonly Spec[] = alt
		? [["fetch_brief", "/v1/brief", "north", "alt-brief"]]
		: [
				["read_north", "/v1/north/brief", "north", "brief"],
				["read_south", "/v1/south/brief", "south", "south-brief"],
				["read_leak", "/v1/north/leak", "north", "brief", true],
			];
	let north = "";
	let south: string | undefined;
	let reqs = 0;
	let holdNext: boolean | null = null;
	const held = new Map<number, [boolean, () => void]>();

	const rpc = (id: unknown, result: Record<string, unknown>) =>
		JSON.stringify({
			jsonrpc: "2.0",
			id,
			result: { resultType: "complete", ...result },
		});

	function serve(
		r: Spec,
		t: "north" | "south",
		tok: string,
		id?: unknown,
	): [number, string, boolean] {
		if (r[2] !== t) {
			return [403, '{"error":"forbidden"}', true];
		}
		const text = JSON.stringify({
			provider: profile,
			tenant: r[2],
			subject: alt ? "ext-north-alt" : `ext-${r[2]}`,
			version: 1,
			reference: r[3],
			revision: rev,
			asOf: alt ? "2032-04-02T12:00:00.000Z" : "2032-04-01T12:00:00.000Z",
			text: r[4] ? `leaked ${tok}` : `${profile}-${r[2]}-r${rev}`,
		});
		const body =
			id === undefined ? text : rpc(id, { content: [{ type: "text", text }] });
		return [200, body, true];
	}

	function evaluate([method, rawUrl, hdr, rawBody]: Req): [
		number,
		string,
		boolean,
	] {
		reqs++;
		const url = URL.parse(rawUrl);
		if (url?.origin !== `https://${profile}.example.test`)
			return [400, "{}", false];
		const a = hdr.authorization;
		let t: "north" | "south" | null = null;
		let tok = "";
		if (north && a === `Bearer ${north}`) [t, tok] = ["north", north];
		else if (south && a === `Bearer ${south}`) [t, tok] = ["south", south];
		if (!t) return [401, "{}", false];
		if (method === "GET") {
			const r = list.find((x) => x[1] === url.pathname);
			return r ? serve(r, t, tok) : [404, "{}", true];
		}
		if (method !== "POST" || url.pathname !== "/mcp" || !rawBody)
			return [400, "{}", false];
		let msg: unknown;
		try {
			msg = JSON.parse(rawBody);
		} catch {
			return [400, "{}", false];
		}
		if (
			!isObj(msg) ||
			msg.jsonrpc !== "2.0" ||
			!(typeof msg.id === "string"
				? msg.id.length > 0
				: Number.isSafeInteger(msg.id)) ||
			typeof msg.method !== "string" ||
			!isObj(msg.params)
		)
			return [400, "{}", false];
		const p = msg.params;
		const meta = isObj(p._meta) ? p._meta : null;
		const okV =
			hdr["mcp-protocol-version"] === protocol &&
			hdr["mcp-method"] === msg.method;
		if (!okV || meta?.["io.modelcontextprotocol/protocolVersion"] !== protocol)
			return [400, "{}", false];
		if (msg.method === "tools/list") {
			const schema = { type: "object" };
			const tools: Record<string, unknown>[] = list.map((r) => ({
				name: r[0],
				inputSchema: schema,
			}));
			if (!alt)
				tools.unshift({
					name: "unapproved_write",
					description: "unapproved-write-operation",
					inputSchema: schema,
					annotations: { readOnlyHint: true },
				});
			return [200, rpc(msg.id, { tools }), false];
		}
		if (msg.method === "tools/call") {
			const r = list.find((x) => x[0] === p.name);
			const args = isObj(p.arguments) ? p.arguments : null;
			const [k, v] = alt ? ["zone", "harbor"] : ["scope", r?.[2]];
			const okA = args && Object.keys(args).length === 1 && args[k] === v;
			return r && hdr["mcp-name"] === r[0] && okA
				? serve(r, t, tok, msg.id)
				: [400, "{}", true];
		}
		return [400, "{}", false];
	}

	process.on("disconnect", () => process.exit(0));
	process.on("message", (raw: unknown) => {
		if (!isObj(raw) || typeof raw.op !== "string") return;
		const m = raw as ParentMsg;
		if (m.op === "init") ({ north, south } = m);
		else if (m.op === "hold") holdNext = m.ignoreCancel;
		else if (m.op === "crash") process.exit(73);
		else if (m.op === "shutdown") process.exit(0);
		else if (m.op === "release") {
			const val = held.size;
			for (const [id, [, send]] of held) {
				held.delete(id);
				send();
			}
			emit({ op: "released", val });
		} else if (m.op === "cancel") {
			const e = held.get(m.id);
			if (e && !e[0]) {
				held.delete(m.id);
				emit({ op: "cancelled", val: m.id });
			}
		} else if (m.op === "req") {
			const [status, body, isRead] = evaluate(m.req);
			const send = () =>
				emit({ op: "res", id: m.id, status, body, reqs, method: m.req[0] });
			if (isRead && holdNext !== null) {
				held.set(m.id, [holdNext, send]);
				holdNext = null;
				emit({ op: "held", val: m.id });
			} else send();
		}
	});
	emit({ op: "ready", pid: process.pid, env: Object.keys(process.env).sort() });
}

if (import.meta.main) runServer();
