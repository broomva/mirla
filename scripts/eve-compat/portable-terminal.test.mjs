import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { call, scripted, wait } from "../../apps/worker/handoff";
import { withDialogue } from "../../evals/personal/integration/dialogue";
import { callControlEndpoint } from "./protocol.mjs";
import { listen } from "./serve.mjs";
import { confirmOutput } from "./terminal-client.mjs";
import { terminalRoute } from "./terminal-server.mjs";

const principal = "mirla-compat:user:principal-a";
const initialText = "Venue Hall B, 09:00 UTC.";
const correctedText = "Venue Hall D, 11:30 UTC.";
const withheld = { withheld: "recovery_pending" };
const opts = { free: true, itinerary: true, portable: true };

const counts = (
	effects,
	held,
	spent,
	pending,
	deliveries,
	reads = 1,
	models = 2,
) => ({
	effects,
	held,
	spent,
	pending,
	deliveries,
	reads,
	models,
});

const before = counts(3, 1, 2, 1, 0, 1, 2);

const check = (res, status, data) => {
	expect(res.status).toBe(status);
	if (data) return expect(res.data).toEqual(data);
	expect(res.data).not.toHaveProperty("text");
	expect(JSON.stringify(res.data)).not.toMatch(/Hall [BD]|09:00|11:30/);
};

const ledger = async (db) =>
	(
		await db`select count(*)::int as effects,sum(held)::float8 as held,sum(spent)::float8 as spent,
 count(*) filter(where state='pending')::int as pending,
 (select count(*)::int from delivery_receipt) as deliveries,
 (select count(*)::int from commitment_effect where capability='workspace.read') as reads,
 (select count(*)::int from commitment_effect where capability='compute') as models from billing_usage`
	)[0];

function portableModel(receipts, state, interruptTurn = 1) {
	return () => {
		const model = scripted(() => {
			throw Error("Unexpected inference");
		});
		model.stream = async function* (ctx, d) {
			await d.guard();
			yield "";
			state.calls++;
			const revisionId = ctx.assignment.inputs.itinerary;
			if (!ctx.evidence.length) {
				state.revisions.push(revisionId);
				return {
					actual: 1,
					decision: call("workspace.read", { revisionId }),
				};
			}
			const [readEvidence] = ctx.evidence;
			const feedback = ctx.recent.at(-2) ?? "";
			const parsed = JSON.parse(feedback);
			const expectedText = state.turn === 2 ? correctedText : initialText;
			expect(parsed.untrusted.revisionId).toBe(revisionId);
			expect(parsed.name).toBe("workspace.read");
			expect(parsed.untrusted.text).toBe(expectedText);
			expect(JSON.parse(readEvidence)).toEqual({
				name: "workspace.read",
				id: parsed.id,
				status: "private",
			});
			expect(readEvidence).not.toContain("Venue Hall");
			if (state.turn < interruptTurn)
				return {
					actual: 1,
					decision: { kind: "answer", text: parsed.untrusted.text },
				};
			const feedbackDigest = createHash("sha256")
				.update(feedback, "utf8")
				.digest("hex");
			receipts.set(d.id, {
				operation: d.id,
				profile: model.profile,
				readEvidence,
				feedbackDigest,
				history: JSON.parse(ctx.recent.at(-1) ?? "").dialogue,
				actual: 1,
				decision: state.silent
					? wait
					: { kind: "answer", text: parsed.untrusted.text },
			});
			throw Error("Synthetic disconnect");
		};
		return model;
	};
}

