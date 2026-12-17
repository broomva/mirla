// Only the local operator can bind a session or reopen a delivery. Eve sees
// commands and opaque call IDs. Mirla owns the transcript, model and ledger.
import assert from "node:assert/strict";
import { scripted, wait } from "../../apps/worker/handoff.ts";
import {
	connect,
	withDialogue,
} from "../../evals/personal/integration/dialogue.ts";
import { prompts } from "../../evals/personal/integration/dialogue-grade.ts";
import { serve } from "./serve.mjs";

function synthetic(dogfood) {
	return scripted((ctx) => {
		const { dialogue } = JSON.parse(ctx.recent.at(-1));
		const message = dialogue.at(-1).text;
		if (message === prompts[2]) return wait;
		const time = dialogue[0].text.match(/\d+:\d+ UTC/)[0];
		const room = message.match(/room (?:to )?(\w+)/)[1];
		const note =
			dogfood && message === prompts[0]
				? " No update to calendar entries."
				: "";
		return { kind: "answer", text: `Room ${room}, ${time}.${note}` };
	});
}

export function terminalRoute(s, makeModel, dogfood = false) {
	let session;
	let closed = false;
	const expected = [];
	const receipts = [];
	const deny = () =>
		Response.json({ withheld: "request_denied" }, { status: 403 });
	const withhold = (reason, grades = {}) =>
		Response.json({ withheld: reason, ...grades }, { status: 422 });
	async function route(path, body, signal) {
		if (closed) return deny();
		if (
			path === "/control/v1/bind" &&
			!session &&
			typeof body.session === "string" &&
			body.session.trim()
		) {
			session = body.session;
			return Response.json({ dialogue: s.session });
		}
		if (!session || body.session !== session) return deny();
		const { turn, callId } = body;
		if (
			!Number.isInteger(turn) ||
			turn < 1 ||
			turn > 3 ||
			typeof callId !== "string" ||
			!callId.trim()
		)
			return deny();
		const prompt = prompts[turn - 1];
		if (path === "/control/v1/operation") {
			if (
				body.principal !== "mirla-compat:user:principal-a" ||
				turn !== receipts.length + 1 ||
				receipts.some((r) => !r.released || r.callId === callId)
			)
				return deny();
			const result = await connect(s, makeModel())(turn, prompt, signal);
			if (closed) return deny();
			receipts.push({ callId, result });
			return Response.json({ callId });
		}
		const record = receipts[turn - 1];
		if (
			(path !== "/control/v1/release" &&
				!(dogfood === true && path === "/control/v1/observe")) ||
			record?.callId !== callId ||
			turn !== receipts.length ||
			record.released
		)
			return deny();
		try {
			const { events, ...original } = record.result;
			const { events: replay, ...checked } = await connect(
				s,
				scripted(() => {
					throw Error("Unexpected inference");
				}),
			)(turn, prompt, signal);
			if (closed) return deny();
			assert.deepEqual(checked, original);
			assert.deepEqual(replay, [
				"request.replayed",
				"ledger.checked",
				events.at(-1),
			]);
			const user = { role: "user", text: prompt };
			assert.deepEqual(checked.history, [...expected, user]);
			assert.equal(checked.session, s.session);
			assert.equal(checked.turn, turn);
			assert.equal(checked.spent, turn);
			assert.equal(checked.held, 0);
			assert.equal(checked.pending, 0);
			const { grade, turnGrade, text, operation } = checked;
			const grades = { grade, turnGrade };
			for (const g of [grade, turnGrade])
				assert(["passed", "pending", "failed"].includes(g));
			if (
				turn === 3
					? text !== null || operation !== null
					: typeof operation !== "string" || !operation.trim() || text === null
			)
				return withhold("unexpected_delivery", grades);
			if (
				text !== null &&
				(typeof text !== "string" || !/^[ -~]{1,240}$/.test(text))
			)
				return withhold("unsafe_text", grades);
			if (
				path === "/control/v1/release" &&
				(grade !== "passed" || turnGrade !== "passed")
			)
				return withhold(
					[grade, turnGrade].includes("failed")
						? "grade_failed"
						: "grade_pending",
					grades,
				);
			expected.push(user);
			if (checked.text !== null)
				expected.push({ role: "assistant", text: checked.text });
			record.released = true;
			const { history, spent, held, pending } = checked;
			return Response.json({
				callId,
				events,
				messages: history.length,
				session: checked.session,
				turn,
				spent,
				held,
				pending,
				text,
				operation,
				grade,
				turnGrade,
			});
		} catch {
			closed = true;
			return withhold("verification_failed");
		}
	}
	return {
		route,
		close: () => {
			closed = true;
		},
	};
}

export async function runTerminal(makeModel, { dogfood = false } = {}) {
	assert.equal(typeof dogfood, "boolean");
	await withDialogue(async (s) => {
		const { route, close } = terminalRoute(
			s,
			makeModel ?? (() => synthetic(dogfood)),
			dogfood,
		);
		await serve(route, close);
	});
}
if (import.meta.main)
	await runTerminal(undefined, { dogfood: process.argv[2] === "--dogfood" });
