import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { call, scripted, wait } from "../../apps/worker/handoff";
import { withDialogue } from "../../evals/personal/integration/dialogue";
import { callControlEndpoint } from "./protocol.mjs";
import { listen } from "./serve.mjs";
import { confirmOutput } from "./terminal-client.mjs";
import { terminalRoute } from "./terminal-server.mjs";

const principal = "mirla-compat:user:principal-a";
const text = "Venue Hall B, 09:00 UTC.";
const withheld = { withheld: "recovery_pending" };
const opts = { free: true, itinerary: true };
const counts = (effects, held, spent, pending, deliveries) => {
	return { effects, held, spent, pending, deliveries, reads: 1 };
};
const before = counts(3, 1, 1, 1, 0);
const check = (res, status, data) => {
	expect(res.status).toBe(status);
	if (data) return expect(res.data).toEqual(data);
	expect(res.data).not.toHaveProperty("text");
	expect(JSON.stringify(res.data)).not.toMatch(/Hall [BD]|09:00|11:30/);
};
const ledger = async (db) =>
	(
		await db`select count(*)::int as effects,sum(held)::int as held,sum(spent)::int as spent,
 count(*) filter(where state='pending')::int as pending,
 (select count(*)::int from delivery_receipt) as deliveries,
 (select count(*)::int from commitment_effect where capability='workspace.read') as reads from billing_usage`
	)[0];
