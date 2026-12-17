import { expect, test } from "bun:test";
import { call, scripted, wait } from "../../apps/worker/handoff";
import { withDialogue } from "../../evals/personal/integration/dialogue";
import { callControlEndpoint } from "./protocol.mjs";
import { listen } from "./serve.mjs";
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
	const { route, close } = terminalRoute(s, makeModel, true, lookup);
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
		for (const action of ["resume", "observe"])
			check(await send(action, key, false), 401);
		expect(state.lookups).toBe(0);
		if (scenario === "recovered" || scenario === "late-revoke") {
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