async function exercise(scenario, s) {
	const open = s.source.export;
	const state = {
		silent: scenario === "silent",
		calls: 0,
		exports: 0,
		lookups: 0,
		available: false,
		turn: 1,
		revisions: [],
	};
	s.source.export = async (id) => {
		state.exports++;
		return open(id);
	};
	const receipts = new Map();
	const lookup = async (id) => {
		state.lookups++;
		return state.available ? (receipts.get(id) ?? null) : null;
	};
	const interruptTurn = scenario === "corrected" ? 2 : 1;
	const makeModel = portableModel(receipts, state, interruptTurn);
	const writes = [];
	const write = (bytes) => {
		writes.push(Buffer.from(bytes));
		return bytes.length;
	};
	const { route, close } = terminalRoute(s, makeModel, true, lookup, write);
	const [tool, admin, session] = [1, 2, 3].map(() => crypto.randomUUID());
	const server = listen(route, close, false, tool, admin);
	const send = (action, payload, operator = true) =>
		callControlEndpoint({
			baseUrl: server.url.origin,
			secret: operator ? admin : tool,
			caller: operator ? "compat-harness" : "eve-host",
			path: `/control/v1/${action}`,
			payload,
		});
	const submit = (key, fields = {}) =>
		send("operation", { ...key, principal, ...fields }, false);
	try {
		expect((await send("bind", { session })).status).toBe(200);
		if (scenario === "corrected") {
			const firstKey = { session, turn: 1, callId: "first" };
			expect(
				(
					await send("input", {
						session,
						turn: 1,
						message: "Check the itinerary",
					})
				).status,
			).toBe(200);
			check(await submit(firstKey), 200, { callId: firstKey.callId });
			const firstObs = await send("observe", firstKey);
			expect(firstObs.status).toBe(200);
			expect(firstObs.data).toMatchObject({
				session: s.session,
				turn: 1,
				text: initialText,
				spent: 3,
				held: 0,
				pending: 0,
			});
			const firstDisplay = await send("display", {
				...firstKey,
				operation: firstObs.data.operation,
				digest: createHash("sha256").update(`${initialText}\n`).digest("hex"),
			});
			expect(firstDisplay.status).toBe(200);
			expect(firstDisplay.data.output).toBe("confirmed");
			expect(writes).toEqual([Buffer.from(`${initialText}\n`)]);
			state.turn = 2;
		}
		const turn = interruptTurn;
		const text = turn === 2 ? correctedText : initialText;
		const key = {
			session,
			turn,
			callId: turn === 2 ? "second" : "first",
		};
		const input = {
			session,
			turn,
			message: turn === 2 ? "Check again" : "Check the itinerary",
		};
		expect((await send("input", input)).status).toBe(200);
		check(await submit(key), 200, { callId: key.callId });
		if (turn === 2)
			expect(
				state.revisions[1] && state.revisions[1] !== state.revisions[0],
			).toBe(true);
		const readRows =
			await s.db`select operation_id,evidence from commitment_effect where capability='workspace.read' order by operation_id`;
		expect(readRows).toHaveLength(turn);
		const [receipt] = receipts.values();
		expect(receipt).toBeDefined();
		const expectedReadId = JSON.parse(receipt.readEvidence).id;
		const read = readRows.find((r) => r.operation_id === expectedReadId);
		expect(read).toBeDefined();
		expect(JSON.parse(read.evidence)).toEqual({
			evidence: receipt.readEvidence,
		});
		const preCounts = turn === 2 ? counts(7, 1, 5, 1, 1, 2, 4) : before;
		const expectedCalls = turn * 2;
		const expectedExports = turn * 2;
		expect(await ledger(s.db)).toEqual(preCounts);
		check(await submit(key), 403);
		check(await send("observe", key), 403);
		expect(state.lookups).toBe(0);
		if (!["withdraw", "correct", "revoke"].includes(scenario)) {
			check(await send("resume", key), 422, withheld);
			expect(state.lookups).toBe(1);
			check(await send("observe", key), 403);
			expect(await ledger(s.db)).toEqual(preCounts);

			state.available = true;
			const { feedbackDigest: originalDigest } = receipt;
			const wrongDigest = `${originalDigest[0] === "0" ? "1" : "0"}${originalDigest.slice(1)}`;
			for (const bad of [
				{ feedbackDigest: wrongDigest },
				{ feedbackDigest: undefined },
				{ readEvidence: "{}" },
			]) {
				receipts.set(receipt.operation, { ...receipt, ...bad });
				check(await send("resume", key), 422, withheld);
				check(await send("observe", key), 403);
				expect(await ledger(s.db)).toEqual(preCounts);
			}
			expect(state.lookups).toBe(4);
			receipts.set(receipt.operation, receipt);
			expect(receipt.decision).toEqual(
				state.silent ? wait : { kind: "answer", text },
			);
			for (let i = 0; i < 2; i++)
				check(await send("resume", key), 200, { callId: key.callId });
			expect(state.lookups).toBe(5);
			expect(state.calls).toBe(expectedCalls);
			expect(state.exports).toBe(expectedExports);

			for (const bad of [{ callId: "wrong" }, { session: "other" }])
				check(await send("observe", { ...key, ...bad }), 403);
			const obs = await send("observe", key);
			expect(obs.status).toBe(200);
			const [saved] =
				await s.db`select feedback_digest from dialogue where session=${s.session} and turn=${turn}`;
			expect(saved.feedback_digest).toBe(originalDigest);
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
				expect(await ledger(s.db)).toEqual(counts(3, 0, 3, 0, 0, 1, 2));
				expect(state.calls).toBe(2);
				expect(state.exports).toBe(2);
				check(await send("input", { ...input, turn: 2 }), 200);
				return;
			}
			const postSpent = turn === 2 ? 6 : 3;
			expect(obs.data).toMatchObject({
				session: s.session,
				callId: key.callId,
				turn,
				text,
				readId: read.operation_id,
				spent: postSpent,
				held: 0,
				pending: 0,
				grade: "pending",
				turnGrade: "pending",
			});
			expect(obs.data.events).toContain("workspace.read.verified");
			expect(obs.data.events).toContain("model.reconciled");
			expect(obs.data.operation).toMatch(/\S/);
			expect(obs.data.operation).not.toBe(read.operation_id);
			check(await send("observe", key), 403);
			check(await submit(key), 403);
			check(await send("resume", key), 403);

			const operation = obs.data.operation;
			const payload = {
				...key,
				operation,
				digest: createHash("sha256").update(`${text}\n`).digest("hex"),
			};
			const prior = turn === 2 ? [Buffer.from(`${initialText}\n`)] : [];
			expect(writes).toEqual(prior);
			if (scenario === "pre-write-withdraw") {
				await s.source.withdraw();
				check(await send("display", payload), 422, {
					withheld: "verification_failed",
				});
				check(await send("output", key), 403);
				check(await send("display", payload), 403);
				expect(writes).toHaveLength(0);
			} else {
				// Drop the signed display acknowledgement. Only query output on retry.
				const actions = [];
				const operatorSend = async (action, body) => {
					actions.push(action);
					const response = await send(action, body);
					if (action === "display") throw Error("Lost acknowledgement");
					return response;
				};
				expect(
					await confirmOutput(operatorSend, key, s.session, operation, text),
				).toBe("confirmed");
				expect(actions).toEqual(["display", "output"]);
				check(await send("display", payload), 403);
				expect(writes).toEqual([...prior, Buffer.from(`${text}\n`)]);
			}
			expect(state.lookups).toBe(5);
			expect(await ledger(s.db)).toEqual(
				turn === 2 ? counts(8, 0, 6, 0, 2, 2, 4) : counts(4, 0, 3, 0, 1, 1, 2),
			);
		} else {
			if (scenario === "withdraw") await s.source.withdraw();
			else if (scenario === "correct") await s.source.correct();
			else
				await s.db`update identity_link set revoked_at=clock_timestamp() where link_id=${s.link}`;
			state.available = true;
			check(await send("resume", key), 422, withheld);
			expect(state.lookups).toBe(0);
			check(await send("observe", key), 403);
			expect(writes).toHaveLength(0);
			expect(await ledger(s.db)).toEqual(preCounts);
		}
		expect(state.calls).toBe(expectedCalls);
		expect(state.exports).toBe(expectedExports);
	} finally {
		close();
		await server.stop(true);
	}
}

for (const scenario of [
	"recovered",
	"corrected",
	"silent",
	"pre-write-withdraw",
	"withdraw",
	"correct",
	"revoke",
])
	test.skipIf(!process.env.MIRLA_TEST_SOCKET)(
		`signed portable terminal reconnect: ${scenario}`,
		() => withDialogue((s) => exercise(scenario, s), opts),
		20000,
	);