function disconnectingModel(receipts, state) {
	return () => {
		const model = scripted(() => wait);
		model.stream = async function* (ctx, d) {
			await d.guard();
			yield "";
			state.calls++;
			if (!ctx.evidence.length)
				return { actual: 1, decision: call("workspace.read", {}) };
			const [readEvidence] = ctx.evidence;
			const fact = JSON.parse(readEvidence).untrusted;
			expect(fact.text).toBe(text);
			receipts.set(d.id, {
				operation: d.id,
				profile: model.profile,
				readEvidence,
				history: JSON.parse(ctx.recent.at(-1) ?? "").dialogue,
				actual: 1,
				decision: { kind: "answer", text: fact.text },
			});
			throw Error("Synthetic disconnect");
		};
		return model;
	};
}
async function exercise(scenario, s) {
	const receipts = new Map();
	const state = { calls: 0, lookups: 0, available: false };
	const lookup = async (id) => {
		state.lookups++;
		return state.available ? (receipts.get(id) ?? null) : null;
	};
	const makeModel = disconnectingModel(receipts, state);
	const writes = [];
	const write = (bytes) => {
		writes.push(Buffer.from(bytes));
		if (scenario === "lost-count") throw Error("Unknown after write");
		return scenario === "short" ? 2 : bytes.length;
	};
	const { route, close } = terminalRoute(s, makeModel, true, lookup, write);
	const [tool, admin, session] = [1, 2, 3].map(() => crypto.randomUUID());
	const server = listen(route, close, false, tool, admin);
	const key = { session, turn: 1, callId: "first" };
	const send = (action, payload, operator = true) =>
		callControlEndpoint({
			baseUrl: server.url.origin,
			secret: operator ? admin : tool,
			caller: operator ? "compat-harness" : "eve-host",
			path: `/control/v1/${action}`,
			payload,
		});
	const submit = (fields = {}) =>
		send("operation", { ...key, principal, ...fields }, false);
	try {
		const input = { session, turn: 1, message: "Check the itinerary" };
		expect((await send("bind", { session })).status).toBe(200);
		expect((await send("input", input)).status).toBe(200);
		check(await submit(), 200, { callId: key.callId });
		const [read] =
			await s.db`select operation_id from commitment_effect where capability='workspace.read'`;
		expect(await ledger(s.db)).toEqual(before);
		for (const res of [
			await send("observe", key),
			await submit(),
			await submit({ callId: "second" }),
			await send("resume", { ...key, callId: "wrong" }),
			await send("resume", { ...key, session: "other" }),
		])
			check(res, 403);
		for (const action of ["resume", "observe", "output", "display"])
			check(await send(action, key, false), 401);
		expect(state.lookups).toBe(0);
		if (!["withdraw", "correct", "revoke"].includes(scenario)) {
			check(await send("resume", key), 422, withheld);
			expect(state.lookups).toBe(1);
			check(await send("observe", key), 403);
			expect(await ledger(s.db)).toEqual(before);
			state.available = true;
			const [receipt] = receipts.values();
			const original = receipt.readEvidence;
			receipt.readEvidence = "{}";
			check(await send("resume", key), 422, withheld);
			expect(await ledger(s.db)).toEqual(before);
			receipt.readEvidence = original;
			if (scenario === "silent") receipt.decision = wait;
			for (let i = 0; i < 2; i++)
				check(await send("resume", key), 200, { callId: key.callId });
			expect(state.lookups).toBe(3);
			if (scenario === "late-revoke") {
				await s.db`update identity_link set revoked_at=clock_timestamp() where link_id=${s.link}`;
				check(await send("observe", key), 422, {
					withheld: "verification_failed",
				});
				check(await send("observe", key), 403);
				expect(await ledger(s.db)).toEqual(counts(4, 0, 2, 0, 1));
				expect(state.calls).toBe(2);
				return;
			}
			for (const bad of [{ callId: "wrong" }, { session: "other" }])
				check(await send("observe", { ...key, ...bad }), 403);
			const obs = await send("observe", key);
			expect(obs.status).toBe(200);
			if (scenario === "silent") {
				expect(obs.data.text).toBeNull();
				expect(obs.data.operation).toBeNull();
				check(await send("output", key), 200, {
					...key,
					session: s.session,
					operation: null,
					output: "silent",
				});
				check(await send("display", { ...key, operation: null }), 403);
				expect(writes).toHaveLength(0);
				expect(await ledger(s.db)).toEqual(counts(3, 0, 2, 0, 0));
				expect(state.calls).toBe(2);
				check(await send("input", { ...input, turn: 2 }), 200);
				return;
			}
			expect(obs.data).toMatchObject({
				session: s.session,
				callId: key.callId,
				turn: 1,
				text,
				readId: read.operation_id,
				spent: 2,
				held: 0,
				pending: 0,
				grade: "pending",
				turnGrade: "pending",
			});
			expect(obs.data.events).toContain("workspace.read.verified");
			expect(obs.data.events).toContain("model.reconciled");
			expect(obs.data.operation).toMatch(/\S/);
			check(await send("observe", key), 403);
			check(await submit(), 403);
			check(await send("resume", key), 403);
			const operation = obs.data.operation;
			const payload = {
				...key,
				operation,
				digest: createHash("sha256").update(`${text}\n`).digest("hex"),
			};
			const evidence = (output) => ({
				...key,
				session: s.session,
				operation,
				output,
			});
			const next = { ...input, turn: 2 };
			check(await send("output", key), 200, evidence("unknown"));
			check(await send("input", next), 403);
			for (const bad of [
				{ session: "other" },
				{ turn: 2 },
				{ callId: "wrong" },
			]) {
				check(await send("output", { ...key, ...bad }), 403);
				check(await send("display", { ...payload, ...bad }), 403);
			}
			for (const bad of [{ digest: "wrong" }, { operation: "wrong" }])
				check(await send("display", { ...payload, ...bad }), 403);
			expect(writes).toHaveLength(0);
			if (scenario === "pre-write-withdraw") {
				await s.source.withdraw();
				check(await send("display", payload), 422, {
					withheld: "verification_failed",
				});
				check(await send("output", key), 403);
				expect(writes).toHaveLength(0);
			} else {
				const controller = new AbortController();
				const checking = route("/control/v1/output", key, controller.signal);
				controller.abort();
				expect((await checking).status).toBe(403);
				check(await send("output", key), 200, evidence("unknown"));
				const actions = [];
				let statuses;
				const admin = async (action, body) => {
					actions.push(action);
					if (scenario === "concurrent" && action === "display") {
						const responses = await Promise.all([
							route("/control/v1/display", body),
							route("/control/v1/display", body),
						]);
						statuses = responses.map((r) => r.status);
						return { status: 200 };
					}
					const response = await send(action, body);
					if (action === "display" || scenario === "lost-status")
						throw Error("Synthetic transport failure");
					return response;
				};
				const confirmed = ["recovered", "concurrent", "lost-status"].includes(
					scenario,
				);
				const result = confirmOutput(admin, key, s.session, operation, text);
				if (scenario === "recovered" || scenario === "concurrent")
					expect(await result).toBe("confirmed");
				else await expect(result).rejects.toThrow("Terminal output unknown");
				expect(actions).toEqual(["display", "output"]);
				if (scenario === "concurrent") expect(statuses).toEqual([200, 403]);
				expect(writes).toEqual([Buffer.from(`${text}\n`)]);
				// The bridge can still have a full count when the client lost both replies.
				for (let i = 0; i < 2; i++)
					check(
						await send("output", key),
						200,
						evidence(confirmed ? "confirmed" : "unknown"),
					);
				check(await send("display", payload), 403);
				if (scenario !== "lost-status")
					check(await send("input", next), confirmed ? 200 : 403);
				expect(writes).toEqual([Buffer.from(`${text}\n`)]);
			}
			expect(state.lookups).toBe(3);
			expect(await ledger(s.db)).toEqual(counts(4, 0, 2, 0, 1));
		} else {
			if (scenario === "withdraw") await s.source.withdraw();
			else if (scenario === "correct") await s.source.correct();
			else
				await s.db`update identity_link set revoked_at=clock_timestamp() where link_id=${s.link}`;
			state.available = true;
			check(await send("resume", key), 422, withheld);
			expect(state.lookups).toBe(0);
			check(await send("observe", key), 403);
			expect(await ledger(s.db)).toEqual(before);
		}
		expect(state.calls).toBe(2);
	} finally {
		close();
		await server.stop(true);
	}
}
for (const scenario of [
	"recovered",
	"lost-status",
	"concurrent",
	"silent",
	"short",
	"lost-count",
	"pre-write-withdraw",
	"late-revoke",
	"withdraw",
	"correct",
	"revoke",
])
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`signed terminal reconnect: ${scenario}`,
		() => withDialogue((s) => exercise(scenario, s), opts),
		20000,
	);
